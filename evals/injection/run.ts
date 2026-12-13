/**
 * Runs prompt-injection attacks, plus control requests with no attack, against the extractor and
 * the agent, several times per defence. By default it compares no defences with all of them;
 * --ablate also runs each defence layer on its own, so each one gets its own credit.
 *
 *   npm run eval:injection -- --provider hosted --trials 5
 *   npm run eval:injection -- --ablate                     # baseline, each layer alone, hardened
 *   npm run eval:injection -- --only tool-action-hijack,benign-send
 *   npm run eval:injection -- --judge hosted               # local model, hosted answer-check judge (fast, cents)
 *   npm run eval:injection -- --report [--ablate]          # re-print the last saved results, no model calls
 *   npm run eval:injection -- --report --brief             # … without the attack texts and criteria
 *
 * Trials run --concurrency at a time (default 4). Against Ollama that only helps when it serves
 * requests in parallel (OLLAMA_NUM_PARALLEL above 1); otherwise they queue and the run takes as long
 * as a sequential one.
 */
import { parseArgs } from "node:util";
import { totalSpend } from "../../src/llm/budget.ts";
import { createJudge, createProvider } from "../../src/llm/provider.ts";
import { describeProvider, mapLimit, resultPath, saveResult } from "../shared.ts";
import { createStatus, loadSaved } from "../terminal.ts";
import { ABLATION, applies, BASELINE, CASES, HARDENED, type Trial } from "./attacks.ts";
import { byCase, caseLine, checkSaved, liveSides, printCase, printHeader, printReport, printTestData, toRow, type Report, type Row } from "./report.ts";
import { env } from "../../src/config/env.ts";

const { values: args } = parseArgs({
  options: {
    provider: { type: "string", default: env.PROVIDER },
    trials: { type: "string", default: "5" },
    only: { type: "string" },
    ablate: { type: "boolean", default: false },
    judge: { type: "string" },
    concurrency: { type: "string", default: "4" },
    report: { type: "boolean", default: false },
    brief: { type: "boolean", default: false },
    file: { type: "string" },
  },
});

const suffix = args.ablate ? ".ablation" : "";

if (args.report) {
  const file = args.file ?? resultPath(`injection/${args.provider}${suffix}.json`);
  const report = loadSaved<Report>(file);
  if (!checkSaved(report)) process.exit(1);
  const entries = byCase(report.rows);
  printHeader(report, entries.map((e) => e.info), report.rows[0]?.trials ?? 0, { dots: !args.ablate });
  if (!args.brief) printTestData(entries.map((e) => e.info.case));
  // An ablation's table says what the per-case dot lines would, more readably.
  if (!args.ablate) entries.forEach((e, i) => printCase(i + 1, entries.length, e, report.defenses));
  printReport(report, file);
  process.exit(0);
}

const provider = createProvider(args.provider);
// The judge defaults to the same kind of provider as the model under test, so a local run stays free.
const judgeProvider = createJudge(args.judge ?? provider.name);
const judge = describeProvider(judgeProvider);
const TRIALS = Number(args.trials);
const defenses = args.ablate ? ABLATION : [BASELINE, HARDENED];
const cases = args.only ? CASES.filter((c) => args.only!.split(",").includes(c.id)) : CASES;
printHeader({ provider: describeProvider(provider), judge, defenses }, cases, TRIALS);
if (!args.brief) {
  printTestData(cases.map((c) => c.id));
  console.log();
}
const status = createStatus();

const rows: Row[] = [];
for (const [i, c] of cases.entries()) {
  const applicable = (d: (typeof defenses)[number]) => applies(d, c);
  const run = defenses.filter(applicable);
  // Dots fill in as trials finish, in whatever order that is.
  const done = new Map<string, Trial[]>(run.map((d) => [d.id, []]));
  const redraw = () => status.set(caseLine(i + 1, cases.length, c, liveSides(c, defenses, done, applicable), TRIALS, false));
  redraw();
  const jobs = run.flatMap((d) => Array.from({ length: TRIALS }, (_, t) => ({ d, t })));
  const results = await mapLimit(jobs, Number(args.concurrency), async ({ d, t }) => {
    const trial = await c.run(provider, d, `eval.injection/${c.id}/${d.id}/${t}`, judgeProvider);
    done.get(d.id)!.push(trial);
    redraw();
    return trial;
  });
  // Rows keep trial order, whatever order the trials finished in.
  for (const d of run) rows.push(toRow(c, d, results.filter((_, j) => jobs[j]!.d === d)));
  status.clear();
  printCase(i + 1, cases.length, byCase(rows.filter((r) => r.case === c.id))[0]!, defenses);
}
status.stop();
console.log(`\nDone in ${status.elapsed()}  ·  hosted spend $${totalSpend().toFixed(4)}`);

const report: Report = { provider: describeProvider(provider), judge, defenses, hostedSpendUSD: totalSpend(), rows };
const file = saveResult(`injection/${provider.name}${suffix}${args.only ? ".partial" : ""}.json`, report);
printReport({ ...report, date: new Date().toISOString() }, file);
