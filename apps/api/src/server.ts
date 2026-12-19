import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import pino from "pino";
import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { initErrorTracking } from "./lib/errors.js";
import { applyServerTimeouts, closeServer, installShutdown } from "./lib/lifecycle.js";
import { createMetrics } from "./lib/metrics.js";
import { migrate } from "./lib/migrate.js";
import { createPool } from "./lib/pool.js";
import { StreamHub } from "./modules/stream/hub.js";

const config = loadConfig();
const log = pino({ level: config.LOG_LEVEL });
initErrorTracking({ dsn: config.SENTRY_DSN, environment: config.APP_ENV, release: config.GIT_SHA });
const pool = createPool(config, log, "agent-run-kit-api");
await migrate(pool);

const metrics = createMetrics();
const hub = new StreamHub({
  connect: () => new pg.Client({ connectionString: config.DATABASE_URL, application_name: "agent-run-kit-listen", keepAlive: true }),
  log,
  maxClients: config.SSE_MAX_CLIENTS,
  onListening: (up) => metrics.dependencyUp.set({ dependency: "postgres_listen" }, up ? 1 : 0),
  onClients: (n) => metrics.sseClients.set(n),
});
await hub.start();

let isShuttingDown = () => false;
const app = buildApp({ config, pool, hub, metrics, isShuttingDown: () => isShuttingDown() });
const server = app.listen(config.PORT, config.HOST, (err) => {
  // Express 5 hands a failed listen to this callback instead of throwing.
  if (err) throw err;
  log.info({ port: config.PORT, env: config.APP_ENV }, "listening");
});
applyServerTimeouts(server);

({ isShuttingDown } = installShutdown(log, config.SHUTDOWN_TIMEOUT_MS, [
  // Readiness now fails; give the load balancer a moment to stop routing here before closing.
  () => sleep(Math.min(2_000, config.SHUTDOWN_TIMEOUT_MS / 4)),
  // Open event streams never go idle, so end them first or server.close would wait for the deadline.
  () => hub.close(),
  () => closeServer(server),
  () => pool.end(),
]));
