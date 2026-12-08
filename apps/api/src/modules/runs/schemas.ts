import { z } from "zod";

/** Any JSON value, capped in size so one event cannot bloat the log or the stream. */
const json = (maxBytes: number) =>
  z
    .unknown()
    .refine((v) => v === undefined || (JSON.stringify(v)?.length ?? 0) <= maxBytes, `must be at most ${maxBytes} bytes of JSON`)
    .optional();

const Id = z.string().trim().min(1).max(100);
const Text = (max: number) => z.string().trim().min(1).max(max);
const PlanStep = z.object({ id: Id, title: Text(200) });

/** Events an agent may send. `id` is the agent's own event id: a resend with the same id is ignored, not duplicated. */
const base = { id: z.string().min(1).max(100).optional() };
export const AgentEvent = z.discriminatedUnion("type", [
  z.object({ ...base, type: z.literal("plan.updated"), steps: z.array(PlanStep).min(1).max(200) }),
  z.object({ ...base, type: z.literal("step.started"), stepId: Id, title: Text(200).optional() }),
  z.object({ ...base, type: z.literal("tool.call"), stepId: Id, callId: Id, tool: Text(100), input: json(32_768) }),
  z.object({
    ...base,
    type: z.literal("tool.result"),
    stepId: Id,
    callId: Id,
    output: json(32_768),
    error: Text(2_000).optional(),
  }),
  z.object({ ...base, type: z.literal("message"), stepId: Id.optional(), role: z.enum(["assistant", "user"]), text: Text(8_000) }),
  z.object({ ...base, type: z.literal("step.retrying"), stepId: Id, reason: Text(2_000) }),
  z.object({ ...base, type: z.literal("step.completed"), stepId: Id, output: json(32_768) }),
  z.object({ ...base, type: z.literal("step.failed"), stepId: Id, error: Text(2_000) }),
  z.object({
    ...base,
    type: z.literal("approval.requested"),
    stepId: Id,
    title: Text(200),
    detail: z.string().max(4_000).default(""),
    risk: z.enum(["low", "medium", "high"]).default("medium"),
  }),
  z.object({ ...base, type: z.literal("run.completed"), output: json(32_768) }),
  z.object({ ...base, type: z.literal("run.failed"), error: Text(2_000) }),
]);
export type AgentEvent = z.infer<typeof AgentEvent>;

export const AppendBody = z.object({ events: z.array(AgentEvent).min(1).max(100) });

export const NewRun = z.object({
  title: Text(200),
  agent: Text(100),
  plan: z.array(PlanStep).max(200).optional(),
});
export type NewRun = z.infer<typeof NewRun>;

/** Who decided: a free-text name the reviewer's UI passes (an SSO user, "web"); audit shows it verbatim. */
const By = Text(100).default("api");
export const Decision = z.object({ decision: z.enum(["approved", "rejected"]), by: By, reason: z.string().trim().max(2_000).default("") });
export const Cancel = z.object({ by: By, reason: z.string().trim().max(2_000).default("") });

export const RunStatus = z.enum(["running", "waiting_approval", "completed", "failed", "cancelled"]);
export const RunListQuery = z.object({ status: RunStatus.optional() });
export const StepParams = z.object({ stepId: Id });
export const EventsQuery = z.object({
  after: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
export const StateQuery = z.object({ at: z.coerce.number().int().min(0).optional() });
