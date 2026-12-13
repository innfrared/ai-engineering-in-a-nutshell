/**
 * Asks the tool-using assistant one question and shows each tool call it makes.
 *
 *   npm run agent -- --provider hosted "Weather in Paris and the time in Tokyo?"
 */
import { parseArgs, styleText } from "node:util";
import { runAgent } from "../agent/agent.ts";
import { createDefaultTools } from "../agent/tools/index.ts";
import { createJudge, createProvider } from "../llm/provider.ts";
import { exitWithFriendlyError } from "./errors.ts";
import { MarkdownStream } from "./markdown.ts";
import { costPart, countPart, modelPart, statsLine, totalPart } from "./stats.ts";
import { env } from "../config/env.ts";

const { values, positionals } = parseArgs({ allowPositionals: true, options: { provider: { type: "string", default: env.PROVIDER } } });
const question = positionals.join(" ");
if (!question) {
  console.error('usage: npm run agent -- [--provider hosted|local] "your question"');
  process.exit(1);
}

const provider = createProvider(values.provider);
const r = await runAgent(provider, question, { tools: createDefaultTools(), judge: createJudge(provider.name), tag: "cli.agent" }).catch(exitWithFriendlyError);

for (const call of r.toolCalls) {
  const result = call.error ? styleText("red", `error: ${call.error}`) : styleText("dim", JSON.stringify(call.result));
  console.log(`${styleText("cyan", "→")} ${styleText("bold", call.name)}${styleText("dim", `(${JSON.stringify(call.args)})`)} ${result}`);
}
// The answer is Markdown; render it in a terminal, keep it raw when piped.
const answer = r.answer;
const markdown = process.stdout.isTTY && !process.env.NO_COLOR ? new MarkdownStream() : null;
console.log(`\n${markdown ? markdown.write(answer) + markdown.end() : answer}`);
if (r.blockedReason) console.log(styleText("yellow", `(blocked by output policy: ${r.blockedReason})`));
if (r.stopReason === "max_steps") console.log(styleText("yellow", "(tool-step limit reached: answered from the results so far)"));
if (r.verification) {
  const { ok, problem, attempts, by } = r.verification;
  const how = by === "rules" ? "grounding rules" : "LLM check";
  console.log(ok ? styleText("green", `(answer check: passed by ${how}${attempts > 1 ? " on the retry" : ""})`) : styleText("red", `(answer check: failed by ${how} — ${problem})`));
}
console.log(`\n${statsLine([modelPart(provider.model, provider.name), countPart(r.steps, "step"), countPart(r.toolCalls.length, "tool call"), costPart(r.costUSD), totalPart(r.latencyMs)])}`);
