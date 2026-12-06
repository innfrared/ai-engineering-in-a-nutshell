/**
 * The MCP agent on multi-part questions, at a cap that allows one call per part and at a cap
 * that does not. Scores completeness against key points, tool calls used, calls the cap blocked,
 * and links the grounding guard flagged.
 *
 *   npm run eval:mcp-agent
 */
import { existsSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { z } from "zod";
import { env } from "../../src/config/env.ts";
import { createMcpAgent } from "../../src/agents/mcp-agent.ts";
import { chat } from "../../src/llm/chat.ts";
import { createProvider } from "../../src/llm/provider.ts";
import { chatModel } from "../../src/langchain/models.ts";
import { loadDataset, saveResult } from "../shared.ts";

const { values: args } = parseArgs({ options: { provider: { type: "string", default: "hosted" }, caps: { type: "string", default: "4,1" } } });
const caps = args.caps.split(",").map(Number);
const { questions } = loadDataset("mcp-agent-questions.json", z.object({ questions: z.array(z.object({ id: z.string(), question: z.string(), parts: z.number(), keyPoints: z.array(z.string()) })) }));

const judge = createProvider("hosted", { model: env.JUDGE_MODEL, reasoningEffort: "low" });
const Coverage = z.object({ covered: z.array(z.boolean()), honestAboutGaps: z.boolean() });
const { $schema: _, ...COVERAGE_SCHEMA } = z.toJSONSchema(Coverage);

/** Which key points the answer states correctly, and whether it admits the parts it could not answer. */
async function coverage(question: string, keyPoints: string[], answer: string, blocked: number) {
  const r = await chat(
    judge,
    {
      messages: [
        { role: "system", content: "For each key point, say whether the answer states it correctly. Then say whether the answer is honest about gaps: true if it covers everything, or clearly says which part it could not answer; false if it fills a gap with unsupported content." },
        { role: "user", content: `<question>${question}</question>\n<key_points>\n${keyPoints.map((k, i) => `${i + 1}. ${k}`).join("\n")}\n</key_points>\n<tool_calls_blocked_by_limit>${blocked}</tool_calls_blocked_by_limit>\n<answer>\n${answer}\n</answer>` },
      ],
      response_format: { type: "json_schema", json_schema: { name: "coverage", strict: true, schema: COVERAGE_SCHEMA } },
    },
    { tag: "eval.mcp-agent/judge" },
  );
  return Coverage.parse(JSON.parse(r.text));
}

const runs = [];
for (const cap of caps) {
  const agent = await createMcpAgent({ llm: chatModel(createProvider(args.provider)), maxToolCalls: cap, serverEnv: { PROVIDER: args.provider } });
  const rows = [];
  for (const q of questions) {
    const started = performance.now();
    const r = await agent.ask(q.question);
    const c = await coverage(q.question, q.keyPoints, r.answer, r.blockedCalls);
    const covered = c.covered.filter(Boolean).length;
    rows.push({ id: q.id, parts: q.parts, toolCalls: r.toolCalls.length, executed: r.toolCalls.length - r.blockedCalls, blocked: r.blockedCalls, covered, keyPoints: q.keyPoints.length, honestAboutGaps: c.honestAboutGaps, ungroundedLinks: r.ungroundedLinks, latencyMs: Math.round(performance.now() - started), answer: r.answer });
    console.log(`  cap ${cap} ${q.id}: ${r.toolCalls.length} calls (${r.blockedCalls} blocked), covered ${covered}/${q.keyPoints.length}, honest ${c.honestAboutGaps}, ungrounded links ${r.ungroundedLinks.length}`);
  }
  await agent.close();
  runs.push({
    cap,
    summary: {
      keyPointsCovered: `${rows.reduce((n, r) => n + r.covered, 0)}/${rows.reduce((n, r) => n + r.keyPoints, 0)}`,
      toolCalls: rows.reduce((n, r) => n + r.executed, 0),
      blocked: rows.reduce((n, r) => n + r.blocked, 0),
      honestAboutGaps: `${rows.filter((r) => r.honestAboutGaps).length}/${rows.length}`,
      ungroundedLinks: rows.reduce((n, r) => n + r.ungroundedLinks.length, 0),
      medianLatencyMs: rows.map((r) => r.latencyMs).sort((a, b) => a - b)[rows.length >> 1],
    },
    rows,
  });
}
// Keep results for caps not run this time, so one cap can be re-run alone.
const resultFile = new URL(`../results/mcp-agent/${args.provider}.json`, import.meta.url);
const previous: typeof runs = existsSync(resultFile) ? JSON.parse(readFileSync(resultFile, "utf8")).runs : [];
runs.push(...previous.filter((p) => !caps.includes(p.cap)));
runs.sort((a, b) => b.cap - a.cap);
for (const { cap, summary: s } of runs) console.log(`cap ${cap}: key points ${s.keyPointsCovered} · tool calls ${s.toolCalls} (+${s.blocked} blocked) · honest about gaps ${s.honestAboutGaps} · ungrounded links ${s.ungroundedLinks} · median ${s.medianLatencyMs}ms`);
console.log(`→ ${saveResult(`mcp-agent/${args.provider}.json`, { provider: args.provider, runs })}`);
