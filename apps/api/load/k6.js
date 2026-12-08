// k6 run -e BASE_URL=http://localhost:3000 -e API_KEY=ark_... apps/api/load/k6.js
// Agents emitting events into their own runs, plus reviewers reading runs, state and the event log.
import http from "k6/http";
import { check, sleep } from "k6";

const BASE = __ENV.BASE_URL || "http://localhost:3000";
const AUTH = { headers: { authorization: `Bearer ${__ENV.API_KEY}`, "content-type": "application/json" } };

export const options = {
  scenarios: {
    agents: { executor: "constant-arrival-rate", exec: "agent", rate: 20, timeUnit: "1s", duration: "40s", preAllocatedVUs: 40 },
    readers: {
      executor: "ramping-vus",
      exec: "read",
      stages: [
        { duration: "10s", target: 50 },
        { duration: "30s", target: 50 },
        { duration: "5s", target: 0 },
      ],
    },
  },
  thresholds: {
    http_req_failed: ["rate<0.01"],
    "http_req_duration{scenario:agents}": ["p(95)<300"],
    "http_req_duration{scenario:readers}": ["p(95)<300"],
  },
};

const post = (path, body) => http.post(`${BASE}${path}`, JSON.stringify(body), AUTH);
const id = () => `${Date.now()}-${Math.random().toString(36).slice(2)}`;

export function setup() {
  const runId = post("/v1/runs", {
    title: "k6 baseline",
    agent: "k6",
    plan: [
      { id: "a", title: "A" },
      { id: "b", title: "B" },
    ],
  }).json("id");
  post(`/v1/runs/${runId}/events`, {
    events: [
      { id: id(), type: "step.started", stepId: "a", title: "A" },
      { id: id(), type: "message", stepId: "a", role: "assistant", text: "hello" },
      { id: id(), type: "step.completed", stepId: "a" },
    ],
  });
  return { runId };
}

// One short agent run per iteration: create, three event batches, complete.
export function agent() {
  const r = post("/v1/runs", { title: "k6 run", agent: "k6" });
  check(r, { "create 201": (x) => x.status === 201 });
  const runId = r.json("id");
  const batches = [
    [
      { id: id(), type: "step.started", stepId: "s1", title: "Work" },
      { id: id(), type: "tool.call", stepId: "s1", callId: "c1", tool: "t", input: { q: 1 } },
    ],
    [
      { id: id(), type: "tool.result", stepId: "s1", callId: "c1", output: { ok: true } },
      { id: id(), type: "step.completed", stepId: "s1" },
    ],
    [{ id: id(), type: "run.completed", output: { ok: true } }],
  ];
  for (const events of batches) check(post(`/v1/runs/${runId}/events`, { events }), { "append 200": (x) => x.status === 200 });
}

export function read(data) {
  const res = http.batch([
    ["GET", `${BASE}/v1/runs/${data.runId}`, null, AUTH],
    ["GET", `${BASE}/v1/runs/${data.runId}/events?limit=100`, null, AUTH],
    ["GET", `${BASE}/v1/runs/${data.runId}/state?at=2`, null, AUTH],
    ["GET", `${BASE}/v1/runs?limit=20`, null, AUTH],
  ]);
  res.forEach((r, i) => check(r, { [`read ${i} 200`]: (x) => x.status === 200 }));
  sleep(0.5); // think time
}
