import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { apiGet, apiPost, NotConfigured, RunSchema } from "@/lib/api";
import { json, label, tone, waited, when } from "@/lib/format";

const run = {
  id: 7,
  title: "Refund",
  agent: "bot",
  status: "waiting_approval",
  lastSeq: 3,
  steps: 1,
  pendingApprovals: 1,
  waitingSince: "2026-12-08T08:00:00.000Z",
  createdAt: "2026-12-08T07:59:00.000Z",
  updatedAt: "2026-12-08T08:00:00.000Z",
  state: {
    status: "waiting_approval",
    pendingApprovals: 1,
    lastSeq: 3,
    messages: [],
    steps: [
      {
        id: "refund",
        title: "Refund",
        status: "awaiting_approval",
        attempts: 0,
        retries: [],
        toolCalls: [],
        messages: [],
        approval: { status: "pending", title: "Pay", detail: "", risk: "high", requestedSeq: 3, requestedAt: "2026-12-08T08:00:00.000Z" },
      },
    ],
  },
};

describe("API client", () => {
  beforeEach(() => {
    process.env.WEB_API_KEY = "ark_test";
    process.env.API_URL = "http://api.test";
  });
  afterEach(() => {
    delete process.env.WEB_API_KEY;
    delete process.env.API_URL;
  });

  it("sends the key server-side and validates the response", async () => {
    let seen: Headers | undefined;
    const fetchImpl: typeof fetch = (url, init) => {
      seen = new Headers(init?.headers);
      expect(url instanceof URL ? url.href : url).toBe("http://api.test/v1/runs/7");
      return Promise.resolve(Response.json(run));
    };
    expect((await apiGet("/v1/runs/7", RunSchema, fetchImpl))?.state.steps[0]?.approval?.risk).toBe("high");
    expect(seen?.get("authorization")).toBe("Bearer ark_test");
  });

  it("returns null on 404, and fails on API drift or 5xx", async () => {
    expect(await apiGet("/x", RunSchema, () => Promise.resolve(new Response(null, { status: 404 })))).toBeNull();
    await expect(apiGet("/x", RunSchema, () => Promise.resolve(Response.json({ ...run, status: "weird" })))).rejects.toThrow();
    await expect(apiGet("/x", RunSchema, () => Promise.resolve(new Response(null, { status: 502 })))).rejects.toThrow(/API 502/);
  });

  it("turns a 409 into a message for the form and throws on 5xx", async () => {
    const conflict = () => Promise.resolve(Response.json({ error: 'Step "refund" has no pending approval' }, { status: 409 }));
    expect(await apiPost("/x", {}, conflict)).toEqual({ ok: false, error: 'Step "refund" has no pending approval' });
    const invalid = () =>
      Promise.resolve(
        Response.json({ error: "Invalid request", issues: { formErrors: [], fieldErrors: { reason: ["Too big"] } } }, { status: 400 }),
      );
    expect(await apiPost("/x", {}, invalid)).toEqual({ ok: false, error: "reason: Too big" });
    await expect(apiPost("/x", {}, () => Promise.resolve(new Response(null, { status: 500 })))).rejects.toThrow(/API 500/);
  });

  it("refuses to call without a key", async () => {
    delete process.env.WEB_API_KEY;
    await expect(apiGet("/x", RunSchema, () => Promise.resolve(Response.json(run)))).rejects.toThrow(NotConfigured);
  });
});

describe("format", () => {
  it("formats times, waits, JSON and statuses", () => {
    expect(when("2026-12-08T08:01:22.123Z")).toBe("2026-12-08 08:01:22");
    const now = Date.parse("2026-12-08T11:05:00Z");
    expect(waited("2026-12-08T11:04:15Z", now)).toBe("45s");
    expect(waited("2026-12-08T10:53:00Z", now)).toBe("12m");
    expect(waited("2026-12-08T08:00:00Z", now)).toBe("3h 5m");
    expect(json(null)).toBe("");
    expect(json({ a: 1 })).toBe('{\n  "a": 1\n}');
    expect(json("x".repeat(10), 4)).toBe("xxxx… (6 more chars)");
    expect([tone("awaiting_approval"), tone("rejected"), tone("mystery")]).toEqual(["warn", "bad", "neutral"]);
    expect(label("waiting_approval")).toBe("waiting approval");
  });
});
