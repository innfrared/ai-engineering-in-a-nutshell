import { HumanMessage } from "@langchain/core/messages";
import { Command } from "@langchain/langgraph";
import type { Source } from "../rag/sources.ts";
import type { ApprovalDecision, PendingAction, Route, Workflow } from "./workflow.ts";

export type AssistantResult =
  | { status: "done"; threadId: string; route: Route | undefined; answer: string; sources: Source[]; verification: { ok: boolean; problem: string | null } | null }
  | { status: "awaiting_approval"; threadId: string; route: Route | undefined; actions: PendingAction[] };

/** Bounds the agent loop: classify, a few agent/tool rounds, answer. */
const RECURSION_LIMIT = 16;

/**
 * Runs the workflow for one thread until it finishes or pauses for approval. A thread is a
 * conversation: its state lives in the checkpointer, so a later call (another HTTP request, even
 * another process) can resume it with a decision.
 */
export async function runAssistant(workflow: Workflow, threadId: string, input: { message: string } | { decision: ApprovalDecision }): Promise<AssistantResult> {
  const config = { configurable: { thread_id: threadId }, recursionLimit: RECURSION_LIMIT };
  if ("message" in input) await workflow.invoke({ messages: [new HumanMessage(input.message)] }, config);
  else await workflow.invoke(new Command({ resume: input.decision }) as Parameters<Workflow["invoke"]>[0], config);

  const snapshot = await workflow.getState(config);
  const interrupts = snapshot.tasks.flatMap((t) => t.interrupts ?? []);
  const values = snapshot.values as { route?: Route; answer?: string; sources?: Source[]; verification?: { ok: boolean; problem: string | null } | null };
  if (interrupts.length > 0) {
    const actions = interrupts.flatMap((i) => (i.value as { actions: PendingAction[] }).actions);
    return { status: "awaiting_approval", threadId, route: values.route, actions };
  }
  return { status: "done", threadId, route: values.route, answer: values.answer ?? "", sources: values.sources ?? [], verification: values.verification ?? null };
}

/** True when the thread is paused waiting for a human decision. */
export async function isAwaitingApproval(workflow: Workflow, threadId: string): Promise<boolean> {
  const snapshot = await workflow.getState({ configurable: { thread_id: threadId } });
  return snapshot.tasks.some((t) => (t.interrupts ?? []).length > 0);
}
