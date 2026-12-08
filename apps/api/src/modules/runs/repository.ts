import type pg from "pg";
import type { PageQuery } from "../../lib/params.js";
import type { ChainedEvent } from "./chain.js";
import type { Actor, RunState, RunStatus } from "./domain.js";

type Db = pg.Pool | pg.PoolClient;

interface RunRow {
  id: string;
  title: string;
  agent: string;
  status: RunStatus;
  state: RunState;
  last_seq: number;
  last_hash: string;
  pending_approvals: number;
  waiting_since: Date | null;
  created_at: Date;
  updated_at: Date;
  steps: number;
}

interface EventRow {
  seq: number;
  type: string;
  actor: Actor;
  data: Record<string, unknown>;
  created_at: Date;
  prev_hash: string;
  hash: string;
}

export interface Run {
  id: number;
  title: string;
  agent: string;
  status: RunStatus;
  lastSeq: number;
  steps: number;
  pendingApprovals: number;
  waitingSince: string | null;
  createdAt: string;
  updatedAt: string;
}

export type LockedRun = Run & { state: RunState; lastHash: string };
export type EventRecord = ChainedEvent & { data: Record<string, unknown> };
export interface NewEventRow extends EventRecord {
  clientId: string | null;
}

const COLUMNS = `id, title, agent, status, state, last_seq, last_hash, pending_approvals, waiting_since, created_at, updated_at,
  jsonb_array_length(state->'steps') AS steps`;

const toRun = (r: RunRow): Run => ({
  id: Number(r.id),
  title: r.title,
  agent: r.agent,
  status: r.status,
  lastSeq: r.last_seq,
  steps: r.steps,
  pendingApprovals: r.pending_approvals,
  waitingSince: r.waiting_since?.toISOString() ?? null,
  createdAt: r.created_at.toISOString(),
  updatedAt: r.updated_at.toISOString(),
});

const toEvent = (r: EventRow): EventRecord => ({
  seq: r.seq,
  type: r.type,
  actor: r.actor,
  data: r.data,
  createdAt: r.created_at.toISOString(),
  prevHash: r.prev_hash,
  hash: r.hash,
});

/** All SQL for runs and their event log. Every read is scoped to the owning API key. */
export class RunRepository {
  constructor(readonly pool: pg.Pool) {}

  async insert(db: Db, owner: number, run: { title: string; agent: string }, state: RunState, genesis: string): Promise<number> {
    const { rows } = await db.query<{ id: string }>(
      "INSERT INTO runs (api_key_id, title, agent, status, state, last_hash) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id",
      [owner, run.title, run.agent, state.status, state, genesis],
    );
    return Number(rows[0]!.id);
  }

  /** Locks the run row for the rest of the transaction, so concurrent appends get contiguous sequence numbers. */
  async lock(db: pg.PoolClient, owner: number, id: number): Promise<LockedRun | undefined> {
    const { rows } = await db.query<RunRow>(`SELECT ${COLUMNS} FROM runs WHERE api_key_id = $1 AND id = $2 FOR UPDATE`, [owner, id]);
    const r = rows[0];
    return r && { ...toRun(r), state: r.state, lastHash: r.last_hash };
  }

  async existingClientIds(db: Db, runId: number, ids: string[]): Promise<Set<string>> {
    if (ids.length === 0) return new Set();
    const { rows } = await db.query<{ client_id: string }>("SELECT client_id FROM run_events WHERE run_id = $1 AND client_id = ANY($2)", [
      runId,
      ids,
    ]);
    return new Set(rows.map((r) => r.client_id));
  }

  async insertEvents(db: Db, runId: number, events: NewEventRow[]): Promise<void> {
    await db.query(
      `INSERT INTO run_events (run_id, seq, type, actor, data, client_id, created_at, prev_hash, hash)
       SELECT $1, * FROM unnest($2::int[], $3::text[], $4::text[], $5::jsonb[], $6::text[], $7::timestamptz[], $8::text[], $9::text[])`,
      [
        runId,
        events.map((e) => e.seq),
        events.map((e) => e.type),
        events.map((e) => e.actor),
        events.map((e) => JSON.stringify(e.data)),
        events.map((e) => e.clientId),
        events.map((e) => e.createdAt),
        events.map((e) => e.prevHash),
        events.map((e) => e.hash),
      ],
    );
  }

  async save(db: Db, runId: number, state: RunState, lastHash: string): Promise<void> {
    await db.query(
      `UPDATE runs SET state = $2, status = $3, last_seq = $4, last_hash = $5, pending_approvals = $6, updated_at = now(),
         waiting_since = CASE WHEN $6 > 0 THEN coalesce(waiting_since, now()) END
       WHERE id = $1`,
      [runId, state, state.status, state.lastSeq, lastHash, state.pendingApprovals],
    );
  }

  async notify(db: Db, runId: number): Promise<void> {
    // Delivered on commit, so listeners never read an event that is not yet visible.
    await db.query("SELECT pg_notify('run_events', $1)", [String(runId)]);
  }

  async get(owner: number, id: number): Promise<(Run & { state: RunState }) | undefined> {
    const { rows } = await this.pool.query<RunRow>(`SELECT ${COLUMNS} FROM runs WHERE api_key_id = $1 AND id = $2`, [owner, id]);
    const r = rows[0];
    return r && { ...toRun(r), state: r.state };
  }

  async list(owner: number, page: PageQuery, status?: RunStatus): Promise<Run[]> {
    const { rows } = await this.pool.query<RunRow>(
      `SELECT ${COLUMNS} FROM runs WHERE api_key_id = $1 AND ($2::text IS NULL OR status = $2) ORDER BY id DESC LIMIT $3 OFFSET $4`,
      [owner, status ?? null, page.limit, page.offset],
    );
    return rows.map(toRun);
  }

  /** Events after `afterSeq`, in order. Callers must have checked ownership of the run. */
  async events(runId: number, afterSeq: number, limit: number): Promise<EventRecord[]> {
    const { rows } = await this.pool.query<EventRow>(
      "SELECT seq, type, actor, data, created_at, prev_hash, hash FROM run_events WHERE run_id = $1 AND seq > $2 ORDER BY seq LIMIT $3",
      [runId, afterSeq, limit],
    );
    return rows.map(toEvent);
  }

  /** Pages through a run's whole log without loading it at once (audit export, verify, replay). */
  async *allEvents(runId: number, upToSeq = Number.MAX_SAFE_INTEGER, pageSize = 1000): AsyncGenerator<EventRecord> {
    let after = 0;
    for (;;) {
      const page = await this.events(runId, after, pageSize);
      for (const e of page) {
        if (e.seq > upToSeq) return;
        yield e;
      }
      if (page.length < pageSize) return;
      after = page.at(-1)!.seq;
    }
  }

  /** Approvals waiting on a human, for the backlog gauge and alert. */
  async pendingStats(): Promise<{ count: number; oldestSeconds: number }> {
    const { rows } = await this.pool.query<{ count: string; oldest: number | null }>(
      `SELECT coalesce(sum(pending_approvals), 0) AS count, extract(epoch FROM now() - min(waiting_since))::float8 AS oldest
       FROM runs WHERE pending_approvals > 0`,
    );
    return { count: Number(rows[0]?.count ?? 0), oldestSeconds: rows[0]?.oldest ?? 0 };
  }
}
