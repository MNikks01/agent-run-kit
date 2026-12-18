# Agent Run Kit

Human-in-the-loop run console for multi-step AI agents. An agent reports what it does as it works: its plan, each step, tool calls and results, retries and messages. A risky step pauses at an approval gate until a person approves or rejects it. Reviewers watch runs live over Server-Sent Events, replay any run to any past event, and export a tamper-evident audit log.

![agent-run-kit demo](docs/demo.gif)

## Features

- **Run timeline:** an event-sourced log per run. A pure reducer turns events into state: steps with attempts, retries, tool calls, messages and approvals. The API rejects events that break the protocol with 409, for example a tool result for an unknown call, or work on a gated step before a decision.
- **Approval gates:** `approval.requested` blocks its step (`low`, `medium` or `high` risk). Only the human endpoints can decide (`approved` or `rejected`, with a name and a reason) or cancel a run. The agent-side schema rejects those event types, so an agent cannot approve itself.
- **Streaming state:** `GET /v1/runs/:id/stream` is SSE. Every append fires `pg_notify`, and one dedicated `LISTEN` connection per API process wakes all streams of that run. Clients resume with `Last-Event-ID` or `?after=`. Streams send heartbeats, end on a terminal event, and are capped per process (503 when full).
- **Replay:** `GET /v1/runs/:id/state?at=<seq>` rebuilds the state as of any event. The web console steps through a run event by event.
- **Audit export:** every event is hash-chained: sha256 over the previous hash and the canonical event. `GET /v1/runs/:id/audit` streams NDJSON with the hashes, and `GET /v1/runs/:id/verify` recomputes the chain and reports the first broken event.
- **Agent SDK:** `RunClient` (`apps/api/src/sdk/client.ts`) creates runs with an `Idempotency-Key`, gives every event a stable id so retried batches are deduplicated, retries network errors, 429 and 5xx with backoff, and waits for a decision. `eventsFromClaude` maps Claude `tool_use` and text blocks to events.

| Endpoint                                                          | Auth       | Purpose                                                                       |
| ----------------------------------------------------------------- | ---------- | ----------------------------------------------------------------------------- |
| `POST /v1/runs` (`Idempotency-Key` supported)                     | Bearer key | Start a run with an optional plan (201)                                       |
| `GET /v1/runs?status=&limit=&offset=`, `GET /v1/runs/:id`         | Bearer key | Runs of this key; one run with its current state                              |
| `POST /v1/runs/:id/events`                                        | Bearer key | Append 1 to 100 agent events (deduplicated by event `id`; 409 on a violation) |
| `GET /v1/runs/:id/events?after=&limit=`                           | Bearer key | The event log, paged by sequence number (limit max 500)                       |
| `GET /v1/runs/:id/state?at=`                                      | Bearer key | Replay: the state after event `at`                                            |
| `GET /v1/runs/:id/stream`                                         | Bearer key | SSE of new events; resumes from `Last-Event-ID` or `?after=`                  |
| `GET /v1/runs/:id/approvals/:stepId`                              | Bearer key | An approval's status (agents poll this, or use the stream)                    |
| `POST /v1/runs/:id/approvals/:stepId`, `POST /v1/runs/:id/cancel` | Bearer key | Human decision on a gate; cancel a run                                        |
| `GET /v1/runs/:id/audit`, `GET /v1/runs/:id/verify`               | Bearer key | NDJSON audit export with hashes; hash-chain verification                      |
| `GET /healthz`, `/readyz`, `/metrics`                             | no         | Liveness, readiness (Postgres; fails while draining), Prometheus              |

Every key sees only its own runs. Another key's run returns 404.

**Frontend:** built, because the approval console and the live timeline are the product. `/` lists runs with status filters. "Needs approval" shows runs waiting on a person. `/runs/:id` shows the timeline, the approval form, the live badge, replay, chain verification, the audit download and the event log. The Next.js app calls the API server-side with one key (`WEB_API_KEY`). Decisions go through server actions, and the stream and audit download go through route-handler proxies, so the key never reaches the browser. The app has no login of its own: deploy it behind the team's SSO or VPN.

