/**
 * Task 1 — stream a chat completion and report tokens + cost.
 *
 *   npm run chat -- --provider hosted "Explain backpressure in one paragraph"
 */
import { getProvider, parseProviderArg } from "../lib/config.ts";
import { chat, fmtUSD } from "../lib/llm.ts";

const args = process.argv.slice(2);
const provider = getProvider(parseProviderArg(args));
const prompt = args.filter((a, i) => a !== "--provider" && args[i - 1] !== "--provider").join(" ");
if (!prompt) {
  console.error('usage: npm run chat -- [--provider hosted|local] "your prompt"');
  process.exit(1);
}

// Ctrl+C cancels the in-flight request instead of leaving it running.
const controller = new AbortController();
process.once("SIGINT", () => controller.abort());

const r = await chat(
  provider,
  { messages: [{ role: "user", content: prompt }] },
  { onToken: (t) => process.stdout.write(t), signal: controller.signal, tag: "01-stream" },
);

const u = r.usage;
const reasoning = u?.completion_tokens_details?.reasoning_tokens;
const cached = u?.prompt_tokens_details?.cached_tokens;
console.log(
  `\n\n[${provider.name}:${r.completion.model}] ` +
    `in=${u?.prompt_tokens ?? "?"}${cached ? ` (cached ${cached})` : ""} ` +
    `out=${u?.completion_tokens ?? "?"}${reasoning ? ` (reasoning ${reasoning})` : ""} ` +
    `cost=${fmtUSD(r.costUSD)} ttft=${r.ttftMs?.toFixed(0) ?? "?"}ms total=${r.latencyMs.toFixed(0)}ms`,
);
