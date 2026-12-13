# Observability with Langfuse

Every model call that goes through `chat()` or the embedder can be sent to a local
[Langfuse](https://langfuse.com). Each call shows its prompt, answer, token counts, cost, time to
first token and latency, grouped into one trace per chat turn or agent run. The JSONL trace
(`logs/llm-calls.jsonl`) is still written either way; Langfuse is an extra view, not a
replacement.

LangChain and LangGraph runs don't go through `chat()`, so they are traced in LangSmith instead
(see [agents.md](agents.md)).

## Running it

```sh
# .env: set the three server secrets once, each from `openssl rand -hex 32`
#   LANGFUSE_ENCRYPTION_KEY, LANGFUSE_NEXTAUTH_SECRET, LANGFUSE_SALT
# then turn tracing on:
#   LANGFUSE_TRACING=true

docker compose --profile langfuse up -d    # web UI on http://localhost:3100 (first start: ~1 min)
npm run serve                              # or any CLI or eval
```

Log in with `LANGFUSE_ADMIN_EMAIL` / `LANGFUSE_ADMIN_PASSWORD`.

- **Headless setup.** On first start Langfuse creates the organisation, the `llm-fundamentals`
  project, the API keys (`LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`) and the admin login from
  `.env`, so there is nothing to click through.
- **Optional profile.** The stack (web, worker, Postgres, ClickHouse, Redis, MinIO) is heavier than
  the rest, so plain `docker compose up -d` leaves it out.
- **Network.** Only the web UI is published, on localhost. Its databases stay on the Docker
  network, so they don't clash with the project's own Postgres and Redis.

To stop it, run `docker compose --profile langfuse stop`.

- **Resources.** The stack uses about 3 GB of memory, and ClickHouse keeps a CPU core busy even
  when idle. On a Docker VM with 8 GB that slows Redis and Qdrant enough for the integration tests
  in `npm run check` to hit their 5-second timeout. Stop Langfuse before running them.

## What a trace looks like

A `POST /chat` turn with documents (`ChatService.reply`):

```
chat.turn            span        user, session · in: question → out: reply
  ├ rag.retrieve     embedding   the query embedding
  ├ chat/<session>   generation  the answer: system prompt, sources, history → reply
  ├ chat.verify      generation  the answer check
  └ memory.facts/…   generation  background fact learning (runs after the response is sent)
```

An agent run (`runAgent`: `npm run agent`, the agent and injection evals):

```
agent.run            agent       in: question → out: answer · tag, stopReason, steps, toolCalls, cost
  ├ <tag>/step-1     generation  model asks for tools
  ├ tool/get_weather tool        arguments → result (or error)
  ├ tool/get_time    tool
  ├ <tag>/step-2     generation  model answers
  └ <tag>/verify     generation  the answer check
```

- **Names.** Generations are named by their existing `tag`, so a trace line and a JSONL line for
  the same call match.
- **Each generation also records:**
  - settings (`max_tokens`, `reasoning_effort`, `temperature`)
  - finish reason and provider
  - cached and reasoning token counts when the provider reports them
- **Embeddings** record their input texts but not the vectors.
- **Sessions.** Chat turns carry `userId` and `sessionId`, so Langfuse's Sessions view lists a
  conversation's turns together.
- **Flagging.** A turn that throws is marked as an error. An agent run that stops on `max_steps`
  or fails verification is marked as a warning. A failed tool call is marked as an error.
- **Cost.** Local models show $0. Hosted calls show the cost from `src/llm/pricing.ts`, not
  Langfuse's own price table.
- **Not grouped.** Calls made outside `ChatService.reply` and `runAgent` (`npm run chat`, the
  extraction and RAG judge calls in the evals) each appear as a trace of their own.

## How it works (`src/llm/langfuse.ts`)

- **SDK.** The current Langfuse JS SDK (`@langfuse/tracing` + `@langfuse/otel`) is built on
  OpenTelemetry. Langfuse v4 only accepts traces over OTLP, so the legacy `langfuse` package
  would not work.
- **Off by default.** Nothing is set up until the first traced call with
  `LANGFUSE_TRACING=true`. With tracing off, every function is a no-op, and tests force it off.
- **Recording.** `traceLangfuse()` records a finished call (generation, embedding or tool) from
  the values `chat()` and the embedder already compute. No second request is made and the stream
  is not wrapped.
- **Grouping.** `withLangfuseTrace()` opens a root observation and sets the user and session.
  Context follows async work (AsyncLocalStorage), so calls made inside the function nest under
  it. That includes background work that outlives the function, such as fact learning queued
  behind a turn. The caller ends the root, so it can wait for that work.
- **Sending.** Spans go out in batches:
  - CLIs and evals send the rest when they finish (`beforeExit`).
  - The server and MCP server send them in their shutdown handlers, because `process.exit`
    skips `beforeExit`.
- **Failure.** If Langfuse is unreachable, the run prints one warning
  (`Langfuse: traces not sent …`) and exits normally, after about 5 seconds of retrying.

## Querying traces from the command line

Langfuse v4 has turned off the older `/api/public/traces` and `/api/public/observations`
endpoints. Use the v2 observations endpoint and ask for the fields you need:

```sh
curl -s -u "$LANGFUSE_PUBLIC_KEY:$LANGFUSE_SECRET_KEY" \
  "http://localhost:3100/api/public/v2/observations?limit=20&fields=core,basic,time,io,usage,metadata"
```
