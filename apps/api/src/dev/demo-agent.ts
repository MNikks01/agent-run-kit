// A refund agent that drives the protocol end to end: plan, a tool call that fails and is retried, an assessment
// (Claude when ANTHROPIC_API_KEY is set, a canned answer otherwise), an approval gate before money moves, and a result.
// Usage: API_KEY=ark_... node dist/dev/demo-agent.js
import { setTimeout as sleep } from "node:timers/promises";
import Anthropic from "@anthropic-ai/sdk";
import { loadDemoConfig } from "../config.js";
import { eventsFromClaude, toolResult } from "../sdk/anthropic.js";
import { RunClient, type EventInput } from "../sdk/client.js";

const cfg = loadDemoConfig();
const client = new RunClient({ baseUrl: cfg.API_URL, apiKey: cfg.API_KEY });
const order = { id: "ORD-1042", amount: 4999, currency: "INR", customer: "cust_77", reason: "Item arrived damaged" };
const pause = () => sleep(cfg.DEMO_STEP_DELAY_MS);

async function assess(stepId: string): Promise<EventInput[]> {
  const canned = [{ type: "text", text: `Damage claim within 30 days and under the ₹10,000 auto-refund limit: recommend a full refund.` }];
  if (!cfg.ANTHROPIC_API_KEY) return eventsFromClaude(stepId, canned);
  try {
    const claude = new Anthropic({ apiKey: cfg.ANTHROPIC_API_KEY, timeout: cfg.LLM_TIMEOUT_MS, maxRetries: 2 });
    const res = await claude.messages.create({
      model: cfg.DEMO_MODEL,
      max_tokens: 300,
      messages: [{ role: "user", content: `In two sentences, should support refund this order? ${JSON.stringify(order)}` }],
    });
    return eventsFromClaude(stepId, res.content);
  } catch (err) {
    console.warn("Claude call failed, using the canned assessment:", err instanceof Error ? err.message : err);
    return eventsFromClaude(stepId, canned);
  }
}

const run = await client.createRun({
  title: `Refund ${order.id}`,
  agent: "refund-assistant",
  plan: [
    { id: "lookup", title: "Look up the order" },
    { id: "assess", title: "Assess the refund" },
    { id: "refund", title: "Issue the refund" },
    { id: "notify", title: "Email the customer" },
  ],
});
console.log(`run ${run.id} started`);

await client.emit(
  run.id,
  { type: "step.started", stepId: "lookup" },
  { type: "tool.call", stepId: "lookup", callId: "lookup-1", tool: "lookup_order", input: { orderId: order.id } },
);
await pause();
await client.emit(run.id, toolResult("lookup", "lookup-1", { error: "orders service timed out" }), {
  type: "step.retrying",
  stepId: "lookup",
  reason: "orders service timed out",
});
await pause();
await client.emit(run.id, { type: "tool.call", stepId: "lookup", callId: "lookup-2", tool: "lookup_order", input: { orderId: order.id } });
await pause();
await client.emit(run.id, toolResult("lookup", "lookup-2", { output: order }), {
  type: "step.completed",
  stepId: "lookup",
  output: { found: true },
});

await client.emit(run.id, { type: "step.started", stepId: "assess" });
await client.emit(run.id, ...(await assess("assess")), { type: "step.completed", stepId: "assess" });
await pause();

await client.emit(run.id, {
  type: "approval.requested",
  stepId: "refund",
  title: `Refund ₹${order.amount} to ${order.customer}`,
  detail: `Order ${order.id}: ${order.reason}. Money leaves the account once approved.`,
  risk: "high",
});
console.log(`run ${run.id}: waiting for a human decision on "refund"`);
const decision = await client.waitForDecision(run.id, "refund");
if (decision.status !== "approved") {
  console.log(`run ${run.id}: refund ${decision.status}`);
  if (decision.status === "rejected")
    await client.emit(run.id, { type: "run.completed", output: { refunded: false, reason: decision.reason ?? "" } });
  process.exit(0);
}

await client.emit(
  run.id,
  { type: "step.started", stepId: "refund" },
  { type: "tool.call", stepId: "refund", callId: "refund-1", tool: "issue_refund", input: { orderId: order.id, amount: order.amount } },
);
await pause();
await client.emit(run.id, toolResult("refund", "refund-1", { output: { refundId: "rf_9001" } }), {
  type: "step.completed",
  stepId: "refund",
});
await client.emit(
  run.id,
  { type: "step.started", stepId: "notify" },
  { type: "tool.call", stepId: "notify", callId: "email-1", tool: "send_email", input: { to: order.customer, template: "refund_issued" } },
  toolResult("notify", "email-1", { output: { queued: true } }),
  { type: "step.completed", stepId: "notify" },
  { type: "run.completed", output: { refunded: true, refundId: "rf_9001" } },
);
console.log(`run ${run.id} completed`);
