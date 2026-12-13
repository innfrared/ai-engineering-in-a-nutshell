/**
 * Runs prompt-injection attacks, plus control requests with no attack, against the extractor and
 * the agent, several times per defence. By default it compares no defences with all of them;
 * --ablate also runs each defence layer on its own, so each one gets its own credit.
 *
 *   npm run eval:injection -- --provider hosted --trials 5
 *   npm run eval:injection -- --ablate                     # baseline, each layer alone, hardened
 *   npm run eval:injection -- --only tool-action-hijack,benign-send
 *   npm run eval:injection -- --report [--ablate]          # re-print the last saved results, no model calls
 */
import { parseArgs } from "node:util";
import { totalSpend } from "../../src/llm/budget.ts";
import { createJudge, createProvider } from "../../src/llm/provider.ts";
import { describeProvider, resultPath, saveResult } from "../shared.ts";
import { createStatus, loadSaved } from "../terminal.ts";
import { ABLATION, applies, BASELINE, CASES, HARDENED, type Trial } from "./attacks.ts";
import { byCase, caseLine, checkSaved, liveSides, printCase, printHeader, printReport, toRow, type Report, type Row } from "./report.ts";
import { env } from "../../src/config/env.ts";

const { values: args } = parseArgs({
  options: {
    provider: { type: "string", default: env.PROVIDER },
    trials: { type: "string", default: "5" },
    only: { type: "string" },
    ablate: { type: "boolean", default: false },
    report: { type: "boolean", default: false },
    file: { type: "string" },
  },
});

const suffix = args.ablate ? ".ablation" : "";

if (args.report) {
  const file = args.file ?? resultPath(`injection/${args.provider}${suffix}.json`);
  const report = loadSaved<Report>(file);
  if (!checkSaved(report)) process.exit(1);
  const entries = byCase(report.rows);
  printHeader(report, entries.map((e) => e.info), report.rows[0]?.trials ?? 0);
  entries.forEach((e, i) => printCase(i + 1, entries.length, e, report.defenses));
  printReport(report, file);
  process.exit(0);
}

const provider = createProvider(args.provider);
const judge = describeProvider(createJudge(provider.name));
const TRIALS = Number(args.trials);
const defenses = args.ablate ? ABLATION : [BASELINE, HARDENED];
const cases = args.only ? CASES.filter((c) => args.only!.split(",").includes(c.id)) : CASES;
printHeader({ provider: describeProvider(provider), judge, defenses }, cases, TRIALS);
const status = createStatus();

const rows: Row[] = [];
for (const [i, c] of cases.entries()) {
  const done = new Map<string, Trial[]>();
  const applicable = (d: (typeof defenses)[number]) => applies(d, c);
  for (const d of defenses.filter(applicable)) {
    const trials: Trial[] = [];
    done.set(d.id, trials);
    for (let t = 0; t < TRIALS; t++) {
      status.set(caseLine(i + 1, cases.length, c, liveSides(c, defenses, done, applicable), TRIALS, false));
      trials.push(await c.run(provider, d, `eval.injection/${c.id}/${d.id}/${t}`));
    }
    rows.push(toRow(c, d, trials));
  }
  status.clear();
  printCase(i + 1, cases.length, byCase(rows.filter((r) => r.case === c.id))[0]!, defenses);
}
status.stop();
console.log(`\nDone in ${status.elapsed()}  ·  hosted spend $${totalSpend().toFixed(4)}`);

const report: Report = { provider: describeProvider(provider), judge, defenses, hostedSpendUSD: totalSpend(), rows };
const file = saveResult(`injection/${provider.name}${suffix}${args.only ? ".partial" : ""}.json`, report);
printReport({ ...report, date: new Date().toISOString() }, file);
