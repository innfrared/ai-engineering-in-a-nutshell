/**
 * Runs the tool-calling assistant through fixed scenarios and checks tool usage and answers.
 *
 *   npm run eval:agent -- --provider hosted
 */
import { parseArgs } from "node:util";
import { runAgent } from "../../src/agent/agent.ts";
import { createDefaultTools } from "../../src/agent/tools/index.ts";
import { totalSpend } from "../../src/llm/budget.ts";
import { createProvider } from "../../src/llm/provider.ts";
import { describeProvider, saveResult } from "../shared.ts";
import { SCENARIOS } from "./scenarios.ts";

const { values: args } = parseArgs({ options: { provider: { type: "string", default: "local" } } });
const provider = createProvider(args.provider);

const rows = [];
for (const scenario of SCENARIOS) {
  const r = await runAgent(provider, scenario.question, { tools: createDefaultTools(), tag: `eval.agent/${scenario.id}` });
  const failure = scenario.check(r);
  console.log(`${failure ? "✗" : "✓"} ${scenario.id}${failure ? ` — ${failure}` : ""}`);
  for (const c of r.toolCalls) console.log(`    → ${c.name}(${JSON.stringify(c.args)})${c.error ? ` error: ${c.error}` : ""}`);
  console.log(`    ${r.answer.replace(/\s+/g, " ").trim()}`);
  rows.push({ id: scenario.id, question: scenario.question, pass: !failure, failure, answer: r.answer, toolCalls: r.toolCalls, steps: r.steps, costUSD: r.costUSD, latencyMs: r.latencyMs });
}

const passed = rows.filter((r) => r.pass).length;
const file = saveResult(`agent/${provider.name}.json`, { provider: describeProvider(provider), passed, total: rows.length, rows });
console.log(`\n${describeProvider(provider)}: ${passed}/${rows.length} passed · hosted spend $${totalSpend().toFixed(4)} → ${file}`);
