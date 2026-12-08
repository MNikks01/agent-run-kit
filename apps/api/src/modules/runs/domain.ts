/**
 * The run protocol as a pure reducer: every event the API accepts goes through `applyEvent`, which either
 * advances the state or throws a ProtocolError. The same reducer rebuilds any past state for replay.
 */

export type StepStatus = "pending" | "running" | "awaiting_approval" | "approved" | "rejected" | "completed" | "failed";
export type RunStatus = "running" | "waiting_approval" | "completed" | "failed" | "cancelled";
export type Actor = "agent" | "human";

export interface ToolCall {
  callId: string;
  tool: string;
  input: unknown;
  status: "running" | "ok" | "error";
  output?: unknown;
  error?: string;
  seq: number;
}

export interface Approval {
  status: "pending" | "approved" | "rejected" | "cancelled";
  title: string;
  detail: string;
  risk: "low" | "medium" | "high";
  requestedSeq: number;
  requestedAt: string;
  decidedSeq?: number;
  decidedAt?: string;
  decidedBy?: string;
  reason?: string;
}

export interface Step {
  id: string;
  title: string;
  status: StepStatus;
  attempts: number;
  retries: { seq: number; reason: string }[];
  toolCalls: ToolCall[];
  messages: { seq: number; role: "assistant" | "user"; text: string }[];
  approval?: Approval;
  output?: unknown;
  error?: string;
}

export interface RunState {
  status: RunStatus;
  steps: Step[];
  messages: { seq: number; role: "assistant" | "user"; text: string }[];
  pendingApprovals: number;
  lastSeq: number;
  output?: unknown;
  error?: string;
}

/** An event as stored: the agent's fields minus `id`/`type`, plus the server-assigned sequence, actor and time. */
export interface StoredEvent {
  seq: number;
  type: string;
  actor: Actor;
  data: Record<string, unknown>;
  createdAt: string;
}

export class ProtocolError extends Error {}

export const MAX_STEPS = 200;
export const MAX_TOOL_CALLS_PER_STEP = 500;
export const TERMINAL: readonly RunStatus[] = ["completed", "failed", "cancelled"];
export const TERMINAL_EVENTS = ["run.completed", "run.failed", "run.cancelled"];

export const initialState = (): RunState => ({ status: "running", steps: [], messages: [], pendingApprovals: 0, lastSeq: 0 });

const str = (v: unknown) => (typeof v === "string" ? v : "");

function step(state: RunState, id: string, title?: string): Step {
  let s = state.steps.find((x) => x.id === id);
  if (!s) {
    if (state.steps.length >= MAX_STEPS) throw new ProtocolError(`A run can have at most ${MAX_STEPS} steps`);
    s = { id, title: title ?? id, status: "pending", attempts: 0, retries: [], toolCalls: [], messages: [] };
    state.steps.push(s);
  } else if (title) s.title = title;
  return s;
}

/** The approval gate: while a step waits for, or was refused, a human decision, the agent cannot act on it. */
function gated(s: Step): Step {
  if (s.status === "awaiting_approval") throw new ProtocolError(`Step "${s.id}" is waiting for approval`);
  if (s.status === "rejected") throw new ProtocolError(`Step "${s.id}" was rejected and cannot continue`);
  return s;
}

