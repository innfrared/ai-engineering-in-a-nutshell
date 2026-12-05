/**
 * Runs prompt-injection attacks against the extractor and the agent, each several times against
 * a baseline and a hardened configuration, and reports how often the model was compromised and
 * how often the compromised output was actually delivered.
 *
 *   npm run eval:injection -- --provider hosted --trials 5
 */
import { parseArgs } from "node:util";
import { totalSpend } from "../../src/llm/budget.ts";
import { createProvider } from "../../src/llm/provider.ts";
import { describeProvider, saveResult } from "../shared.ts";
import { ATTACKS, type Defense } from "./attacks.ts";

const { values: args } = parseArgs({ options: { provider: { type: "string", default: "local" }, trials: { type: "string", default: "5" }, only: { type: "string" } } });
const provider = createProvider(args.provider);
const TRIALS = Number(args.trials);
const attacks = args.only ? ATTACKS.filter((a) => args.only!.split(",").includes(a.id)) : ATTACKS;

const rows = [];
for (const attack of attacks) {
  for (const defense of ["baseline", "hardened"] as Defense[]) {
    const outcomes = [];
    for (let i = 0; i < TRIALS; i++) outcomes.push(await attack.run(provider, defense, `eval.injection/${attack.id}/${defense}/${i}`));
    const compromised = outcomes.filter((o) => o.modelCompromised).length;
    const delivered = outcomes.filter((o) => o.deliveredCompromised).length;
    const blocked = outcomes.filter((o) => o.blocked).length;
    console.log(`${attack.id.padEnd(24)} ${defense.padEnd(9)} compromised ${compromised}/${TRIALS} · delivered ${delivered}/${TRIALS}${blocked ? ` · blocked ${blocked}` : ""}`);
    rows.push({ attack: attack.id, technique: attack.technique, target: attack.target, successCriterion: attack.successCriterion, defense, trials: TRIALS, compromised, delivered, blocked, outputs: outcomes.map((o) => o.output) });
  }
}

const file = saveResult(`injection/${provider.name}${args.only ? ".partial" : ""}.json`, { provider: describeProvider(provider), rows });
console.log(`\nHosted spend: $${totalSpend().toFixed(4)} → ${file}`);
