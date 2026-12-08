import { describe, expect, it } from "vitest";
import { canonical, eventHash, GENESIS, verifyChain, type ChainedEvent } from "../../src/modules/runs/chain.js";
import { applyEvent, initialState, ProtocolError, replay, type StoredEvent } from "../../src/modules/runs/domain.js";
import { sseFrame } from "../../src/modules/stream/hub.js";
import { eventsFromClaude, toolResult } from "../../src/sdk/anthropic.js";
import { ApiError, RunClient } from "../../src/sdk/client.js";

const at = "2026-12-08T08:00:00.000Z";
let seq = 0;
const ev = (type: string, data: Record<string, unknown> = {}, actor: "agent" | "human" = "agent"): StoredEvent => ({
  seq: ++seq,
  type,
  actor,
  data,
  createdAt: at,
});

describe("run protocol reducer", () => {
  it("tracks plan, steps, tool calls, retries and completion", () => {
    seq = 0;
    const s = initialState();
    applyEvent(
      s,
      ev("plan.updated", {
        steps: [
          { id: "a", title: "A" },
          { id: "b", title: "B" },
        ],
      }),
    );
    applyEvent(s, ev("step.started", { stepId: "a" }));
    applyEvent(s, ev("tool.call", { stepId: "a", callId: "c1", tool: "search", input: { q: "x" } }));
    applyEvent(s, ev("tool.result", { stepId: "a", callId: "c1", error: "timeout" }));
    applyEvent(s, ev("step.retrying", { stepId: "a", reason: "timeout" }));
    applyEvent(s, ev("tool.call", { stepId: "a", callId: "c2", tool: "search", input: {} }));
    applyEvent(s, ev("tool.result", { stepId: "a", callId: "c2", output: [1] }));
    applyEvent(s, ev("step.completed", { stepId: "a" }));
    applyEvent(s, ev("message", { role: "assistant", text: "done" }));
    applyEvent(s, ev("run.completed", { output: { ok: true } }));
    const a = s.steps[0]!;
    expect(s.steps.map((x) => [x.id, x.status])).toEqual([
      ["a", "completed"],
      ["b", "pending"],
    ]);
    expect(a.attempts).toBe(2);
    expect(a.toolCalls.map((c) => c.status)).toEqual(["error", "ok"]);
    expect(s).toMatchObject({ status: "completed", lastSeq: 10, output: { ok: true }, messages: [{ text: "done" }] });
    expect(() => applyEvent(s, ev("message", { role: "assistant", text: "late" }))).toThrow(/completed; it accepts no more events/);
  });

  it("gates a step until a human approves it", () => {
    seq = 0;
    const s = initialState();
    applyEvent(s, ev("approval.requested", { stepId: "pay", title: "Pay ₹10", risk: "high" }));
    expect(s).toMatchObject({ status: "waiting_approval", pendingApprovals: 1 });
    expect(() => applyEvent(s, ev("step.started", { stepId: "pay" }))).toThrow(/waiting for approval/);
    expect(() => applyEvent(s, ev("tool.call", { stepId: "pay", callId: "x", tool: "pay" }))).toThrow(ProtocolError);
    expect(() => applyEvent(s, ev("run.completed"))).toThrow(/pending approvals/);
    expect(() => applyEvent(s, ev("approval.decided", { stepId: "pay", decision: "approved" }))).toThrow(/Only a human/);
    applyEvent(s, ev("approval.decided", { stepId: "pay", decision: "approved", by: "asha", reason: "ok" }, "human"));
    expect(s.steps[0]!.approval).toMatchObject({ status: "approved", decidedBy: "asha", requestedSeq: 1, decidedSeq: 6 });
    applyEvent(s, ev("step.started", { stepId: "pay" }));
    expect(s).toMatchObject({ status: "running", pendingApprovals: 0 });
    expect(() => applyEvent(s, ev("approval.decided", { stepId: "pay", decision: "approved" }, "human"))).toThrow(/no pending approval/);
  });

  it("blocks a rejected step for good, and cancel clears pending approvals", () => {
    seq = 0;
    const s = initialState();
    applyEvent(s, ev("approval.requested", { stepId: "delete", title: "Drop table" }));
    applyEvent(s, ev("approval.decided", { stepId: "delete", decision: "rejected", by: "ops" }, "human"));
    expect(() => applyEvent(s, ev("step.started", { stepId: "delete" }))).toThrow(/rejected/);
    expect(() => applyEvent(s, ev("approval.requested", { stepId: "delete", title: "again" }))).toThrow(/rejected/);
    applyEvent(s, ev("approval.requested", { stepId: "other", title: "Other" }));
    expect(() => applyEvent(s, ev("run.cancelled", {}))).toThrow(/Only a human/);
    applyEvent(s, ev("run.cancelled", { reason: "wrong ticket" }, "human"));
    expect(s).toMatchObject({ status: "cancelled", pendingApprovals: 0, error: "wrong ticket" });
    expect(s.steps[1]!.approval!.status).toBe("cancelled");
  });

  it("rejects malformed sequences", () => {
    seq = 0;
    const s = initialState();
    applyEvent(s, ev("tool.call", { stepId: "a", callId: "c", tool: "t" }));
    expect(() => applyEvent(s, ev("tool.call", { stepId: "a", callId: "c", tool: "t" }))).toThrow(/already exists/);
    expect(() => applyEvent(s, ev("tool.result", { stepId: "a", callId: "nope" }))).toThrow(/Unknown tool call/);
    expect(() => applyEvent(s, ev("bogus"))).toThrow(/Unknown event type/);
  });

  it("replays to any point in the log", () => {
    seq = 0;
    const log = [
      ev("step.started", { stepId: "a" }),
      ev("approval.requested", { stepId: "b", title: "B" }),
      ev("approval.decided", { stepId: "b", decision: "approved", by: "x" }, "human"),
    ];
    expect(replay(log, 0).steps).toEqual([]);
    expect(replay(log, 2)).toMatchObject({ status: "waiting_approval", lastSeq: 2 });
    expect(replay(log)).toMatchObject({ status: "running", lastSeq: 3 });
  });
});

