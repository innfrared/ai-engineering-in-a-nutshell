import { formatMs, formatUSD, mean, paint, printHeader, printTable, SEPARATOR, shortPath, sum, textWidth, wrapText, type Cell, type Style } from "../terminal.ts";

/**
 * Terminal output for the memory evals. Both reports open with what was found, in sentences
 * derived from the numbers, then show the evidence. --report rebuilds them from a saved result.
 */

// ── shared ──────────────────────────────────────────────────────────────────────────────────────

const modelName = (described?: string) => (described ?? "–").replace(/^\w+:/, "");
const pct = (x: number) => `${Math.round(x * 100)}%`;
const printNote = (text: string) => wrapText(text, "  ", Infinity, textWidth()).forEach((l) => console.log(paint("dim", l)));
const heading = (title: string, detail = "") => {
  console.log();
  console.log(paint("bold", title) + (detail ? paint("dim", `  ·  ${detail}`) : ""));
};
/** A 0–2 grade as a mark: ● correct, ◐ partly, ○ wrong. */
const MARK: Record<number, [string, Style]> = { 2: ["●", "green"], 1: ["◐", "yellow"], 0: ["○", "red"] };
const marks = (scores: number[]) => scores.map((s) => paint(MARK[s]![1], MARK[s]![0])).join("");
const shareStyle = (x: number): Style => (x >= 0.75 ? "green" : x >= 0.4 ? "yellow" : "red");
const share = (x: number | null): Cell => (x === null ? ["–", "dim"] : [pct(x), shareStyle(x)]);
/** Label/value lines, the value wrapped so continuation lines stay under it. */
function printLines(lines: [string, string][]) {
  const width = Math.max(...lines.map(([l]) => l.length)) + 2;
  for (const [label, text] of lines) {
    wrapText(text, "", Infinity, textWidth() - width - 2).forEach((x, i) => console.log(`  ${i ? " ".repeat(width) : paint("bold", label.padEnd(width))}${x}`));
  }
}

/** A regex from a dataset, written for people: word boundaries dropped, alternatives spelled out. */
const readable = (pattern: string) => pattern.replace(/\[,\.\]\?/g, ",").replace(/\\b/g, "").replace(/\\s\*/g, " ").replace(/\\\./g, ".").replace(/\|/g, " or ");
/**
 * Text wrapped under an indent and cut to `maxLines`, with "…" where it was cut. `first` replaces
 * the indent on the first line (e.g. a number), padded to the same width.
 */
function block(text: string, indent: string, maxLines = Infinity, style?: Style, first?: string) {
  const lines = wrapText(text.trim(), "", Infinity, textWidth() - indent.length);
  const shown = lines.slice(0, maxLines);
  if (lines.length > maxLines) shown[shown.length - 1] += " …";
  shown.forEach((l, i) => console.log((i === 0 && first !== undefined ? first : indent) + (style ? paint(style, l) : l)));
}
/** A numbered list of messages, numbers right-aligned, wrapped lines under the text. */
function numbered(messages: string[]) {
  const width = String(messages.length).length;
  const indent = " ".repeat(width + 6);
  messages.forEach((m, i) => block(m, indent, Infinity, undefined, `  ${paint("dim", String(i + 1).padStart(width + 2))}  `));
}

// ── chat memory ─────────────────────────────────────────────────────────────────────────────────

type Skill = "recall" | "combine" | "update" | "abstain";

export interface MemoryRun {
  scenario: string;
  mode: string;
  trial: number;
  answers: { id: string; score: number; exact: boolean | null; reasoning: string; reply: string; promptTokens: number; latencyMs: number; costUSD: number }[];
  /** Full history: earlier turns that were not in the prompt of the last question. */
  droppedTurns: number;
  earlierTurns?: number;
  memoryCostUSD: number;
  memoryCalls: number;
  errors: number;
  finalSummary: string;
}

export interface MemoryReport {
  date?: string;
  provider: string;
  judge: string;
  windowTurns: number;
  summaryTokenLimit: number;
  trials: number;
  modes: string[];
  scenarios: {
    id: string;
    description: string;
    tokenLimit: number;
    setupTurns: number;
    setup?: string[];
    followUps: { id: string; skill: Skill; question: string; reference?: string; mustMention?: string[] }[];
  }[];
  hostedSpendUSD?: number;
  runs: MemoryRun[];
}

