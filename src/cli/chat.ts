/**
 * Streams a single chat completion and reports token usage, cost and latency.
 *
 *   npm run chat -- --provider hosted "Explain backpressure in one paragraph"
 */
import { parseArgs } from "node:util";
import { chat, formatUSD } from "../llm/chat.ts";
import { createProvider } from "../llm/provider.ts";

const { values, positionals } = parseArgs({ allowPositionals: true, options: { provider: { type: "string", default: "local" } } });
const prompt = positionals.join(" ");
if (!prompt) {
  console.error('usage: npm run chat -- [--provider hosted|local] "your prompt"');
  process.exit(1);
}
const provider = createProvider(values.provider);

// Ctrl+C cancels the HTTP request instead of leaving it running.
const controller = new AbortController();
process.once("SIGINT", () => controller.abort());

const r = await chat(
  provider,
  { messages: [{ role: "user", content: prompt }] },
  { onToken: (t) => process.stdout.write(t), signal: controller.signal, tag: "cli.chat" },
);

const u = r.usage;
const cached = u?.prompt_tokens_details?.cached_tokens;
const reasoning = u?.completion_tokens_details?.reasoning_tokens;
console.log(
  `\n\n[${provider.name}:${r.completion.model}] ` +
    `in=${u?.prompt_tokens ?? "?"}${cached ? ` (cached ${cached})` : ""} ` +
    `out=${u?.completion_tokens ?? "?"}${reasoning ? ` (reasoning ${reasoning})` : ""} ` +
    `cost=${formatUSD(r.costUSD)} ttft=${r.ttftMs?.toFixed(0) ?? "?"}ms total=${r.latencyMs.toFixed(0)}ms`,
);