describe("audit hash chain", () => {
  const chain = (runId: number, events: Omit<ChainedEvent, "prevHash" | "hash">[]) => {
    let prev = GENESIS;
    return events.map((e) => {
      const hash = eventHash(runId, prev, e);
      const out = { ...e, prevHash: prev, hash };
      prev = hash;
      return out;
    });
  };
  const events = chain(7, [
    { seq: 1, type: "step.started", actor: "agent", data: { stepId: "a" }, createdAt: at },
    { seq: 2, type: "step.completed", actor: "agent", data: { stepId: "a", output: { b: 1, a: 2 } }, createdAt: at },
  ]);

  it("hashes key order-independently and verifies an intact chain", () => {
    expect(canonical({ b: 1, a: [{ d: 1, c: 2 }] })).toBe('{"a":[{"c":2,"d":1}],"b":1}');
    expect(verifyChain(7, events)).toMatchObject({ valid: true, events: 2, headHash: events[1]!.hash });
  });

  it("detects edited, deleted and moved events", () => {
    const edited = events.map((e, i) => (i === 0 ? { ...e, data: { stepId: "z" } } : e));
    expect(verifyChain(7, edited)).toMatchObject({ valid: false, brokenAtSeq: 1 });
    expect(verifyChain(7, [events[1]!])).toMatchObject({ valid: false, brokenAtSeq: 2, reason: "expected seq 1" });
    expect(verifyChain(8, events)).toMatchObject({ valid: false, brokenAtSeq: 1 });
  });
});

describe("sseFrame", () => {
  it("writes id and event lines so EventSource can resume", () => {
    expect(sseFrame({ seq: 3, type: "message" })).toBe('id: 3\nevent: message\ndata: {"seq":3,"type":"message"}\n\n');
  });
});

describe("Claude adapter", () => {
  it("maps text and tool_use blocks, ignoring others", () => {
    const events = eventsFromClaude("s", [
      { type: "text", text: "Checking" },
      { type: "tool_use", id: "toolu_1", name: "lookup", input: { id: 1 } },
      { type: "thinking" },
      { type: "text", text: "  " },
    ]);
    expect(events).toEqual([
      { type: "message", stepId: "s", role: "assistant", text: "Checking" },
      { type: "tool.call", stepId: "s", callId: "toolu_1", tool: "lookup", input: { id: 1 } },
    ]);
    expect(toolResult("s", "toolu_1", { error: "boom" })).toEqual({ type: "tool.result", stepId: "s", callId: "toolu_1", error: "boom" });
  });
});

describe("RunClient", () => {
  const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

  it("retries 5xx and network errors with the same event ids, then succeeds", async () => {
    const bodies: string[] = [];
    const replies = [() => Promise.reject(new TypeError("fetch failed")), () => Promise.resolve(new Response("", { status: 503 }))];
    const fetchImpl: typeof fetch = (_url, init) => {
      bodies.push(typeof init?.body === "string" ? init.body : "");
      return replies.shift()?.() ?? Promise.resolve(ok({ appended: 1, duplicates: 0, lastSeq: 1, status: "running" }));
    };
    const c = new RunClient({ baseUrl: "http://api", apiKey: "k", backoffMs: 1, fetch: fetchImpl });
    await expect(c.emit(1, { type: "step.started", stepId: "a" })).resolves.toMatchObject({ lastSeq: 1 });
    expect(bodies).toHaveLength(3);
    expect(new Set(bodies).size).toBe(1);
  });

  it("does not retry a 4xx and gives up after the retry budget", async () => {
    let calls = 0;
    const conflict: typeof fetch = () => (calls++, Promise.resolve(new Response('{"error":"Step \\"a\\" is waiting"}', { status: 409 })));
    await expect(new RunClient({ baseUrl: "http://api", apiKey: "k", fetch: conflict }).emit(1, { type: "x" })).rejects.toThrow(ApiError);
    expect(calls).toBe(1);
    calls = 0;
    const down: typeof fetch = () => (calls++, Promise.resolve(new Response("", { status: 500 })));
    await expect(
      new RunClient({ baseUrl: "http://api", apiKey: "k", retries: 2, backoffMs: 1, fetch: down }).approval(1, "a"),
    ).rejects.toThrow(/after 3 attempts/);
    expect(calls).toBe(3);
  });
});
