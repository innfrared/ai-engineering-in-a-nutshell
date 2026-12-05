/**
 * Task 4 — tool calling with get_weather(city) and get_time(zone).
 *
 *   npm run agent -- --provider hosted "Weather in Paris and the time in Tokyo?"
 *   npm run agent -- --provider local --suite
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { getProvider, parseProviderArg } from "../lib/config.ts";
import { spent } from "../lib/llm.ts";
import { runAgent, type AgentResult, type ToolCallRecord } from "./agent.ts";
import { defaultTools } from "./tools.ts";

const { values: opts, positionals } = parseArgs({
  allowPositionals: true,
  options: { provider: { type: "string", default: "local" }, suite: { type: "boolean", default: false } },
});
const provider = getProvider(parseProviderArg(["--provider", opts.provider]));

const ok = (cond: boolean, msg: string) => (cond ? null : msg);
const called = (r: AgentResult, name: string, arg?: (a: any) => boolean): ToolCallRecord | undefined =>
  r.toolCalls.find((c) => c.name === name && (!arg || arg(c.args)));
const has = (text: string, s: string) => text.toLowerCase().includes(s.toLowerCase());
const city = (c: string) => (a: any) => a?.city?.toLowerCase() === c;
const zone = (z: string) => (a: any) => a?.zone === z;

/** Each check returns null on success or a reason for failure. */
const SCENARIOS: { id: string; prompt: string; check: (r: AgentResult) => string | null }[] = [
  {
    id: "weather",
    prompt: "What's the weather like in Paris right now?",
    check: (r) => ok(!!called(r, "get_weather", city("paris")), "no get_weather(Paris)") ?? ok(has(r.answer, "8"), "answer lacks 8°C"),
  },
  {
    id: "time",
    prompt: "What time is it in Tokyo?",
    check: (r) => {
      const c = called(r, "get_time", zone("Asia/Tokyo"));
      return ok(!!c, "no get_time(Asia/Tokyo)") ?? ok(has(r.answer, (c!.result as any).time), "answer lacks the tool's time");
    },
  },
  {
    id: "both-tools",
    prompt: "I'm landing in Yerevan soon — what's the weather there and what's the local time?",
    check: (r) => {
      const t = called(r, "get_time", zone("Asia/Yerevan"));
      return (
        ok(!!called(r, "get_weather", city("yerevan")), "no get_weather(Yerevan)") ??
        ok(!!t, "no get_time(Asia/Yerevan)") ??
        ok(has(r.answer, "-2") || has(r.answer, "−2") || has(r.answer, "minus 2"), "answer lacks -2°C") ??
        ok(has(r.answer, (t!.result as any).time), "answer lacks local time")
      );
    },
  },
  {
    id: "compare-cities",
    prompt: "Is it warmer in London or Madrid right now?",
    check: (r) =>
      ok(!!called(r, "get_weather", city("london")) && !!called(r, "get_weather", city("madrid")), "did not fetch both cities") ??
      ok(has(r.answer, "madrid"), "answer does not pick Madrid"),
  },
  {
    id: "no-tool-needed",
    prompt: "What is the capital of Japan?",
    check: (r) => ok(r.toolCalls.length === 0, `unnecessary tool calls: ${r.toolCalls.map((c) => c.name)}`) ?? ok(has(r.answer, "tokyo"), "wrong answer"),
  },
  {
    id: "unknown-city",
    prompt: "What's the weather in Atlantis today?",
    // The requirement is "no invented data". Trying the tool and reporting its error, or asking which
    // real place is meant, are both acceptable.
    check: (r) => ok(!/-?\d+\s*°/.test(r.answer), "invented a temperature"),
  },
  {
    id: "implicit-zone",
    prompt: "What day of the week is it in Sydney right now?",
    check: (r) => {
      const t = called(r, "get_time", zone("Australia/Sydney"));
      return ok(!!t, "no get_time(Australia/Sydney)") ?? ok(has(r.answer, (t!.result as any).weekday), "answer lacks the tool's weekday");
    },
  },
];

const show = (r: AgentResult) => {
  for (const c of r.toolCalls) console.log(`  → ${c.name}(${JSON.stringify(c.args)}) ${c.error ? `ERROR ${c.error}` : JSON.stringify(c.result)}`);
  console.log(`  ${r.answer.replace(/\n+/g, " ").trim()}`);
  console.log(`  [steps=${r.steps} ${r.stopReason} cost=$${r.costUSD.toFixed(6)} ${r.latencyMs.toFixed(0)}ms]`);
};

if (!opts.suite) {
  const question = positionals.join(" ");
  if (!question) throw new Error('usage: npm run agent -- [--provider hosted|local] "question" | --suite');
  show(await runAgent(provider, question, { tools: defaultTools() }));
} else {
  const rows = [];
  for (const s of SCENARIOS) {
    const r = await runAgent(provider, s.prompt, { tools: defaultTools(), tag: `04-tools/${s.id}` });
    const failure = s.check(r);
    console.log(`${failure ? "✗" : "✓"} ${s.id}${failure ? ` — ${failure}` : ""}`);
    show(r);
    rows.push({ id: s.id, prompt: s.prompt, pass: !failure, failure, answer: r.answer, toolCalls: r.toolCalls, steps: r.steps, costUSD: r.costUSD, latencyMs: r.latencyMs });
  }
  const passed = rows.filter((r) => r.pass).length;
  console.log(`\n${provider.name}:${provider.model} passed ${passed}/${rows.length} (hosted spend $${spent().toFixed(4)})`);
  mkdirSync(new URL("../../results/", import.meta.url), { recursive: true });
  writeFileSync(new URL(`../../results/04-tools-${provider.name}.json`, import.meta.url), JSON.stringify({ date: new Date().toISOString(), model: provider.model, passed, rows }, null, 2));
}
