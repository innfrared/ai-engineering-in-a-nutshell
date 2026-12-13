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
- **Semantic search** (`POST /search`) over a chunked markdown corpus in PostgreSQL + pgvector and
  in Qdrant, cosine-only or hybrid (vector + keyword, fused with RRF), with an incremental
  ingestion job
- **Answering from documents** (RAG in `POST /chat`): query rewriting, hybrid retrieval and
  cross-encoder reranking, cited answers streamed over SSE, on top of the chat memory; document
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
    chat.ts               chat(): the only function that calls a model
    pricing.ts            price table → cost per call
    budget.ts             per-process spending limit
    trace.ts              one JSON line per call (usage, cost, latency)
    langfuse.ts           optional Langfuse tracing: one observation per call, one trace per turn or agent run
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
    tool-guard.ts         tool input (length, injection shape) and output (secrets, links, size) guards
  memory/
    chat-service.ts       a chat turn: queue, budget, model call, background upkeep
    context.ts            prompt assembly under a token budget (trim or summarise to fit)
    summarizer.ts         rolling summary of older turns
    facts.ts              long-term facts: extraction policy and rendering
    store.ts              storage interface
    redis-store.ts        Redis implementation (transcript, summary cursor, facts)
    tokens.ts             token counting
  rag/
    retriever.ts          rewrite → multi-query hybrid search → RRF → rerank → top k
    query-rewriter.ts     standalone question + documentation-term queries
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
  injection/              attacks with baseline and hardened defences
  memory/                 none vs full vs summary memory; long-term facts across sessions
  retrieval/              recall@5 by chunk size, backend and mode; pgvector vs Qdrant benchmark
  rag/                    golden-set eval: hit rate, recall, MRR, faithfulness, citations
  langchain/              hand-written vs LangChain on the golden set
  mcp-agent/              multi-part questions at two tool-call caps
  results/                committed JSON output of every suite
test/                     offline unit tests, mirroring src/
docs/results.md           measured results and analysis
docs/memory.md            chat memory design and when long-term facts should be used
docs/retrieval.md         search design and the pgvector vs Qdrant comparison
docs/rag.md               RAG design, streaming format, idempotent ingestion, evaluation
docs/agents.md            LangChain rebuild, LangGraph approval workflow, MCP server and agent
.mcp.json                 registers the MCP server for Claude Code
docker-compose.yml        Redis 8, Postgres 18 + pgvector 0.8.7, Qdrant 1.20; Langfuse v4 behind a profile
scripts/fetch-k8s-docs.sh downloads the test corpus at a pinned commit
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
docker compose up -d          # Redis :6380, Postgres :5433, Qdrant :6335 (localhost only)
# optional: docker compose --profile langfuse up -d   → Langfuse on :3100 (docs/observability.md)
./scripts/fetch-k8s-docs.sh   # search corpus (Kubernetes concept docs, CC BY 4.0)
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

npm run ingest -- --collection k8s_512 --chunk-tokens 512 --overlap 64
npm run eval:prepare                                            # ingest 3 chunk sizes into both backends
npm run eval:retrieval                                          # recall@5: chunk size × backend × mode
npm run eval:backends                                           # pgvector vs Qdrant latency, QPS, storage

npm run eval:rag                                                # golden set: retrieval + faithfulness, all variants
npm run eval:rag -- --no-answers                                # retrieval metrics only
```

```sh
npm run mcp                                                     # MCP server on stdio
npm run eval:langchain                                          # hand-written vs LangChain (traced with LangSmith)
npm run eval:mcp-agent                                          # MCP agent at tool-call caps 4 and 1
```

The reranker model (~570 MB) downloads into `.cache/models` on first use. LangSmith tracing needs
`LANGSMITH_TRACING=true`, `LANGSMITH_API_KEY` and `LANGSMITH_PROJECT` in `.env`. Langfuse tracing
needs `docker compose --profile langfuse up -d` and `LANGFUSE_TRACING=true`; see
[docs/observability.md](docs/observability.md).

`--provider local` (the default) costs nothing. Paid calls stop at `BUDGET_USD` per process.
