import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { IdParams } from "../../lib/params.js";
import { TERMINAL, TERMINAL_EVENTS } from "../runs/domain.js";
import type { RunRepository } from "../runs/repository.js";
import { sseFrame, type StreamHub } from "./hub.js";

export interface StreamRouteDeps {
  repo: RunRepository;
  hub: StreamHub;
  authenticate: RequestHandler;
  heartbeatMs: number;
  /** Streams end after this long; the browser's EventSource reconnects with Last-Event-ID and resumes. */
  maxStreamMs: number;
}

const Seq = z.coerce
  .number()
  .int()
  .min(0)
  .max(2 ** 31 - 1);
const PAGE = 500;

/** Live run events over Server-Sent Events, resumable from any sequence number. Ends once the run finishes. */
export function streamRoutes(deps: StreamRouteDeps): Router {
  const router = Router();

  router.get("/v1/runs/:id/stream", deps.authenticate, async (req, res) => {
    const id = IdParams.safeParse({ id: req.params.id });
    const run = id.success ? await deps.repo.get(res.locals.apiKeyId!, id.data.id) : undefined;
    if (!run) return void res.status(404).json({ error: "Not found" });
    const resume = Seq.safeParse(req.header("last-event-id") ?? req.query.after ?? 0);
    if (!resume.success) return void res.status(400).json({ error: "Last-Event-ID must be a sequence number" });
    if (!deps.hub.tryAcquire()) return void res.status(503).set("retry-after", "5").json({ error: "Too many open streams" });

    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.write("retry: 2000\n\n");

    let last = resume.data;
    let reading = false;
    let again = false;
    let done = false;
    const heartbeat = setInterval(() => res.write(": ping\n\n"), deps.heartbeatMs);
    const maxAge = setTimeout(() => finish(), deps.maxStreamMs);
    const finish = () => {
      if (done) return;
      done = true;
      clearInterval(heartbeat);
      clearTimeout(maxAge);
      unsubscribe();
      deps.hub.release();
      res.end();
    };
    // Reads everything past `last`; a wake that arrives mid-read triggers one more pass instead of a parallel read.
    const pump = async () => {
      if (reading) return void (again = true);
      reading = true;
      try {
        do {
          again = false;
          const events = await deps.repo.events(run.id, last, PAGE);
          for (const e of events) {
            if (done) return;
            res.write(sseFrame(e));
            last = e.seq;
            if (TERMINAL_EVENTS.includes(e.type)) return finish();
          }
          if (events.length === PAGE) again = true;
        } while (again && !done);
        // A finished run with nothing left to send: close instead of idling until maxAge.
        if (!done && last >= run.lastSeq && TERMINAL.includes(run.status)) finish();
      } catch (err) {
        req.log.error({ err }, "stream read failed");
        finish();
      } finally {
        reading = false;
      }
    };
    const unsubscribe = deps.hub.subscribe(run.id, { wake: () => void pump(), end: finish });
    req.on("close", finish);
    await pump();
  });

  return router;
}
