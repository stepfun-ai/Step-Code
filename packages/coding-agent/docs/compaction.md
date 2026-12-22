# Compaction & Branch Summarization

LLMs have limited context windows. When conversations grow too long, Step uses compaction to summarize older content while preserving recent work. This page covers both auto-compaction and branch summarization.

**Source files** ([step-harness](https://github.com/stepfun-ai/Step-Code)):
- [`packages/coding-agent/src/core/compaction/compaction.ts`](https://github.com/stepfun-ai/Step-Code/blob/main/packages/coding-agent/src/core/compaction/compaction.ts) - Auto-compaction logic
- [`packages/coding-agent/src/core/compaction/branch-summarization.ts`](https://github.com/stepfun-ai/Step-Code/blob/main/packages/coding-agent/src/core/compaction/branch-summarization.ts) - Branch summarization
- [`packages/coding-agent/src/core/compaction/utils.ts`](https://github.com/stepfun-ai/Step-Code/blob/main/packages/coding-agent/src/core/compaction/utils.ts) - Shared utilities (file tracking, serialization)
- [`packages/coding-agent/src/core/session-manager.ts`](https://github.com/stepfun-ai/Step-Code/blob/main/packages/coding-agent/src/core/session-manager.ts) - Entry types (`CompactionEntry`, `BranchSummaryEntry`)
- [`packages/coding-agent/src/core/extensions/types.ts`](https://github.com/stepfun-ai/Step-Code/blob/main/packages/coding-agent/src/core/extensions/types.ts) - Extension event types

For TypeScript definitions in your project, inspect `node_modules/@step-harness/coding-agent/dist/`.

## Overview

Native summary compaction, explained below, is the default compression mode.
[Model-managed working context (CLM)](context-management.md) is opt-in: with
`--context-projection clm-v1`, `compaction.contextProjection = "clm-v1"`, or
`/clm on`, Step first asks the model at the threshold to shorten eligible old
observations in a validated working view, keeping the canonical history and
protecting user requirements and current tool groups. If no useful edit is
accepted, it falls back to native compaction. Provider context overflow always
goes directly to native recovery. `/compact` still requests a native summary;
`/clm-compact` requests an explicit working-context edit. A settled CLM response
with no queued continuation leaves routine maintenance until the next request.

The native pipeline has two summarization mechanisms:

| Mechanism | Trigger | Purpose |
|-----------|---------|---------|
| Compaction | Context exceeds threshold, or `/compact` | Summarize old messages to free up context |
| Branch summarization | `/tree` navigation | Preserve context when switching branches |

Both use the same structured summary format and track file operations cumulatively. Compaction replays the conversation being summarized — the session's system prompt, its tool definitions, the messages the outgoing request would project, and the cached request's reasoning level (and custom thinking budgets, when configured) — and appends the summary instruction, so the provider serves that prefix from its prompt cache while the summary still covers the newest turn; the request keeps the session's routing ID and reads the cache the conversation already wrote. A replay is only attempted while the model's own cache can still hold that prefix (`promptCacheTtlMs` × 0.9, which is five minutes or an hour for Anthropic, half an hour for the server-managed caches the OpenAI-compatible APIs keep, and never when the model caches nothing), and branch navigation ends it. A replay the provider rejects as too long is trimmed turn by turn (oldest first, keeping the opening task turn, at most three attempts) and retried; only when nothing is left to trim does the summary fall back to a standalone request with a fresh routing session ID and prompt-cache writes disabled, because that one is unlikely to be reused. Branch-summary requests are always standalone.

## Failure diagnostics

Native compaction failures include a safe configuration snapshot in the error shown by TUI, RPC, and SDK. The snapshot reports the runtime model/provider/API, context window, model output limit, selected summary output budget, observed payload output budget when available, approximate input size, reasoning option, request attempts and elapsed time, stop reason and error kind. It also includes compaction reserve/retention and retry settings.

`selectedMaxTokens` is the caller's budget; `observedPayloadMaxTokens` is the numeric output cap observed through the provider payload callback after context/adapter adjustments. Custom streams that do not invoke this callback report `unknown`. Input estimates use serialized UTF-8 bytes/4, not the provider tokenizer. Configuration provenance is currently `unknown`; values describe effective runtime settings, not a guessed disk configuration.

Non-cancelled failures append a versioned `step-compaction-failure` custom entry to the session JSONL (when persistence is enabled). This entry is not added to model context and contains no failed summary, prompt, headers, URL, or environment dump. Credential-shaped error text is redacted. Failure to persist diagnostics does not replace the original error. Cancelled requests do not create failure entries.

A `length` response remains an incomplete summary and is never saved as a successful checkpoint. Check model output limits and input headroom rather than assuming increasing `reserveTokens` increases the output cap. Transient transport failures use the existing bounded retry policy; deterministic malformed responses and cancellations do not become network retries.

A `length` response is not immediately fatal on either warm or cold compaction summaries: reasoning shares the model's output cap with the summary body, so a request that thinks too much can truncate a summary that would otherwise fit. Applicable recovery steps run in order and are recorded in `degradations` (alongside per-attempt telemetry in `attemptDetails`):

1. `thinking-off` — when reasoning was enabled on the request, resend the unchanged input with reasoning removed.
2. `tight-target` — resend with a tightened prompt length target appended to the prompt (preserved across any subsequent input-overflow reductions).

When reasoning was already off, `thinking-off` is skipped so every retry changes either request options or the prompt. When all applicable steps are spent, the truncated response is reported as a failure with the steps already applied. This is a deterministic failure: an identical request, model and cap cannot succeed on retry, so automatic threshold compaction pauses that attempt fingerprint on the first occurrence instead of after the transient-failure limit.

### Summarization Request Policy

Reasoning and the summary body share one output cap. For standalone/cold summarization requests (overflow compaction, expired cache windows, warm fallback, and branch summaries), the session's thinking level is therefore only a ceiling: `compaction.thinkingLevel` (default `low`) caps it, `"inherit"` restores the old behavior of passing the session level through, and the resolved level never climbs above that ceiling (picking the highest supported level at or below the ceiling, or falling back to `"off"` when none is supported). Warm prefix replay keeps the cached live request's thinking level so reasoning providers do not invalidate the prompt cache from token 0; if that replay hits the output cap, the `thinking-off` -> `tight-target` ladder drops reasoning on retry.

`compaction.summaryTargetTokens` (default 16000) sets a prompt-level length target (capped at half the model's output limit) and a prompt ceiling guideline (`min(2 * target, floor(0.75 * model.maxTokens))`). The same resolved ceiling is sent as the summary request's HTTP output cap (`summaryRequestMaxTokens` in `CompactionDetails`), shared by reasoning and the summary body. This prevents a small summary input from turning the remaining context into a hundreds-of-thousands-token output budget. A complete summary exceeding the prompt ceiling is still accepted when the provider permits it and recorded in `CompactionDetails` (`summaryTokens`, `previousSummaryTokens`, `summaryOverBudget`, and per-stage `stageUsage`). The update prompt consolidates rather than copies the previous summary forward, so the summary converges instead of growing monotonically across compactions.

## Compaction

### When It Triggers

Auto-compaction triggers when:

```
contextTokens > min(
  floor(contextWindow * triggerRatio),
  max(contextWindow - 4096 - min(model.maxTokens, 8192), floor(contextWindow * 0.5))
)
```

`triggerRatio` defaults to `0.9` for every model (configurable globally or per model in `~/.stepcode/config.toml` or trusted `<project-dir>/.stepcode/config.toml`). Providers clamp each request's `max_tokens` to the remaining context minus a 4096-token safety margin, so the second term keeps room for the next response: on a small window 15% of the context is less than that margin plus the response reservation. The trigger never drops below half the window. With an 8K-or-larger output limit, a 32K window compacts at 20,480 tokens (62.5%) and a 64K window at 53,248 (81.25%), because the response headroom is the smaller term; a 128K-or-larger window compacts at 90%. On large windows the default leaves 10% of the window as headroom for the response and for estimation error, so a prompt the heuristic underestimates (images, unusual text) is less likely to exceed the provider limit before compaction runs. A response truncated by the clamp still goes through the overflow/length recovery below. `tokenLimit` can only make compaction trigger earlier. An explicitly configured `reserveTokens` keeps its old effect as an additional ceiling, `contextWindow - reserveTokens`.

Step checks the threshold once immediately before every model request: before the first request of a prompt (counting the incoming prompt), before every follow-up request inside a tool loop (counting the new tool results and injected steering), and before the first request of a continuation. If the threshold is crossed, Step compacts inside the same agent run and resumes with the summary and retained messages. Steering queued while a follow-up request compacts is delivered to that same request. Input queued while the pre-run check compacts (or added by an `agent_start` listener) joins the first request and is measured again before it is sent; input typed while that first request's own check compacts is delivered with the next request. A final answer that crosses the threshold does not compact on its own; the next request compacts first. Context-overflow and truncated-length recovery still run after the failed response. If measuring or preparing maintenance throws unexpectedly, the request is sent unchanged and overflow recovery remains the fallback.

A `length` stop is treated as recoverable only when it produced actionable output and did not fill the requested output budget. A stop with no visible text or tool call is recorded as `truncated_without_output` and ends the run without a compact-and-retry; a real context-overflow signal still compacts first.

Token counts use the last valid assistant usage plus estimates of messages added after it, priced at four UTF-8 bytes per token (English prose and code sit near that ratio; CJK text is counted at its real cost instead of a quarter of it). Usage reported before the latest compaction is ignored, because it measured the previous, larger context; without trustworthy usage, the estimate also includes the system prompt and tool schemas.

If automatic threshold compaction fails three times in a row for the same attempt fingerprint (`provider/model | maxTokens | window | summary thinking level`) — or once when truncation recovery is exhausted — automatic compaction pauses for that fingerprint and the failure message says so; while paused, Step does not measure or attempt automatic compaction for that fingerprint. Switching to a different model, output cap, context window, or compaction thinking level produces a different fingerprint with its own failure budget, while switching back keeps the paused fingerprint paused until a compaction or CLM edit succeeds (bounded across distinct fingerprints, and failures are attributed to the fingerprint captured before the attempt started). An unexpected error while measuring or preparing maintenance also counts, is recorded as a `step-compaction-failure` entry, and the request is sent unchanged. Cancelled compactions, extension cancellations, and errors raised after a compaction was saved do not count. A successful compaction (including `/compact`) or an accepted CLM edit clears recorded failure counts and resumes automatic compaction. Overflow recovery is unaffected.

Set `triggerPolicy = "legacy"` to restore the previous `contextWindow - reserveTokens` threshold, checkpoints (including compaction right after a final answer), and token measurement.

You can also trigger manually with `/compact [instructions]`, where optional instructions focus the summary.

### How It Works

1. **Find the boundary**: Take the previous `CompactionEntry` on the branch, or the session start
2. **Extract messages**: Collect every message from that boundary to the newest one
3. **Generate summary**: One LLM call with the structured format (replaying the live prefix when warm, or serializing history with the previous summary as iterative context when cold)
4. **Append entry**: Save a `CompactionEntry` with the summary, no `firstKeptEntryId`, and structured `details` (files, active skills, and summary-size/usage telemetry)
5. **Rebuild context**: The next request is the summary followed by whatever is appended afterwards

```
Before compaction:

  entry:  0     1     2     3      4     5     6      7      8     9
        ┌─────┬─────┬─────┬──────┬─────┬─────┬──────┬──────┬─────┬─────┐
        │ hdr │ usr │ ass │ tool │ usr │ ass │ tool │ tool │ ass │ tool│
        └─────┴─────┴─────┴──────┴─────┴─────┴──────┴──────┴─────┴─────┘
                └──────────────────────┬──────────────────────────┘
                              messagesToSummarize (everything)

After compaction (new entry appended):

  entry:  0     1     2     3      4      5     6      7      8     9     10
        ┌─────┬─────┬─────┬──────┬─────┬─────┬──────┬──────┬─────┬─────┬─────┐
        │ hdr │ usr │ ass │ tool │ usr │ ass │ tool │ tool │ ass │ tool│ cmp │
        └─────┴─────┴─────┴──────┴─────┴─────┴──────┴──────┴─────┴─────┴─────┘
               └──────────────────────────┬─────────────────────────────────┘
                                not sent to LLM: replaced by cmp

What the LLM sees:

  ┌────────┬─────────┬───────────────────────────┐
  │ system │ summary │ messages appended after cmp│
  └────────┴─────────┴───────────────────────────┘
```

A compaction keeps no messages. This is Claude Code's full-compaction shape: the summary
plus any `<modified-files>` metadata and loaded skill instructions are
the whole context afterwards, so nothing can be re-read from a stale tail and no second
summary is needed for a cut that lands mid-turn. Compaction therefore triggers on the
*estimated context size* the request would have, not on how much of it is "recent".

Skill instructions are bounded the way Claude Code bounds them: 5,000 estimated tokens for one
skill and 25,000 for all of them. A truncated skill names its own file so the model can read the
rest, the most recently loaded skills keep their text, and any that no longer fit are reduced to a
path plus a note that their instructions were omitted. Without those ceilings a large `SKILL.md`
is re-attached whole at every compaction and the next turn starts from a summary that has already
refilled part of the window.

On repeated compactions, the summarized span starts at the previous checkpoint's boundary,
so messages appended after it are summarized too, and `previousSummary` lets the summary
carry forward what the earlier checkpoint recorded. Step recalculates `tokensBefore` from the
rebuilt session context before writing the new `CompactionEntry`, so the token count reflects
the actual pre-compaction context being replaced.

An extension can still keep messages: `session_before_compact` may return a
`firstKeptEntryId` of its own, and the session then resumes from that entry. CLM's mirror
projection needs one, so it only runs for a compaction that keeps messages; CLM's own
maintenance path is unaffected.

### CompactionEntry Structure

Defined in [`session-manager.ts`](https://github.com/stepfun-ai/Step-Code/blob/main/packages/coding-agent/src/core/session-manager.ts):

```typescript
interface CompactionEntry<T = unknown> {
  type: "compaction";
  id: string;
  parentId: string;
  timestamp: number;
  summary: string;
  firstKeptEntryId?: string; // absent: the summary is the whole context afterwards
  tokensBefore: number;
  usage?: Usage;       // LLM usage that generated the summary
  fromHook?: boolean;  // true if provided by extension (legacy field name)
  details?: T;         // implementation-specific data
}

// Default compaction uses this for details (from compaction.ts):
interface CompactionDetails {
  readFiles: string[];
  modifiedFiles: string[];
}
```

Extensions can store any JSON-serializable data in `details`. The default compaction tracks file operations, but custom extension implementations can use their own structure. Generated and extension-provided summaries store their LLM `usage` when available so session totals include summarization work.

See [`prepareCompaction()`](https://github.com/stepfun-ai/Step-Code/blob/main/packages/coding-agent/src/core/compaction/compaction.ts) and [`compact()`](https://github.com/stepfun-ai/Step-Code/blob/main/packages/coding-agent/src/core/compaction/compaction.ts) for the implementation. For direct programmatic summarization, `generateSummary()` returns the summary text and `generateSummaryWithUsage()` returns `{ text, usage }`.

## Branch Summarization

### When It Triggers

When you use `/tree` to navigate to a different branch, Step offers to summarize the work you're leaving. This injects context from the left branch into the new branch. Branch summaries use the same explicit output cap as compaction summaries; unlike compaction summaries, a length-stop is reported as an error without the thinking-off/tight-target recovery sequence.

### How It Works

1. **Find common ancestor**: Deepest node shared by old and new positions
2. **Collect entries**: Walk from old leaf back to common ancestor
3. **Prepare with budget**: Include messages up to token budget (newest first)
4. **Generate summary**: Call LLM with structured format
5. **Append entry**: Save `BranchSummaryEntry` at navigation point

```
Tree before navigation:

         ┌─ B ─ C ─ D (old leaf, being abandoned)
    A ───┤
         └─ E ─ F (target)

Common ancestor: A
Entries to summarize: B, C, D

After navigation with summary:

         ┌─ B ─ C ─ D
    A ───┤
         └─ E ─ F ─ [summary of B,C,D] (new leaf)
```

### Cumulative File Tracking

Both compaction and branch summarization track files cumulatively. When generating a summary, step extracts file operations from:
- Tool calls in the messages being summarized
- Previous compaction or branch summary `details` (if any)

This means file tracking accumulates across multiple compactions or nested branch summaries, preserving the full history of read and modified files.

### BranchSummaryEntry Structure

Defined in [`session-manager.ts`](https://github.com/stepfun-ai/Step-Code/blob/main/packages/coding-agent/src/core/session-manager.ts):

```typescript
interface BranchSummaryEntry<T = unknown> {
  type: "branch_summary";
  id: string;
  parentId: string;
  timestamp: number;
  summary: string;
  fromId: string;      // Entry we navigated from
  usage?: Usage;       // LLM usage that generated the summary
  fromHook?: boolean;  // true if provided by extension (legacy field name)
  details?: T;         // implementation-specific data
}

// Default branch summarization uses this for details (from branch-summarization.ts):
interface BranchSummaryDetails {
  readFiles: string[];
  modifiedFiles: string[];
}
```

Same as compaction, extensions can store custom data in `details`.

See [`collectEntriesForBranchSummary()`](https://github.com/stepfun-ai/Step-Code/blob/main/packages/coding-agent/src/core/compaction/branch-summarization.ts), [`prepareBranchEntries()`](https://github.com/stepfun-ai/Step-Code/blob/main/packages/coding-agent/src/core/compaction/branch-summarization.ts), and [`generateBranchSummary()`](https://github.com/stepfun-ai/Step-Code/blob/main/packages/coding-agent/src/core/compaction/branch-summarization.ts) for the implementation.

## Summary Format

Branch summarization keeps a compact 6-section checkpoint format. Compaction summaries use
Claude Code's 9-section format (`from`, the variant its automatic and full `/compact`
compactions use), written for the next model instance rather than for the user:

```markdown
1. Primary Request and Intent: Capture all of the user's explicit requests and intents in detail
2. Key Technical Concepts: List all important technical concepts, technologies, and frameworks discussed.
3. Files and Code Sections: Enumerate specific files and code sections examined, modified, or
   created. Pay special attention to the most recent messages and include full code snippets where
   applicable and include a summary of why this file read or edit is important. For earlier
   requests that are already completely finished and unrelated to current work, keep only file
   paths and concise conclusions — condense or drop old code snippets instead of carrying them
   forward across compactions (exact details remain in the session transcript).
4. Errors and fixes: List all errors you ran into, and how you fixed them. Pay special attention
   to specific user feedback that you received, especially if the user told you to do something
   differently.
5. Problem Solving: Document problems solved and any ongoing troubleshooting efforts.
6. All user messages: List ALL user messages that are not tool results. These are critical for
   understanding the users' feedback and changing intent. Preserve any security-relevant
   instructions or constraints verbatim so they remain in effect after compaction. Skip frames the
   harness injected into the user role instead of the person — `<system-reminder>` runtime-context
   snapshots, background or notification deliveries, working-context status notes, recovery
   prompts, and this summarization request itself — and state any requirement a non-summarization
   frame carries under 1. Primary Request and Intent (do not record this summarization request or
   its no-tool instruction in section 1 or 6).
7. Pending Tasks: Outline any pending tasks that you have explicitly been asked to work on.
8. Current Work: Describe in detail precisely what was being worked on immediately before this
   summary request, paying special attention to the most recent messages from both user and
   assistant. Include file names and code snippets where applicable.
9. Optional Next Step: List the next step that you will take that is related to the most recent
   work you were doing. If the last task was concluded, only list next steps that are explicitly in
   line with the user's request, and quote the conversation verbatim where you left off.

<modified-files>
path/to/changed.ts
</modified-files>
```

Section 3 is what replaces the verbatim tail this compaction no longer keeps: it carries the
relevant code itself, so a resumed session does not have to reread a file to recover it. Section 6
is Claude Code's own wording plus one addition, because `convertToLlm` maps our `custom` messages
into the user role and Claude Code has no such messages.

Claude Code also asks for an `<analysis>` block before the `<summary>` block and strips it before
injecting. StepCode does not: the summary text is used as produced, so asking for reasoning that
would be discarded would only spend output tokens.

The summary message that replaces the compacted span also tells the next model how to
continue: when the session is backed by a persisted JSONL file, it appends the transcript path
(`read the full transcript at: <session.jsonl>`) so omitted historical details stay recoverable;
then it instructs the model to resume directly instead of acknowledging the summary, take up
section 9 only while it still follows from the user's request, and not rerun a command the
summary records or reread a file whose content it quotes.

### Message Serialization

When no live prefix can be replayed, the history is serialized to text via [`serializeConversation()`](https://github.com/stepfun-ai/Step-Code/blob/main/packages/coding-agent/src/core/compaction/utils.ts) and sent as one standalone request:

```
[User]: What they said
[Assistant]: Response text
[Assistant tool calls]: read(path="foo.ts"); edit(path="bar.ts", ...)
[Tool result]: Output from tool
```

Provider thinking blocks are omitted from this view; the stored messages keep them.

This prevents the model from treating it as a conversation to continue.

Oversized tool results are truncated during serialization with a head + tail + salient-lines strategy (defaults: 800-char head, 800-char tail, up to 20 salient lines re-surfaced from the omitted middle, ~2400-char total budget). Salient lines match `error|fail|test|exit|path|diff|warning` or stack-frame patterns (`traceback`, `File "`, `-->`, and `file.ext:123` / `file.ext(123` source locations). A marker records how many characters were omitted and what was kept. This keeps summarization requests within reasonable token budgets while preserving trailing errors and diagnostic lines, since tool results (especially from `read` and `bash`) are typically the largest contributors to context size.

## Custom Summarization via Extensions

Extensions can intercept and customize both compaction and branch summarization. See [`extensions/types.ts`](https://github.com/stepfun-ai/Step-Code/blob/main/packages/coding-agent/src/core/extensions/types.ts) for event type definitions.

### session_before_compact

Fired before auto-compaction or `/compact`. Can cancel or provide custom summary. See `SessionBeforeCompactEvent` and `CompactionPreparation` in the types file.

```typescript
pi.on("session_before_compact", async (event, ctx) => {
  const { preparation, branchEntries, customInstructions, reason, willRetry, signal } = event;

  // preparation.messagesToSummarize - every message the summary replaces
  // preparation.previousSummary - previous compaction summary
  // preparation.fileOps - extracted file operations
  // preparation.tokensBefore - context tokens before compaction
  // preparation.settings - compaction settings
  // (no firstKeptEntryId: the default keeps nothing. An extension may return its own.)

  // branchEntries - all entries on current branch (for custom state)
  // reason - "manual" (/compact), "threshold", or "overflow"
  // willRetry - whether the aborted turn is retried after compaction (overflow recovery)
  // signal - AbortSignal (pass to LLM calls)

  // Cancel:
  return { cancel: true };

  // Custom summary:
  return {
    compaction: {
      summary: "Your summary...",
      // Omit firstKeptEntryId to keep nothing (the default), or return an entry id to keep from it.
      tokensBefore: preparation.tokensBefore,
      // usage: summaryResponse.usage, // Optional; included in session totals
      details: { /* custom data */ },
    }
  };
});
```

#### Converting Messages to Text

To generate a summary with your own model, convert messages to text using `serializeConversation`:

```typescript
import { convertToLlm, serializeConversation } from "@step-harness/coding-agent";

pi.on("session_before_compact", async (event, ctx) => {
  const { preparation } = event;
  
  // Convert AgentMessage[] to Message[], then serialize to text
  const conversationText = serializeConversation(
    convertToLlm(preparation.messagesToSummarize)
  );
  // Returns:
  // [User]: message text
  // [Assistant]: response text
  // [Assistant tool calls]: read(path="..."); bash(command="...")
  // [Tool result]: output text

  // Now send to your model for summarization
  const { summary, usage } = await myModel.summarize(conversationText);
  
  return {
    compaction: {
      summary,
      tokensBefore: preparation.tokensBefore,
      usage,
    }
  };
});
```

See [custom-compaction.ts](../examples/extensions/custom-compaction.ts) for a complete example using a different model.

### session_compact_failed

Fired when manual or automatic compaction fails or is aborted. This is useful for telemetry extensions that need to pair `session_before_compact` attempts with terminal outcomes.

```typescript
pi.on("session_compact_failed", async (event, ctx) => {
  const { reason, errorMessage, aborted, willRetry, fromExtension } = event;
  // reason - "manual" (/compact), "threshold", or "overflow"
  // errorMessage - present for non-abort failures
  // aborted - true for cancelled/aborted compactions
  // willRetry - whether the aborted turn would have retried after compaction
  // fromExtension - whether extension-provided compaction content was being used
});
```

### session_before_tree

Fired before `/tree` navigation. Always fires regardless of whether user chose to summarize. Can cancel navigation or provide custom summary.

```typescript
pi.on("session_before_tree", async (event, ctx) => {
  const { preparation, signal } = event;

  // preparation.targetId - where we're navigating to
  // preparation.oldLeafId - current position (being abandoned)
  // preparation.commonAncestorId - shared ancestor
  // preparation.entriesToSummarize - entries that would be summarized
  // preparation.userWantsSummary - whether user chose to summarize

  // Cancel navigation entirely:
  return { cancel: true };

  // Provide custom summary (only used if userWantsSummary is true):
  if (preparation.userWantsSummary) {
    return {
      summary: {
        summary: "Your summary...",
        // usage: summaryResponse.usage, // Optional; included in session totals
        details: { /* custom data */ },
      }
    };
  }
});
```

See `SessionBeforeTreeEvent` and `TreePreparation` in the types file.

## Settings

Configure compaction in `~/.stepcode/config.toml` or trusted `<project-dir>/.stepcode/config.toml`:

```toml
[compaction]
enabled = true
triggerRatio = 0.9
thinkingLevel = "low"
summaryTargetTokens = 16000

[compaction.modelTriggerRatios]
"my-provider/small-window-model" = 0.8
```

| Setting | Default | Description |
|---------|---------|-------------|
| `enabled` | `true` | Enable auto-compaction |
| `triggerRatio` | `0.9` | Fraction of the context window that triggers auto-compaction (0.5-0.95); small windows trigger earlier to keep response room |
| `modelTriggerRatios` | none | Per-model `triggerRatio`, keyed by `provider/model-id` |
| `tokenLimit` | none | Absolute token ceiling; can only trigger earlier |
| `triggerPolicy` | `"v2"` | `"legacy"` restores the previous threshold and checkpoints |
| `reserveTokens` | `16384` | Legacy trigger headroom; when set explicitly, also caps the v2 trigger at `contextWindow - reserveTokens` |
| `thinkingLevel` | `"low"` | Thinking-level ceiling for standalone/cold summarization requests and branch summaries (never climbs above the ceiling); `"inherit"` keeps the session level. Warm prefix replay keeps the cached live request's level to preserve prompt cache hits |
| `summaryTargetTokens` | `16000` | Prompt-level token target for the summary (capped at half the model's output limit); its resolved ceiling also caps the HTTP output budget |

Invalid trigger values fall back to their defaults and are reported as settings warnings at startup.

`SettingsManager.updateGlobalCompactionModelTriggerRatios()` edits `compaction.modelTriggerRatios` in the user `config.toml`; a trusted project file can still override a key for its own sessions. Sessions read it from settings when they start.

Disable auto-compaction with `enabled = false`. You can still compact manually with `/compact`.

`reserveTokens` never sets the summary output limit. Warm, history, update, and
branch summaries send the resolved summary ceiling as an explicit `maxTokens`
override (32K tokens by default). The provider then clamps it to the remaining
context. This prevents a small summary input from turning all remaining context
into a hundreds-of-thousands-token output budget. The existing
`generateSummary` and `generateSummaryWithUsage` reserve argument is retained for
call compatibility but no longer selects the output budget.

Summary input includes visible replies, tool calls, and tool results. Provider
thinking blocks are omitted because replayed reasoning may not belong to the
live context and can make the summary request larger than that context. This
only changes the summary view; original session history and successful skill-read
retention remain intact, and configured trigger thresholds are unchanged. See the
[compaction integrity contract](../../../docs/compaction-integrity.md) for request
recognition and wire-budget validation.