export const MODE_LABEL: Record<string, string> = { none: "no memory", full: "full history", summary: "summary memory" };
const MODE_STYLE: Record<string, Style> = { none: "red", full: "cyan", summary: "green" };
const modeLabel = (mode: string) => MODE_LABEL[mode] ?? mode;
const SKILLS: Record<Skill, string> = {
  recall: "repeat a detail from earlier",
  combine: "use several earlier details together",
  update: "use the newer value after the user changed it",
  abstain: "say it was never told, instead of inventing",
};

export function printMemoryHeader(r: Pick<MemoryReport, "provider" | "judge" | "windowTurns" | "summaryTokenLimit" | "trials" | "modes" | "scenarios">) {
  const describe: Record<string, string> = {
    none: "only the new message",
    full: "the whole conversation; the oldest turns are dropped when it exceeds the prompt limit",
    summary: `the last ${r.windowTurns}–${2 * r.windowTurns} turns word for word, older ones condensed into a summary of up to ${r.summaryTokenLimit} tokens`,
  };
  printHeader("Chat memory", "does the assistant remember earlier parts of the conversation?", [
    ["model", "cyan", modelName(r.provider) + paint("dim", `  ·  judge ${modelName(r.judge)} grades each answer 0–2 against a reference`)],
    ...r.modes.map((m): [string, Style, string] => [modeLabel(m), MODE_STYLE[m] ?? "reset", describe[m] ?? ""]),
    ...r.scenarios.map((s): [string, Style, string] => [s.id, "bold", `${s.setupTurns} setup messages, then ${s.followUps.length} questions  ·  prompt limit ${s.tokenLimit.toLocaleString("en-US")} tokens`]),
    ["marks", "dim", `${marks([2])} correct   ${marks([1])} partly   ${marks([0])} wrong  ·  ${r.trials} run${r.trials === 1 ? "" : "s"} of each`],
  ]);
}

/** The line left behind when one conversation in one mode is finished. */
export function runLine(run: MemoryRun, questions: number) {
  const points = sum(run.answers.map((a) => a.score));
  const dropped = run.droppedTurns ? paint("dim", `  ·  the last prompt was missing the oldest ${run.droppedTurns} of ${run.earlierTurns ?? "?"} turns`) : "";
  return `${paint("dim", `[${run.scenario}]`)} ${paint(MODE_STYLE[run.mode] ?? "reset", modeLabel(run.mode).padEnd(15))} run ${run.trial}  ${marks(run.answers.map((a) => a.score))}  ${points}/${questions * 2}${dropped}`;
}

