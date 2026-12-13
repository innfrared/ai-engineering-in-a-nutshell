# Mid-term: AI Knowledge Assistant

A chat assistant that answers questions about the React documentation with cited sources,
remembers the conversation, and runs fully locally: qwen3:8b on Ollama for generation, bge-m3 for
embeddings, a local cross-encoder for reranking, Postgres + pgvector (or Qdrant) for search, Redis
for memory. The same code switches to a hosted OpenAI model with `PROVIDER=hosted`.

Details are in [rag.md](rag.md), [retrieval.md](retrieval.md), [memory.md](memory.md) and
[agents.md](agents.md); every measured number is in [results.md](results.md).

## Demo

Setup, once (see the README for details):

```sh
docker compose up -d && ./scripts/fetch-react-docs.sh && npm run ingest
npm run serve                                    # API on 127.0.0.1:8787
```

1. **Cited, streamed answer.** Sources arrive before the first token.

   ```sh
   curl -N localhost:8787/chat -H 'content-type: application/json' -d '{
     "userId": "demo", "sessionId": "s1", "stream": true,
     "message": "Why does my useState initializer run twice?" }'
   ```

2. **Follow-up in the same session.** Retrieval uses the conversation, with no extra model call.

   ```sh
   curl -N localhost:8787/chat -H 'content-type: application/json' -d '{
     "userId": "demo", "sessionId": "s1", "stream": true,
     "message": "And how do I stop it in production?" }'
   ```

3. **Routing with human approval before a write** (LangGraph):

   ```sh
   curl -s localhost:8787/assistant -H 'content-type: application/json' \
     -d '{"threadId":"t1","message":"Save a note titled Effects tip: clean up subscriptions in the return function"}'
   curl -s localhost:8787/assistant/t1/decision -H 'content-type: application/json' -d '{"approved":true}'
   ```

4. **MCP server from Claude Code.** `.mcp.json` registers it as `docs`; open Claude Code in this
   repository and ask a question about React. Tool input and output pass through the guard.