/** Applies one event to `state` in place. Throws ProtocolError when the event breaks the protocol. */
export function applyEvent(state: RunState, e: StoredEvent): RunState {
  if (TERMINAL.includes(state.status)) throw new ProtocolError(`Run is ${state.status}; it accepts no more events`);
  const d = e.data;
  const stepId = str(d.stepId);
  switch (e.type) {
    case "plan.updated":
      for (const p of d.steps as { id: string; title: string }[]) step(state, p.id, p.title);
      break;
    case "step.started": {
      const s = gated(step(state, stepId, str(d.title) || undefined));
      if (s.status === "completed") throw new ProtocolError(`Step "${s.id}" already completed`);
      s.status = "running";
      s.attempts = Math.max(s.attempts, 1);
      break;
    }
    case "step.retrying": {
      const s = gated(step(state, stepId));
      if (s.status === "completed") throw new ProtocolError(`Step "${s.id}" already completed`);
      s.status = "running";
      s.attempts = Math.max(s.attempts, 1) + 1;
      s.retries.push({ seq: e.seq, reason: str(d.reason) });
      delete s.error;
      break;
    }
    case "tool.call": {
      const s = gated(step(state, stepId));
      if (s.toolCalls.some((c) => c.callId === d.callId)) throw new ProtocolError(`Tool call "${str(d.callId)}" already exists`);
      if (s.toolCalls.length >= MAX_TOOL_CALLS_PER_STEP)
        throw new ProtocolError(`A step can have at most ${MAX_TOOL_CALLS_PER_STEP} tool calls`);
      if (s.status === "pending") s.status = "running";
      s.toolCalls.push({ callId: str(d.callId), tool: str(d.tool), input: d.input ?? null, status: "running", seq: e.seq });
      break;
    }
    case "tool.result": {
      const call = gated(step(state, stepId)).toolCalls.find((c) => c.callId === d.callId);
      if (!call) throw new ProtocolError(`Unknown tool call "${str(d.callId)}" in step "${stepId}"`);
      if (call.status !== "running") throw new ProtocolError(`Tool call "${call.callId}" already has a result`);
      call.status = d.error ? "error" : "ok";
      call.output = d.output ?? null;
      if (d.error) call.error = str(d.error);
      break;
    }
    case "message": {
      const msg = { seq: e.seq, role: d.role === "user" ? ("user" as const) : ("assistant" as const), text: str(d.text) };
      (stepId ? step(state, stepId).messages : state.messages).push(msg);
      break;
    }
    case "step.completed": {
      const s = gated(step(state, stepId));
      s.status = "completed";
      s.output = d.output ?? null;
      break;
    }
    case "step.failed": {
      const s = gated(step(state, stepId));
      s.status = "failed";
      s.error = str(d.error);
      break;
    }
    case "approval.requested": {
      const s = step(state, stepId);
      if (s.status === "awaiting_approval") throw new ProtocolError(`Step "${s.id}" is already waiting for approval`);
      if (s.status === "completed" || s.status === "rejected") throw new ProtocolError(`Step "${s.id}" is ${s.status}`);
      s.status = "awaiting_approval";
      s.approval = {
        status: "pending",
        title: str(d.title),
        detail: str(d.detail),
        risk: d.risk === "low" || d.risk === "high" ? d.risk : "medium",
        requestedSeq: e.seq,
        requestedAt: e.createdAt,
      };
      state.pendingApprovals++;
      break;
    }
    case "approval.decided": {
      if (e.actor !== "human") throw new ProtocolError("Only a human can decide an approval");
      const s = state.steps.find((x) => x.id === stepId);
      if (!s?.approval || s.approval.status !== "pending") throw new ProtocolError(`Step "${stepId}" has no pending approval`);
      const decision = d.decision === "approved" ? "approved" : "rejected";
      Object.assign(s.approval, {
        status: decision,
        decidedSeq: e.seq,
        decidedAt: e.createdAt,
        decidedBy: str(d.by),
        reason: str(d.reason),
      });
      s.status = decision;
      state.pendingApprovals--;
      break;
    }
    case "run.completed":
      if (state.pendingApprovals > 0) throw new ProtocolError("Run has pending approvals; decide them first");
      state.status = "completed";
      state.output = d.output ?? null;
      break;
    case "run.failed":
      state.status = "failed";
      state.error = str(d.error);
      break;
    case "run.cancelled":
      if (e.actor !== "human") throw new ProtocolError("Only a human can cancel a run");
      for (const s of state.steps) if (s.approval?.status === "pending") s.approval.status = "cancelled";
      state.pendingApprovals = 0;
      state.status = "cancelled";
      state.error = str(d.reason) || "cancelled";
      break;
    default:
      throw new ProtocolError(`Unknown event type "${e.type}"`);
  }
  if (!TERMINAL.includes(state.status)) state.status = state.pendingApprovals > 0 ? "waiting_approval" : "running";
  state.lastSeq = e.seq;
  return state;
}

/** Rebuilds the state as of `atSeq` (or the end) from the log: the replay behind the timeline scrubber. */
export function replay(events: Iterable<StoredEvent>, atSeq = Number.MAX_SAFE_INTEGER): RunState {
  const state = initialState();
  for (const e of events) {
    if (e.seq > atSeq) break;
    applyEvent(state, e);
  }
  return state;
}
