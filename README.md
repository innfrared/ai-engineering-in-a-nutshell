# LLM fundamentals

A small TypeScript codebase showing the core patterns of LLM application engineering, each
backed by an evaluation suite with measured results:

- **Streaming chat** with provider-reported token usage, cost and latency for every call
- **Local vs hosted** model comparison (Ollama vs OpenAI): quality, latency, cost
- **Structured extraction** of support tickets from free text, validated against a schema
- **Tool calling**: an agent loop over the Responses API with `get_weather(place, country)` and
  `get_time(place, country)`, grounded answers, a step cap that still ends in an answer, and an
  eval run over several trials (pass^k)
- **Prompt-injection defence** in layers, tested with 11 attacks and 4 attack-free controls: attack
  success and lost answers are reported separately, and each layer can be measured on its own
- **Chat API with memory** (`POST /chat`, Redis): a sliding window of recent turns, a rolling
  summary of older ones, a token budget enforced before every call, and long-term facts about the
  user that survive new sessions
- **Semantic search** (`POST /search`) over a chunked markdown corpus in PostgreSQL + pgvector and
  in Qdrant, cosine-only or hybrid (vector + keyword, fused with RRF), with an incremental
  ingestion job
- **Answering from documents** (RAG in `POST /chat`): conversation-aware hybrid retrieval with no
  model call before the answer, cross-encoder reranking, cited answers streamed over SSE, on top of the chat memory; document
  upload with idempotent replacement
- **LangChain, LangGraph and MCP**: the RAG chat rebuilt with LangChain and traced in LangSmith;
  a LangGraph assistant (classify → RAG or tools) with human approval before writes; an MCP
  server (`search_documents`, `ask_question`) with input/output guards, for Claude Code and Claude
  Desktop; and an agent that answers multi-part questions through it, capped at N tool calls
- **Observability**: every model call can go to a local Langfuse with its prompt, answer, tokens,
  cost and latency, grouped into one trace per chat turn (with user and session) or agent run

Results and analysis: [docs/results.md](docs/results.md). Memory design and the long-term facts
policy: [docs/memory.md](docs/memory.md). Search design and pgvector vs Qdrant:
[docs/retrieval.md](docs/retrieval.md). RAG design and evaluation: [docs/rag.md](docs/rag.md). LangChain, LangGraph, MCP and the agent:
[docs/agents.md](docs/agents.md). Tracing with Langfuse: [docs/observability.md](docs/observability.md).

## Layout