5. **Evaluation results.** Each command below re-prints the last saved run without calling a
   model (`--report`); drop the flag to run it live.

   ```sh
   npm run eval:rag -- --report          # golden set: retrieval, correctness, refusals, paired comparisons
   npm run eval:langchain -- --report    # hand-written vs LangChain
   npm run eval:mcp-agent -- --report    # agent at tool-call caps 4 and 1
   ```

   The full list, for every task, is in [Command reference](#command-reference).

## Command reference

Every eval shows a live progress line while it runs and ends with a results table and a summary.
`--report` re-prints the last saved run instantly, with no model, database or API calls; it is
the safe choice in front of an audience. Live runs use the local model unless noted, so they cost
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
| Cited, streamed answers | `npm run serve`, then the `curl` in [Demo](#demo) | — |
| Golden set (51 q, 5 unanswerable) and 25 conversations: retrieval, correctness, faithfulness, citation and refusal checks, paired comparisons | `npm run eval:rag` (`--no-answers` for retrieval only, `--check-labels`, `--provider hosted --judge hosted`) | `npm run eval:rag -- --report` (`--answers`) |
| Same eval, earlier hosted run on Kubernetes | — | `npm run eval:rag -- --report --file evals/results/k8s/rag/hosted.json` |
| Idempotent ingestion | `npx vitest run test/retrieval/idempotent-ingestion.test.ts` | — |

**Week 5: LangChain, LangGraph, MCP**

| Task | Live | Saved result |
|---|---|---|
| Hand-written RAG vs LangChain: 51 questions × 2 runs, code checks + faithfulness judge, paired (traced in LangSmith with `LANGSMITH_TRACING=true`) | `npm run eval:langchain` (`--provider hosted --judge hosted`) | `npm run eval:langchain -- --report` (`--answers`) |
| LangGraph routing with approval before writes | `npm run serve`, then the `curl` calls in [Demo](#demo) | — |
| MCP server over stdio | `npm run mcp`, or open Claude Code in the repo (`.mcp.json`) | — |
| MCP agent: 22 multi-part questions at tool-call caps 4 and 1, parts answered and looked up | `npm run eval:mcp-agent` (`--caps 4,2,1`, `--provider hosted`) | `npm run eval:mcp-agent -- --report` (`--answers`) |

**Checks**

```sh
npm run check                         # typecheck + all unit tests, offline
```

## Evaluation results

All on the React corpus, local models, measured on 2026-12-12. Golden set: 20 questions with
expected sources, plus 9 two-turn conversations.

| | Baseline (hybrid, top 5) | + reranking (shipped) |
|---|---:|---:|
| Hit rate@5 | 1.00 | 1.00 |
| Recall@5 | 0.88 | 0.88 |
| MRR | 0.72 | **0.87** |
| Faithfulness (claims supported by sources) | 0.99 | **1.00** |
| Fully faithful answers | 19/20 | **20/20** |
| Follow-up hit rate@5 | 0.67 | **0.89** |
| Median retrieval time | 59 ms | 3.8 s |

- Retrieval, at the chunk sizes tried: recall@5 0.65–0.83 on 10 test queries; best with Qdrant
  hybrid at 1024 tokens (0.83) or cosine at 256 (0.80).
- LangChain rebuild: same quality within one question, but 2 LLM calls per question instead of 1
  and 3× the latency (29.6 s vs 9.9 s median).
- MCP agent: 10/11 key points at a cap of 4 tool calls; at a cap of 1 the grounding guard flagged
  the two links the model invented.
- Re-ingesting a document replaces its old chunks (`test/retrieval/idempotent-ingestion.test.ts`).

## Cost per 100 questions

| Setup | LLM calls / question | Cost per 100 questions | Median answer time |
|---|---:|---:|---:|
| **Local (default):** qwen3:8b, bge-m3, local reranker | 1 | **$0** marginal | 9.9 s |
| **Hosted (current): gpt-6-luna**, hybrid + reranking | 1 | **≈ $0.04** (estimate) | — |
| Hosted, measured with gpt-5-mini (shut down 2026-12-11) | 1 | $0.089 | — |
| gpt-5-mini with the earlier query-rewriting step | 2 | $0.112 | +3.4 s |
| LangChain rebuild, local | 2 | $0 | 29.6 s |

- **gpt-6-luna is an estimate, not a measurement.** It replaced gpt-5-mini after OpenAI shut that
  model down on 2026-12-11. A RAG answer here is roughly 2,500 prompt tokens and 250 output tokens;
  at luna's $0.10 / $0.50 per 1M that is about $0.0004 per question, 2.5× cheaper than gpt-5-mini.
  `npm run eval:rag -- --provider hosted` measures it once a key is set.
- **Where the gpt-5-mini figure comes from:** `evals/results/k8s/rag/hosted.json`, $0.0177 for the 20
  golden answers with reranking. It was measured on the Kubernetes corpus; the React chunks are
  the same size (mean 430 vs 429 tokens, k = 5), so the prompt and the cost per question are
  comparable. The React runs themselves were all local.
- **Memory adds to it in long conversations.** In the memory experiment (10 follow-ups on
  gpt-5-mini), summary memory cost $0.0080 in answers plus $0.0077 in background summarization,
  so about **$0.16 per 100 turns** once a conversation is long enough to summarize.
- **One-off and per-query embedding** would cost $0.019 to embed the whole corpus (939k tokens)
  with `text-embedding-3-small`, and a fraction of a cent per 100 queries. Locally it is $0.
- **Local is not free in time:** at about 10 s per answer, 100 questions occupy one machine for
  roughly 17 minutes run one after another. The reranker alone adds 3.8 s per question on CPU.
- **Grading is not serving cost:** the evals' judge calls are reported separately.

## What I would improve

1. **Close the known retrieval gap.** "Stop a child re-rendering when props are the same" never
   finds `memo.md`, in the search eval and in the agent. A HyDE-style or doc-term query expansion
   would target it; query rewriting fixed similar misses on Kubernetes but cost a model call and
   3.4 s per question, so it was replaced by conversation context.
2. **Make the reranker cheaper.** It is the biggest quality gain (MRR 0.72 → 0.87) and the biggest
   latency cost (3.8 s). A quantized ONNX model, fewer candidates (20 → 10) or a GPU would keep
   the gain.
3. **Use an independent judge for the React numbers.** Generator and judge were both qwen3:8b, so
   faithfulness 1.00 is graded by the model that wrote the answers. Re-run with
   `JUDGE_PROVIDER=hosted` before trusting it.
4. **Revisit chunking for this corpus.** The baseline is 512 tokens, but 256 (cosine) and 1024
   (hybrid on Qdrant) both recalled more on React. Re-run the golden set at those sizes.
5. **Deduplicate the top-k.** Several of the 5 chunks often come from the same page; grouping by
   document would leave room for a second relevant page on two-source questions.
6. **Grow the golden set and run it in CI.** 20 questions is a sanity check; 100+ questions with a
   regression threshold would catch retrieval changes before they ship.
