import { AIMessage, type BaseMessage } from "@langchain/core/messages";
import { RunnableLambda } from "@langchain/core/runnables";
import { tool } from "@langchain/core/tools";
import { MemorySaver } from "@langchain/langgraph";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { runAssistant } from "../../src/langchain/assistant.ts";
import { buildWorkflow, UNVERIFIED_TOOL_ANSWER, type Route } from "../../src/langchain/workflow.ts";
import { UNVERIFIED_DOCS_ANSWER } from "../../src/rag/answer.ts";
import { createApp } from "../../src/server/app.ts";

/** Scripted models: the route comes from the message text; the agent asks for a tool until it has seen a result. */
function setup(options: { check?: Parameters<typeof buildWorkflow>[0]["check"] } = {}) {
  const executed: string[] = [];
  const ragCalls: string[] = [];
  const lastText = (m: BaseMessage[]) => String(m.filter((x) => x.getType() === "human").at(-1)?.content ?? "");
  const models = {
    classifier: RunnableLambda.from(async (m: BaseMessage[]) => {
      const text = lastText(m);
      const route: Route = /save|note|time/i.test(text) ? "tool" : /pod|kubernetes/i.test(text) ? "docs" : "chat";
      return { route, reason: "scripted" };
    }),
    agent: RunnableLambda.from(async (m: BaseMessage[]) => {
      const toolResult = m.filter((x) => x.getType() === "tool").at(-1);
      if (toolResult) return new AIMessage(`Done: ${toolResult.content}`);
      const name = /save|note/i.test(lastText(m)) ? "add_document" : "get_time";
      const args = name === "add_document" ? { title: "Tip", content: "text" } : { zone: "Asia/Tokyo" };
      return new AIMessage({ content: "", tool_calls: [{ id: "call_1", name, args, type: "tool_call" }] });
    }),
    chat: RunnableLambda.from(async () => new AIMessage("Hello!")),
  };
  const getTime = tool(async () => (executed.push("get_time"), "07:00"), { name: "get_time", description: "time", schema: z.object({ zone: z.string() }) });
  const addDocument = tool(async () => (executed.push("add_document"), "stored"), { name: "add_document", description: "write", schema: z.object({ title: z.string(), content: z.string() }) });
  const rag = RunnableLambda.from(async ({ question }: { question: string }) => (ragCalls.push(question), { answer: "30 seconds [1]", sources: [] }));
  const workflow = buildWorkflow({ models, rag, readTools: [getTime], writeTools: [addDocument], checkpointer: new MemorySaver(), topic: "Kubernetes", ...options });
  return { workflow, executed, ragCalls };
}

describe("LangGraph workflow", () => {
  it("routes documentation questions to RAG and small talk to chat", async () => {
    const { workflow, ragCalls } = setup();
    expect(await runAssistant(workflow, "t1", { message: "What is a pod grace period?" })).toMatchObject({ status: "done", route: "docs", answer: "30 seconds [1]" });
    expect(ragCalls).toEqual(["What is a pod grace period?"]);
    expect(await runAssistant(workflow, "t2", { message: "hi there" })).toMatchObject({ status: "done", route: "chat", answer: "Hello!" });
  });

  it("runs read-only tools without asking", async () => {
    const { workflow, executed } = setup();
    expect(await runAssistant(workflow, "t3", { message: "What time is it in Tokyo?" })).toMatchObject({ status: "done", route: "tool", answer: "Done: 07:00" });
    expect(executed).toEqual(["get_time"]);
  });

  it("pauses before a write, and runs it only after approval", async () => {
    const { workflow, executed } = setup();
    const paused = await runAssistant(workflow, "t4", { message: "Save a note about probes" });
    expect(paused).toEqual({ status: "awaiting_approval", threadId: "t4", route: "tool", actions: [{ id: "call_1", name: "add_document", args: { title: "Tip", content: "text" } }] });
    expect(executed).toEqual([]);

    expect(await runAssistant(workflow, "t4", { decision: { approved: true } })).toMatchObject({ status: "done", answer: "Done: stored" });
    expect(executed).toEqual(["add_document"]);
  });

  it("does not run a rejected write and tells the agent why", async () => {
    const { workflow, executed } = setup();
    await runAssistant(workflow, "t5", { message: "Save a note about probes" });
    const done = await runAssistant(workflow, "t5", { decision: { approved: false, comment: "not now" } });
    expect(executed).toEqual([]);
    expect(done).toMatchObject({ status: "done", answer: "Done: The user rejected this action: not now." });
  });

  it("exposes the approval flow over HTTP", async () => {
    const { workflow, executed } = setup();
    const http = createApp({ assistant: workflow });
    const post = (path: string, body: unknown) => http.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

    const paused = await (await post("/assistant", { threadId: "h1", message: "Save a note" })).json();
    expect(paused.status).toBe("awaiting_approval");
    expect((await post("/assistant", { threadId: "h1", message: "another" })).status).toBe(409);
    expect((await post("/assistant/h1/decision", { approved: true })).status).toBe(200);
    expect(executed).toEqual(["add_document"]);
    expect((await post("/assistant/h1/decision", { approved: true })).status).toBe(404);
  });

  it("withholds a docs answer that fails verification and drops it from the thread", async () => {
    const reject = async () => ({ ok: false, problem: "not in the sources", costUSD: 0, latencyMs: 0 });
    const { workflow } = setup({ check: { docs: reject, tools: reject } });
    const r = await runAssistant(workflow, "v1", { message: "What is a pod grace period?" });
    expect(r).toMatchObject({ status: "done", answer: UNVERIFIED_DOCS_ANSWER, verification: { ok: false } });
    const history = (await workflow.getState({ configurable: { thread_id: "v1" } })).values.messages as BaseMessage[];
    expect(history.map((m) => String(m.content))).not.toContain("30 seconds [1]");
  });

  it("sends a rejected tool answer back to the agent once, with the tool results as evidence", async () => {
    const evidence: string[][] = [];
    const oks = [false, true];
    const tools = async (input: { evidence: { content: string }[] }) => (evidence.push(input.evidence.map((e) => e.content)), { ok: oks.shift()!, problem: "Use the tool result.", costUSD: 0, latencyMs: 0 });
    const { workflow } = setup({ check: { docs: tools, tools } });
    expect(await runAssistant(workflow, "v2", { message: "What time is it in Tokyo?" })).toMatchObject({ answer: "Done: 07:00", verification: { ok: true } });
    expect(evidence).toEqual([["07:00"], ["07:00"]]);

    const { workflow: strict } = setup({ check: { docs: tools, tools: async () => ({ ok: false, problem: "no", costUSD: 0, latencyMs: 0 }) } });
    expect(await runAssistant(strict, "v3", { message: "What time is it in Tokyo?" })).toMatchObject({ answer: UNVERIFIED_TOOL_ANSWER });
  });
});