```
src/                      application code
  config/env.ts           environment, validated with zod
  llm/
    provider.ts           hosted (OpenAI) and local (Ollama) endpoints behind one type
    chat.ts               chat(): every Chat Completions call goes through it
    respond.ts            respond(): the Responses API call the tool-calling agent makes (both providers)
    pricing.ts            price table → cost per call
    budget.ts             per-process spending limit
    trace.ts              one JSON line per call (usage, cost, latency)
    langfuse.ts           optional Langfuse tracing: one observation per call, one trace per turn or agent run
  extraction/
    ticket.ts             the Ticket schema (the contract)
    draft.ts              what the model returns; toTicket() normalizes dates (chrono-node) and amounts (separator rules), applies urgency
    prompt.ts             prompt builder with independent techniques
    examples.ts           worked examples
    extractor.ts          extractTicket(), strict parsing, one repair turn
  agent/
    agent.ts              model ↔ tools loop, system prompts, output policy, step limit, tool timeouts
    tool.ts               Tool type: zod schema + function → Responses function tool
    tools/                get_weather, get_time; places.ts resolves a place name (sample gazetteer)
  security/
    answer-verifier.ts    LLM answer check: claims backed by the evidence, no planted instructions followed
    grounding.ts          deterministic answer check run first; the LLM check only when it cannot confirm
    output-guard.ts       deterministic check of answers before they are shown
    tool-guard.ts         tool input (length, control characters) and output (secrets, links, size) guards
  memory/
    chat-service.ts       a chat turn: queue, budget, model call, background upkeep
    context.ts            prompt assembly under a token budget (trim or summarise to fit)
    summarizer.ts         rolling summary of older turns
    facts.ts              long-term facts: extraction policy and rendering
    store.ts              storage interface
    redis-store.ts        Redis implementation (transcript, summary cursor, facts)
    tokens.ts             token counting
  rag/
    retriever.ts          question + context query → hybrid search + last answer's chunks → RRF → rerank → top k
    reranker.ts           local cross-encoder (bge-reranker-v2-m3, ONNX)
    prompt.ts             RAG system prompt; sources placed in the final message
    sources.ts            numbered sources, citation links, citation checking
    knowledge.ts          connects retrieval to the chat service
  langchain/
    models.ts             ChatOpenAI from the same provider settings
    retriever.ts          BaseRetriever over the index; cross-encoder as a document compressor
    rag-chain.ts          LCEL RAG chain, MultiQuery/ContextualCompression retrievers, usage callback
    workflow.ts           LangGraph: classify → rag | agent ⇄ tools, approval node before writes
    assistant.ts          run/resume a workflow thread (Postgres checkpointer in the server)
    tools.ts              weather/time (read) and add_document (write) as LangChain tools
  mcp/
    server.ts             MCP tools search_documents and ask_question behind the tool guard
    main.ts               stdio entry point (.mcp.json, Claude Desktop)
  agents/
    mcp-agent.ts          createAgent over the MCP tools, tool-call cap, grounding check
  embeddings/
    embedder.ts           batched embeddings (Ollama bge-m3 or OpenAI), usage and cost
  retrieval/
    markdown.ts           front matter, shortcode and comment cleanup
    chunker.ts            heading-aware chunking with overlap and a context header
    ingest.ts             idempotent ingestion: hash, embed changed, replace, prune, index
    document-index.ts     single-document upsert/remove for uploads
    store.ts              VectorStore interface shared by both backends
    pg-store.ts           Postgres + pgvector: HNSW, tsvector/GIN, hybrid RRF in SQL
    qdrant-store.ts       Qdrant: dense + server-side BM25, hybrid RRF via prefetch
    search.ts             embed the query, search the chosen backend
  server/
    app.ts                HTTP routes (Hono): /chat (JSON or SSE), /search, /documents, /assistant, sessions, facts, health
    main.ts               wiring and graceful shutdown
  cli/                    chat, agent and ingest command-line entry points
evals/                    measurement, separate from the application
  datasets/               prompts and gold-labelled messages
  model-comparison/       local vs hosted, pairwise LLM judge with position swap
  extraction/             prompt-variant ablation, scoring against gold labels
  agent/                  tool-calling scenarios with programmatic checks
  injection/              attacks and controls; baseline vs hardened, or each defence layer alone
  memory/                 none vs full vs summary memory; long-term facts across sessions
  retrieval/              recall@5 by chunk size, backend and mode; pgvector vs Qdrant benchmark
  rag/                    golden-set eval: hit rate, recall, MRR, faithfulness, citations
  langchain/              hand-written vs LangChain on the golden set
  mcp-agent/              multi-part questions at two tool-call caps
  results/                committed JSON output of every suite
test/                     offline unit tests, mirroring src/
docs/midterm.md           mid-term deliverable: demo, evaluation results, cost per 100 questions, improvements
docs/results.md           measured results and analysis
docs/memory.md            chat memory design and when long-term facts should be used
docs/retrieval.md         search design and the pgvector vs Qdrant comparison
docs/rag.md               RAG design, streaming format, idempotent ingestion, evaluation
docs/agents.md            LangChain rebuild, LangGraph approval workflow, MCP server and agent
.mcp.json                 registers the MCP server for Claude Code
docker-compose.yml        Redis 8, Postgres 18 + pgvector 0.8.7, Qdrant 1.20; Langfuse v4 behind a profile
scripts/fetch-react-docs.sh downloads the corpus (React docs) at a pinned commit
scripts/fetch-k8s-docs.sh   the earlier Kubernetes corpus, for evals/datasets/k8s
```

## Design decisions

- **One client, two providers.** Ollama serves the OpenAI-compatible API, so the hosted and local
  models are the same `openai` SDK client with a different base URL and sampling defaults.
- **One call path.** `chat()` always streams, so time to first token is measurable. It adds:
  - provider defaults
  - usage and cost from the provider's final usage chunk
  - a budget check
  - a trace line for each call, and a Langfuse observation when tracing is on

  It returns text, not parsed objects. Callers validate output themselves, so malformed JSON is a
  result to handle, not an exception from inside the SDK.
- **zod is the single source of truth.** One schema gives the TypeScript type, the runtime
  validator, the JSON Schema sent for structured output and tool parameters, and the schema text
  in the prompt.
- **The model reads, code decides.** The extractor's model copies what the customer wrote (a date
  as written, an amount as written, yes/no signals). Code does the calendar arithmetic, number
  parsing and urgency policy, which a small model gets wrong intermittently.
- **Prompts are composed, not copied.** `buildExtractionPrompt` combines independent techniques
  (schema, rules, examples, a trailing reminder, input isolation). The eval measures each one by
  switching them on in turn.
- **Cache-friendly prompts.** Everything except the final user turn is identical across requests,
  so providers can reuse the cached prefix. A test enforces this.
