import { call, Id } from "@/lib/api";

export const dynamic = "force-dynamic";

/** Downloads the run's hash-chained audit log (JSON Lines) through the server, so the API key stays here. */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const id = Id.safeParse((await params).id);
  if (!id.success) return new Response(null, { status: 404 });
  const upstream = await call(`/v1/runs/${id.data}/audit`, {}, fetch, AbortSignal.any([req.signal, AbortSignal.timeout(60_000)]));
  if (!upstream.ok || !upstream.body) return new Response(null, { status: upstream.status === 404 ? 404 : 502 });
  return new Response(upstream.body, {
    headers: { "content-type": "application/x-ndjson", "content-disposition": `attachment; filename="run-${id.data}-audit.jsonl"` },
  });
}
