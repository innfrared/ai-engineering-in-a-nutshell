import { AIMessage, HumanMessage, SystemMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import type { Runnable } from "@langchain/core/runnables";
import type { StructuredToolInterface } from "@langchain/core/tools";
import { Annotation, END, interrupt, messagesStateReducer, START, StateGraph, type BaseCheckpointSaver } from "@langchain/langgraph";
import { ToolNode } from "@langchain/langgraph/prebuilt";
import type { ChatOpenAI } from "@langchain/openai";
import { z } from "zod";
import type { Source } from "../rag/sources.ts";

export const ROUTES = ["docs", "tool", "chat"] as const;
export type Route = (typeof ROUTES)[number];

const Classification = z.object({
  route: z.enum(ROUTES),
  reason: z.string().describe("One short sentence"),
});

const CLASSIFY_PROMPT = `Route the user's message to one handler:
- docs: a question about Kubernetes concepts, objects or behaviour that documentation can answer
- tool: the current weather in a city, the current time in a place, or a request to save or add a note to the knowledge base
- chat: greetings, thanks, or anything else`;

const AGENT_PROMPT = `You can call tools for the weather, the time, and to add notes to the knowledge base. Use them when the request needs them, then answer briefly with the results. If an action is rejected by the user, say so and do not retry it.`;

export interface PendingAction {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface ApprovalDecision {
  approved: boolean;
  comment?: string;
}

const State = Annotation.Root({
  messages: Annotation<BaseMessage[]>({ reducer: messagesStateReducer, default: () => [] }),
  route: Annotation<Route | undefined>(),
  answer: Annotation<string>(),
  sources: Annotation<Source[]>({ reducer: (_, next) => next, default: () => [] }),
});
type WorkflowState = typeof State.State;

/** The three model roles in the workflow. Built from one chat model in production; scripted in tests. */
export interface WorkflowModels {
  classifier: Runnable<BaseMessage[], { route: Route; reason: string }>;
  /** The chat model with every tool bound to it. */
  agent: Runnable<BaseMessage[], AIMessage>;
  chat: Runnable<BaseMessage[], AIMessage>;
}

export function workflowModels(llm: ChatOpenAI, tools: StructuredToolInterface[]): WorkflowModels {
  return {
    classifier: llm.withStructuredOutput(Classification, { name: "classification" }) as WorkflowModels["classifier"],
    agent: llm.bindTools(tools) as unknown as WorkflowModels["agent"],
    chat: llm as unknown as WorkflowModels["chat"],
  };
}

export interface WorkflowDependencies {
  models: WorkflowModels;
  /** The LangChain RAG chain: { question } → { answer, sources }. */
  rag: Runnable<{ question: string }, { answer: string; sources: Source[] }>;
  readTools: StructuredToolInterface[];
  writeTools: StructuredToolInterface[];
  checkpointer: BaseCheckpointSaver;
}

const lastAI = (state: WorkflowState) => [...state.messages].reverse().find((m): m is AIMessage => m instanceof AIMessage || m.getType() === "ai") as AIMessage | undefined;
const lastHuman = (state: WorkflowState) => String([...state.messages].reverse().find((m) => m.getType() === "human")?.content ?? "");

/**
 * classify → docs (RAG) | tool (agent loop) | chat → answer.
 * In the tool branch, any call to a write tool goes through the approval node first. It pauses the
 * graph with interrupt(); the checkpointer keeps the paused state, so the decision can arrive later,
 * from another request, and the run resumes where it stopped.
 */
export function buildWorkflow(deps: WorkflowDependencies) {
  const writeNames = new Set(deps.writeTools.map((t) => t.name));
  const allTools = [...deps.readTools, ...deps.writeTools];
  const { classifier, agent, chat } = deps.models;

  const graph = new StateGraph(State)
    .addNode("classify", async (state) => {
      const { route } = await classifier.invoke([new SystemMessage(CLASSIFY_PROMPT), new HumanMessage(lastHuman(state))]);
      return { route };
    })
    .addNode("rag", async (state) => {
      const { answer, sources } = await deps.rag.invoke({ question: lastHuman(state) });
      return { answer, sources, messages: [new AIMessage(answer)] };
    })
    .addNode("chat", async (state) => {
      const reply = await chat.invoke([new SystemMessage("You are a helpful assistant for Kubernetes documentation. Answer briefly."), ...state.messages]);
      return { answer: String(reply.content), messages: [reply] };
    })
    .addNode("agent", async (state) => {
      const reply = await agent.invoke([new SystemMessage(AGENT_PROMPT), ...state.messages]);
      return { messages: [reply], answer: String(reply.content ?? "") };
    })
    .addNode("approve", async (state) => {
      const calls = lastAI(state)?.tool_calls ?? [];
      const actions: PendingAction[] = calls.filter((c) => writeNames.has(c.name)).map((c) => ({ id: c.id!, name: c.name, args: c.args }));
      // Pauses here until resumed with Command({ resume: ApprovalDecision }).
      const decision = interrupt<{ actions: PendingAction[] }, ApprovalDecision>({ actions });
      if (decision.approved) return {};
      // Rejected: answer every pending call with a refusal instead of running it.
      return {
        messages: calls.map((c) => new ToolMessage({ tool_call_id: c.id!, content: `The user rejected this action${decision.comment ? `: ${decision.comment}` : ""}.` })),
      };
    })
    .addNode("tools", new ToolNode(allTools))
    .addEdge(START, "classify")
    .addConditionalEdges("classify", (state) => state.route ?? "chat", { docs: "rag", tool: "agent", chat: "chat" })
    .addEdge("rag", END)
    .addEdge("chat", END)
    .addConditionalEdges(
      "agent",
      (state) => {
        const calls = lastAI(state)?.tool_calls ?? [];
        if (calls.length === 0) return "done";
        return calls.some((c) => writeNames.has(c.name)) ? "approve" : "tools";
      },
      { done: END, approve: "approve", tools: "tools" },
    )
    .addConditionalEdges("approve", (state) => (state.messages.at(-1)?.getType() === "tool" ? "agent" : "tools"), { agent: "agent", tools: "tools" })
    .addEdge("tools", "agent");

  return graph.compile({ checkpointer: deps.checkpointer });
}

export type Workflow = ReturnType<typeof buildWorkflow>;