## Run

```bash
cp .env.example .env                          # set POSTGRES_PASSWORD
docker compose up -d --build --wait           # postgres, api on :3000, web on :3001
docker compose exec api node dist/keys.js web # prints a key once: put it in .env as WEB_API_KEY (and REVIEWER_NAME)
docker compose up -d --wait web

# A demo refund agent: a failed tool call and a retry, an assessment (Claude when ANTHROPIC_API_KEY is set),
# then a high-risk refund gate. Approve or reject it at http://localhost:3001.
pnpm install && pnpm build
API_URL=http://localhost:3000 API_KEY=ark_... node apps/api/dist/dev/demo-agent.js
```

Or by hand:

```bash
H=(-H "authorization: Bearer ark_..." -H "content-type: application/json")
curl "${H[@]}" localhost:3000/v1/runs -d '{"title":"Pay invoice 42","agent":"ap-bot","plan":[{"id":"pay","title":"Pay"}]}'
curl "${H[@]}" localhost:3000/v1/runs/1/events -d '{"events":[{"id":"e1","type":"step.started","stepId":"pay"},
  {"id":"e2","type":"approval.requested","stepId":"pay","title":"Pay ₹1,200 to Acme","risk":"high"}]}'
curl "${H[@]}" localhost:3000/v1/runs/1/approvals/pay -d '{"decision":"approved","by":"dana","reason":"matches PO"}'
curl -N "${H[@]}" localhost:3000/v1/runs/1/stream
```

Development needs Node 24, pnpm 12 and Docker:

```bash
pnpm lint && pnpm typecheck && pnpm build
DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres pnpm test   # integration tests skip without it; each run uses its own database
k6 run -e BASE_URL=http://localhost:3000 -e API_KEY=ark_... apps/api/load/k6.js
cd apps/web && E2E_API_KEY=<the web key> pnpm e2e                             # Playwright against the running stack
scripts/smoke.sh http://localhost:3000 ark_...                                 # staging smoke test
```

## Tech

```
apps/api/   Express 5: TypeScript (ESM, strict), Postgres 17 via pg, zod, pino, prom-client, Sentry, Anthropic SDK
  src/modules/runs/     schemas (event protocol), domain.ts (pure reducer and replay), chain.ts (hash chain),
                        repository (SQL), service (append transaction), routes
  src/modules/stream/   StreamHub (one LISTEN connection, fan-out, reconnect) and the SSE route
  src/modules/auth/, health/   hashed API keys; /healthz, /readyz, /metrics
  src/sdk/              RunClient for agents, Claude content-block adapter
  src/dev/demo-agent.ts the refund agent used for demos
apps/web/   Next.js 16 (App Router, React 19, Tailwind 4), server-rendered; writes via server actions
ops/prometheus/  scrape config, p95/p99 recording rules, alerts
scripts/         smoke.sh, backup.sh, restore.sh, backup-restore-test.sh
```

**Type safety:** TypeScript strict with `noUncheckedIndexedAccess`, and ESLint with typescript-eslint's type-checked rules. Every SQL query has a typed row shape. zod validates env, request bodies, the event protocol, and every API response the web app reads.

**Appending events:**

