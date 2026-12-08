import { Router, type RequestHandler, type Response } from "express";
import { IdParams, PageQuery } from "../../lib/params.js";
import { verifyChain } from "./chain.js";
import { ProtocolError, replay } from "./domain.js";
import type { RunRepository } from "./repository.js";
import { AppendBody, Cancel, Decision, EventsQuery, NewRun, RunListQuery, StateQuery, StepParams } from "./schemas.js";
import type { IncomingEvent, RunService } from "./service.js";

export interface RunRouteDeps {
  repo: RunRepository;
  service: RunService;
  authenticate: RequestHandler;
  idempotency: RequestHandler;
  /** Per-key limits: creating runs, appending events (the hot path), and human decisions. */
  createLimit: RequestHandler;
  eventLimit: RequestHandler;
  decisionLimit: RequestHandler;
}

/** A protocol violation (acting on a gated step, appending to a finished run) is a 409 with the reason; nothing was stored. */
async function appendOr409(res: Response, append: () => Promise<unknown>) {
  try {
    const result = await append();
    if (result === undefined) return void res.status(404).json({ error: "Not found" });
    res.json(result);
  } catch (err) {
    if (err instanceof ProtocolError) return void res.status(409).json({ error: err.message });
    throw err;
  }
}

/** Runs, their event log, human approvals, replay and the audit export. */
export function runRoutes(deps: RunRouteDeps): Router {
  const { repo, service } = deps;
  const router = Router();
  const owner = (res: Response) => res.locals.apiKeyId!;
  const load = async (res: Response, rawId: unknown) => {
    const params = IdParams.safeParse({ id: rawId });
    return params.success ? repo.get(owner(res), params.data.id) : undefined;
  };
  const human = (res: Response, runId: unknown, events: IncomingEvent[]) =>
    appendOr409(res, async () => {
      const run = await load(res, runId);
      return run && service.append(owner(res), run.id, events, "human");
    });

  router.post("/v1/runs", deps.authenticate, deps.createLimit, deps.idempotency, async (req, res) => {
    const id = await service.create(owner(res), NewRun.parse(req.body));
    res.status(201).json(await repo.get(owner(res), id));
  });

  router.get("/v1/runs", deps.authenticate, async (req, res) => {
    const page = PageQuery.parse(req.query);
    res.json({ ...page, runs: await repo.list(owner(res), page, RunListQuery.parse(req.query).status) });
  });

  router.get("/v1/runs/:id", deps.authenticate, async (req, res) => {
    const run = await load(res, req.params.id);
    if (!run) return void res.status(404).json({ error: "Not found" });
    res.json(run);
  });

  // The agent's side of the protocol. Events carrying an `id` the run already has are skipped, so a retry is safe.
  router.post("/v1/runs/:id/events", deps.authenticate, deps.eventLimit, async (req, res) => {
    const { events } = AppendBody.parse(req.body);
    const id = IdParams.safeParse({ id: req.params.id });
    if (!id.success) return void res.status(404).json({ error: "Not found" });
    await appendOr409(res, () => service.append(owner(res), id.data.id, events, "agent"));
  });

  router.get("/v1/runs/:id/events", deps.authenticate, async (req, res) => {
    const run = await load(res, req.params.id);
    if (!run) return void res.status(404).json({ error: "Not found" });
    const q = EventsQuery.parse(req.query);
    res.json({ ...q, events: await repo.events(run.id, q.after, q.limit) });
  });

  // Replay: the run's state as it was right after event `at`, rebuilt from the log.
  router.get("/v1/runs/:id/state", deps.authenticate, async (req, res) => {
    const run = await load(res, req.params.id);
    if (!run) return void res.status(404).json({ error: "Not found" });
    const at = Math.min(StateQuery.parse(req.query).at ?? run.lastSeq, run.lastSeq);
    if (at === run.lastSeq) return void res.json({ at, lastSeq: run.lastSeq, state: run.state });
    const events = [];
    for await (const e of repo.allEvents(run.id, at)) events.push(e);
    res.json({ at, lastSeq: run.lastSeq, state: replay(events, at) });
  });

  router.get("/v1/runs/:id/approvals/:stepId", deps.authenticate, async (req, res) => {
    const run = await load(res, req.params.id);
    const { stepId } = StepParams.parse(req.params);
    const approval = run?.state.steps.find((s) => s.id === stepId)?.approval;
    if (!approval) return void res.status(404).json({ error: "Not found" });
    res.json({ runId: run.id, stepId, ...approval });
  });

  router.post("/v1/runs/:id/approvals/:stepId", deps.authenticate, deps.decisionLimit, async (req, res) => {
    const { stepId } = StepParams.parse(req.params);
    await human(res, req.params.id, [{ type: "approval.decided", stepId, ...Decision.parse(req.body) }]);
  });

  router.post("/v1/runs/:id/cancel", deps.authenticate, deps.decisionLimit, async (req, res) => {
    await human(res, req.params.id, [{ type: "run.cancelled", ...Cancel.parse(req.body ?? {}) }]);
  });

  // Audit export: every event with its hash chain, one JSON object per line, streamed page by page.
  router.get("/v1/runs/:id/audit", deps.authenticate, async (req, res) => {
    const run = await load(res, req.params.id);
    if (!run) return void res.status(404).json({ error: "Not found" });
    res.status(200);
    // attachment() sets a type from the .jsonl extension, so the NDJSON type goes after it.
    res.attachment(`run-${run.id}-audit.jsonl`);
    res.type("application/x-ndjson");
    for await (const e of repo.allEvents(run.id)) {
      if (!res.write(`${JSON.stringify({ runId: run.id, ...e })}\n`)) await new Promise((r) => res.once("drain", r));
    }
    res.end();
  });

  router.get("/v1/runs/:id/verify", deps.authenticate, async (req, res) => {
    const run = await load(res, req.params.id);
    if (!run) return void res.status(404).json({ error: "Not found" });
    const events = [];
    for await (const e of repo.allEvents(run.id)) events.push(e);
    res.json({ runId: run.id, ...verifyChain(run.id, events) });
  });

  return router;
}
