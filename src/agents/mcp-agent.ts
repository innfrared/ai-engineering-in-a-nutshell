import { join } from "node:path";
import { MultiServerMCPClient } from "@langchain/mcp-adapters";
import { HumanMessage, type BaseMessage } from "@langchain/core/messages";
import type { ChatOpenAI } from "@langchain/openai";
import { createAgent, toolCallLimitMiddleware } from "langchain";
import { PROJECT_ROOT } from "../config/paths.ts";

const SYSTEM_PROMPT = `You answer questions about Kubernetes using the kubernetes-docs tools.
- Break a multi-part question into focused sub-questions and use one tool call per sub-question; do not repeat a call you have already made.
- Prefer ask_question for answers and search_documents to locate material.
- Answer only from what the tools returned, keep the citations' page names, and say which part you could not answer if a tool limit stops you.`;

const FINAL_ANSWER_PROMPT = "The tool-call limit has been reached. Answer the original question now, using only the tool results above. For any part those results do not cover, say plainly that you could not look it up.";

export interface McpAgentOptions {
  llm: ChatOpenAI;
  /** Hard cap on tool calls per question; further calls are refused and the model must answer with what it has. */
  maxToolCalls: number;
  /** Environment for the MCP server process (e.g. PROVIDER=local). */
  serverEnv?: Record<string, string>;
}

export interface AgentAnswer {
  /** The model's answer, with a note appended when it cites links no tool returned. */
  answer: string;
  /** Links in the answer that never appeared in a tool result: likely invented. */
  ungroundedLinks: string[];
  toolCalls: { name: string; args: unknown }[];
  /** Calls the cap refused. */
  blockedCalls: number;
  messages: BaseMessage[];
}

/**
 * An agent whose only tools come from the MCP server, started over stdio exactly as Claude Code
 * starts it. The tool-call cap is LangChain's toolCallLimitMiddleware.
 */
export async function createMcpAgent(options: McpAgentOptions) {
  const client = new MultiServerMCPClient({
    mcpServers: {
      "kubernetes-docs": {
        transport: "stdio",
        command: process.execPath,
        args: [`--env-file-if-exists=${join(PROJECT_ROOT, ".env")}`, join(PROJECT_ROOT, "src/mcp/main.ts")],
        env: { ...(process.env as Record<string, string>), ...options.serverEnv },
        stderr: "ignore",
      },
    },
  });
  const tools = await client.getTools();
  const agent = createAgent({
    model: options.llm,
    tools,
    systemPrompt: SYSTEM_PROMPT,
    middleware: [toolCallLimitMiddleware({ runLimit: options.maxToolCalls })],
  });

  return {
    tools: tools.map((t) => t.name),
    async ask(question: string): Promise<AgentAnswer> {
      const result = await agent.invoke({ messages: [{ role: "user", content: question }] }, { recursionLimit: 4 * options.maxToolCalls + 6 });
      const messages: BaseMessage[] = [...result.messages];
      // When the cap stops the run, it can end on the limit notice instead of an answer. Ask once
      // more, without tools, so the user still gets what the allowed calls found.
      const last = messages.at(-1);
      if (!last || last.getType() !== "ai" || !String(last.content).trim()) {
        messages.push(await options.llm.invoke([...messages, new HumanMessage(FINAL_ANSWER_PROMPT)]));
      }
      const toolCalls = messages.flatMap((m) => (m.getType() === "ai" ? ((m as { tool_calls?: { name: string; args: unknown }[] }).tool_calls ?? []) : []));
      const toolOutputs = messages.filter((m) => m.getType() === "tool").map((m) => String(m.content));
      const blockedCalls = toolOutputs.filter((t) => /tool call limit/i.test(t)).length;
      const modelAnswer = String(messages.at(-1)?.content ?? "");
      const ungroundedLinks = findUngroundedLinks(modelAnswer, toolOutputs);
      const answer = ungroundedLinks.length
        ? `${modelAnswer}\n\nNote: ${ungroundedLinks.length} link(s) above did not come from the documentation tools and may be wrong: ${ungroundedLinks.join(", ")}`
        : modelAnswer;
      return { answer, ungroundedLinks, toolCalls: toolCalls.map((c) => ({ name: c.name, args: c.args })), blockedCalls, messages };
    },
    close: () => client.close(),
  };
}

/**
 * Output guard for the agent's final answer: every link must have appeared in some tool result.
 * A model that runs out of tool calls, or skips them, tends to fill gaps from memory and invent
 * plausible citations; this catches that without trusting the model.
 */
export function findUngroundedLinks(answer: string, toolOutputs: string[]): string[] {
  const seen = new Set(toolOutputs.flatMap((t) => t.match(/https?:\/\/[^\s)>\]"']+/g) ?? []).map(normalize));
  const links = [...new Set((answer.match(/https?:\/\/[^\s)>\]"']+/g) ?? []).map((l) => l.replace(/[.,;:]+$/, "")))];
  return links.filter((l) => !seen.has(normalize(l)));
}

const normalize = (url: string) => url.replace(/[.,;:]+$/, "").replace(/#.*$/, "").replace(/\/$/, "");
