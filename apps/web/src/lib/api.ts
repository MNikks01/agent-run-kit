import { z } from "zod";

const Env = z.object({
  API_URL: z.string().url().default("http://localhost:3000"),
  /** The team's API key. Read only on the server: pages, route handlers and server actions call the API, the browser never does. */
  WEB_API_KEY: z.string().min(1).optional(),
});
const env = () => Env.parse({ API_URL: process.env.API_URL || undefined, WEB_API_KEY: process.env.WEB_API_KEY || undefined });

export const Id = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER);

export const RunStatus = z.enum(["running", "waiting_approval", "completed", "failed", "cancelled"]);
export type RunStatus = z.infer<typeof RunStatus>;

const Message = z.object({ seq: z.number(), role: z.enum(["assistant", "user"]), text: z.string() });
const Approval = z.object({
  status: z.enum(["pending", "approved", "rejected", "cancelled"]),
  title: z.string(),
  detail: z.string(),
  risk: z.enum(["low", "medium", "high"]),
  requestedSeq: z.number(),
  requestedAt: z.string(),
  decidedSeq: z.number().optional(),
  decidedAt: z.string().optional(),
  decidedBy: z.string().optional(),
  reason: z.string().optional(),
});
const Step = z.object({
  id: z.string(),
  title: z.string(),
  status: z.enum(["pending", "running", "awaiting_approval", "approved", "rejected", "completed", "failed"]),
  attempts: z.number(),
  retries: z.array(z.object({ seq: z.number(), reason: z.string() })),
  toolCalls: z.array(
    z.object({
      callId: z.string(),
      tool: z.string(),
      input: z.unknown(),
      status: z.enum(["running", "ok", "error"]),
      output: z.unknown().optional(),
      error: z.string().optional(),
      seq: z.number(),
    }),
  ),
  messages: z.array(Message),
  approval: Approval.optional(),
  output: z.unknown().optional(),
  error: z.string().optional(),
});
export type Step = z.infer<typeof Step>;

export const RunState = z.object({
  status: RunStatus,
  steps: z.array(Step),
  messages: z.array(Message),
  pendingApprovals: z.number(),
  lastSeq: z.number(),
  output: z.unknown().optional(),
  error: z.string().optional(),
});
export type RunState = z.infer<typeof RunState>;

const RunBase = z.object({
  id: z.number(),
  title: z.string(),
  agent: z.string(),
  status: RunStatus,
  lastSeq: z.number(),
  steps: z.number(),
  pendingApprovals: z.number(),
  waitingSince: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type RunRow = z.infer<typeof RunBase>;
export const RunListSchema = z.object({ runs: z.array(RunBase) });
export const RunSchema = RunBase.extend({ state: RunState });
export type Run = z.infer<typeof RunSchema>;
export const StateAtSchema = z.object({ at: z.number(), lastSeq: z.number(), state: RunState });

export const EventsSchema = z.object({
  events: z.array(
    z.object({
      seq: z.number(),
      type: z.string(),
      actor: z.enum(["agent", "human"]),
      data: z.record(z.string(), z.unknown()),
      createdAt: z.string(),
      hash: z.string(),
    }),
  ),
});
export type RunEvent = z.infer<typeof EventsSchema>["events"][number];

export const VerifySchema = z.union([
  z.object({ valid: z.literal(true), events: z.number(), headHash: z.string() }),
  z.object({ valid: z.literal(false), events: z.number(), brokenAtSeq: z.number(), reason: z.string() }),
]);

const ErrorBody = z.object({
  error: z.string(),
  issues: z.object({ formErrors: z.array(z.string()), fieldErrors: z.record(z.string(), z.array(z.string())) }).optional(),
});

export class NotConfigured extends Error {}
export const configured = () => Boolean(env().WEB_API_KEY);

/** A server-side call with the team's key. Streams pass their own signal; everything else times out after 5 s. */
export async function call(
  path: string,
  init: RequestInit = {},
  fetchImpl: typeof fetch = fetch,
  signal: AbortSignal = AbortSignal.timeout(5_000),
): Promise<Response> {
  const { API_URL, WEB_API_KEY } = env();
  if (!WEB_API_KEY) throw new NotConfigured("WEB_API_KEY is not set");
  return fetchImpl(new URL(path, API_URL), {
    ...init,
    cache: "no-store",
    signal,
    headers: { authorization: `Bearer ${WEB_API_KEY}`, "content-type": "application/json", ...init.headers },
  });
}

/** Server-side GET validated against the contract above, so API drift fails here, not as a broken page. Null on 404. */
export async function apiGet<T>(path: string, schema: z.ZodType<T>, fetchImpl: typeof fetch = fetch): Promise<T | null> {
  const res = await call(path, {}, fetchImpl);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`API ${res.status} for ${path}`);
  return schema.parse(await res.json());
}

/** Server-side POST for server actions. A 4xx comes back as its message so the form can show it; 5xx throws. */
export async function apiPost(
  path: string,
  body: unknown,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; data: unknown } | { ok: false; error: string }> {
  const res = await call(path, { method: "POST", body: JSON.stringify(body) }, fetchImpl);
  if (res.ok) return { ok: true, data: await res.json().catch(() => null) };
  if (res.status >= 500) throw new Error(`API ${res.status} for ${path}`);
  const parsed = ErrorBody.safeParse(await res.json().catch(() => null));
  if (!parsed.success) return { ok: false, error: `Request failed (${res.status})` };
  const { error, issues } = parsed.data;
  const details = [...(issues?.formErrors ?? []), ...Object.entries(issues?.fieldErrors ?? {}).map(([f, ms]) => `${f}: ${ms.join(", ")}`)];
  return { ok: false, error: details.length ? details.join("; ") : error };
}
