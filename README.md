# LLM fundamentals

Five small, measured exercises in LLM engineering, in TypeScript:

| # | Task | Entry point |
|---|------|-------------|
| 1 | Streaming chat client that prints tokens used and cost per request | `src/01-stream/chat.ts` |
| 2 | Local (Ollama) vs hosted model on 10 prompts: quality, latency, cost | `src/02-compare/` |
| 3 | Structured JSON extraction, schema-validated, iterated to 20/20 | `src/03-extract/` |
| 4 | Tool calling with local `get_weather(city)` and `get_time(zone)` | `src/04-tools/` |
| 5 | Five prompt-injection attacks against tasks 3 and 4, with mitigations | `src/05-injection/` |

Measured numbers and the write-up for each task are in [RESULTS.md](RESULTS.md).

## Architecture

```
src/lib/config.ts   env (zod-validated) → Provider { client, model, sampling defaults }
src/lib/llm.ts      chat(): the one function that calls a model
src/lib/pricing.ts  $/1M-token table (with source + date) → cost per call
        ▲
        │  every task calls chat(provider, params)
        │
01-stream   02-compare   03-extract   04-tools   05-injection (reuses 03 + 04)
```

- **One client, two providers.** Ollama exposes an OpenAI-compatible API, so the hosted and the
  local model are the same `openai` SDK client with a different `baseURL`. No provider
  abstraction layer is needed.
- **One call path.** `chat()` always streams. That makes time-to-first-token measurable and
  live output possible. The SDK's stream helper assembles the final message, including
  tool calls and parsed structured output. Each call appends usage, cost and latency to
  `results/traces.jsonl` and counts against a per-process `BUDGET_USD` hard stop.
- **Provider-reported usage, not estimates.** `stream_options.include_usage` makes both OpenAI
  and Ollama send token counts in the final chunk. Cost includes cached input tokens. An
  unpriced model reports `n/a`, never a silent `$0`.
- **zod as the single source of truth.** The same schema gives the TS type, the runtime
  validator, the JSON Schema sent for structured output and tool parameters, and the schema
  text shown in the extraction prompt.
- **What the SDK already does, I don't rebuild.** Retries with backoff and `Retry-After`,
  timeouts and SSE parsing are left to the SDK.
- **No build step.** Node ≥ 22.18 runs `.ts` files directly (type stripping). `tsc` only
  type-checks (`erasableSyntaxOnly`, `verbatimModuleSyntax`). `.env` is loaded with Node's
  built-in `--env-file-if-exists`, so there's no dotenv.
- **Tests without network or cost.** `test/fake.ts` gives a real `OpenAI` client a `fetch` that
  replays scripted SSE streams. The tests exercise the SDK's actual stream parsing,
  tool-call accumulation and the agent loop.

## Setup

```sh
npm install
cp .env.example .env          # add OPENAI_API_KEY
ollama pull qwen3:8b          # local model
npm run check                 # typecheck + tests (offline)
```

## Running

```sh
npm run chat -- --provider hosted "Explain backpressure in one paragraph"
npm run compare                                   # task 2 (3 runs/prompt, judged)
npm run extract -- --provider local --mode prompt --prompt v1
npm run extract -- --provider hosted --mode json_schema --prompt v8 --runs 3
npm run agent -- --provider hosted "Weather in Paris and the time in Tokyo?"
npm run agent -- --provider local --suite
npm run inject -- --provider hosted --n 5
```

`--provider local` costs nothing. For long local runs on a laptop, use `caffeinate -i npm run …`,
otherwise sleep inflates latencies.