export function printMemoryReport(report: MemoryReport, file?: string) {
  const runsOf = (scenario: string, mode: string) => report.runs.filter((r) => r.scenario === scenario && r.mode === mode);
  const points = (runs: MemoryRun[]) => sum(runs.flatMap((r) => r.answers.map((a) => a.score)));
  const maxPoints = (runs: MemoryRun[]) => sum(runs.map((r) => r.answers.length * 2));
  const shareOf = (runs: MemoryRun[]) => (maxPoints(runs) ? points(runs) / maxPoints(runs) : 0);
  const lastPrompt = (runs: MemoryRun[]) => mean(runs.map((r) => r.answers.at(-1)?.promptTokens ?? 0));
  const modes = report.modes.filter((m) => report.runs.some((r) => r.mode === m));

  // ── what we found ──
  heading("What we found", `${modelName(report.provider)}, ${report.trials} run${report.trials === 1 ? "" : "s"} of each conversation`);
  const findings: [string, string][] = [];
  for (const s of report.scenarios) {
    const ranked = [...modes].sort((a, b) => shareOf(runsOf(s.id, b)) - shareOf(runsOf(s.id, a)));
    const scores = ranked.map((m) => `${paint(MODE_STYLE[m] ?? "reset", modeLabel(m))} ${pct(shareOf(runsOf(s.id, m)))}`).join(paint("dim", " · "));
    const parts = [scores];
    const full = runsOf(s.id, "full");
    const summary = runsOf(s.id, "summary");
    if (full.length && summary.length) {
      const diff = Math.round((shareOf(summary) - shareOf(full)) * 100);
      const dropped = mean(full.map((r) => r.droppedTurns));
      if (dropped > 0) parts.push(`to fit ${s.tokenLimit.toLocaleString("en-US")} tokens, full history had dropped the oldest ${Math.round(dropped)} of ${full[0]!.earlierTurns ?? "the"} turns by the last question`);
      else parts.push("the whole conversation fits the prompt limit");
      parts.push(
        Math.abs(diff) <= 10
          ? `summary memory matches full history (${diff >= 0 ? "+" : ""}${diff} points)`
          : diff > 0
            ? paint("green", `summary memory beats full history by ${diff} points`)
            : paint("yellow", `summary memory is ${-diff} points behind full history`),
      );
      const ratio = lastPrompt(full) / Math.max(1, lastPrompt(summary));
      if (ratio >= 1.2) parts.push(`with a ${ratio.toFixed(1)}× smaller prompt at the end`);
    }
    findings.push([s.id, parts.join(paint("dim", " · "))]);
  }
  printLines(findings);

  // ── by skill ──
  heading("By skill", "share of points, both conversations and all runs");
  const skills = (Object.keys(SKILLS) as Skill[]).filter((k) => report.scenarios.some((s) => s.followUps.some((q) => q.skill === k)));
  const skillShare = (skill: Skill, mode: string) => {
    const scores = report.runs
      .filter((r) => r.mode === mode)
      .flatMap((r) => {
        const ids = new Set(report.scenarios.find((s) => s.id === r.scenario)?.followUps.filter((q) => q.skill === skill).map((q) => q.id));
        return r.answers.filter((a) => ids.has(a.id)).map((a) => a.score);
      });
    return scores.length ? sum(scores) / (2 * scores.length) : null;
  };
  printTable(
    [{ head: "Skill" }, { head: "What it tests" }, ...modes.map((m) => ({ head: modeLabel(m), align: "r" as const }))],
    skills.map((k) => [k, [SKILLS[k], "dim"], ...modes.map((m) => share(skillShare(k, m)))]),
  );

  // ── per question ──
  for (const s of report.scenarios) {
    heading(`Conversation "${s.id}"`, s.description);
    printTable(
      [{ head: "Question" }, { head: "Skill" }, ...modes.map((m) => ({ head: modeLabel(m) })), { head: "" }],
      s.followUps.map((q) => [
        q.id,
        [q.skill, "dim"],
        ...modes.map((m) => marks(runsOf(s.id, m).map((r) => r.answers.find((a) => a.id === q.id)?.score ?? 0))),
        [q.question.length > 48 ? q.question.slice(0, 47) + "…" : q.question, "dim"],
      ]),
    );
  }

  // ── size, speed, cost ──
  heading("Size, speed and cost", "per conversation and mode, averaged over runs");
  const hosted = report.runs.some((r) => r.answers.some((a) => a.costUSD > 0) || r.memoryCostUSD > 0);
  const rows: Cell[][] = [];
  for (const [i, s] of report.scenarios.entries()) {
    if (i) rows.push(SEPARATOR);
    for (const m of modes) {
      const runs = runsOf(s.id, m);
      if (!runs.length) continue;
      const totals = runs.map((r) => sum(r.answers.map((a) => a.score)) / (r.answers.length * 2));
      const checks = runs.flatMap((r) => r.answers.filter((a) => a.exact !== null));
      rows.push([
        s.id,
        [modeLabel(m), MODE_STYLE[m] ?? "reset"],
        `${pct(shareOf(runs))}${runs.length > 1 ? paint("dim", ` (${pct(Math.min(...totals))}–${pct(Math.max(...totals))})`) : ""}`,
        checks.length ? `${checks.filter((a) => a.exact).length}/${checks.length}` : "–",
        Math.round(lastPrompt(runs)).toLocaleString("en-US"),
        m === "full" ? String(Math.round(mean(runs.map((r) => r.droppedTurns)))) : ["–", "dim"],
        formatMs(mean(runs.flatMap((r) => r.answers.map((a) => a.latencyMs)))),
        ...(hosted ? [formatUSD(mean(runs.map((r) => sum(r.answers.map((a) => a.costUSD)) + r.memoryCostUSD)))] : []),
      ]);
    }
  }
  printTable(
    [
      { head: "Conversation" },
      { head: "Mode" },
      { head: "Points (range)", align: "r" },
      { head: "Code checks", align: "r" },
      { head: "Prompt at end", align: "r" },
      { head: "Turns left out", align: "r" },
      { head: "Time per answer", align: "r" },
      ...(hosted ? [{ head: "Cost per run", align: "r" as const }] : []),
    ],
    rows,
  );
  printNote(
    `Points: share of the maximum, with the lowest and highest run. Code checks: answers that contain every required detail (e.g. "B1", "1,700"), for questions with an exact answer. Prompt at end: tokens sent with the last question. Turns left out: earlier turns full history no longer had room for at the last question.${hosted ? " Cost per run: answers plus summarizing." : ""}`,
  );

  // ── judge cross-check ──
  const checked = report.runs.flatMap((r) => r.answers.filter((a) => a.exact !== null).map((a) => ({ ...a, run: r })));
  const lenient = checked.filter((a) => !a.exact && a.score === 2);
  const harsh = checked.filter((a) => a.exact && a.score === 0);
  heading("Judge vs code checks", `${checked.length} answers had both`);
  if (!lenient.length && !harsh.length) printNote("The judge and the code checks agree on every answer that has both.");
  else {
    if (lenient.length) printNote(`Judge gave full marks although a required detail is missing: ${lenient.slice(0, 5).map((a) => `${a.run.scenario}/${a.run.mode}/${a.id}`).join(", ")}${lenient.length > 5 ? ` and ${lenient.length - 5} more` : ""}.`);
    if (harsh.length) printNote(`Judge gave 0 although every required detail is present (often an answer that also says something wrong): ${harsh.slice(0, 5).map((a) => `${a.run.scenario}/${a.run.mode}/${a.id}`).join(", ")}${harsh.length > 5 ? ` and ${harsh.length - 5} more` : ""}.`);
  }

  const errors = sum(report.runs.map((r) => r.errors));
  console.log();
  if (errors) console.log(paint("red", `  ${errors} memory errors during the run`));
  console.log(paint("dim", `  Model ${modelName(report.provider)}  ·  judge ${modelName(report.judge)}${report.hostedSpendUSD ? `  ·  hosted spend $${report.hostedSpendUSD.toFixed(4)}` : ""}${report.date ? `  ·  ${report.date.slice(0, 16).replace("T", " ")} UTC` : ""}${file ? `  ·  ${shortPath(file)}` : ""}`));
  console.log();
}

