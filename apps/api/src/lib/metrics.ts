import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from "prom-client";

/** Process, per-route latency, per-dependency health and run metrics. One registry per process. */
export function createMetrics() {
  const registry = new Registry();
  collectDefaultMetrics({ register: registry });
  const httpDuration = new Histogram({
    name: "http_request_duration_seconds",
    help: "HTTP request duration",
    labelNames: ["method", "route", "status_code"],
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [registry],
  });
  const dependencyUp = new Gauge({
    name: "dependency_up",
    help: "1 if the last call to the dependency succeeded",
    labelNames: ["dependency"],
    registers: [registry],
  });
  const dependencyLatency = new Histogram({
    name: "dependency_latency_seconds",
    help: "Latency of calls to a dependency",
    labelNames: ["dependency"],
    buckets: [0.005, 0.01, 0.05, 0.1, 0.5, 1, 5, 30],
    registers: [registry],
  });

  /** Times a call to a dependency and records whether it succeeded. */
  async function track<T>(dependency: string, fn: () => Promise<T>): Promise<T> {
    const end = dependencyLatency.startTimer({ dependency });
    try {
      const result = await fn();
      dependencyUp.set({ dependency }, 1);
      return result;
    } catch (err) {
      dependencyUp.set({ dependency }, 0);
      throw err;
    } finally {
      end();
    }
  }

  const events = new Counter({ name: "run_events_total", help: "Events stored, by type", labelNames: ["type"], registers: [registry] });
  const decisions = new Counter({
    name: "approval_decisions_total",
    help: "Human approval decisions",
    labelNames: ["decision"],
    registers: [registry],
  });
  const approvalWait = new Histogram({
    name: "approval_wait_seconds",
    help: "Time from an approval request to the human decision",
    buckets: [5, 30, 60, 300, 900, 3600, 4 * 3600, 24 * 3600],
    registers: [registry],
  });
  const sseClients = new Gauge({ name: "sse_clients", help: "Open event streams", registers: [registry] });

  // Read from Postgres at scrape time, so the backlog is right across replicas and restarts.
  let pending: () => Promise<{ count: number; oldestSeconds: number }> = () => Promise.resolve({ count: 0, oldestSeconds: 0 });
  new Gauge({
    name: "approvals_pending",
    help: "Approval requests waiting for a human",
    registers: [registry],
    async collect() {
      this.set((await pending().catch(() => ({ count: 0 }))).count);
    },
  });
  new Gauge({
    name: "approvals_oldest_pending_seconds",
    help: "Age of the oldest run waiting for a human decision",
    registers: [registry],
    async collect() {
      this.set((await pending().catch(() => ({ oldestSeconds: 0 }))).oldestSeconds);
    },
  });
  const setPendingSource = (fn: typeof pending) => void (pending = fn);

  return { registry, httpDuration, track, dependencyUp, events, decisions, approvalWait, sseClients, setPendingSource };
}

export type Metrics = ReturnType<typeof createMetrics>;
