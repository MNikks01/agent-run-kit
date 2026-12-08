import type { EventInput } from "./client.js";

/** The fields of a Claude Messages API content block this adapter reads; other block types are ignored. */
export interface ContentBlock {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: unknown;
}

const MAX_TEXT = 8_000;

/**
 * Maps one Claude response to run events: text becomes a message, each tool_use becomes a tool.call whose callId is
 * the tool_use id, so the matching tool.result can reuse it. The protocol stays model-agnostic; this is one adapter.
 */
export function eventsFromClaude(stepId: string, content: readonly ContentBlock[]): EventInput[] {
  return content.flatMap((b): EventInput[] => {
    if (b.type === "text" && b.text?.trim()) return [{ type: "message", stepId, role: "assistant", text: b.text.slice(0, MAX_TEXT) }];
    if (b.type === "tool_use" && b.id && b.name) return [{ type: "tool.call", stepId, callId: b.id, tool: b.name, input: b.input ?? {} }];
    return [];
  });
}

/** The tool.result for a tool_use block: pass `error` when the tool failed. */
export const toolResult = (stepId: string, callId: string, result: { output?: unknown; error?: string }): EventInput => ({
  type: "tool.result",
  stepId,
  callId,
  ...result,
});