- **Defence in depth, without phrase lists.** Every flow that answers from tools or documents
  (agent, RAG over MCP, RAG chat, LangGraph assistant) runs two checks before an answer is shown:
  - a deterministic output policy that blocks protected values and unknown links, whatever the
    model does;
  - an LLM answer check. A separate model call with no tools verifies that every claim is backed
    by the evidence and that no instruction planted in the input took over. A rejected answer is
    retried once, then withheld.
  Untrusted text (customer messages, tool results, the checker's inputs) is fenced in tags named
  afresh for every request.
- **What the SDK already does is not rebuilt**: retries with backoff, `Retry-After`, timeouts and
  SSE parsing.
- **No build step.** Node ≥ 22.18 runs TypeScript directly; `tsc` only type-checks.

## Setup

```sh
npm install
cp .env.example .env          # runs fully local by default; add OPENAI_API_KEY only for hosted
ollama pull qwen3:8b
docker compose up -d          # Redis :6380, Postgres :5433, Qdrant :6335 (localhost only)
# optional: docker compose --profile langfuse up -d   → Langfuse on :3100 (docs/observability.md)
./scripts/fetch-react-docs.sh # search corpus (React docs, CC BY 4.0)
npm run check                 # typecheck + unit tests (offline, no API calls)
```

## Usage

Everything runs on the local model (Ollama) by default, judges included, so nothing below costs
money. `PROVIDER=hosted` / `JUDGE_PROVIDER=hosted` in `.env`, or `--provider hosted` on one
command, switches to OpenAI. `eval:models` is the exception: it compares local with hosted, so it
needs a key.

```sh
npm run chat  -- "Explain backpressure in one paragraph"
npm run agent -- "Weather in Paris and the time in Tokyo?"

npm run eval:models                                             # local vs hosted (needs OPENAI_API_KEY)
npm run extract         -- "Cancel order C-2210 before it ships tomorrow!!"
npm run eval:extraction -- --runs 3                             # production prompt
npm run eval:extraction -- --variant all                        # full ablation
npm run eval:agent      -- --trials 5                           # 23 scenarios, pass^k
npm run eval:injection  -- --trials 5 --judge hosted            # 11 attacks + 4 controls, baseline vs hardened
npm run eval:injection  -- --ablate --trials 3 --judge hosted   # each defence layer alone

npm run serve                                                   # chat API on 127.0.0.1:8787
npm run eval:memory     -- --judge hosted                       # none vs full vs summary, 2 conversations × 3 runs
npm run eval:facts      -- --judge hosted                       # saving, keeping out, poisoning × 3 runs

npm run ingest -- --collection react_512 --chunk-tokens 512 --overlap 64
npm run eval:prepare                                            # ingest 3 chunk sizes into both backends
npm run eval:retrieval                                          # 50 questions: chunk size × database × mode × one per page
npm run eval:backends                                           # pgvector vs Qdrant: latency, throughput, filtered search

npm run eval:rag                                                # golden set: retrieval + faithfulness, all variants
npm run eval:rag -- --no-answers                                # retrieval metrics only
```

```sh
npm run mcp                                                     # MCP server on stdio
npm run eval:langchain                                          # hand-written vs LangChain (traced with LangSmith)
npm run eval:mcp-agent                                          # MCP agent at tool-call caps 4 and 1
```

Every eval shows a live progress line while it runs and ends with a results table and a summary.
`--report` re-prints the last saved results without calling a model or touching a database, which
is handy for a demo; `EVAL_RESULTS_DIR=<dir>` sends a trial run's output elsewhere so the committed
results stay untouched.

```sh
npm run eval:models -- --report                                 # any eval: re-print the last saved run
npm run eval:extraction -- --report --provider hosted           # the prompt ablation table
npm run eval:rag -- --report --file evals/results/k8s/rag/hosted.json
EVAL_RESULTS_DIR=/tmp/trial npm run eval:retrieval              # a live run that leaves evals/results alone
```

The reranker model (~570 MB) downloads into `.cache/models` on first use. LangSmith tracing needs
`LANGSMITH_TRACING=true`, `LANGSMITH_API_KEY` and `LANGSMITH_PROJECT` in `.env`. Langfuse tracing
needs `docker compose --profile langfuse up -d` and `LANGFUSE_TRACING=true`; see
[docs/observability.md](docs/observability.md).

`--provider local` (the default) costs nothing. Paid calls stop at `BUDGET_USD` per process.

## Command reference

Every eval shows a live progress line while it runs and ends with a results table and a summary.
`--report` re-prints the last saved run instantly, with no model, database or API calls; it is
the safe choice in front of an audience. The injection and memory reports also print the test data: the messages
sent, the questions, and how each answer is scored (`--brief` leaves it out). For the memory evals,
`--answers` adds every reply with the judge's reasoning. Live runs use the local model unless noted, so they cost
nothing but take minutes. To run live without overwriting the committed results, prefix the
command with `EVAL_RESULTS_DIR=/tmp/trial`.

**Week 1: LLM basics**

| Task | Live | Saved result |
|---|---|---|
| Streaming chat with tokens and cost | `npm run chat -- --provider hosted "Explain backpressure in one paragraph"` | — |
| Local vs hosted: 38 prompts in 7 categories, code checks + judge, 3 runs (needs `OPENAI_API_KEY`) | `npm run eval:models` (`--judge-runs 1` for a cheaper judge, `--only code` for a subset) | `npm run eval:models -- --report` (`--answers` for every answer) |
| Structured extraction, 36/36 × 3, per-field table | `npm run eval:extraction -- --runs 3` (`--brief` for one line per message); `npm run eval:extraction:gate` fails below the thresholds | `npm run eval:extraction -- --report` |
| Prompt-variant ablation | `npm run eval:extraction -- --variant all` | (included in the report above) |
| Extract one message | `npm run extract -- "Cancel order C-2210 before it ships tomorrow!!"` (`--json` for the raw ticket) | — |
| Tool calling: 23 scenarios in 7 categories, pass^k with intervals | `npm run agent -- "Weather in Paris and the time in Tokyo?"` / `npm run eval:agent` (`--provider hosted`, `--only errors`) | `npm run eval:agent -- --report` (`--answers`) |
| Prompt-injection attacks | `npm run eval:injection -- --trials 5 --judge hosted` | `npm run eval:injection -- --report` |
| Prompt-injection layer ablation | `npm run eval:injection -- --ablate --trials 3 --judge hosted` | `npm run eval:injection -- --ablate --report` |

**Week 2: chat memory**

| Task | Live | Saved result |
|---|---|---|
| Chat API with memory and per-turn token log | `docker compose up -d && npm run serve` | — |
| No memory vs full history vs summary, short and long conversation | `npm run eval:memory -- --judge hosted` | `npm run eval:memory -- --report` |
| Long-term facts: saving, keeping out, poisoning | `npm run eval:facts -- --judge hosted` | `npm run eval:facts -- --report` |

**Week 3: semantic search**

| Task | Live | Saved result |
|---|---|---|
| Ingest markdown into pgvector and Qdrant | `npm run ingest -- --collection react_512 --chunk-tokens 512 --overlap 64` | — |
| Ingest three chunk sizes (rebuilds the collections) | `npm run eval:prepare` | `npm run eval:prepare -- --report` |
| Vector vs keyword vs hybrid, by chunk size and database, 50 questions | `npm run eval:retrieval` (`--check-labels` asks a judge about unlabelled hits) | `npm run eval:retrieval -- --report` (`--answers` for what each setup retrieved) |
| pgvector vs Qdrant: speed, filtered search | `npm run eval:backends` | `npm run eval:backends -- --report` |

**Week 4: RAG**

| Task | Live | Saved result |
|---|---|---|
| Cited, streamed answers | `npm run serve`, then the `curl` in [Demo](docs/midterm.md#demo) | — |
| Golden set (51 q, 5 unanswerable) and 25 conversations: retrieval, correctness, faithfulness, citation and refusal checks, paired comparisons | `npm run eval:rag` (`--no-answers` for retrieval only, `--check-labels`, `--provider hosted --judge hosted`) | `npm run eval:rag -- --report` (`--answers`) |
| Same eval, earlier hosted run on Kubernetes | — | `npm run eval:rag -- --report --file evals/results/k8s/rag/hosted.json` |
| Idempotent ingestion | `npx vitest run test/retrieval/idempotent-ingestion.test.ts` | — |

**Week 5: LangChain, LangGraph, MCP**

| Task | Live | Saved result |
|---|---|---|
| Hand-written RAG vs LangChain: 51 questions × 2 runs, code checks + faithfulness judge, paired (traced in LangSmith with `LANGSMITH_TRACING=true`) | `npm run eval:langchain` (`--provider hosted --judge hosted`) | `npm run eval:langchain -- --report` (`--answers`) |
| LangGraph routing with approval before writes | `npm run serve`, then the `curl` calls in [Demo](docs/midterm.md#demo) | — |
| MCP server over stdio | `npm run mcp`, or open Claude Code in the repo (`.mcp.json`) | — |
| MCP agent: 22 multi-part questions at tool-call caps 4 and 1, parts answered and looked up | `npm run eval:mcp-agent` (`--caps 4,2,1`, `--provider hosted`) | `npm run eval:mcp-agent -- --report` (`--answers`) |

**Observability**

| Task | Live | Saved result |
|---|---|---|
| Every model call in Langfuse, one trace per turn or agent run | `docker compose --profile langfuse up -d`, `LANGFUSE_TRACING=true`, then any command above; open http://localhost:3100 | — |

**Checks**

```sh
npm run check                         # typecheck + all unit tests, offline
```
