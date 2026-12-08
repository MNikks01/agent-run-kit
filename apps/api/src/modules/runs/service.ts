import type pg from "pg";
import { transaction } from "../../lib/tx.js";
import { eventHash, GENESIS } from "./chain.js";
import { type Actor, applyEvent, initialState, ProtocolError, type RunState, type StoredEvent } from "./domain.js";
import type { LockedRun, NewEventRow, RunRepository } from "./repository.js";
import type { NewRun } from "./schemas.js";

/** An event as sent: `id` is the sender's dedupe id, `type` the event type, the rest is stored as data. */
export interface IncomingEvent {
  id?: string;
  type: string;
  [field: string]: unknown;
}

export interface AppendResult {
  appended: number;
  duplicates: number;
  lastSeq: number;
  status: RunState["status"];
}

export interface RunServiceOptions {
  maxEventsPerRun: number;
  /** Called after commit with what was stored, for metrics. */
  onCommitted?: (events: StoredEvent[], state: RunState) => void;
}

/** Writes to the event log: dedupe, protocol check, hash chain, state snapshot and notify, all in one transaction. */
export class RunService {
  constructor(
    private readonly pool: pg.Pool,
    private readonly repo: RunRepository,
    private readonly opts: RunServiceOptions,
  ) {}

  async create(owner: number, input: NewRun): Promise<number> {
    const { id, stored, state } = await transaction(this.pool, async (db) => {
      const state = initialState();
      const id = await this.repo.insert(db, owner, input, state, GENESIS);
      if (!input.plan?.length) return { id, stored: [], state };
      const run = (await this.repo.lock(db, owner, id))!;
      return { id, ...(await this.appendLocked(db, run, [{ type: "plan.updated", steps: input.plan }], "agent")) };
    });
    this.opts.onCommitted?.(stored, state);
    return id;
  }

  /** Undefined when the run does not exist for this key. Throws ProtocolError (nothing stored) when any event breaks the protocol. */
  async append(owner: number, runId: number, events: IncomingEvent[], actor: Actor): Promise<AppendResult | undefined> {
    const result = await transaction(this.pool, async (db) => {
      const run = await this.repo.lock(db, owner, runId);
      if (!run) return undefined;
      const sent = events.map((e) => e.id).filter((id): id is string => id !== undefined);
      const seen = await this.repo.existingClientIds(db, runId, sent);
      // A resent event (same id, from a retry after a timeout) is skipped, including a repeat inside one batch.
      const fresh = events.filter((e) => e.id === undefined || (!seen.has(e.id) && (seen.add(e.id), true)));
      return { requested: events.length, ...(await this.appendLocked(db, run, fresh, actor)) };
    });
    if (!result) return undefined;
    this.opts.onCommitted?.(result.stored, result.state);
    return {
      appended: result.stored.length,
      duplicates: result.requested - result.stored.length,
      lastSeq: result.state.lastSeq,
      status: result.state.status,
    };
  }

  private async appendLocked(db: pg.PoolClient, run: LockedRun, events: IncomingEvent[], actor: Actor) {
    const state: RunState = structuredClone(run.state);
    if (events.length === 0) return { stored: [], state };
    if (run.lastSeq + events.length > this.opts.maxEventsPerRun)
      throw new ProtocolError(`A run can have at most ${this.opts.maxEventsPerRun} events`);
    const createdAt = new Date().toISOString();
    let prevHash = run.lastHash;
    const rows: NewEventRow[] = [];
    for (const [i, { id, type, ...data }] of events.entries()) {
      const e = { seq: run.lastSeq + i + 1, type, actor, data, createdAt };
      applyEvent(state, e);
      const hash = eventHash(run.id, prevHash, e);
      rows.push({ ...e, clientId: id ?? null, prevHash, hash });
      prevHash = hash;
    }
    await this.repo.insertEvents(db, run.id, rows);
    await this.repo.save(db, run.id, state, prevHash);
    await this.repo.notify(db, run.id);
    return { stored: rows, state };
  }
}
