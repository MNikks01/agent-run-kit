import { call, Id } from "@/lib/api";

export const dynamic = "force-dynamic";

const Seq = /^\d{1,10}$/;

/** Proxies the run's SSE stream so the browser never holds the API key. Resumes from Last-Event-ID or ?after=. */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const id = Id.safeParse((await params).id);
  if (!id.success) return new Response(null, { status: 404 });
  const resume = req.headers.get("last-event-id") ?? new URL(req.url).searchParams.get("after") ?? "0";
  if (!Seq.test(resume)) return new Response(null, { status: 400 });
  // The browser closing the tab aborts req.signal, which closes the upstream stream and frees the API's slot.
  const upstream = await call(`/v1/runs/${id.data}/stream`, { headers: { "last-event-id": resume } }, fetch, req.signal);
  if (!upstream.ok || !upstream.body) return new Response(null, { status: upstream.status === 404 ? 404 : 502 });
  return new Response(upstream.body, {
    headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform", "x-accel-buffering": "no" },
  });
}
