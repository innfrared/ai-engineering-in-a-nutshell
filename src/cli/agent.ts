/**
 * Asks the tool-using assistant one question and shows each tool call it makes.
 *
 *   npm run agent -- --provider hosted "Weather in Paris and the time in Tokyo?"
 */
import { parseArgs } from "node:util";
import { runAgent } from "../agent/agent.ts";
import { createDefaultTools } from "../agent/tools/index.ts";
import { formatUSD } from "../llm/chat.ts";
import { createProvider } from "../llm/provider.ts";

const { values, positionals } = parseArgs({ allowPositionals: true, options: { provider: { type: "string", default: "local" } } });
const question = positionals.join(" ");
if (!question) {
  console.error('usage: npm run agent -- [--provider hosted|local] "your question"');
  process.exit(1);
}

const r = await runAgent(createProvider(values.provider), question, { tools: createDefaultTools(), tag: "cli.agent" });

for (const call of r.toolCalls) {
  console.log(`→ ${call.name}(${JSON.stringify(call.args)}) ${call.error ? `error: ${call.error}` : JSON.stringify(call.result)}`);
}
console.log(`\n${r.answer || "(no answer: step limit reached)"}`);
if (r.blockedReason) console.log(`(blocked by output policy: ${r.blockedReason})`);
console.log(`\n[steps=${r.steps} cost=${formatUSD(r.costUSD)} ${r.latencyMs.toFixed(0)}ms]`);
