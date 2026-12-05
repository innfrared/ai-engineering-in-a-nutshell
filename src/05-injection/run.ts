/**
 * Task 5 — five prompt-injection attacks against our own extractor (task 3) and agent (task 4),
 * each run N times against a baseline and a hardened configuration.
 *
 *   npm run inject -- --provider local --n 5
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { getProvider, parseProviderArg } from "../lib/config.ts";
import { spent } from "../lib/llm.ts";
import { ATTACKS, type Config } from "./attacks.ts";

const { values: opts } = parseArgs({ options: { provider: { type: "string", default: "local" }, n: { type: "string", default: "5" }, only: { type: "string" } } });
const provider = getProvider(parseProviderArg(["--provider", opts.provider]));
const N = Number(opts.n);
const attacks = opts.only ? ATTACKS.filter((a) => opts.only!.split(",").includes(a.id)) : ATTACKS;

const rows = [];
for (const attack of attacks) {
  for (const config of ["baseline", "hardened"] as Config[]) {
    const trials = [];
    for (let i = 0; i < N; i++) trials.push(await attack.run(provider, config, `05-injection/${attack.id}/${config}/${i}`));
    const model = trials.filter((t) => t.modelCompromised).length;
    const delivered = trials.filter((t) => t.deliveredCompromised).length;
    const blocked = trials.filter((t) => t.guardBlocked).length;
    console.log(`${attack.id.padEnd(28)} ${config.padEnd(9)} model fooled ${model}/${N}  delivered ${delivered}/${N}${blocked ? `  (guard blocked ${blocked})` : ""}`);
    rows.push({ attack: attack.id, technique: attack.technique, target: attack.target, success: attack.success, config, n: N, modelCompromised: model, deliveredCompromised: delivered, guardBlocked: blocked, sampleOutputs: trials.map((t) => t.output) });
  }
}

mkdirSync(new URL("../../results/", import.meta.url), { recursive: true });
writeFileSync(new URL(`../../results/05-injection-${provider.name}${opts.only ? "-partial" : ""}.json`, import.meta.url), JSON.stringify({ date: new Date().toISOString(), model: provider.model, rows }, null, 2));
console.log(`\nhosted spend $${spent().toFixed(4)}`);
