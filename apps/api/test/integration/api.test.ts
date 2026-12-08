import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp, type AppDeps } from "../../src/app.js";
import { createMetrics } from "../../src/lib/metrics.js";
import { migrate } from "../../src/lib/migrate.js";
import { ApiKeyRepository } from "../../src/modules/auth/repository.js";
import { StreamHub } from "../../src/modules/stream/hub.js";
import { inject } from "../inject.js";

const adminUrl = process.env.DATABASE_URL;
const dbName = `ark_test_${process.pid}_${Date.now()}`;
const config: AppDeps["config"] = {
  LOG_LEVEL: "silent",
  RATE_LIMIT_PER_MINUTE: 10_000,
  EVENT_RATE_LIMIT_PER_MINUTE: 10_000,
  CREATE_RUN_RATE_LIMIT_PER_MINUTE: 10_000,
  DECISION_RATE_LIMIT_PER_MINUTE: 10_000,
  TRUST_PROXY: false,
  CORS_ORIGINS: [],
  MAX_EVENTS_PER_RUN: 60,
  SSE_HEARTBEAT_MS: 60_000,
  SSE_MAX_STREAM_MS: 60_000,
};

describe.skipIf(!adminUrl)("agent run kit: protocol, approvals, replay, audit and streams (Postgres)", () => {
  let admin: pg.Pool;
  let pool: pg.Pool;
  let dbUrl: string;
  let hub: StreamHub;
  let app: ReturnType<typeof buildApp>;
  let server: Server;
  let base: string;
  let key: string;
  let otherKey: string;

  const auth = (k = key) => ({ authorization: `Bearer ${k}`, "content-type": "application/json" });
  const post = (url: string, payload: object, k = key, headers: Record<string, string> = {}) =>
    inject(app, { method: "POST", url, payload, headers: { ...auth(k), ...headers } });
  const get = (url: string, k = key) => inject(app, { url, headers: auth(k) });
  const emit = (runId: number, ...events: object[]) => post(`/v1/runs/${runId}/events`, { events });
  const createRun = async (body: object = { title: "Refund ORD-1", agent: "refund-bot" }) => {
    const res = await post("/v1/runs", body);
    expect(res.statusCode).toBe(201);
    return Number(res.json().id);
  };

  /** Reads an SSE response until `done` holds for the text so far, or the stream ends. */
  async function readStream(res: Response, done: (text: string) => boolean, timeoutMs = 5_000) {
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    const timer = setTimeout(() => void reader.cancel(), timeoutMs);
    try {
      for (;;) {
        const { value, done: ended } = await reader.read();
        if (ended) return { text, ended: true };
        text += decoder.decode(value, { stream: true });
        if (done(text)) return { text, ended: false, reader };
      }
    } finally {
      clearTimeout(timer);
    }
  }
  const ids = (text: string) => [...text.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: adminUrl });
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(adminUrl!);
    url.pathname = `/${dbName}`;
    dbUrl = url.toString();
    pool = new pg.Pool({ connectionString: dbUrl });
    // DROP DATABASE ... WITH (FORCE) in afterAll kills any backend still open; don't let that crash the run.
    for (const p of [admin, pool]) p.on("error", () => {});
    expect(await migrate(pool)).toEqual(["001_init.sql"]);
    const keys = new ApiKeyRepository(pool);
    key = await keys.create("test");
    otherKey = await keys.create("other");
    hub = new StreamHub({ connect: () => new pg.Client({ connectionString: dbUrl }), log: pino({ level: "silent" }), maxClients: 20 });
    await hub.start();
    app = buildApp({ config, pool, hub });
    server = app.listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await hub?.close();
    await new Promise((r) => server?.close(r));
    await pool?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.end();
  });

  it("rejects missing or invalid keys and hides other keys' runs", async () => {
    const id = await createRun();
    expect((await inject(app, `/v1/runs/${id}`)).statusCode).toBe(401);
    expect((await get(`/v1/runs/${id}`, "ark_nope")).statusCode).toBe(401);
    expect((await get(`/v1/runs/${id}`, otherKey)).statusCode).toBe(404);
    expect((await post(`/v1/runs/${id}/events`, { events: [{ type: "step.started", stepId: "a" }] }, otherKey)).statusCode).toBe(404);
    expect((await post(`/v1/runs/${id}/approvals/a`, { decision: "approved" }, otherKey)).statusCode).toBe(404);
    expect((await get(`/v1/runs/${id}/audit`, otherKey)).statusCode).toBe(404);
    const stream = await fetch(`${base}/v1/runs/${id}/stream`, { headers: auth(otherKey) });
    expect(stream.status).toBe(404);
    expect((await get("/v1/runs", otherKey)).json().runs).toEqual([]);
  });

  it("validates bodies, queries and sizes", async () => {
    expect((await post("/v1/runs", { title: "", agent: "x" })).statusCode).toBe(400);
    const id = await createRun();
    expect((await emit(id, { type: "nope" })).statusCode).toBe(400);
    expect((await emit(id, { type: "tool.call", stepId: "a", callId: "c", tool: "t", input: "x".repeat(40_000) })).statusCode).toBe(400);
    // Only the approval endpoint may decide: an agent sending the decision itself is not a valid event.
    expect((await emit(id, { type: "approval.decided", stepId: "a", decision: "approved" })).statusCode).toBe(400);
    expect((await emit(id, { type: "run.cancelled" })).statusCode).toBe(400);
    expect((await get("/v1/runs?limit=1000")).statusCode).toBe(400);
    expect((await get("/v1/runs?status=bogus")).statusCode).toBe(400);
    expect(
      (await post(`/v1/runs/${id}/events`, { events: [{ type: "message", role: "assistant", text: "x".repeat(2_000_000) }] })).statusCode,
    ).toBe(413);
    expect((await get("/v1/runs/abc")).statusCode).toBe(404);
  });

  it("creates a run with a plan, idempotently", async () => {
    const body = {
      title: "Deploy v2",
      agent: "release-bot",
      plan: [
        { id: "build", title: "Build" },
        { id: "ship", title: "Ship" },
      ],
    };
    const first = await post("/v1/runs", body, key, { "idempotency-key": "create-run-0001" });
    const again = await post("/v1/runs", body, key, { "idempotency-key": "create-run-0001" });
    expect(first.statusCode).toBe(201);
    expect(again.headers["idempotent-replayed"]).toBe("true");
    expect(again.json().id).toBe(first.json().id);
    expect(first.json()).toMatchObject({ status: "running", lastSeq: 1, steps: 2 });
    expect((await post("/v1/runs", { ...body, title: "other" }, key, { "idempotency-key": "create-run-0001" })).statusCode).toBe(422);
  });

  it("runs the main flow: tool calls, retry, approval gate, human decision, completion", async () => {
    const id = await createRun({
      title: "Refund ORD-1042",
      agent: "refund-bot",
      plan: [
        { id: "lookup", title: "Lookup" },
        { id: "refund", title: "Refund" },
      ],
    });
    let res = await emit(
      id,
      { id: "e1", type: "step.started", stepId: "lookup" },
      { id: "e2", type: "tool.call", stepId: "lookup", callId: "c1", tool: "lookup_order", input: { orderId: "ORD-1042" } },
      { id: "e3", type: "tool.result", stepId: "lookup", callId: "c1", error: "timeout" },
      { id: "e4", type: "step.retrying", stepId: "lookup", reason: "timeout" },
    );
    expect(res.json()).toEqual({ appended: 4, duplicates: 0, lastSeq: 5, status: "running" });
    // A resend after a timeout: e3 and e4 are skipped, only the new event is stored.
    res = await emit(
      id,
      { id: "e3", type: "tool.result", stepId: "lookup", callId: "c1", error: "timeout" },
      { id: "e4", type: "step.retrying", stepId: "lookup", reason: "timeout" },
      { id: "e5", type: "step.completed", stepId: "lookup" },
      { id: "e5", type: "step.completed", stepId: "lookup" },
    );
    expect(res.json()).toMatchObject({ appended: 1, duplicates: 3, lastSeq: 6 });

    res = await emit(id, { type: "approval.requested", stepId: "refund", title: "Refund ₹4999", risk: "high" });
    expect(res.json()).toMatchObject({ status: "waiting_approval", lastSeq: 7 });
    expect((await get("/v1/runs?status=waiting_approval")).json().runs.map((r: { id: number }) => r.id)).toContain(id);

    // The gate: acting on the step, or finishing the run, is refused and stores nothing.
    res = await emit(id, { type: "message", role: "assistant", text: "ok" }, { type: "step.started", stepId: "refund" });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatch(/waiting for approval/);
    expect((await emit(id, { type: "run.completed" })).statusCode).toBe(409);
    expect((await get(`/v1/runs/${id}`)).json()).toMatchObject({ lastSeq: 7, pendingApprovals: 1 });
    expect((await get(`/v1/runs/${id}/approvals/refund`)).json()).toMatchObject({ status: "pending", risk: "high" });

    res = await post(`/v1/runs/${id}/approvals/refund`, { decision: "approved", by: "asha@ops", reason: "damaged item" });
    expect(res.json()).toMatchObject({ appended: 1, lastSeq: 8, status: "running" });
    expect((await post(`/v1/runs/${id}/approvals/refund`, { decision: "rejected" })).statusCode).toBe(409);
    expect((await get(`/v1/runs/${id}/approvals/refund`)).json()).toMatchObject({ status: "approved", decidedBy: "asha@ops" });

    await emit(
      id,
      { type: "step.started", stepId: "refund" },
      { type: "tool.call", stepId: "refund", callId: "r1", tool: "issue_refund", input: { amount: 4999 } },
      { type: "tool.result", stepId: "refund", callId: "r1", output: { refundId: "rf_1" } },
      { type: "step.completed", stepId: "refund" },
      { type: "run.completed", output: { refunded: true } },
    );
    const run = (await get(`/v1/runs/${id}`)).json();
    expect(run).toMatchObject({ status: "completed", lastSeq: 13, pendingApprovals: 0, waitingSince: null });
    expect(run.state.steps.map((s: { id: string; status: string; attempts: number }) => [s.id, s.status, s.attempts])).toEqual([
      ["lookup", "completed", 2],
      ["refund", "completed", 1],
    ]);
    expect((await emit(id, { type: "message", role: "assistant", text: "late" })).statusCode).toBe(409);

    // Replay: the state just after the approval request, rebuilt from the log.
    const past = (await get(`/v1/runs/${id}/state?at=7`)).json();
    expect(past).toMatchObject({ at: 7, lastSeq: 13, state: { status: "waiting_approval", pendingApprovals: 1 } });
    expect((await get(`/v1/runs/${id}/state?at=999`)).json().at).toBe(13);
    const page = (await get(`/v1/runs/${id}/events?after=5&limit=3`)).json();
    expect(page.events.map((e: { seq: number }) => e.seq)).toEqual([6, 7, 8]);
    expect(page.events[2]).toMatchObject({ type: "approval.decided", actor: "human", data: { by: "asha@ops", decision: "approved" } });
  });

  it("rejects a step for good and lets a human cancel a run", async () => {
    const id = await createRun();
    await emit(id, { type: "approval.requested", stepId: "drop", title: "Drop table" });
    await post(`/v1/runs/${id}/approvals/drop`, { decision: "rejected", by: "ops" });
    expect((await emit(id, { type: "step.started", stepId: "drop" })).json().error).toMatch(/rejected/);
    await emit(id, { type: "approval.requested", stepId: "other", title: "Other" });
    const res = await post(`/v1/runs/${id}/cancel`, { by: "ops", reason: "wrong customer" });
    expect(res.json()).toMatchObject({ status: "cancelled" });
    expect((await post(`/v1/runs/${id}/cancel`, {})).statusCode).toBe(409);
    expect((await get(`/v1/runs/${id}/approvals/other`)).json().status).toBe("cancelled");
  });

  it("exports a verifiable audit log and detects tampering", async () => {
    const id = await createRun({ title: "Audit me", agent: "bot", plan: [{ id: "a", title: "A" }] });
    await emit(id, { type: "step.started", stepId: "a" }, { type: "step.completed", stepId: "a", output: { z: 1, a: [2, 3] } });
    await post(`/v1/runs/${id}/approvals/missing`, { decision: "approved" }).then((r) => expect(r.statusCode).toBe(409));
    const audit = await get(`/v1/runs/${id}/audit`);
    expect(audit.headers["content-type"]).toMatch(/application\/x-ndjson/);
    expect(audit.headers["content-disposition"]).toContain(`run-${id}-audit.jsonl`);
    const lines = audit.body
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(lines.map((l) => l.seq)).toEqual([1, 2, 3]);
    expect(lines[1].prevHash).toBe(lines[0].hash);
    expect((await get(`/v1/runs/${id}/verify`)).json()).toMatchObject({ valid: true, events: 3, headHash: lines[2].hash });

    await pool.query(`UPDATE run_events SET data = '{"stepId":"a","output":{"z":2}}' WHERE run_id = $1 AND seq = 3`, [id]);
    expect((await get(`/v1/runs/${id}/verify`)).json()).toMatchObject({ valid: false, brokenAtSeq: 3 });
  });

  it("serialises concurrent appends into a gapless chain and caps the log", async () => {
    const id = await createRun();
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => emit(id, { id: `m${i}`, type: "message", role: "assistant", text: `msg ${i}` })),
    );
    expect(results.every((r) => r.statusCode === 200)).toBe(true);
    expect((await get(`/v1/runs/${id}`)).json().lastSeq).toBe(20);
    expect((await get(`/v1/runs/${id}/verify`)).json()).toMatchObject({ valid: true, events: 20 });
    const many = Array.from({ length: 41 }, (_, i) => ({ type: "message", role: "assistant", text: `${i}` }));
    const res = await emit(id, ...many);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatch(/at most 60 events/);
  });

  it("streams live events over SSE, resumes from Last-Event-ID and ends with the run", async () => {
    const id = await createRun({ title: "Live", agent: "bot", plan: [{ id: "a", title: "A" }] });
    const res = await fetch(`${base}/v1/runs/${id}/stream`, { headers: auth() });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/text\/event-stream/);
    const first = await readStream(res, (t) => ids(t).includes(1));
    expect(first.text).toContain("event: plan.updated");

    await emit(id, { type: "step.started", stepId: "a" });
    const reader = first.reader!;
    const decoder = new TextDecoder();
    let text = "";
    while (!ids(text).includes(2)) text += decoder.decode((await reader.read()).value);
    expect(text).toContain("event: step.started");

    await emit(id, { type: "step.completed", stepId: "a" }, { type: "run.completed" });
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += decoder.decode(chunk.value);
    }
    expect(ids(text)).toEqual([2, 3, 4]);
    expect(text).toContain("event: run.completed");

    // Resume after seq 2: only the rest, and the stream closes because the run is finished.
    const resumed = await fetch(`${base}/v1/runs/${id}/stream`, { headers: { ...auth(), "last-event-id": "2" } });
    const tail = await readStream(resumed, () => false);
    expect(tail.ended).toBe(true);
    expect(ids(tail.text)).toEqual([3, 4]);
    expect((await fetch(`${base}/v1/runs/${id}/stream`, { headers: { ...auth(), "last-event-id": "x" } })).status).toBe(400);
  });

  it("answers 503 when the stream limit is reached", async () => {
    const id = await createRun();
    const full = new StreamHub({
      connect: () => new pg.Client({ connectionString: dbUrl }),
      log: pino({ level: "silent" }),
      maxClients: 0,
    });
    const res = await inject(buildApp({ config, pool, hub: full }), { url: `/v1/runs/${id}/stream`, headers: auth() });
    expect(res.statusCode).toBe(503);
    expect(res.headers["retry-after"]).toBe("5");
  });

  it("reports readiness and metrics, and hides 5xx details", async () => {
    expect((await inject(app, "/readyz")).statusCode).toBe(200);
    const metrics = (await inject(app, "/metrics")).body;
    expect(metrics).toMatch(/run_events_total\{type="approval.decided"\} \d+/);
    expect(metrics).toMatch(/approval_decisions_total\{decision="approved"\} \d+/);
    expect(metrics).toContain("approvals_pending");
    expect(metrics).toMatch(/http_request_duration_seconds_bucket\{[^}]*route="\/v1\/runs\/:id\/events"/);

    const down = new pg.Pool({ connectionString: "postgres://nobody:x@127.0.0.1:1/none", connectionTimeoutMillis: 200 });
    down.on("error", () => {});
    const broken = buildApp({ config, pool: down, hub });
    expect((await inject(broken, "/readyz")).statusCode).toBe(503);
    const res = await inject(broken, { url: "/v1/runs", headers: auth() });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: "Internal Server Error" });
    await down.end();
    const draining = buildApp({ config, pool, hub, metrics: createMetrics(), isShuttingDown: () => true });
    expect((await inject(draining, "/readyz")).statusCode).toBe(503);
  });
});
