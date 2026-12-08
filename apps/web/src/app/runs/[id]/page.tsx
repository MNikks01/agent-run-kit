import Link from "next/link";
import { notFound } from "next/navigation";
import { z } from "zod";
import { apiGet, configured, EventsSchema, Id, RunSchema, StateAtSchema, VerifySchema, type RunState, type Step } from "@/lib/api";
import { json, label, tone, waited, when } from "@/lib/format";
import { Badge, Table, Td } from "../../ui";
import { ApprovalForm, CancelButton, Live } from "./client";

export const dynamic = "force-dynamic";

const Query = z.object({ at: z.coerce.number().int().min(0).optional(), verify: z.literal("1").optional() });
const TERMINAL = ["completed", "failed", "cancelled"];
const LOG_SIZE = 100;

const pre = "max-h-48 overflow-auto rounded bg-zinc-50 p-2 font-mono text-xs whitespace-pre-wrap dark:bg-zinc-900";

function StepCard({ step, runId, canDecide }: { step: Step; runId: number; canDecide: boolean }) {
  const a = step.approval;
  return (
    <li className="rounded-lg border border-zinc-200 p-4 dark:border-zinc-800" data-step={step.id}>
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="font-medium">{step.title}</h3>
        <Badge tone={tone(step.status)}>{label(step.status)}</Badge>
        {step.attempts > 1 && <span className="text-xs text-zinc-500">attempt {step.attempts}</span>}
        <span className="ml-auto font-mono text-xs text-zinc-400">{step.id}</span>
      </div>
      {a && (
        <div
          className={`mt-3 rounded-md border p-3 text-sm ${a.status === "pending" ? "border-amber-300 bg-amber-50 dark:border-amber-800 dark:bg-amber-950/40" : "border-zinc-200 dark:border-zinc-800"}`}
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium">Approval: {a.title}</span>
            <Badge tone={a.risk === "high" ? "bad" : a.risk === "medium" ? "warn" : "neutral"}>{a.risk} risk</Badge>
            <Badge tone={tone(a.status)}>{a.status}</Badge>
          </div>
          {a.detail && <p className="mt-1 text-zinc-700 dark:text-zinc-300">{a.detail}</p>}
          {a.decidedBy && (
            <p className="mt-1 text-xs text-zinc-500">
              {a.status} by {a.decidedBy} at {when(a.decidedAt ?? "")} (event #{a.decidedSeq}){a.reason ? `: “${a.reason}”` : ""}
            </p>
          )}
          {a.status === "pending" && canDecide && (
            <div className="mt-3">
              <ApprovalForm runId={runId} stepId={step.id} />
            </div>
          )}
          {a.status === "pending" && !canDecide && <p className="mt-1 text-xs text-zinc-500">Decisions are disabled while replaying.</p>}
        </div>
      )}
      {step.retries.map((r) => (
        <p key={r.seq} className="mt-2 text-xs text-amber-700 dark:text-amber-400">
          Retried (event #{r.seq}): {r.reason}
        </p>
      ))}
      {step.toolCalls.length > 0 && (
        <ul className="mt-3 space-y-2">
          {step.toolCalls.map((c) => (
            <li key={c.callId} className="text-sm">
              <div className="flex items-center gap-2">
                <span className="font-mono">{c.tool}</span>
                <Badge tone={tone(c.status)}>{c.status}</Badge>
                <span className="text-xs text-zinc-400">#{c.seq}</span>
              </div>
              <div className="mt-1 grid gap-2 md:grid-cols-2">
                <pre className={pre}>{json(c.input) || "no input"}</pre>
                <pre className={pre}>{c.error ? `error: ${c.error}` : json(c.output) || "…"}</pre>
              </div>
            </li>
          ))}
        </ul>
      )}
      {step.messages.map((m) => (
        <p key={m.seq} className="mt-2 text-sm text-zinc-700 dark:text-zinc-300">
          <span className="text-xs text-zinc-400">{m.role}:</span> {m.text}
        </p>
      ))}
      {step.error && <p className="mt-2 text-sm text-red-700 dark:text-red-400">Error: {step.error}</p>}
    </li>
  );
}

function Replay({ runId, at, lastSeq }: { runId: number; at: number; lastSeq: number }) {
  const link = "rounded-md border border-zinc-300 px-2 py-1 text-sm hover:bg-zinc-50 dark:border-zinc-700 dark:hover:bg-zinc-900";
  return (
    <section className="flex flex-wrap items-center gap-3 rounded-lg border border-sky-300 bg-sky-50 p-3 text-sm dark:border-sky-800 dark:bg-sky-950/40">
      <span className="font-medium">
        Replaying: state after event {at} of {lastSeq}
      </span>
      {at > 0 && (
        <Link className={link} href={`/runs/${runId}?at=${at - 1}`}>
          ← Previous
        </Link>
      )}
      {at < lastSeq - 1 && (
        <Link className={link} href={`/runs/${runId}?at=${at + 1}`}>
          Next →
        </Link>
      )}
      <Link className={link} href={`/runs/${runId}`}>
        Back to live
      </Link>
    </section>
  );
}

export default async function RunPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string>>;
}) {
  if (!configured()) return <p className="text-zinc-600">Set WEB_API_KEY and restart the web app.</p>;
  const id = Id.safeParse((await params).id);
  const q = Query.safeParse(await searchParams);
  if (!id.success || !q.success) notFound();
  const run = await apiGet(`/v1/runs/${id.data}`, RunSchema);
  if (!run) notFound();

  const replaying = q.data.at !== undefined && q.data.at < run.lastSeq;
  let state: RunState = run.state;
  if (replaying) state = (await apiGet(`/v1/runs/${run.id}/state?at=${q.data.at}`, StateAtSchema))?.state ?? run.state;
  const at = replaying ? q.data.at! : run.lastSeq;
  const [log, verify] = await Promise.all([
    apiGet(`/v1/runs/${run.id}/events?after=${Math.max(0, run.lastSeq - LOG_SIZE)}&limit=${LOG_SIZE}`, EventsSchema),
    q.data.verify ? apiGet(`/v1/runs/${run.id}/verify`, VerifySchema) : null,
  ]);
  const live = !replaying && !TERMINAL.includes(run.status);

  return (
    <div className="space-y-6">
      <section className="space-y-2">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-3xl font-semibold tracking-tight">{run.title}</h1>
          <Badge tone={tone(state.status)}>{label(state.status)}</Badge>
          {live && <Live runId={run.id} afterSeq={run.lastSeq} />}
        </div>
        <p className="text-sm text-zinc-600 dark:text-zinc-400">
          Run #{run.id} · agent <span className="font-mono">{run.agent}</span> · started {when(run.createdAt)} UTC · {run.lastSeq} events
          {run.waitingSince && !replaying && ` · waiting on a human for ${waited(run.waitingSince)}`}
        </p>
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <a className="underline-offset-4 hover:underline" href={`/runs/${run.id}/audit`}>
            Export audit log (JSONL)
          </a>
          <span className="text-zinc-300">·</span>
          <Link className="underline-offset-4 hover:underline" href={`/runs/${run.id}?verify=1`}>
            Verify hash chain
          </Link>
          {run.lastSeq > 0 && !replaying && (
            <>
              <span className="text-zinc-300">·</span>
              <Link className="underline-offset-4 hover:underline" href={`/runs/${run.id}?at=${Math.max(0, run.lastSeq - 1)}`}>
                Replay
              </Link>
            </>
          )}
          {live && <CancelButton runId={run.id} />}
        </div>
        {verify && (
          <p
            role="status"
            className={`text-sm ${verify.valid ? "text-emerald-700 dark:text-emerald-400" : "text-red-700 dark:text-red-400"}`}
          >
            {verify.valid
              ? `Chain intact: ${verify.events} events, head ${verify.headHash.slice(0, 16)}…`
              : `Chain broken at event ${verify.brokenAtSeq}: ${verify.reason}`}
          </p>
        )}
      </section>

      {replaying && <Replay runId={run.id} at={at} lastSeq={run.lastSeq} />}

      <section className="space-y-3">
        <h2 className="text-xl font-semibold">Timeline</h2>
        {state.steps.length === 0 ? (
          <p className="text-zinc-500">No steps yet.</p>
        ) : (
          <ol className="space-y-3">
            {state.steps.map((s) => (
              <StepCard key={s.id} step={s} runId={run.id} canDecide={!replaying} />
            ))}
          </ol>
        )}
        {state.messages.map((m) => (
          <p key={m.seq} className="text-sm">
            <span className="text-xs text-zinc-400">{m.role}:</span> {m.text}
          </p>
        ))}
        {state.error && <p className="text-sm text-red-700 dark:text-red-400">Run ended: {state.error}</p>}
        {state.output !== undefined && state.output !== null && <pre className={pre}>{json(state.output)}</pre>}
      </section>

      <section className="space-y-3">
        <h2 className="text-xl font-semibold">Event log</h2>
        <p className="text-sm text-zinc-500">Last {LOG_SIZE} events. Click a sequence number to replay the run to that point.</p>
        <Table head={["#", "Type", "Actor", "Step", "At (UTC)", "Hash"]}>
          {(log?.events ?? []).map((e) => (
            <tr key={e.seq} className={e.seq > at ? "opacity-40" : ""}>
              <Td className="tabular-nums">
                <Link href={`/runs/${run.id}?at=${e.seq}`} className="underline-offset-4 hover:underline">
                  {e.seq}
                </Link>
              </Td>
              <Td className="font-mono text-xs">{e.type}</Td>
              <Td>{e.actor}</Td>
              <Td className="font-mono text-xs">{typeof e.data.stepId === "string" ? e.data.stepId : "—"}</Td>
              <Td className="tabular-nums">{when(e.createdAt)}</Td>
              <Td className="font-mono text-xs text-zinc-400">{e.hash.slice(0, 12)}</Td>
            </tr>
          ))}
        </Table>
      </section>
    </div>
  );
}
