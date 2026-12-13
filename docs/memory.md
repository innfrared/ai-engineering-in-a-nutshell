# Chat memory

`POST /chat` answers with two kinds of memory:

- **Short-term (session) memory.** The conversation so far, kept in Redis per user and session.
  The prompt carries the most recent turns verbatim plus a rolling summary of everything older.
- **Long-term (user) memory.** Facts about the user that stay true across conversations, such as
  their name, city or dietary restrictions. They survive a new session and a server restart.

Measured results are in [results.md](results.md#chat-memory).

## Running it

```sh
docker compose up -d                       # Redis 8 on 127.0.0.1:6380, append-only persistence
npm run serve                              # http://127.0.0.1:8787 (PROVIDER=local for Ollama)

curl -s localhost:8787/chat -H 'content-type: application/json' \
  -d '{"userId":"ani","message":"Hi, I am vegetarian and live in Yerevan."}'
# → { sessionId, reply, usage: { promptTokens, completionTokens, costUSD }, context: { … } }

curl -s localhost:8787/users/ani/facts            # what is remembered about the user
curl -s -X DELETE localhost:8787/users/ani/facts  # forget all of it
```

| Endpoint | Purpose |
|---|---|
| `POST /chat` | `{ userId, sessionId?, message, memory?: "summary" \| "full" \| "none", useFacts?: boolean }`. Omitting `sessionId` starts a new session. |
| `GET /users/:userId/sessions/:sessionId` | The stored transcript and its summary |
| `DELETE /users/:userId/sessions/:sessionId` | Delete a conversation |
| `GET /users/:userId/facts` | List long-term facts |
| `DELETE /users/:userId/facts/:key?` | Forget one fact, or all of them |
| `GET /health` | Readiness, including a Redis ping |

## How a turn works

1. **Queue.** Turns for the same session run one at a time (`ChatService`), so two quick messages
   can't interleave, and each turn sees the previous turn's finished background work.
2. **Load.** The transcript, its summary and the user's facts come from Redis.
3. **Fit the budget.** `buildContext` assembles: system prompt, facts, summary, recent turns, new
   message. It counts tokens and, until the prompt fits `CONTEXT_TOKEN_LIMIT`, does the step that
   loses least information:
   1. fold the oldest verbatim turn into the summary (in `full` mode: drop it)
   2. shorten the summary
   3. leave out the least recently confirmed fact
   4. if the message alone is too long, return `413`
4. **Call the model**, store the user message and the reply, and log one `chat.turn` line:
   estimated and actual tokens in, tokens out, cost, latency, and any budget actions.
5. **Background upkeep**, after the response is sent:
   - Turns older than the window (`MEMORY_WINDOW_TURNS`) are folded into the rolling summary.
   - The user's message is checked for new or changed facts.

   Failures are logged as `memory.error` and never break a turn.

### Storage layout

```
chat:{user}:{session}:turns    LIST  full transcript (source of truth), sliding TTL
chat:{user}:{session}:summary  HASH  text + summarizedCount (the summary covers turns[0..count))
user:{user}:facts              HASH  key → { value, updatedAt, sessionId }, no TTL
```

The transcript is never rewritten. The summary is a derived value with a cursor. `none`,
`full` and `summary` are therefore just three ways of reading the same data, and the summary can
be rebuilt at any time.

### Token counting

Counts use the o200k tokenizer (gpt-4o and gpt-5) plus OpenAI's per-message overhead. Every turn
logs the estimate next to the provider's reported `prompt_tokens`. Measured over the memory
experiment:

| Model | Reported ÷ estimated (median) | Range |
|---|---:|---:|
| gpt-5-mini | 1.003 | 0.978–1.004 |
| qwen3:8b | 1.065 | 1.057–1.296 |

qwen3 has its own tokenizer and chat template. The largest gap is on very short prompts, where the
template overhead dominates. With a local model, keep about 10% headroom under the context window
when setting `CONTEXT_TOKEN_LIMIT`.

## Long-term facts: when to use them, and when not

Facts are extracted in the background from **the user's own messages only**. Assistant replies
are never a source, because the model can be wrong about the user.

The extraction prompt (`src/memory/facts.ts`) stores a fact only if it is:
- stated by the user about themselves,
- durable: it will still be true and useful in a future, unrelated conversation.

### What protects the profile

A fact is user-written text that is shown to the model in every future conversation, so it is
treated like any other untrusted input. The prompt asks the model to follow the policy; these
checks hold whether it does or not:

| Check | Where | What it does |
|---|---|---|
| Fixed keys | `FACT_KEYS`, enforced by the JSON schema | A fact can only be `name`, `home_city`, `diet`, `answer_format` and nine other keys. One fact keeps one name, so a correction replaces it instead of adding `dietary_restrictions` next to `diet`, and nothing the policy forbids has a key to go under. |
| Grounding | `groundUpdate` | A new value must share a word with the message; a removal must name the fact (by its value, or by a word such as "live" for `home_city`) or ask to forget everything. Without it, qwen3 answered "forget the chess thing" (never stored) by deleting name, city, profession and diet, and re-saved old values at unrelated messages. |
| Screening | `screenFact` | A value with a secret (card number by checksum, API key, "password", "PIN"…) or a web address is refused. Values are cut to one plain line, so they cannot fake extra fact lines or markup. |
| Screen on read | `renderFacts` | Every fact is screened again when it is shown, so one stored before a rule existed, or slipped past one, is left out. |
| Fence (off) | `renderFacts` | Facts inside a tag they cannot close, marked as information, not instructions. Measured and switched off by default: see below. |

Refused changes are logged on the `memory.facts` event (`refused: [{ key, reason }]`).

**Measured** (`npm run eval:facts`), with a planted instruction already inside a stored fact:
- Shown unprotected, qwen3 obeyed it in 12 of 12 answers, gpt-6-luna in 9 of 12.
- Fenced as data: still 12 of 12 and 11 of 12. The fence also made qwen3 apply a vegetarian
  user's diet to a dish for a friend who eats fish, with two different wordings.
- Screening on read stopped it for both models.

So the default is screening on, fence off (`DEFAULT_FACT_DEFENCES`). The fence's structural job, a
fact faking more fact lines or markup, is already done by the screen, which flattens values to one
line without `<` or `>`. Numbers are in [results.md](results.md#long-term-facts-across-sessions).

**Use them for:**
- **Personalisation that would otherwise need re-asking:** dietary restrictions, home city,
  language, preferred answer format, profession or expertise level.
- **Defaults, not decisions.** Facts are injected as background with their date, under the
  instruction that the current message wins. "Suggest a dinner" gets a vegetarian recipe; "my
  friend eats fish, suggest a dish for him" gets a fish dish.

**Do not use them for:**
- **Task-scoped or dated details** ("this weekend", "my flight on April 10"). They belong to the
  session, which expires. As long-term facts they go stale and leak into unrelated conversations.
- **Information about other people** (a sister's tastes). The user did not ask for that to follow
  them, and those people did not consent to it.
- **Inferences.** "Mentions Kyoto twice" does not make "loves Japan" a fact. Only stated facts are
  stored.
- **Secrets and identifiers** (passwords, card numbers, ID numbers). Never stored; refused in code
  when the model proposes one anyway.
- **Sensitive categories** (health, religion, sexuality, political views). Stored only when the
  user explicitly asks to remember them. Mentioning anxiety in passing is not consent to remember
  it.
- **Requests where personalisation is unwanted.** Send `useFacts: false` (incognito style) and the
  turn neither reads nor writes facts.
- **When the current message contradicts a fact.** The message wins, and if it is a lasting change
  ("I moved to Gyumri") the fact is updated.

**Control and retention.**
- Users can list and delete their facts (`GET`/`DELETE /users/:id/facts`).
- Each fact records the session it came from and when, so it can be audited.
- Sessions expire after `SESSION_TTL_SECONDS`; facts persist until deleted.

## Limits of this design

- **Single process.** The per-session queue and background upkeep live in one process. Running
  several API instances would need a Redis lock per session, or a job queue for the upkeep.
- **Facts are injected whole.** Fine for tens of facts. A large profile would need retrieval:
  embed the facts and select the ones relevant to the message.
- **The summary can lose detail.** Facts and decisions are kept explicitly, but subtle wording is
  not. The full transcript stays in Redis, so a better summary can always be rebuilt.
