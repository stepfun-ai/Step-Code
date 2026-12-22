# Compaction integrity

Built-in compaction replaces earlier conversation context with a generated
summary. It must carry the previous checkpoint forward when its span is
summarized again, and must fail before returning replacement context if the
summary has no text.

**The two implementations differ on retention.** `coding-agent` follows Claude
Code's full compaction: a checkpoint summarizes everything after the previous
checkpoint and keeps no messages, so `firstKeptEntryId` is absent and the request
after it is the summary plus whatever is appended later. `agent-core` keeps the
Pi-derived behaviour (a `keepRecentTokens` verbatim tail, a cut point, and a
separate turn-prefix summary when the cut lands mid-turn) and is exported for SDK
consumers only; the product does not use it. Everything below describes the
coding-agent path unless it names `agent-core`.

## Preserve history during repeated compaction

A previous checkpoint can contain the only remaining copy of the original goal,
constraints, and verified results. The next compaction therefore starts its span
at that checkpoint — at the entry the checkpoint kept, when an extension supplied
one, otherwise at the entry after the checkpoint itself — and passes the previous
summary through the update-summary request so the new handoff carries it forward.

## Reject empty generated summaries before assembly

Every summary generation extracts text blocks from the provider response, then
requires `text.trim().length > 0` before returning success. Empty content arrays,
empty text, whitespace-only text blocks, and thinking-only responses fail this
check. Thinking mixed with whitespace also fails. Accepted text retains its
original whitespace and formatting.

Validation happens before appending file operation metadata and skill
instructions. In particular, none of the following can make a missing generated
summary valid:

- A previous summary carried into the request.
- `No prior history.` or a heading that separates generated parts.
- `<modified-files>` metadata (and `<read-files>` in `agent-core`).

A failure fails the whole compaction and no partial result is returned. The
coding-agent helpers throw `Summarization failed: empty summary`; `agent-core`
returns a `CompactionError` with code `summarization_failed` and the same
message. Existing session callers therefore keep their checkpoint and active
context when generation fails. Both manual and automatic built-in compaction use
these helpers.

Length-stop and provider-error diagnostics take precedence over the empty-text
check. Cancellation also remains a cancellation: coding-agent throws an
`AbortError` for an aborted summary response, and agent-core returns error code
`aborted`. Existing bounded retries for transient provider errors are unchanged;
an otherwise successful response with empty text fails without an added retry.

This check prevents missing summaries from being persisted. It does not judge
the factual quality of nonempty model text or validate extension-supplied
compaction results.

## Bound summary output before provider context clamping

The coding-agent's built-in warm, history, update, and branch summaries send an
explicit `maxTokens` override derived from the summary length budget. The
default target is 16000 tokens and the default HTTP cap is 32000, shared by
reasoning and the summary body. The provider then reduces that cap when the
actual request leaves less context headroom. This keeps a small summary input
from turning all remaining context into a hundreds-of-thousands-token output
budget. The generic agent-core harness retains its existing provider-only output
sizing.

Under the default `v2` trigger policy, automatic compaction fires at
`contextWindow * triggerRatio`, capped so the next request keeps the provider
safety margin plus up to 8192 output tokens, and never below half the window.
`tokenLimit` and an explicit `compaction.reserveTokens` can only move it
earlier. The `legacy` policy keeps `contextTokens > contextWindow - reserveTokens`.
The positional reserve argument to `generateSummary`
and `generateSummaryWithUsage` remains accepted for caller compatibility but is
unused for output sizing. `branchSummary.reserveTokens` still limits which source
entries are selected; it does not impose the response-token cap.

For a model with `contextWindow=1048576` and `maxTokens=65536`, an ordinary request
with enough context headroom can use the 65536-token model output limit. A summary
request uses at most 32000 tokens before provider context clamping. Tests verify
the effective request rather than infer a special summary allowance from its label.

## Omit replayed thinking from summary input

The summary view contains visible replies, tool calls, and tool results, with the
existing diagnostic truncation and skill-preservation rules. It omits provider
thinking blocks: these may no longer be part of the live provider context, and
replaying them as plain text can make a summary request exceed that context.
Original messages and stored session entries are unchanged. Generated summaries
must still contain nonempty visible text; omission of input thinking does not
weaken validation of the returned summary.

