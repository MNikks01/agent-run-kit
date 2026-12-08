/** UTC date and time to the second, e.g. 2026-12-08 08:01:22. */
export const when = (iso: string) => iso.slice(0, 19).replace("T", " ");

/** Compact JSON for tool inputs and outputs, cut at `max` characters so one huge payload cannot swamp the page. */
export function json(v: unknown, max = 600): string {
  if (v === undefined || v === null) return "";
  const s = typeof v === "string" ? v : (JSON.stringify(v, null, 2) ?? "");
  return s.length > max ? `${s.slice(0, max)}… (${s.length - max} more chars)` : s;
}

/** How long a run has waited, e.g. "45s", "12m", "3h 5m". */
export function waited(sinceIso: string, now = Date.now()): string {
  const s = Math.max(0, Math.floor((now - Date.parse(sinceIso)) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

export type Tone = "good" | "bad" | "warn" | "neutral" | "live";

const tones: Record<string, Tone> = {
  completed: "good",
  approved: "good",
  ok: "good",
  failed: "bad",
  rejected: "bad",
  error: "bad",
  cancelled: "neutral",
  pending: "neutral",
  waiting_approval: "warn",
  awaiting_approval: "warn",
  running: "live",
};
export const tone = (status: string): Tone => tones[status] ?? "neutral";
export const label = (status: string) => status.replaceAll("_", " ");
