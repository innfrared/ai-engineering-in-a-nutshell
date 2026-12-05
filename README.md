# LLM fundamentals

A small TypeScript codebase showing the core patterns of LLM application engineering, each
backed by an evaluation suite with measured results:

- **Streaming chat** with provider-reported token usage, cost and latency for every call
- **Local vs hosted** model comparison (Ollama vs OpenAI): quality, latency, cost
- **Structured extraction** of support tickets from free text, validated against a schema
- **Tool calling**: an agent loop with `get_weather(city)` and `get_time(zone)`
- **Prompt-injection defence**, tested with five attacks
- **Chat API with memory** (`POST /chat`, Redis): a sliding window of recent turns, a rolling
  summary of older ones, a token budget enforced before every call, and long-term facts about the
  user that survive new sessions

Results and analysis: [docs/results.md](docs/results.md). Memory design and the long-term facts
policy: [docs/memory.md](docs/memory.md).

## Layout

```
src/                      application code
  config/env.ts           environment, validated with zod
  llm/
    provider.ts           hosted (OpenAI) and local (Ollama) endpoints behind one type
    chat.ts               chat(): the only function that calls a model
    pricing.ts            price table → cost per call
    budget.ts             per-process spending limit
    trace.ts              one JSON line per call (usage, cost, latency)
  extraction/
    ticket.ts             the Ticket schema (the contract)
    prompt.ts             prompt builder with independent techniques
    examples.ts           worked examples, relative to today's date
    dates.ts              date formatting and the lookup calendar
    extractor.ts          extractTicket(), strict parsing, one repair turn
  agent/
    agent.ts              model ↔ tools loop, system prompts, output policy
    tool.ts               Tool type: zod schema + function → OpenAI tool definition
    tools/                get_weather, get_time
  security/
    output-guard.ts       deterministic check of answers before they are shown
  memory/
    chat-service.ts       a chat turn: queue, budget, model call, background upkeep
    context.ts            prompt assembly under a token budget (trim or summarise to fit)
    summarizer.ts         rolling summary of older turns
    facts.ts              long-term facts: extraction policy and rendering
    store.ts              storage interface
    redis-store.ts        Redis implementation (transcript, summary cursor, facts)
    tokens.ts             token counting
  server/
    app.ts                HTTP routes (Hono): /chat, sessions, facts, health
    main.ts               wiring and graceful shutdown
  cli/                    chat and agent command-line entry points
evals/                    measurement, separate from the application
  datasets/               prompts and gold-labelled messages
  model-comparison/       local vs hosted, pairwise LLM judge with position swap
  extraction/             prompt-variant ablation, scoring against gold labels
  agent/                  tool-calling scenarios with programmatic checks
  injection/              attacks with baseline and hardened defences
  memory/                 none vs full vs summary memory; long-term facts across sessions
  results/                committed JSON output of every suite
test/                     offline unit tests, mirroring src/
docs/results.md           measured results and analysis
docs/memory.md            chat memory design and when long-term facts should be used
docker-compose.yml        Redis 8 with append-only persistence
```

## Design decisions

- **One client, two providers.** Ollama serves the OpenAI-compatible API, so the hosted and local
  models are the same `openai` SDK client with a different base URL and sampling defaults.
- **One call path.** `chat()` always streams, so time to first token is measurable. It adds:
  - provider defaults
  - usage and cost from the provider's final usage chunk
  - a budget check
  - a trace line for each call

  It returns text, not parsed objects. Callers validate output themselves, so malformed JSON is a
  result to handle, not an exception from inside the SDK.
- **zod is the single source of truth.** One schema gives the TypeScript type, the runtime
  validator, the JSON Schema sent for structured output and tool parameters, and the schema text
  in the prompt.
- **Prompts are composed, not copied.** `buildExtractionPrompt` combines independent techniques
  (schema, date context, calendar, rules, examples, input isolation). The eval measures each one
  by switching them on in turn.
- **Cache-friendly prompts.** Everything except the final user turn is identical across requests,
  so providers can reuse the cached prefix. A test enforces this.
- **Defence in depth.** On top of prompt-level isolation, a deterministic output policy blocks
  protected values and unknown links, whatever the model does.
- **What the SDK already does is not rebuilt**: retries with backoff, `Retry-After`, timeouts and
  SSE parsing.
- **No build step.** Node ≥ 22.18 runs TypeScript directly; `tsc` only type-checks.

## Setup

```sh
npm install
cp .env.example .env          # add OPENAI_API_KEY
ollama pull qwen3:8b
docker compose up -d          # Redis on 127.0.0.1:6380
npm run check                 # typecheck + unit tests (offline, no API calls)
```

## Usage

```sh
npm run chat  -- --provider hosted "Explain backpressure in one paragraph"
npm run agent -- --provider hosted "Weather in Paris and the time in Tokyo?"

npm run eval:models                                             # local vs hosted
npm run eval:extraction -- --provider hosted --runs 3           # production prompt
npm run eval:extraction -- --provider local --variant all       # full ablation
npm run eval:agent      -- --provider hosted
npm run eval:injection  -- --provider hosted --trials 5

npm run serve                                                   # chat API on 127.0.0.1:8787
npm run eval:memory     -- --provider hosted                    # none vs full vs summary
npm run eval:facts      -- --provider hosted                    # long-term facts across sessions
```

`--provider local` (the default) costs nothing. Paid calls stop at `BUDGET_USD` per process.