## Recognize compaction requests

Both implementations currently use the same system prompt: 581 UTF-8 bytes,
SHA-256 `7f4677db342c3991df3ed0ba729c514db1772ef7af4c39155d2a0d87d08b12bb`.
Hash decoded prompt text exactly: retain whitespace/newlines and do not add a
trailing newline. The text is `SUMMARIZATION_SYSTEM_PROMPT` in each compaction
`utils.ts`. The complete generated instruction suffixes for the default budget
(16000-token target, 32000-token ceiling) are pinned as:

| Kind | UTF-8 bytes | SHA-256 |
| --- | ---: | --- |
| History | 3544 | `00855fc61b7741d67009f019f9afd1ac4fc8b171c0331f22a3f10f184dec1671` |
| Update | 4442 | `cb4f3ec964b45c2abc71e121021e6bd0b299868d3f38a620d7a7dca3a9565a97` |
| Warm | 3860 | `aa6855a68ab63a222536d8e9df7fc1626ebcd15b990bf377ef6fb80031732e79` |

**Warm summaries do not use that system prompt.** When the session can replay the
conversation, the summary continues it instead: the request carries the session's own
system prompt, its tool definitions, the conversation being summarized as the outgoing
request projects it, and the warm instruction as the final user message. This is Claude
Code's `[...forkContextMessages, ...promptMessages]` shape — the context is rebuilt from the
session on every compaction, so it always contains the newest turn (the last request's reply
and the tool results it triggered) and can never describe a branch the user has navigated
away from.

Recognize a warm request by its final message: it matches the warm row above exactly (plus
`\n\nAdditional focus: ...` when the caller passed instructions), every message before it is
one the session's own projection would send, and the request's system prompt is the
session's, not the summarizer's. A system hash equal to `SUMMARIZATION_SYSTEM_PROMPT` rules
a warm request out; its absence does not rule it in.

A replay the provider rejects as too long is trimmed turn by turn and retried, up to three
times. A turn ends where the next message is not tool output — this message model reports tool
results as their own role, so a user message stands alone and an assistant message keeps the
results it produced. The opening user turn is pinned: it is the task statement, or the previous
summary, and dropping it would delete the goal; the retry therefore trims only the turns after it
and inserts `[earlier conversation truncated for compaction retry]` after the pinned turn, or at
the front when the survivor would open mid-turn. Only when nothing is left to trim does the
summary fall back to the serialized cold form, which covers the whole span. Request-time context
projection (`lightweight-v1`, `clm-v1`) rewrites the bytes a cache would match, so warm replay is
off in those modes.

Replaying is only worth its extra system prompt and tool schemas while the provider still holds
the prefix, so the window follows the model's own cache: `promptCacheTtlMs` returns the lifetime
the request asked for (`0` for `cacheRetention: "none"`; an hour or a day for `long` retention on
a model that supports it; five minutes for Anthropic's ephemeral cache; half an hour assumed for
the server-managed caches the OpenAI-compatible APIs keep, which StepFun documents as LRU
eviction rather than a TTL). The replay is attempted within 90% of that lifetime, the same margin
Claude Code applies. Branch navigation clears the record, because the conversation that follows
is one the provider has not seen.

The replay runs the same `transformContext` hooks as the outgoing request before converting.
Extension `context` hooks rewrite the messages of every request, so a replay that skipped them
would send bytes the provider never cached and could never hit.

The replay also keeps the cached request's reasoning level (and custom thinking budgets, when
configured) instead of capping it through `compaction.thinkingLevel`. Reasoning providers fold
effort/thinking settings into the prompt template or cache key, so downgrading effort on a warm
replay invalidates the entire prefix cache from token 0. If the warm replay hits `stopReason:
"length"`, its `thinking-off` then `tight-target` degradation ladder drops reasoning on retry.
Standalone/cold compaction requests (overflow recovery, expired cache window, post-branch
navigation, warm fallback, and branch summaries) still apply `compaction.thinkingLevel` (default
`"low"`).

