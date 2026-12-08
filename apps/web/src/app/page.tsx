import Link from "next/link";
import { apiGet, configured, RunListSchema, RunStatus } from "@/lib/api";
import { label, tone, waited, when } from "@/lib/format";
import { Badge, Empty, Table, Td } from "./ui";

export const dynamic = "force-dynamic";

const FILTERS = [undefined, "waiting_approval", "running", "completed", "failed", "cancelled"] as const;

export default async function RunsPage({ searchParams }: { searchParams: Promise<{ status?: string }> }) {
  if (!configured())
    return <p className="text-zinc-600">Set WEB_API_KEY to the team&apos;s API key (node dist/keys.js web) and restart the web app.</p>;
  const parsed = RunStatus.safeParse((await searchParams).status);
  const status = parsed.success ? parsed.data : undefined;
  const runs = (await apiGet(`/v1/runs?limit=100${status ? `&status=${status}` : ""}`, RunListSchema))?.runs ?? [];
  return (
    <div className="space-y-6">
      <section className="space-y-2">
        <h1 className="text-3xl font-semibold tracking-tight">Agent runs</h1>
        <p className="max-w-2xl text-zinc-600 dark:text-zinc-400">
          Every multi-step run your agents report: the plan, tool calls, retries and the steps waiting for a person. Risky steps stay
          blocked until someone approves them here, and every event is kept in a tamper-evident log you can replay and export.
        </p>
      </section>
      <nav className="flex flex-wrap gap-2 text-sm" aria-label="Filter by status">
        {FILTERS.map((f) => (
          <Link
            key={f ?? "all"}
            href={f ? `/?status=${f}` : "/"}
            aria-current={f === status ? "page" : undefined}
            className={`rounded-full border px-3 py-1 ${f === status ? "border-zinc-900 bg-zinc-900 text-white dark:border-zinc-100 dark:bg-zinc-100 dark:text-zinc-900" : "border-zinc-300 hover:bg-zinc-50 dark:border-zinc-700 dark:hover:bg-zinc-900"}`}
          >
            {f ? label(f) : "all"}
          </Link>
        ))}
      </nav>
      <Table
        head={["Run", "Agent", "Status", "Steps", "Events", "Waiting on a human", "Started (UTC)"]}
        empty={runs.length ? undefined : <Empty cols={7}>No runs yet. Point an agent at the API, or run the demo agent.</Empty>}
      >
        {runs.map((r) => (
          <tr key={r.id}>
            <Td>
              <Link href={`/runs/${r.id}`} className="font-medium underline-offset-4 hover:underline">
                {r.title}
              </Link>
              <div className="text-xs text-zinc-500">#{r.id}</div>
            </Td>
            <Td className="font-mono text-xs">{r.agent}</Td>
            <Td>
              <Badge tone={tone(r.status)}>{label(r.status)}</Badge>
            </Td>
            <Td className="tabular-nums">{r.steps}</Td>
            <Td className="tabular-nums">{r.lastSeq}</Td>
            <Td className="tabular-nums">
              {r.pendingApprovals > 0 && r.waitingSince ? `${r.pendingApprovals} for ${waited(r.waitingSince)}` : "—"}
            </Td>
            <Td className="tabular-nums">{when(r.createdAt)}</Td>
          </tr>
        ))}
      </Table>
    </div>
  );
}