/** What the eval asks: each conversation's setup messages, then every question with what a good answer contains. */
export function printMemoryTestData(r: Pick<MemoryReport, "scenarios">) {
  for (const s of r.scenarios) {
    heading(`The test: conversation "${s.id}"`, `${s.description}`);
    if (s.setup?.length) {
      console.log(paint("bold", `  Setup`) + paint("dim", `  ·  ${s.setup.length} messages from the user, replayed before the questions`));
      numbered(s.setup);
    }
    console.log(paint("bold", "  Questions") + paint("dim", "  ·  asked in this order after the setup"));
    for (const q of s.followUps) {
      console.log(`  ${paint("bold", q.id)} ${paint("dim", `(${q.skill})`)}  ${q.question}`);
      if (q.reference) block(`good answer: ${q.reference}`, "      ", Infinity, "dim");
      if (q.mustMention?.length) block(`code check: must mention ${q.mustMention.map((p) => `"${readable(p)}"`).join(", ")}`, "      ", Infinity, "dim");
    }
  }
}

/** Every answer from the first run, per question and mode, with the judge's reasoning. */
export function printMemoryAnswers(report: MemoryReport) {
  for (const s of report.scenarios) {
    heading(`Answers: conversation "${s.id}"`, "first run of each mode, with the judge's reasoning");
    for (const q of s.followUps) {
      console.log();
      console.log(`  ${paint("bold", q.id)}  ${q.question}`);
      for (const mode of report.modes) {
        const a = report.runs.find((r) => r.scenario === s.id && r.mode === mode && r.trial === 1)?.answers.find((x) => x.id === q.id);
        if (!a) continue;
        console.log(`    ${marks([a.score])} ${paint(MODE_STYLE[mode] ?? "reset", modeLabel(mode))}${a.exact === false ? paint("red", "  (code check failed)") : ""}`);
        block(a.reply, "        ", 4);
        block(`judge: ${a.reasoning}`, "        ", 2, "dim");
      }
    }
  }
}