Re-attached skill instructions are bounded at 5,000 estimated tokens per skill and 25,000 in
total, matching Claude Code. A skill over its ceiling keeps its head and a note naming its file;
skills that no longer fit the total budget keep only their path. Unbounded instructions let a
large `SKILL.md` grow the summary until the next turn starts with part of the window already
spent, which is what pushed one session's summary from 50.6k to 78.3k characters across three
compactions.

For the OpenAI Chat transport, positively identify a built-in compaction only
when all of these hold:

1. The top-level system message matches the pinned system prompt exactly.
2. The request has exactly a system message and one user message, both text-only,
   with no `tools` or `tool_choice` field.
3. The entire user text matches the generated framing: `<conversation>\n...\n</conversation>\n\n`
   followed by the exact pinned history instructions. An update also has
   `<previous-summary>\n...\n</previous-summary>\n\n` before its exact update
   instructions. Either may append `\n\nAdditional focus: ...`. The match must be
   unambiguous and anchored, not a search for a phrase anywhere in the transcript.

The static suffix starts with `The messages above are a conversation to summarize.`
or `The messages above are NEW conversation messages`. The warm instruction starts
with `The conversation above is this session`. These starts are labels for
inspection; they are not sufficient classifiers on their own. The complete suffix
includes the summary format — Claude Code's nine numbered sections, so the shortest
positive check is `1. Primary Request and Intent:` followed by
`9. Optional Next Step:`. `agent-core`'s older copy
still uses a `##`-heading format and is therefore distinguishable byte for byte.

`agent-core`'s Pi-derived implementation additionally generates a turn-prefix
summary whose suffix starts with `The messages above are the PREFIX of a single
turn`. A coding-agent compaction never sends that request: it keeps no messages,
so no cut ever lands mid-turn.

Branch summaries share the system prompt but have different instructions. The
system hash alone does not establish a request kind. Unknown, drifted, or ambiguous
summary-shaped requests require review. A normal request containing quoted summary
instructions remains normal; neither an observed output cap nor a session ID
establishes that a request is compaction.
The coding-agent main system prompt varies with runtime resources and configuration
and therefore has no single compaction-style static hash.

For the adaptive custom-model profile, the generated model overlay omits
`reasoning`, `thinkingLevelMap`, and `compat`, and the adapter emits no `--thinking`
flag. The model loader defaults `reasoning` to false. The default OpenAI Chat
serializer emits `max_completion_tokens`: 65536 for normal requests and 32000 for
compaction requests in this fixture, whose input leaves enough context headroom.
Neither kind includes `reasoning_effort` or `thinking`. Do not add `--thinking off`
merely to test this profile. Other integrity checks, including model identity and
no-effort fields, still apply to every request.

## Offline regression tests

The tests import the actual compaction and context modules and use the faux
provider. Coding-agent also exercises the real `AgentSession` and in-memory
`SessionManager`, checking that manual and automatic failures do not append a
checkpoint or change the active messages. Automatic cases also cover histories
without file metadata, where an empty generation previously left an empty
handoff. No model service is used.

```sh
# From packages/coding-agent
pnpm exec vitest --run test/suite/regressions/compaction-integrity.test.ts

# From packages/agent-core
pnpm exec vitest --run test/harness/compaction-integrity.test.ts
```

Budget and adaptive wire regressions are also offline:

```sh
# From packages/agent-core
pnpm exec vitest --run test/harness/compaction-summary-budget.test.ts

# From packages/coding-agent
pnpm exec vitest --run test/compaction-summary-reasoning.test.ts test/branch-summarization.test.ts
pnpm exec vitest --run test/suite/regressions/compaction-adaptive-wire.test.ts
```

The adaptive fixture was generated with the Harbor adapter's actual overlay
builder using a synthetic model ID and endpoint. The native test loads it through
the model registry, injects an offline HTTP fetch backed by the suite faux
provider, forces automatic compaction and verifies an explicit one. Both replay
the request they follow, so it pins the warm instruction, checks both normal and
summary wire budgets, and supplies no thinking-level override. The standalone
history and update suffixes are pinned by `test/compaction-warm-summary.test.ts`,
which captures a request with no replayable prefix. Provider
tests separately cover output clamping near the context boundary.
