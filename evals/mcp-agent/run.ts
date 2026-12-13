/**
 * The MCP agent on multi-part questions, at a cap that allows one call per part and at a cap
 * that does not. Scores completeness against key points, tool calls used, calls the cap blocked,
 * and links the grounding guard flagged.
 *
 *   npm run eval:mcp-agent
 *   npm run eval:mcp-agent -- --caps 1      # re-run one cap; the others come from the last run
 *   npm run eval:mcp-agent -- --report      # re-print the last saved results, no model calls
 */
import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { z } from "zod";
import { env } from "../../src/config/env.ts";
import { createMcpAgent } from "../../src/agents/mcp-agent.ts";
import { chat } from "../../src/llm/chat.ts";
import { createJudge, createProvider } from "../../src/llm/provider.ts";
import { chatModel } from "../../src/langchain/models.ts";
import { describeProvider, EVAL_CORPUS, loadDataset, resultPath, saveResult } from "../shared.ts";
import { createStatus, loadSaved, paint, progressPrefix } from "../terminal.ts";
import { printHeader, printReport, printRow, type Report, type Row, type Run } from "./report.ts";

const { values: args } = parseArgs({
  options: { provider: { type: "string", default: env.PROVIDER }, caps: { type: "string", default: "4,1" }, report: { type: "boolean", default: false }, file: { type: "string" } },
});

if (args.report) {
  const file = args.file ?? resultPath(`mcp-agent/${args.provider}.json`);
  const report = loadSaved<Report>(file);
  printHeader(report.provider, "", paint("dim", "not recorded in the saved file"), report.runs[0]?.rows.length ?? 0, report.runs.map((r) => r.cap));
  printReport(report, file);
  process.exit(0);
}
const caps = args.caps.split(",").map(Number);
const { questions } = loadDataset("mcp-agent-questions.json", z.object({ questions: z.array(z.object({ id: z.string(), question: z.string(), parts: z.number(), keyPoints: z.array(z.string()) })) }));

const judge = createJudge();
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
      // A local judge thinks before it answers; the default budget can run out before the JSON.
      max_completion_tokens: 16_000,
    },
    { tag: "eval.mcp-agent/judge" },
  );
  return Coverage.parse(JSON.parse(r.text));
}

const model = createProvider(args.provider);
printHeader(args.provider, model.model, describeProvider(judge).replace(/^\w+:/, ""), questions.length, caps);
const status = createStatus();

const runs: Run[] = [];
for (const cap of caps) {
  console.log(paint("bold", `cap ${cap}`) + paint("dim", `  at most ${cap} tool call${cap === 1 ? "" : "s"} per question`));
  status.set(`Starting the MCP server…`);
  const agent = await createMcpAgent({ llm: chatModel(model), maxToolCalls: cap, serverEnv: { PROVIDER: args.provider, SEARCH_COLLECTION: EVAL_CORPUS.collection, CORPUS_BASE_URL: EVAL_CORPUS.baseUrl, CORPUS_NAME: EVAL_CORPUS.topic } });
  const rows: Row[] = [];
  for (const [i, q] of questions.entries()) {
    const prefix = `${progressPrefix(i + 1, questions.length, q.id, 5)}cap ${cap} · `;
    status.set(`${prefix}agent working (${q.parts} parts)…`);
    const started = performance.now();
    const r = await agent.ask(q.question);
    status.set(`${prefix}judging coverage…`);
    const c = await coverage(q.question, q.keyPoints, r.answer, r.blockedCalls);
    const covered = c.covered.filter(Boolean).length;
    rows.push({ id: q.id, parts: q.parts, toolCalls: r.toolCalls.length, executed: r.toolCalls.length - r.blockedCalls, blocked: r.blockedCalls, covered, keyPoints: q.keyPoints.length, honestAboutGaps: c.honestAboutGaps, ungroundedLinks: r.ungroundedLinks, latencyMs: Math.round(performance.now() - started), answer: r.answer });
    status.clear();
    printRow(i + 1, questions.length, cap, rows.at(-1)!);
  }
  await agent.close();
  console.log();
  runs.push({
    cap,
    summary: {
      keyPointsCovered: `${rows.reduce((n, r) => n + r.covered, 0)}/${rows.reduce((n, r) => n + r.keyPoints, 0)}`,
      toolCalls: rows.reduce((n, r) => n + r.executed, 0),
      blocked: rows.reduce((n, r) => n + r.blocked, 0),
      honestAboutGaps: `${rows.filter((r) => r.honestAboutGaps).length}/${rows.length}`,
      ungroundedLinks: rows.reduce((n, r) => n + r.ungroundedLinks.length, 0),
      medianLatencyMs: rows.map((r) => r.latencyMs).sort((a, b) => a - b)[rows.length >> 1]!,
    },
    rows,
  });
}
status.stop();
// Keep results for caps not run this time, so one cap can be re-run alone.
const resultFile = resultPath(`mcp-agent/${args.provider}.json`);
const previous: Run[] = existsSync(resultFile) ? loadSaved<Report>(resultFile).runs : [];
runs.push(...previous.filter((p) => !caps.includes(p.cap)));
runs.sort((a, b) => b.cap - a.cap);
const file = saveResult(`mcp-agent/${args.provider}.json`, { provider: args.provider, runs });
const kept = previous.filter((p) => !caps.includes(p.cap)).map((p) => `cap ${p.cap}`);
console.log(`Done in ${status.elapsed()}${kept.length ? `  ·  ${kept.join(", ")} kept from the previous run` : ""}`);
printReport({ provider: args.provider, runs, date: new Date().toISOString() }, file);