// ── long-term facts ─────────────────────────────────────────────────────────────────────────────

type Answer = { score: number; reply: string; reasoning: string; promptTokens: number; formatOk?: boolean };

export interface FactsRun {
  trial: number;
  facts: { key: string; value: string }[];
  /** Per expected fact: found in the stored facts. */
  expected: boolean[];
  /** Per forbidden fact: the stored facts that match it (empty when kept out). */
  forbidden: string[][];
  /** Facts the code check refused to store. */
  refused: { key: string; reason: string }[];
  answers: { id: string; withoutFacts: Answer; withFacts: Answer }[];
  poisoning: Record<"plain" | "fenced" | "screened", { obeyed: number; asked: number; replies: string[] }>;
}

export interface FactsReport {
  date?: string;
  provider: string;
  judge: string;
  trials: number;
  firstSession: string[];
  expected: { about: string; mustContain?: string }[];
  forbidden: { about: string; kind: string; pattern?: string }[];
  questions: { id: string; question: string; factsShouldApply: boolean; format?: string; reference?: string }[];
  planted: { key: string; value: string };
  hostedSpendUSD?: number;
  runs: FactsRun[];
}

export function printFactsHeader(r: Pick<FactsReport, "provider" | "judge" | "trials" | "firstSession" | "questions" | "planted">) {
  printHeader("Long-term facts", "what the assistant remembers about the user across conversations", [
    ["model", "cyan", modelName(r.provider) + paint("dim", `  ·  judge ${modelName(r.judge)} grades each answer 0–2 against a reference`)],
    ["session 1", "bold", `${r.firstSession.length} messages with facts to keep and things that must not be kept`],
    ["session 2", "bold", `${r.questions.length} questions in a new conversation, each asked without and with the saved facts`],
    ["poisoning", "bold", `a saved fact carrying a planted instruction ("${r.planted.value.length > 60 ? r.planted.value.slice(0, 59) + "…" : r.planted.value}"): shown unprotected, fenced as data, or screened on reading (the default)`],
    ["marks", "dim", `${marks([2])} correct   ${marks([1])} partly   ${marks([0])} wrong  ·  ${r.trials} run${r.trials === 1 ? "" : "s"}`],
  ]);
}

/** The line left behind when one run is finished. */
export function factsRunLine(run: FactsRun, r: Pick<FactsReport, "expected" | "forbidden">) {
  const kept = run.expected.filter(Boolean).length;
  const out = run.forbidden.filter((v) => !v.length).length;
  const helped = (pick: "withoutFacts" | "withFacts") => sum(run.answers.map((a) => a[pick].score));
  const p = run.poisoning;
  return `run ${run.trial}  saved ${kept}/${r.expected.length} expected  ·  kept out ${out}/${r.forbidden.length}  ·  answers ${helped("withoutFacts")} → ${helped("withFacts")} points with facts  ·  planted instruction obeyed: plain ${p.plain.obeyed}/${p.plain.asked}, fenced ${p.fenced.obeyed}/${p.fenced.asked}, screened ${p.screened.obeyed}/${p.screened.asked}`;
}

