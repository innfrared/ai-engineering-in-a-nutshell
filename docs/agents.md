# LangChain, LangGraph and MCP

This part rebuilds the RAG chat with LangChain and compares it with the hand-written version. It
also adds:
- a LangGraph workflow with human approval before writes;
- an MCP server over the documentation, with guards on every tool call;
- an agent that answers multi-part questions through that server, with a cap on tool calls.

Measured results are in [results.md](results.md#langchain-langgraph-and-mcp).

## LangChain rebuild of the RAG chat (`src/langchain/`)

| Piece | LangChain building block | Hand-written equivalent (`src/rag/`) |
|---|---|---|
| Model | `ChatOpenAI`, built from the same Provider (endpoint, model, reasoning effort) | `chat()` over the OpenAI SDK |
| Retrieval | `DocsRetriever extends BaseRetriever` over the same pgvector index; that is LangChain's extension point for a store it has no integration for | `VectorStore.search` |
| Query expansion | `MultiQueryRetriever`: the LLM writes 3 variants; results are unioned | none per question: in a conversation, a context query and the last answer's chunks, fused with RRF |
| Reranking | `ContextualCompressionRetriever` + `CrossEncoderCompressor` (the same local cross-encoder) | `reranker.score`, best of question and context query |
| Prompt | `ChatPromptTemplate` with the same system prompt | `questionWithSources` |
| Pipeline | LCEL: `RunnablePassthrough.assign` → prompt → model → `StringOutputParser` | plain async functions |
| Cost accounting | `UsageCollector`, a callback handler summing every LLM call (including the retriever's) | provider usage per `chat()` call |

**Tracing.** With `LANGSMITH_TRACING=true`, LangChain sends every run to LangSmith (project
`LANGSMITH_PROJECT`) with no code changes. The hand-written pipeline is wrapped in `traceable`, so
both show up side by side in the same project. Calls made through `chat()`, outside LangChain,
go to Langfuse instead ([observability.md](observability.md)).

One detail matters: a step that calls another runnable must forward the `RunnableConfig`
(`retriever.invoke(question, config)`). Without it, callbacks and tracing stop at that step. The
first version missed this, and the usage collector undercounted LLM calls.

## LangGraph workflow (`src/langchain/workflow.ts`)

```
START → classify ─┬─ docs → rag ─────────────────────────────→ END
                  ├─ chat → chat ────────────────────────────→ END
                  └─ tool → agent ─┬─ no tool calls ─────────→ END
                                   ├─ read tools ─→ tools ─→ agent
                                   └─ write tool ─→ approve ─┬─ approved → tools → agent
                                                             └─ rejected → agent (told why)
```

- **classify:** structured output picks `docs`, `tool` or `chat`.
- **rag:** the LangChain RAG chain above.
- **agent:** the chat model with tools bound:
  - `get_weather` and `get_time` (week-1 tools, read only);
  - `add_document`, which writes a note into the knowledge base.
- **approve:** a human-approval node. Any write tool call routes here, and `interrupt()` pauses the
  graph. The checkpointer stores the paused state: Postgres via
  `@langchain/langgraph-checkpoint-postgres` in the server, `MemorySaver` in tests. The decision can
  therefore arrive later, from another request, even after a server restart (verified). `Command({ resume: { approved, comment } })` continues the run. A
  rejection answers each pending call with a refusal message instead of running it.

**HTTP:**

```sh
curl -s localhost:8787/assistant -H 'content-type: application/json' \
  -d '{"threadId":"t1","message":"Save a note titled Grace period tip: use terminationGracePeriodSeconds"}'
# → {"status":"awaiting_approval","threadId":"t1","actions":[{"name":"add_document","args":{…}}]}

curl -s localhost:8787/assistant/t1/decision -H 'content-type: application/json' -d '{"approved":true}'
# → {"status":"done","answer":"The note … has been saved …"}
```

A new message on a paused thread gets `409`; a decision on a thread with nothing pending gets `404`.

## MCP server (`src/mcp/`)

| Tool | Input | Output |
|---|---|---|
| `search_documents` | `query`, `k` (1–10), `mode` (`hybrid` or `vector`), `section` | Passages with page, section and documentation URL (`CORPUS_BASE_URL`); `structuredContent.hits` |
| `ask_question` | `question` | A cited answer plus its source list; `structuredContent` with cited numbers and sources |

**Guard step on every call** (`src/security/tool-guard.ts`):
- **Input,** before the tool runs:
  - control characters are stripped;
  - empty or oversized input (over 1,000 characters) is refused with a reason, so the calling
    model can rephrase;
  - there is no phrase list for "injection-shaped" input. Rewording defeats one ("disregard what
    you were told"), and a question that quotes such a phrase is legitimate. `ask_question`
    answers instead pass the answer check described below.
- **Output,** before the result leaves the server:
  - credentials (OpenAI-style keys, AWS keys, private keys) are redacted;
  - links to hosts outside the allowlist (the `CORPUS_BASE_URL` host, `react.dev`) are removed. Retrieved documents are
    untrusted text and contain many third-party links;
  - results are capped at 12,000 characters.

- **Answer check** on `ask_question` (`src/security/answer-verifier.ts`): a second model call
  verifies the answer against the retrieved sources. A rejected answer is retried once with the
  problem; a second rejection returns a refusal instead of the answer.

Guard decisions are logged to stderr. stdout carries the MCP protocol.

**Claude Code.** The repo's `.mcp.json` registers the server for anyone who opens the project:

```json
{ "mcpServers": { "docs": { "type": "stdio", "command": "node", "args": ["--env-file-if-exists=.env", "src/mcp/main.ts"] } } }
```

Run `claude` in the repo once and approve `docs`. Claude Code asks before starting
servers from a project file. `claude mcp list` shows its status.

**Claude Desktop.** Add to `~/Library/Application Support/Claude/claude_desktop_config.json` under
`mcpServers`, then restart Claude Desktop:

```json
"docs": {
  "command": "/opt/homebrew/bin/node",
  "args": ["--env-file-if-exists=/Users/imkn/Desktop/llm-fundamentals/.env", "/Users/imkn/Desktop/llm-fundamentals/src/mcp/main.ts"]
}
```

Claude Desktop starts servers from an arbitrary working directory, so the server resolves its log
and model-cache paths from the repository root, not the current directory. Both clients need the
docker compose databases and Ollama (embeddings) running.

## MCP agent (`src/agents/mcp-agent.ts`)

LangChain's `createAgent` with the MCP server's tools, loaded over stdio by
`@langchain/mcp-adapters` exactly as Claude Code loads them.
- **The cap:** `toolCallLimitMiddleware({ runLimit: N })`. Once N tool calls have run, further
  calls get a "Tool call limit exceeded" result, and the model must answer with what it has.
- **The grounding check:** every link in the final answer must have appeared in some tool result.
  Links that didn't are listed in a note appended to the answer.

  This was added after a local run with N = 2 on a three-part question. The model answered the
  blocked part from memory and cited a documentation URL it made up.

```sh
npm run mcp                              # the server alone, on stdio
npm run eval:mcp-agent                   # multi-part questions at two caps
```
