import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";

/** An event to send. Leave `id` out and the client assigns one, which makes resending after a timeout safe. */
export interface EventInput {
  type: string;
  id?: string;
  [field: string]: unknown;
}

export interface RunClientOptions {
  baseUrl: string;
  apiKey: string;
  timeoutMs?: number;
  /** Attempts after the first, for network errors, timeouts, 429 and 5xx. */
  retries?: number;
  backoffMs?: number;
  fetch?: typeof fetch;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const Created = z.object({ id: z.number() });
const Appended = z.object({
  appended: z.number(),
  duplicates: z.number(),
  lastSeq: z.number(),
  status: z.enum(["running", "waiting_approval", "completed", "failed", "cancelled"]),
});
const ApprovalStatus = z.object({ status: z.enum(["pending", "approved", "rejected", "cancelled"]), reason: z.string().optional() });
const ErrorBody = z.object({ error: z.string() });

/**
 * A dependency-free client for the run protocol, for agents written in TypeScript. Every request it makes is safe
 * to retry: creates carry an Idempotency-Key and events carry ids, so retries are bounded and never duplicate work.
 */
export class RunClient {
  private readonly fetch: typeof fetch;
  constructor(private readonly o: RunClientOptions) {
    this.fetch = o.fetch ?? fetch;
  }

  async createRun(input: { title: string; agent: string; plan?: { id: string; title: string }[] }, idempotencyKey = randomUUID()) {
    return Created.parse(await this.request("POST", "/v1/runs", input, { "idempotency-key": idempotencyKey }));
  }

  async emit(runId: number, ...events: EventInput[]) {
    const withIds = events.map((e) => ({ ...e, id: e.id ?? randomUUID() }));
    return Appended.parse(await this.request("POST", `/v1/runs/${runId}/events`, { events: withIds }));
  }

  async approval(runId: number, stepId: string) {
    return ApprovalStatus.parse(await this.request("GET", `/v1/runs/${runId}/approvals/${encodeURIComponent(stepId)}`));
  }

  /** Polls until a human decides. The run's gate refuses this step's events until then, so waiting is the only option. */
  async waitForDecision(runId: number, stepId: string, opts: { pollMs?: number; timeoutMs?: number } = {}) {
    const deadline = Date.now() + (opts.timeoutMs ?? 60 * 60_000);
    for (;;) {
      const a = await this.approval(runId, stepId);
      if (a.status !== "pending") return a;
      if (Date.now() > deadline) throw new Error(`No decision on step "${stepId}" before the timeout`);
      await sleep(opts.pollMs ?? 1_000);
    }
  }

  private async request(method: "GET" | "POST", path: string, body?: unknown, headers: Record<string, string> = {}): Promise<unknown> {
    const attempts = 1 + (this.o.retries ?? 3);
    for (let attempt = 1; ; attempt++) {
      let res: Response | undefined;
      try {
        res = await this.fetch(new URL(path, this.o.baseUrl), {
          method,
          headers: { authorization: `Bearer ${this.o.apiKey}`, "content-type": "application/json", ...headers },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(this.o.timeoutMs ?? 10_000),
        });
      } catch (err) {
        if (attempt >= attempts) throw err;
      }
      if (res?.ok) return res.json();
      if (res && res.status !== 429 && res.status < 500) {
        const parsed = ErrorBody.safeParse(await res.json().catch(() => null));
        throw new ApiError(res.status, parsed.success ? parsed.data.error : `HTTP ${res.status}`);
      }
      if (attempt >= attempts) throw new ApiError(res?.status ?? 0, `HTTP ${res?.status} after ${attempts} attempts`);
      await sleep((this.o.backoffMs ?? 250) * 2 ** (attempt - 1));
    }
  }
}
