"use client";

import { useRouter } from "next/navigation";
import { useActionState, useEffect, useState } from "react";
import { cancelRun, decide, type FormState } from "../../actions";

const initial: FormState = { error: null };
const button = "rounded-md px-3 py-1.5 text-sm font-medium disabled:opacity-50";

/** Approve or reject one gated step, with an optional reason that goes into the audit log. */
export function ApprovalForm({ runId, stepId }: { runId: number; stepId: string }) {
  const [state, action, pending] = useActionState(decide, initial);
  return (
    <form action={action} className="space-y-2">
      <input type="hidden" name="runId" value={runId} />
      <input type="hidden" name="stepId" value={stepId} />
      <label className="block text-sm">
        <span className="text-zinc-600 dark:text-zinc-400">Reason (recorded in the audit log)</span>
        <input
          name="reason"
          maxLength={2000}
          className="mt-1 w-full rounded-md border border-zinc-300 bg-transparent px-3 py-1.5 dark:border-zinc-700"
        />
      </label>
      <div className="flex gap-2">
        <button name="decision" value="approved" disabled={pending} className={`${button} bg-emerald-600 text-white hover:bg-emerald-700`}>
          Approve
        </button>
        <button name="decision" value="rejected" disabled={pending} className={`${button} bg-red-600 text-white hover:bg-red-700`}>
          Reject
        </button>
      </div>
      {state.error && (
        <p role="alert" className="text-sm text-red-700 dark:text-red-400">
          {state.error}
        </p>
      )}
    </form>
  );
}

export function CancelButton({ runId }: { runId: number }) {
  const [state, action, pending] = useActionState(cancelRun, initial);
  return (
    <form action={action} className="inline">
      <input type="hidden" name="runId" value={runId} />
      <button
        disabled={pending}
        className={`${button} border border-zinc-300 hover:bg-zinc-50 dark:border-zinc-700 dark:hover:bg-zinc-900`}
      >
        Cancel run
      </button>
      {state.error && <span className="ml-2 text-sm text-red-700">{state.error}</span>}
    </form>
  );
}

const EVENT_TYPES = [
  "plan.updated",
  "step.started",
  "step.retrying",
  "step.completed",
  "step.failed",
  "tool.call",
  "tool.result",
  "message",
  "approval.requested",
  "approval.decided",
];
const FINAL = ["run.completed", "run.failed", "run.cancelled"];

/** Follows the run over SSE (through this app's proxy, so the key stays server-side) and re-renders on each event. */
export function Live({ runId, afterSeq }: { runId: number; afterSeq: number }) {
  const router = useRouter();
  const [status, setStatus] = useState<"connecting" | "live" | "reconnecting">("connecting");
  useEffect(() => {
    const es = new EventSource(`/runs/${runId}/stream?after=${afterSeq}`);
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A burst of events (an agent sends batches) becomes one refresh.
    const refresh = () => {
      clearTimeout(timer);
      timer = setTimeout(() => router.refresh(), 150);
    };
    es.onopen = () => setStatus("live");
    es.onerror = () => setStatus("reconnecting");
    for (const t of EVENT_TYPES) es.addEventListener(t, refresh);
    for (const t of FINAL)
      es.addEventListener(t, () => {
        es.close();
        refresh();
      });
    return () => {
      clearTimeout(timer);
      es.close();
    };
    // afterSeq only seeds the first connection; reconnects resume from Last-Event-ID, so a refresh must not reopen it.
  }, [runId, router]);
  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-zinc-500" aria-live="polite">
      <span className={`h-2 w-2 rounded-full ${status === "live" ? "bg-sky-500" : "bg-zinc-400"}`} />
      {status}
    </span>
  );
}
