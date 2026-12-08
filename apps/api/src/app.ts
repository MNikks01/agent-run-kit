import express from "express";
import type pg from "pg";
import type { Config } from "./config.js";
import { bearerAuth, createBaseApp, finish, perMinute } from "./lib/http.js";
import { idempotency } from "./lib/idempotency.js";
import { createMetrics, type Metrics } from "./lib/metrics.js";
import { ApiKeyRepository } from "./modules/auth/repository.js";
import { healthRoutes } from "./modules/health/routes.js";
import type { RunState, StoredEvent } from "./modules/runs/domain.js";
import { RunRepository } from "./modules/runs/repository.js";
import { runRoutes } from "./modules/runs/routes.js";
import { RunService } from "./modules/runs/service.js";
import type { StreamHub } from "./modules/stream/hub.js";
import { streamRoutes } from "./modules/stream/routes.js";

export interface AppDeps {
  config: Pick<
    Config,
    | "LOG_LEVEL"
    | "RATE_LIMIT_PER_MINUTE"
    | "EVENT_RATE_LIMIT_PER_MINUTE"
    | "CREATE_RUN_RATE_LIMIT_PER_MINUTE"
    | "DECISION_RATE_LIMIT_PER_MINUTE"
    | "TRUST_PROXY"
    | "CORS_ORIGINS"
    | "MAX_EVENTS_PER_RUN"
    | "SSE_HEARTBEAT_MS"
    | "SSE_MAX_STREAM_MS"
  >;
  pool: pg.Pool;
  hub: StreamHub;
  metrics?: Metrics;
  /** True once shutdown has begun, so readiness fails while in-flight requests drain. */
  isShuttingDown?: () => boolean;
}

function recordMetrics(metrics: Metrics) {
  return (events: StoredEvent[], state: RunState) => {
    for (const e of events) {
      metrics.events.inc({ type: e.type });
      if (e.type !== "approval.decided") continue;
      const approval = state.steps.find((s) => s.id === e.data.stepId)?.approval;
      metrics.decisions.inc({ decision: approval?.status ?? "unknown" });
      if (approval) metrics.approvalWait.observe((Date.parse(e.createdAt) - Date.parse(approval.requestedAt)) / 1000);
    }
  };
}

/** Composition root: wires modules together. HTTP lives in routes, logic in services and the domain reducer, SQL in repositories. */
export function buildApp({ config, pool, hub, metrics = createMetrics(), isShuttingDown = () => false }: AppDeps) {
  const app = createBaseApp({
    logLevel: config.LOG_LEVEL,
    trustProxy: config.TRUST_PROXY,
    corsOrigins: config.CORS_ORIGINS,
    httpDuration: metrics.httpDuration,
  });
  const keys = new ApiKeyRepository(pool);
  const authenticate = bearerAuth((k) => keys.findActiveId(k));
  const runs = new RunRepository(pool);
  metrics.setPendingSource(() => runs.pendingStats());
  const perKey = (limit: number) => perMinute(limit, (_req, res) => `key:${res.locals.apiKeyId}`);

  app.use(healthRoutes({ metrics, isShuttingDown, ping: () => pool.query("SELECT 1") }));
  app.use(perMinute(config.RATE_LIMIT_PER_MINUTE));
  app.use(express.json({ limit: "1mb" }));
  app.use(
    runRoutes({
      repo: runs,
      service: new RunService(pool, runs, { maxEventsPerRun: config.MAX_EVENTS_PER_RUN, onCommitted: recordMetrics(metrics) }),
      authenticate,
      idempotency: idempotency(pool),
      createLimit: perKey(config.CREATE_RUN_RATE_LIMIT_PER_MINUTE),
      eventLimit: perKey(config.EVENT_RATE_LIMIT_PER_MINUTE),
      decisionLimit: perKey(config.DECISION_RATE_LIMIT_PER_MINUTE),
    }),
  );
  app.use(streamRoutes({ repo: runs, hub, authenticate, heartbeatMs: config.SSE_HEARTBEAT_MS, maxStreamMs: config.SSE_MAX_STREAM_MS }));
  return finish(app);
}
