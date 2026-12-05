import type { ChatCompletionMessageParam, ChatCompletionMessageToolCall } from "openai/resources/chat/completions";
import { z } from "zod";
import type { Provider } from "../lib/config.ts";
import { chat } from "../lib/llm.ts";
import { toOpenAITool, ToolError, type Tool } from "./tools.ts";

export const DEFAULT_SYSTEM = "You are a helpful assistant. Use the tools for weather and time questions; never guess those values.";

export interface ToolCallRecord {
  name: string;
  args: unknown;
  result?: unknown;
  error?: string;
}

export interface AgentResult {
  answer: string;
  stopReason: "answer" | "max_steps";
  toolCalls: ToolCallRecord[];
  steps: number;
  costUSD: number;
  latencyMs: number;
  messages: ChatCompletionMessageParam[];
}

/**
 * Model ↔ tools loop: call the model; if it asks for tools, run them (concurrently) and send the
 * results back; repeat until it answers in text or `maxSteps` model calls have been made.
 * Every failure (unknown tool, bad arguments, tool error) becomes a tool result the model can
 * read and recover from, rather than an exception that kills the conversation.
 */
export async function runAgent(
  p: Provider,
  userMessage: string,
  opts: { tools: Tool[]; system?: string; maxSteps?: number; tag?: string },
): Promise<AgentResult> {
  const { tools, system = DEFAULT_SYSTEM, maxSteps = 5 } = opts;
  const byName = new Map(tools.map((t) => [t.name, t]));
  const toolDefs = tools.map(toOpenAITool);
  const messages: ChatCompletionMessageParam[] = [
    { role: "system", content: system },
    { role: "user", content: userMessage },
  ];
  const toolCalls: ToolCallRecord[] = [];
  let costUSD = 0;
  let latencyMs = 0;

  for (let step = 1; step <= maxSteps; step++) {
    const r = await chat(p, { messages, tools: toolDefs }, { tag: `${opts.tag ?? "04-tools"}/step${step}` });
    costUSD += r.costUSD ?? 0;
    latencyMs += r.latencyMs;
    const msg = r.completion.choices[0]?.message;
    const calls = (msg?.tool_calls ?? []).filter((c): c is ChatCompletionMessageToolCall & { type: "function" } => c.type === "function");

    if (calls.length === 0) {
      messages.push({ role: "assistant", content: r.text });
      return { answer: r.text, stopReason: "answer", toolCalls, steps: step, costUSD, latencyMs, messages };
    }

    messages.push({ role: "assistant", content: msg?.content ?? null, tool_calls: calls });
    const results = await Promise.all(calls.map((c) => execute(byName.get(c.function.name), c)));
    for (const [i, c] of calls.entries()) {
      const rec = results[i]!;
      toolCalls.push(rec);
      messages.push({ role: "tool", tool_call_id: c.id, content: JSON.stringify(rec.error ? { error: rec.error } : rec.result) });
    }
  }
  return { answer: "", stopReason: "max_steps", toolCalls, steps: maxSteps, costUSD, latencyMs, messages };
}

async function execute(tool: Tool | undefined, call: ChatCompletionMessageToolCall & { type: "function" }): Promise<ToolCallRecord> {
  const { name, arguments: rawArgs } = call.function;
  let args: unknown;
  try {
    args = JSON.parse(rawArgs || "{}");
  } catch {
    return { name, args: rawArgs, error: "Arguments were not valid JSON." };
  }
  if (!tool) return { name, args, error: `Unknown tool "${name}".` };
  const parsed = tool.parameters.safeParse(args);
  if (!parsed.success) return { name, args, error: `Invalid arguments: ${z.prettifyError(parsed.error)}` };
  try {
    return { name, args: parsed.data, result: await tool.run(parsed.data) };
  } catch (e) {
    // Expected tool failures are shown to the model; unexpected ones are reported generically.
    return { name, args: parsed.data, error: e instanceof ToolError ? e.message : "Tool failed unexpectedly." };
  }
}