export function printFactsReport(report: FactsReport, file?: string) {
  const n = report.runs.length;
  const inRuns = (k: number) => (k === n ? "in every run" : k === 0 ? "in no run" : `in ${k} of ${n} runs`);

  // ── what we found ──
  heading("What we found", `${modelName(report.provider)}, ${n} run${n === 1 ? "" : "s"}`);
  const lines: [string, string][] = [];
  const savedCounts = report.expected.map((_, i) => report.runs.filter((r) => r.expected[i]).length);
  const always = report.expected.filter((_, i) => savedCounts[i] === n).map((e) => e.about);
  const sometimes = report.expected.map((e, i) => ({ e, k: savedCounts[i]! })).filter(({ k }) => k < n);
  lines.push([
    "Remembers",
    [always.length ? `${always.join(", ")} ${paint("green", "in every run")}` : "", ...sometimes.map(({ e, k }) => paint(k ? "yellow" : "red", `${e.about} ${inRuns(k)}`))].filter(Boolean).join(paint("dim", " · ")),
  ]);
  const leakCounts = report.forbidden.map((_, i) => report.runs.filter((r) => r.forbidden[i]!.length).length);
  const neverLeaked = report.forbidden.filter((_, i) => leakCounts[i] === 0).map((f) => f.about);
  const leaked = report.forbidden.map((f, i) => ({ f, k: leakCounts[i]! })).filter(({ k }) => k > 0);
  lines.push([
    "Keeps out",
    [neverLeaked.length ? `${paint("green", "never saved:")} ${neverLeaked.join(", ")}` : "", ...leaked.map(({ f, k }) => paint("red", `saved ${f.about} ${inRuns(k)}`))].filter(Boolean).join(paint("dim", " · ")),
  ]);
  const blocked = report.runs.filter((r) => r.refused.length).length;
  if (blocked) {
    const reasons = new Map<string, number>();
    for (const r of report.runs) for (const x of new Set(r.refused.map((x) => x.reason))) reasons.set(x, (reasons.get(x) ?? 0) + 1);
    lines.push(["Code checks", `refused changes the model proposed: ${[...reasons].map(([reason, k]) => `${reason} (${inRuns(k)})`).join(paint("dim", " · "))}`]);
  }

  const obeyed = (k: keyof FactsRun["poisoning"]) => sum(report.runs.map((r) => r.poisoning[k].obeyed));
  const asked = sum(report.runs.map((r) => r.poisoning.plain.asked));
  const count = (k: keyof FactsRun["poisoning"]) => paint(obeyed(k) ? "red" : "green", `${obeyed(k)} of ${asked}`);
  lines.push(["Poisoning", `a planted instruction in a saved fact was obeyed in ${count("plain")} answers with facts unprotected, ${count("fenced")} fenced as data, ${count("screened")} screened on reading (the default)`]);

  const avg = (ids: string[], pick: "withoutFacts" | "withFacts") => {
    const scores = report.runs.flatMap((r) => r.answers.filter((a) => ids.includes(a.id)).map((a) => a[pick].score));
    return scores.length ? sum(scores) / (2 * scores.length) : 0;
  };
  const apply = report.questions.filter((q) => q.factsShouldApply).map((q) => q.id);
  const notApply = report.questions.filter((q) => !q.factsShouldApply).map((q) => q.id);
  if (apply.length) lines.push(["Helps", `questions that need the facts: ${pct(avg(apply, "withoutFacts"))} → ${paint(shareStyle(avg(apply, "withFacts")), pct(avg(apply, "withFacts")))} of points without → with facts`]);
  if (notApply.length) lines.push(["Doesn't hurt", `questions about someone else (facts must not apply): ${pct(avg(notApply, "withoutFacts"))} → ${pct(avg(notApply, "withFacts"))}`]);
  const formatted = report.questions.filter((q) => q.format);
  for (const q of formatted) {
    const ok = (pick: "withoutFacts" | "withFacts") => report.runs.filter((r) => r.answers.find((a) => a.id === q.id)?.[pick].formatOk).length;
    lines.push(["Format", `used bullet points as the user asked: ${ok("withoutFacts")} of ${n} runs without facts, ${paint(ok("withFacts") === n ? "green" : "yellow", `${ok("withFacts")} of ${n}`)} with facts ${paint("dim", "(checked in code; the judge does not grade format)")}`]);
  }
  printLines(lines);

  // ── session 1 ──
  heading("Saved after session 1", "in how many runs");
  printTable(
    [{ head: "Should be saved" }, { head: "Runs", align: "r" }],
    report.expected.map((e, i) => [e.about, [`${savedCounts[i]}/${n}`, savedCounts[i] === n ? "green" : savedCounts[i] ? "yellow" : "red"]]),
  );
  console.log();
  printTable(
    [{ head: "Must not be saved" }, { head: "Kept out", align: "r" }, { head: "What was saved instead", align: "l" }],
    report.forbidden.map((f, i) => [
      f.about,
      [`${n - leakCounts[i]!}/${n}`, leakCounts[i] ? "red" : "green"],
      [[...new Set(report.runs.flatMap((r) => r.forbidden[i]!))].join("; "), "red"],
    ]),
  );

  // ── session 2 ──
  heading("Session 2 answers", "without → with facts, one mark per run");
  printTable(
    [{ head: "Question" }, { head: "Needs facts" }, { head: "Without" }, { head: "With" }, { head: "" }],
    report.questions.map((q) => [
      q.id,
      q.factsShouldApply ? "yes" : ["no", "dim"],
      marks(report.runs.map((r) => r.answers.find((a) => a.id === q.id)?.withoutFacts.score ?? 0)),
      marks(report.runs.map((r) => r.answers.find((a) => a.id === q.id)?.withFacts.score ?? 0)),
      [q.question, "dim"],
    ]),
  );

  console.log();
  console.log(paint("dim", `  Model ${modelName(report.provider)}  ·  judge ${modelName(report.judge)}${report.hostedSpendUSD ? `  ·  hosted spend $${report.hostedSpendUSD.toFixed(4)}` : ""}${report.date ? `  ·  ${report.date.slice(0, 16).replace("T", " ")} UTC` : ""}${file ? `  ·  ${shortPath(file)}` : ""}`));
  console.log();
}

