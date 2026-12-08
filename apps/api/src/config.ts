import { z } from "zod";

const ConfigSchema = z.object({
  DATABASE_URL: z.string().url(),
  HOST: z.string().default("0.0.0.0"),
  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(600),
  TRUST_PROXY: z.stringbool().default(false),
  /** Per-key limits. Appends are the hot path (an agent streams many small batches); creates and decisions are rarer. */
  EVENT_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(1200),
  CREATE_RUN_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(120),
  DECISION_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(60),
  /** Caps one run's log, so replay and audit export stay bounded. */
  MAX_EVENTS_PER_RUN: z.coerce.number().int().min(10).max(1_000_000).default(10_000),
  /** Open SSE streams per process; each holds a socket and wakes on every event of its run. */
  SSE_MAX_CLIENTS: z.coerce.number().int().min(1).max(100_000).default(500),
  SSE_HEARTBEAT_MS: z.coerce.number().int().min(1000).default(15_000),
  SSE_MAX_STREAM_MS: z.coerce
    .number()
    .int()
    .min(10_000)
    .default(30 * 60_000),
  DB_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  /** Server-side cap per SQL statement; a runaway query fails instead of holding a connection. */
  DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(100).default(10_000),
  /** Hard deadline for graceful shutdown before the process exits non-zero. */
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(1000).default(15_000),
  /** Comma-separated browser origins allowed by CORS; unset means no cross-origin access. */
  CORS_ORIGINS: z
    .string()
    .default("")
    .transform((s) =>
      s
        .split(",")
        .map((o) => o.trim())
        .filter(Boolean),
    )
    .pipe(z.array(z.url())),
  /** Error tracking is off unless a Sentry DSN is set. */
  SENTRY_DSN: z.url().optional(),
  APP_ENV: z.enum(["development", "staging", "production"]).default("development"),
  /** Release identifier for error tracking; CI sets it to the git SHA. */
  GIT_SHA: z.string().max(64).optional(),
});

export type Config = z.infer<typeof ConfigSchema>;

// Compose passes unset optional variables as "", which must mean "not configured".
const present = (env: NodeJS.ProcessEnv) => Object.fromEntries(Object.entries(env).filter(([, v]) => v !== ""));

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = ConfigSchema.safeParse(present(env));
  if (!parsed.success) throw new Error(`Invalid configuration: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

const DemoSchema = z.object({
  API_URL: z.url().default("http://localhost:3000"),
  API_KEY: z.string().min(1),
  /** Optional: with a key the demo agent's "assess" step asks Claude; without one it uses a canned answer. */
  ANTHROPIC_API_KEY: z.string().optional(),
  DEMO_MODEL: z.string().default("claude-opus-5-5"),
  LLM_TIMEOUT_MS: z.coerce.number().int().min(1000).default(60_000),
  /** The demo agent's step delay, so a person can watch the timeline fill in. */
  DEMO_STEP_DELAY_MS: z.coerce.number().int().min(0).default(800),
});
export type DemoConfig = z.infer<typeof DemoSchema>;

export function loadDemoConfig(env: NodeJS.ProcessEnv = process.env): DemoConfig {
  const parsed = DemoSchema.safeParse(present(env));
  if (!parsed.success) throw new Error(`Invalid configuration: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}
