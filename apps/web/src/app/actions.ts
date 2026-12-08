"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { apiPost, Id } from "@/lib/api";

export type FormState = { error: string | null };

const Decide = z.object({
  runId: Id,
  stepId: z.string().min(1).max(100),
  decision: z.enum(["approved", "rejected"]),
  reason: z.string().max(2_000).default(""),
});

/** The reviewer's name shown in the audit log; set REVIEWER_NAME per deployment (an SSO proxy would set it per user). */
const reviewer = () => process.env.REVIEWER_NAME || "web";

/** Approves or rejects a gated step. The API refuses a second decision with a 409, shown on the form. */
export async function decide(_prev: FormState, form: FormData): Promise<FormState> {
  const input = Decide.safeParse({
    runId: form.get("runId"),
    stepId: form.get("stepId"),
    decision: form.get("decision"),
    reason: form.get("reason") ?? "",
  });
  if (!input.success) return { error: "The form sent invalid data" };
  const { runId, stepId, decision, reason } = input.data;
  const res = await apiPost(`/v1/runs/${runId}/approvals/${encodeURIComponent(stepId)}`, { decision, reason, by: reviewer() });
  if (!res.ok) return { error: res.error };
  revalidatePath(`/runs/${runId}`);
  return { error: null };
}

export async function cancelRun(_prev: FormState, form: FormData): Promise<FormState> {
  const runId = Id.safeParse(form.get("runId"));
  if (!runId.success) return { error: "The form sent invalid data" };
  const res = await apiPost(`/v1/runs/${runId.data}/cancel`, { by: reviewer(), reason: "cancelled from the web console" });
  if (!res.ok) return { error: res.error };
  revalidatePath(`/runs/${runId.data}`);
  return { error: null };
}