- **Ordering:** each append runs in one transaction that locks the run row (`FOR UPDATE`). It then assigns gapless sequence numbers, chains the hashes, saves the state snapshot and `NOTIFY`s, all at once. 20 concurrent appenders to one run produce one gapless chain (tested).
- **Dedupe:** event ids are unique per run (`UNIQUE (run_id, client_id)`). A retried batch returns the same result with the duplicates counted and nothing written twice.
- **Limits:** `MAX_EVENTS_PER_RUN` (10,000), 100 events per batch, 32 KB per tool input or output, and a 1 MB body.
- **Timeouts:** DB statements 10 s, the SDK's requests 10 s, Claude in the demo agent 60 s, and the web app's API calls 5 s. Streams close after `SSE_MAX_STREAM_MS` and the client reconnects with `Last-Event-ID`.
- **Database pool:** the API keeps up to `DB_POOL_MAX` (10) connections plus one `LISTEN` connection. Keep API replicas × 11 below Postgres `max_connections` (100 by default, so up to 8 replicas).
- **Indexes:** events are read through the `(run_id, seq)` primary key, runs through `(api_key_id, id)` and `(api_key_id, status, id)`, and the oldest pending approval through a partial index on `waiting_since`. `EXPLAIN` shows index scans for the run list and the event page.

**Operations:**

- **Shutdown:** SIGTERM fails readiness, waits for the load balancer, closes the streams and the `LISTEN` connection, drains requests, then closes the pool, all under `SHUTDOWN_TIMEOUT_MS`. Unhandled errors take the same path and exit 1. `docker compose stop` exits 0 for both apps (CI checks it).
- **Metrics:** latency histograms per route, `run_events_total{type}`, `approval_decisions_total`, `approval_wait_seconds`, `approvals_pending`, `approvals_oldest_pending_seconds`, `sse_clients`, and `dependency_up` for Postgres and the listener. Readiness checks only Postgres: with the listener down, writes still work and streams catch up on reconnect, so `EventListenerDown` alerts instead of pulling the API out of rotation.
- **What to watch:** `ops/prometheus/alerts.yml` covers the API down, the 5xx rate, p99 latency, readiness, the listener down (streams go stale), streams near the cap, the approval backlog, an approval waiting over an hour, and runs stalled without events. Run `docker compose --profile monitoring up` for Prometheus on :9090. Errors go to Sentry when `SENTRY_DSN` is set.
- **Rollback:** images are tagged with the git SHA, so a rollback redeploys the previous tag. Migrations are additive only (expand, then contract in a later release), so the previous image still runs against the new schema.
- **Backups:** `scripts/backup.sh` and `restore.sh` use `pg_dump` and `pg_restore`. `backup-restore-test.sh` restores into a scratch database and compares row counts per table. CI runs it.

**Security:** API keys are random, stored as SHA-256 hashes, and shown once. Rate limits apply per IP and per key, with tighter limits on run creation and decisions. CORS allows only `CORS_ORIGINS` (none by default). Authorization, cookie and Idempotency-Key headers are redacted from logs. Clients never see 5xx details. Containers run as non-root, read-only, with all capabilities dropped. The web app sets CSP with `frame-ancestors 'none'`, `X-Frame-Options` and `Referrer-Policy`, and React escapes all agent-supplied text.

**Measured** (API on the host, Postgres in Docker, MacBook, k6 for 45 s): 20 agent runs per second, each a create plus three event batches, alongside 50 readers. That is 18,066 requests at about 400 req/s with 0 failures. p95 was 8.2 ms for agent writes, 16.2 ms for reads, and 15.6 ms overall.

## Tradeoffs

- **No reviewer identity:** decisions record a free-text name (`REVIEWER_NAME` in the web app, `by` in the API). SSO and per-person roles are next.
- **No approval expiry:** a gate waits until someone decides. `ApprovalStale` alerts after an hour instead.
- **One key per team:** keys are not scoped to an agent or a role, so an agent's key could also call the decision endpoints. Separate agent and reviewer keys come next.
- **Snapshot per append:** the run's state is rewritten as JSON on every append. That keeps reads O(1), but a run with thousands of steps rewrites a large row. Fine up to the 10,000-event cap.
- **No Redis:** fan-out across API replicas uses Postgres `LISTEN/NOTIFY`, which is enough at this scale and needs no extra service.
- **Not run live:** the Claude assessment in the demo agent was exercised only through its canned fallback (no `ANTHROPIC_API_KEY` here). The adapter is unit-tested against Claude content blocks.
