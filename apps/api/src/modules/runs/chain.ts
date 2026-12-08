import { createHash } from "node:crypto";
import type { Actor } from "./domain.js";

/** prev_hash of a run's first event. */
export const GENESIS = "0".repeat(64);

/** JSON with object keys sorted at every level, so the same event always hashes the same after a jsonb round trip. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v !== null && typeof v === "object")
    return `{${Object.keys(v)
      .sort()
      .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  return JSON.stringify(v ?? null);
}

export interface ChainedEvent {
  seq: number;
  type: string;
  actor: Actor;
  data: unknown;
  createdAt: string;
  prevHash: string;
  hash: string;
}

/** The run id is hashed in, so an event cannot be moved to another run without breaking both chains. */
export const eventHash = (runId: number, prevHash: string, e: Pick<ChainedEvent, "seq" | "type" | "actor" | "data" | "createdAt">) =>
  createHash("sha256")
    .update(`${prevHash}\n${canonical({ runId, seq: e.seq, type: e.type, actor: e.actor, data: e.data, createdAt: e.createdAt })}`)
    .digest("hex");

export type ChainResult =
  { valid: true; events: number; headHash: string } | { valid: false; events: number; brokenAtSeq: number; reason: string };

/** Recomputes the chain in order: catches edited, deleted, reordered or inserted events. */
export function verifyChain(runId: number, events: Iterable<ChainedEvent>): ChainResult {
  let prev = GENESIS;
  let expectedSeq = 1;
  let n = 0;
  for (const e of events) {
    n++;
    const broken = (reason: string): ChainResult => ({ valid: false, events: n, brokenAtSeq: e.seq, reason });
    if (e.seq !== expectedSeq) return broken(`expected seq ${expectedSeq}`);
    if (e.prevHash !== prev) return broken("prev_hash does not match the previous event");
    if (eventHash(runId, prev, e) !== e.hash) return broken("hash does not match the event's contents");
    prev = e.hash;
    expectedSeq++;
  }
  return { valid: true, events: n, headHash: prev };
}
