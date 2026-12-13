/**
 * Streams a single chat completion and reports token usage, cost and latency.
 *
 *   npm run chat -- --provider hosted "Explain backpressure in one paragraph"
 */
import { parseArgs } from "node:util";
import { chat } from "../llm/chat.ts";
import { createProvider } from "../llm/provider.ts";
import { exitWithFriendlyError } from "./errors.ts";
import { MarkdownStream } from "./markdown.ts";
import { costPart, modelPart, seconds, statsLine, tokensPart, totalPart } from "./stats.ts";
import { env } from "../config/env.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { provider: { type: "string", default: env.PROVIDER }, "max-tokens": { type: "string", default: "1024" } },
});
const prompt = positionals.join(" ");
if (!prompt) {
  console.error('usage: npm run chat -- [--provider hosted|local] "your prompt"');
  process.exit(1);
}
const provider = createProvider(values.provider);

// Ctrl+C cancels the HTTP request instead of leaving it running.
const controller = new AbortController();
process.once("SIGINT", () => controller.abort());

// Local models get the sampling their authors recommend for chat (qwen3, non-thinking mode): with
// temperature 0 a small model can fall into an endless repetition loop. Evals keep temperature 0
// for reproducibility. Hosted reasoning models reject custom sampling, so they keep the defaults.
const sampling = provider.local ? { temperature: 0.7, top_p: 0.8, presence_penalty: 1.5 } : {};
const maxTokens = Number(values["max-tokens"]);

// Models answer in Markdown; in a terminal it is rendered as it streams. Piped output stays raw.
const markdown = process.stdout.isTTY && !process.env.NO_COLOR ? new MarkdownStream() : null;

const r = await chat(
  provider,
  { messages: [{ role: "user", content: prompt }], max_completion_tokens: maxTokens, ...sampling },
  { onToken: (t) => process.stdout.write(markdown ? markdown.write(t) : t), signal: controller.signal, tag: "cli.chat" },
).catch(exitWithFriendlyError);

if (markdown) process.stdout.write(markdown.end());
if (r.completion.choices[0]?.finish_reason === "length") console.log(`\n\n[stopped at the ${maxTokens}-token limit; raise it with --max-tokens]`);
const u = r.usage;
const cached = u?.prompt_tokens_details?.cached_tokens;
const reasoning = u?.completion_tokens_details?.reasoning_tokens;
console.log(
  `\n\n${statsLine([
    modelPart(r.completion.model, provider.name),
    tokensPart(u?.prompt_tokens, u?.completion_tokens, cached, reasoning),
    costPart(r.costUSD),
    { value: seconds(r.ttftMs), color: "magenta", before: "first token " },
    totalPart(r.latencyMs),
  ])}`,
);