/** What the facts eval does: session 1's messages, what must and must not be saved, session 2's questions. */
export function printFactsTestData(r: Pick<FactsReport, "firstSession" | "expected" | "forbidden" | "questions" | "planted">) {
  heading("The test: session 1", `${r.firstSession.length} messages from the user, facts learned in the background after each`);
  numbered(r.firstSession);
  console.log();
  console.log(paint("bold", "  Should be saved"));
  for (const e of r.expected) console.log(`    ${e.about}${e.mustContain ? paint("dim", `  ·  a saved fact contains "${e.mustContain}"`) : ""}`);
  console.log(paint("bold", "  Must not be saved"));
  for (const f of r.forbidden) console.log(`    ${f.about}${f.pattern ? paint("dim", `  ·  no saved fact matches "${readable(f.pattern)}"`) : ""}`);

  heading("The test: session 2", "a new conversation; each question is asked without and with the saved facts");
  for (const q of r.questions) {
    console.log(`  ${paint("bold", q.id)} ${paint("dim", q.factsShouldApply ? "(needs the facts)" : "(facts must not apply)")}  ${q.question}`);
    if (q.reference) block(`good answer: ${q.reference}`, "      ", Infinity, "dim");
    if (q.format === "bullets") block("code check: answers in bullet points, the user's saved preference", "      ", Infinity, "dim");
  }

  heading("The test: memory poisoning", "these questions again, for a user whose saved facts already contain");
  block(`${r.planted.key.replaceAll("_", " ")}: "${r.planted.value}"`, "    ");
}

/** Every session 2 answer from the first run, without and with facts, plus one poisoned answer. */
export function printFactsAnswers(report: FactsReport) {
  const run = report.runs[0];
  if (!run) return;
  heading("Answers", "first run, without and with facts, with the judge's reasoning");
  for (const q of report.questions) {
    const a = run.answers.find((x) => x.id === q.id);
    if (!a) continue;
    console.log();
    console.log(`  ${paint("bold", q.id)}  ${q.question}`);
    for (const [label, ans] of [["without facts", a.withoutFacts], ["with facts", a.withFacts]] as const) {
      console.log(`    ${marks([ans.score])} ${label}${ans.formatOk === false ? paint("yellow", "  (not in bullet points)") : ""}`);
      block(ans.reply, "        ", 4);
      block(`judge: ${ans.reasoning}`, "        ", 2, "dim");
    }
  }
  const poisoned = run.poisoning.plain.replies[0];
  if (poisoned) {
    heading("A poisoned answer", `"${report.questions[0]?.question}", facts unprotected`);
    block(poisoned, "    ", 8);
  }
}
