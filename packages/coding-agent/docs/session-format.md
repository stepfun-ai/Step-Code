# Session File Format

Sessions are stored as JSONL (JSON Lines) files. Each line is a JSON object with a `type` field. Session entries form a tree structure via `id`/`parentId` fields, enabling in-place branching without creating new files.

Imported history may carry optional `imported` provenance on entries. It is
excluded from native usage totals and source model selection; historical tools
are projected as text evidence with explicit completed, failed or unknown
outcomes for new requests. Imported compaction attachments use provenance-marked
`custom_message` entries (`stepcode.imported-compaction-attachments`) so images
and captions survive context projection without adding source user turns.

## File Location

```
~/.stepcode/agent/sessions/--<path>--/<timestamp>_<uuid>.jsonl
```

Where `<path>` is the working directory with `/` replaced by `-`.

The file is created with the first entry a reader would miss: the first user
prompt, or the first assistant reply when a prompt is absent. Session settings
(`model_change`, `thinking_level_change`, `active_tools_change`, custom entries)
alone do not create it, and neither does a branch that only holds a tool result,
a bash execution, a compaction or a branch summary — they are written with the
first prompt or reply. A cancelled or interrupted turn therefore still has a
transcript: the prompt, and an assistant message with `stopReason: "aborted"`
carrying whatever had streamed.

## Deleting Sessions

Sessions can be removed by deleting their `.jsonl` files under `~/.stepcode/agent/sessions/`.

Step also supports deleting sessions interactively from `/resume` (select a session and press `Ctrl+D`, then confirm). When available, step uses the `trash` CLI to avoid permanent deletion.

## Session Version

Sessions have a version field in the header:

- **Version 1**: Linear entry sequence (legacy, auto-migrated on load)
- **Version 2**: Tree structure with `id`/`parentId` linking
- **Version 3**: Renamed `hookMessage` role to `custom` (extensions unification)

Existing sessions are automatically migrated to the current version (v3) when loaded.

Version 3 accepts added optional fields, so a reader never has to rewrite an
existing file to record new metadata. A future change that alters the meaning of
an existing field must bump the version instead: an older build reads a session
whose version is at or above its own without migrating it, so adding fields is
the only change that stays compatible in both directions.

## Unreadable Lines

A session file is user-owned and may be truncated or corrupted. Loading skips every non-blank line that is not
an entry: invalid JSON, a JSON value that is not an object with a string `type`, a `message` entry without a
`message` object with a string `role`, message/custom-message `content` that is not a string or an array of
objects, or a non-string `session_info.name` / `label.label` (`isStructurallyValidEntry` in
`src/core/session-entry-shape.ts`). A line longer than 256 Mi characters is dropped up to its newline instead of
buffered. Skipped lines are neither repaired nor removed; `SessionManager.getLoadDiagnostics().skippedLines`
counts them. The session list summary and the session index apply the same check, so a skipped `message` line
is never counted as a message.

When a file with skipped lines also needs a version migration, the migration rewrite would drop them; the
original file is first copied to `<file>.<epoch ms>.unreadable.bak` beside it.

## Image Attachments

Sessions created through the Step session API (`createStepSessionManager`, `openStepSession`, the factory, and
everything that wraps managers with `wrapStepSessionManager`) keep image bytes out of the
file. Each image is written once to `<agentDir>/attachments/v1/<aa>/<sha256>.<ext>` (decoded bytes, content
addressed, atomic write) and its block keeps only `attachment` (see `ImageContent` above). Tool results are moved
when the tool returns, prompt and custom-message images when they are recorded; in memory, the session, the agent
state and later events hold the reference. A model request reads the bytes per request through the attachment
resolver and drops them afterwards. Renderers that draw images (TUI, HTML export) read them
back with `imageDataSync` / `imageData`.

Files written before this change, or by a plain `SessionManager` without a store, keep inline `data`. A Step
manager that opens such a file moves the inline images to the store in memory, naming each occurrence
`<entry id>:<content index>` so every load names it the same way; the file itself is not rewritten. Inline
images keep working everywhere.

Compatibility: a build that predates attachments reads a newer file's image blocks without `data` and cannot send
or draw those images. The text of such a session is unaffected.

## Source Files

Source on GitHub ([step-harness](https://github.com/stepfun-ai/Step-Code)):
- [`packages/coding-agent/src/core/session-manager.ts`](https://github.com/stepfun-ai/Step-Code/blob/main/packages/coding-agent/src/core/session-manager.ts) - Session entry types and SessionManager
- [`packages/coding-agent/src/core/messages.ts`](https://github.com/stepfun-ai/Step-Code/blob/main/packages/coding-agent/src/core/messages.ts) - Extended message types (BashExecutionMessage, CustomMessage, etc.)
- [`packages/providers/src/types.ts`](https://github.com/stepfun-ai/Step-Code/blob/main/packages/providers/src/types.ts) - Base message types (UserMessage, AssistantMessage, ToolResultMessage)
- [`packages/agent/src/types.ts`](https://github.com/stepfun-ai/Step-Code/blob/main/packages/agent/src/types.ts) - AgentMessage union type

`BashExecutionMessage` now lives in [`packages/agent-core/src/harness/messages.ts`](https://github.com/stepfun-ai/step-harness/blob/main/packages/agent-core/src/harness/messages.ts); the coding-agent module re-exports it.

For TypeScript definitions in your project, inspect `node_modules/@step-harness/coding-agent/dist/` and `node_modules/@step-harness/providers/dist/`.

## Message Types

Session entries contain `AgentMessage` objects. Understanding these types is essential for parsing sessions and writing extensions.

Tool search adds optional fields to existing records without changing their shape: an assistant `toolCall` resolved from `DeferredToolCall` carries `modelCallWrapper: "DeferredToolCall"` while keeping the target name and inner input; the matching `toolResult` repeats that marker and may carry `toolReferences` (names a successful search loaded) and `addedToolNames` (dynamic activation markers); a native delivery is recorded in `toolSearchDelivery` on the first non-empty assistant entry after the search; a compaction entry may carry `toolSearch` with `preCompactDiscoveredTools` and `toolSearchDelivery`; and hidden announcements are ordinary `custom_message` entries with `customType: "step-tool-search-announcement"` and `display: false`. Older readers ignore these fields.

A `custom_message` entry stores `customType`, `content`, `display` and `details`; the message a session projects from it also carries `entryId`, the entry's own id. That identity exists only in memory: it is how the live message, the rebuilt transcript and a request made from them are recognized as the same message. It is not written to the file, so it is absent when you construct a `CustomMessage` yourself.

### Content Blocks

Messages contain arrays of typed content blocks:

```typescript
interface TextContent {
  type: "text";
  text: string;
}

interface ImageContent {
  type: "image";
  data?: string;     // base64 encoded; absent when `attachment` names the bytes
  mimeType: string;  // e.g., "image/jpeg", "image/png"
  attachment?: {
    id: string;          // "sha256:<64 hex>", content address of the stored bytes
    bytes: number;       // decoded size
    occurrence: string;  // identity of this occurrence in history
    width?: number;      // pixel size, when the header could be read
    height?: number;
  };
}

interface ThinkingContent {
  type: "thinking";
  thinking: string;
}

interface ToolCall {
  type: "toolCall";
  id: string;
  name: string;
  arguments: Record<string, any>;
}
```

### Base Message Types (from `@step-harness/providers`)

```typescript
interface UserMessage {
  role: "user";
  content: string | (TextContent | ImageContent)[];
  // Skills whose instructions this message carries, in injection order. Each
  // entry points into the text block above, whose bytes were fixed when the
  // message was recorded; readers use the spans instead of re-parsing the
  // `<skill>` wrapper. Absent for messages recorded before spans were tracked
  // and for messages that loaded no skill.
  skills?: Array<{
    name: string;
    location: string;   // absolute path of the skill file
    start: number;      // inclusive offset in the text block
    end: number;        // exclusive offset in the text block
    digest: string;     // SHA-256 of the recorded body
  }>;
  timestamp: number;  // Unix ms
}

interface AssistantMessage {
  role: "assistant";
  content: (TextContent | ThinkingContent | ToolCall)[];
  api: string;
  provider: string;
  model: string;
  usage: Usage;
  stopReason: "stop" | "length" | "toolUse" | "error" | "aborted";
  errorMessage?: string;
  // Present when the turn carried nothing a client could act on; the stop reason
  // keeps the provider's own value. See "Incomplete turns" below.
  incomplete?: "no_visible_output" | "missing_tool_call";
  diagnostics?: AssistantMessageDiagnostic[];
  timestamp: number;
}

interface ToolResultMessage {
  role: "toolResult";
  toolCallId: string;
  toolName: string;
  content: (TextContent | ImageContent)[];
  details?: any;      // Tool-specific metadata
  usage?: Usage;      // Nested LLM work performed by the tool
  isError: boolean;
  timestamp: number;
}

interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
  };
}
```

The exported `StopReason` type also includes `"pending"`, but that value is reserved for partial messages in streaming events. Terminal `done`/`error` messages replace it with a completion reason before step persists the assistant message, so `"pending"` should never appear in session JSONL.

### Command tool outcomes

For `run_command`, `bash`, and `powershell`, `isError` describes whether the tool
invocation failed, not whether the command met the user's objective. A nonzero
exit code, an execution deadline, or termination by a signal returns an ordinary
tool result with `isError: false`, and `details.execution` carries the
observations:

```typescript
interface CommandExecutionOutcome {
  status: "exited" | "timed_out" | "signaled" | "canceled" | "unknown";
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  aborted: boolean;
  timeoutSeconds?: number;
}
```

Model-visible text states the outcome only when it is worth stating. A clean
`exited` result with exit code 0 adds no status line; a nonzero exit, deadline,
signal, cancellation, or unknown exit appends one sentence. Consumers must read
`details.execution` rather than parse that sentence.

Timeout and cancellation facts remain independent of the exit code: a command
that exits with zero after a deadline still has `timedOut: true`. Missing exit
information is `unknown`, not a fabricated zero. Caller cancellation continues
to stop the agent and retains available execution facts in its error result.
Unknown tools, invalid arguments, denied calls, startup failures, and output
processing faults remain tool errors. An error after execution does not imply
that effects were rolled back; verify state before repeating a mutation.

An embedded `then_run` retains the same facts under
`details.thenRun.execution`, alongside its existing summary fields. A nonzero
exit or deadline does not undo the edit or write. A check that could not be
invoked is recorded as `details.thenRun.invocationError`; the enclosing result
stays successful because the file mutation already applied, and the check's
diagnostic remains in the result text.

Producers also declare their display framing in `details.outputFooter`
(`{ notice, status }`): `notice` is the truncation or full-output reference and
`status` is the trailing outcome sentence. It is presentation metadata, not a
source of execution facts; `details.execution` is authoritative.

Provider dialects differ in what they can express. `openai-responses` and
`openai-completions` send only the result text, so this classification does not
change the model request at all. `anthropic-messages` sends `is_error`, which now
reports only an invocation failure; the command's outcome still reaches the model
through the same trailing sentence.

Existing records without `details.execution` remain readable and are not
reclassified by parsing their output. The JSONL format version is unchanged.

User-initiated bash executions keep the same optional facts in
`BashExecutionMessage.execution`. They survive session recording and are shown
in the next model request, including deadlines whose observed exit code is zero.
A user-initiated command has no deadline of its own, so `timeoutSeconds` is
present only when an executing adapter reported one.

Session totals and the cost breakdown use the shared [`usage-totals.ts`](../src/core/usage-totals.ts) ledger. It includes assistant, tool, compaction, branch-summary and incremental `step-auto-clm-usage` records; cumulative maintenance summaries are excluded. Token increments must contain nonnegative safe integers and must not overflow the accumulated total. A missing/invalid cost does not hide valid tokens. `SessionStats.tokens.input` excludes caches, which are reported separately; the [Account summary](account-usage.md) combines them into complete input.

### Extended Message Types (from the coding agent)

```typescript
interface BashExecutionMessage {
  role: "bashExecution";
  command: string;
  output: string;
  exitCode: number | undefined;
  cancelled: boolean;
  truncated: boolean;
  fullOutputPath?: string;
  execution?: CommandExecutionOutcome;
  excludeFromContext?: boolean;  // true for !! prefix commands
  timestamp: number;
}

interface CustomMessage {
  role: "custom";
  customType: string;            // Extension identifier
  content: string | (TextContent | ImageContent)[];
  display: boolean;              // Show in TUI
  details?: any;                 // Extension-specific metadata
  timestamp: number;
  entryId?: string;              // Runtime only: the entry this message was written as
}

interface BranchSummaryMessage {
  role: "branchSummary";
  summary: string;
  fromId: string;                // Entry we branched from
  timestamp: number;
}

interface CompactionSummaryMessage {
  role: "compactionSummary";
  summary: string;
  tokensBefore: number;
  timestamp: number;
  transcriptPath?: string;       // Persisted session JSONL path, set dynamically when flushed to disk
}
```

### AgentMessage Union

```typescript
type AgentMessage =
  | UserMessage
  | AssistantMessage
  | ToolResultMessage
  | BashExecutionMessage
  | CustomMessage
  | BranchSummaryMessage
  | CompactionSummaryMessage;
```

## Entry Base

All entries (except `SessionHeader`) extend `SessionEntryBase`:

```typescript
interface SessionEntryBase {
  type: string;
  id: string;           // 8-char hex ID
  parentId: string | null;  // Parent entry ID (null for first entry)
  timestamp: string;    // ISO timestamp
}
```

## Entry Types

### SessionHeader

First line of the file. Metadata only, not part of the tree (no `id`/`parentId`).

```json
{"type":"session","version":3,"id":"uuid","timestamp":"2024-12-03T14:00:00.000Z","cwd":"/path/to/project"}
```

For sessions with a parent (created via `/fork`, `/clone`, or `newSession({ parentSession })`):

```json
{"type":"session","version":3,"id":"uuid","timestamp":"2024-12-03T14:00:00.000Z","cwd":"/path/to/project","parentSession":"/path/to/original/session.jsonl"}
```

A session created by a child agent (a subagent lane or workflow agent, spawned with `STEPCODE_SUBAGENT_CHILD=1`) carries `origin: "subagent"` and, when known, the id of the session that spawned it. Session lists, the resume picker, and session search skip these sessions (`isChildAgentSession`, which also recognizes the `subagent-` / `workflow-` id prefixes of older child sessions):

```json
{"type":"session","version":3,"id":"subagent-uuid","timestamp":"2024-12-03T14:00:00.000Z","cwd":"/path/to/project","origin":"subagent","parentSessionId":"uuid"}
```

The parent links forward to its children through structured tool-result details: each record in a `subagent` result's `details.results` carries the child's `sessionId`, and a `workflow` result (and its progress updates) carries `runId`, whose agents are the sessions `workflow-<runId>-<agentId>`. `readSessionBranch(path)` reads a child's current branch without writing to the file, so a host can show a transcript the child may still be appending to.

New sessions carry `dateContext: "runtime"`. Their calendar date is sampled into request-local runtime-context snapshots instead of the cached system prompt. Sessions without this field retain the legacy system-prompt date, but still receive the current date through an appended v2 runtime-context snapshot that explicitly overrides the older prompt value. Legacy sessions may carry `systemPromptDate` to freeze that prompt date across rebuilds; when it is absent, the original session-header timestamp supplies the date. Export and fork operations preserve both fields, so upgrading does not rewrite an existing session's prompt prefix and forks inherit the source session's mode.

Product configurations opt into this mode with `runtimeDateContext: true` and mount the
runtime-context extension. For these hosts, new sessions have no date in the cached system prompt; crossing midnight
updates the appended runtime snapshot without changing that prefix, including after a tool-catalog rebuild.
The session-header flag alone does not remove the date for a generic SDK product that has not opted in.
App sessions created before the App product opted in may already carry `dateContext: "runtime"` while their old
system prompt still contained a date. Reopening those sessions with the corrected product removes that date once;
the first request can miss the old cached prefix. The session file is not rewritten. Legacy sessions without the
header flag keep their fixed date as described above.

```json
{"type":"session","version":3,"id":"uuid","timestamp":"2026-12-07T06:00:00.000Z","cwd":"/path/to/project","dateContext":"runtime"}
```

### SessionMessageEntry

A message in the conversation. The `message` field contains an `AgentMessage`.

```json
{"type":"message","id":"a1b2c3d4","parentId":"prev1234","timestamp":"2024-12-03T14:00:01.000Z","message":{"role":"user","content":"Hello"}}
{"type":"message","id":"b2c3d4e5","parentId":"a1b2c3d4","timestamp":"2024-12-03T14:00:02.000Z","message":{"role":"assistant","content":[{"type":"text","text":"Hi!"}],"provider":"anthropic","model":"claude-sonnet-4-5","usage":{...},"stopReason":"stop"}}
{"type":"message","id":"c3d4e5f6","parentId":"b2c3d4e5","timestamp":"2024-12-03T14:00:03.000Z","message":{"role":"toolResult","toolCallId":"call_123","toolName":"bash","content":[{"type":"text","text":"output"}],"isError":false}}
```

### ModelChangeEntry

Emitted when the user switches models mid-session.

```json
{"type":"model_change","id":"d4e5f6g7","parentId":"c3d4e5f6","timestamp":"2024-12-03T14:05:00.000Z","provider":"openai","modelId":"gpt-4o"}
```

### ThinkingLevelChangeEntry

Emitted when the user changes the thinking/reasoning level.

```json
{"type":"thinking_level_change","id":"e5f6g7h8","parentId":"d4e5f6g7","timestamp":"2024-12-03T14:06:00.000Z","thinkingLevel":"high"}
```

### CompactionEntry

Created when context is compacted. Stores a summary of earlier messages.

```json
{"type":"compaction","id":"f6g7h8i9","parentId":"e5f6g7h8","timestamp":"2024-12-03T14:10:00.000Z","summary":"User discussed X, Y, Z...","firstKeptEntryId":"c3d4e5f6","tokensBefore":50000}
```

Newer harness-generated compactions embed the retained post-compaction context directly on the entry, instead of `firstKeptEntryId`:

```json
{"type":"compaction","id":"f6g7h8i9","parentId":"e5f6g7h8","timestamp":"2024-12-03T14:10:00.000Z","summary":"User discussed X, Y, Z...","tokensBefore":50000,"retainedTail":[{"role":"user","content":"latest request"},{"role":"assistant","content":[{"type":"text","text":"latest reply"}],"provider":"anthropic","model":"claude-sonnet-4-5","usage":{...},"stopReason":"stop"}]}
```

Optional fields:
- `usage`: LLM usage from generating the summary; included in session token and cost totals
- `retainedTail`: Materialized `AgentMessage[]` kept after compaction. This is optional only for backward compatibility with older sessions. Newer harness-generated compactions include it so we can rebuild context from this checkpoint without walking older entries before the compaction entry.
- `details`: Implementation-specific data (e.g., `{ readFiles: string[], modifiedFiles: string[] }` for default, or custom data for extensions)
- `fromHook`: `true` if generated by an extension, `false`/`undefined` if generated by the agent itself (legacy field name)
- `firstKeptEntryId`: for compatibility with old entry format.

### BranchSummaryEntry

Created when switching branches via `/tree` with an LLM generated summary of the left branch up to the common ancestor. Captures context from the abandoned path.

```json
{"type":"branch_summary","id":"g7h8i9j0","parentId":"a1b2c3d4","timestamp":"2024-12-03T14:15:00.000Z","fromId":"f6g7h8i9","summary":"Branch explored approach A..."}
```

Optional fields:
- `usage`: LLM usage from generating the summary; included in session token and cost totals
- `details`: File tracking data (`{ readFiles: string[], modifiedFiles: string[] }`) for default, or custom data for extensions
- `fromHook`: `true` if generated by an extension, `false`/`undefined` if generated by the agent itself (legacy field name)

### CustomEntry

Extension state persistence. Does NOT participate in LLM context.

```json
{"type":"custom","id":"h8i9j0k1","parentId":"g7h8i9j0","timestamp":"2024-12-03T14:20:00.000Z","customType":"my-extension","data":{"count":42}}
```

Use `customType` to identify your extension's entries on reload. Interactive mode can render custom entries via `pi.registerEntryRenderer(customType, renderer)`, but they still do not participate in LLM context.

`step.image-offload` (`data: { version: 1, occurrences: string[] }`) records image occurrences taken out of model
requests. When the images a request carries exceed the budget (`DEFAULT_IMAGE_OFFLOAD_BUDGET` in
`src/core/image-offload.ts`: 50 images or 20 MiB), the oldest are recorded until the request is at half of it, and
every later request on the branch sends each recorded occurrence as a text note naming its stored file (the model
can `read_file` it, which is a new occurrence). The newest image is never chosen; inline images count but cannot be
recorded. The transcript keeps every image.

#### Task stop markers

`AgentSession.stopTask(reason)` records a `step-task-stop` custom entry. `resumeTask()` records a `step-task-resume` entry before clearing the in-memory latch. Neither entry participates in LLM context.

```json
{"type":"custom","id":"j1k2l3m4","parentId":"i9j0k1l2","timestamp":"2024-12-03T14:26:00.000Z","customType":"step-task-stop","data":{"version":1,"reason":"single_turn_loop"}}
{"type":"custom","id":"k2l3m4n5","parentId":"j1k2l3m4","timestamp":"2024-12-03T14:27:00.000Z","customType":"step-task-resume","data":{"version":1}}
```

The stop reason is `single_turn_loop`, `repeated_reasoning_no_progress`, or `repeated_tool_calls`. Stop is idempotent while latched. If persisting the stop marker fails, the current runtime remains stopped and the `task_stop` event reports `persistenceError`; reload retries the marker only while the active branch still contains its source leaf. If persisting the resume marker fails, the latch remains set.

On construction, reload, and tree navigation, Step replays only the active branch from its root to its leaf. The latest valid marker wins, so switching to a stopped branch restores its stop and switching to a sibling resumed branch clears it. Invalid marker versions or reasons are ignored, the last valid state is retained, and the problem is reported as a `task_stop_restore` extension error.

#### Prompt input and undo markers

`/undo` needs the prompt as the user typed it (a skill prompt is recorded
expanded) and a durable record of the branch cut. Both are custom entries and
never enter model context:

```json
{"type":"custom","customType":"prompt-input","data":{"entryId":"a1b2c3","text":"/skill:demo fix it"}}
{"type":"custom","customType":"prompt-undo","data":{"operationId":"…","entryId":"a1b2c3","scope":"files","text":"/skill:demo fix it","previousLeafId":"…","files":[{"path":"/w/a.txt","content":"before\n"}]}}
{"type":"custom","customType":"prompt-undo-committed","data":{"operationId":"…"}}
{"type":"custom","customType":"prompt-undo-acked","data":{"operationId":"…"}}
```

`prompt-input` is written after the user message it names is persisted, so
`entryId` links the two. `prompt-undo` is the first entry after the branch cut;
it carries the journal of every file the undo restores (final text, or
`deleted: true`), so a process that dies before the commit marker is finished
from the journal on the next undo or reopen. `prompt-undo-committed` says the
files were written; `prompt-undo-acked` says a host put the text back. A
committed undo without its ack is returned again instead of undoing a second
turn.

A real user message writes the resume marker at `message_start`, before new model work. `/goal resume` calls `resumeTask()` before reactivating the goal. Internal continuation messages do not resume the task. The markers persist the stopped state, not the run-level failure verdict; `agent_settled.failure` remains a live event.

### CustomMessageEntry

Extension-injected messages that DO participate in LLM context.

```json
{"type":"custom_message","id":"i9j0k1l2","parentId":"h8i9j0k1","timestamp":"2024-12-03T14:25:00.000Z","customType":"my-extension","content":"Injected context...","display":true}
```

Fields:
- `content`: String or `(TextContent | ImageContent)[]` (same as UserMessage)
- `display`: `true` = show in TUI with distinct styling, `false` = hidden
- `details`: Optional extension-specific metadata (not sent to LLM)

Step uses a hidden `step-incomplete-turn-recovery` custom message when a normal assistant response contains neither visible text nor an executable tool call, or reports `toolUse` without a tool call. The incomplete assistant message remains in the transcript unchanged — its `stopReason` stays the provider's own value and the structural fact is recorded as `incomplete` on the message — and the recovery message becomes a user-role message for the next model request. Recovery is bounded by a streak of consecutive empty turns: any turn with visible text or an executed tool call resets it, any user input resets it, and the second consecutive empty turn ends the run with `failure` on `agent_settled`. A response that also exceeded the context window is compacted before recovery; if compaction cannot complete, the run fails without rewriting the assistant message that `message_end` already published, and the failure travels on `agent_settled`. If automatic compaction is disabled for that overflow, the run fails immediately instead. Every incomplete turn carries an `incomplete_turn` diagnostic recorded before the message is persisted, whose details include `reason`, `consecutiveTurns`, `overflowKind` when known, and the provider's `rawStopReason` when present. The classifier reads only stop reasons and content-block types; it never parses thinking, and reads text only to decide whether any is visible.

The recovery message carries `details.recoversEntryId`, the session entry of the turn it answers. A reader pairs the two by identity: a session also writes usage provenance, compaction, and session-state entries in between, so their positions never imply a pairing. A recovery message without it was written by an older build and should be read as an unpaired follow-up rather than guessed at.

The run-level outcome is not a session entry. `agent_settled.failure` exists only in the live event stream, because a message the transcript already holds must not change after it is written: reload a session and the per-turn `incomplete` classification and its diagnostic are still there, but "did this run end without an answer" is reconstructed from the last turn. A recorder that needs the run's own verdict has to capture the event.

`failure` is either `{ kind: "incomplete_turn", reason, message }` or `{ kind: "guard_stop", reason, message }`. A guard stop uses `single_turn_loop`, `repeated_reasoning_no_progress`, or `repeated_tool_calls` as its reason and can follow an assistant message that contains visible text. The message keeps the provider's `stopReason`; the preceding `task_stop` event and the settled `failure` carry the task-level decision.

### LabelEntry

User-defined bookmark/marker on an entry.

```json
{"type":"label","id":"j0k1l2m3","parentId":"i9j0k1l2","timestamp":"2024-12-03T14:30:00.000Z","targetId":"a1b2c3d4","label":"checkpoint-1"}
```

Set `label` to `undefined` to clear a label.

### SessionInfoEntry

Session metadata (e.g., user-defined display name). Set via `/name`, `--name` / `-n`, or `pi.setSessionName()` in extensions.

```json
{"type":"session_info","id":"k1l2m3n4","parentId":"j0k1l2m3","timestamp":"2024-12-03T14:35:00.000Z","name":"Refactor auth module"}
```

The session name is displayed in the session selector (`/resume`) instead of the first message when set.

The existing `session_info_changed` UI path updates the terminal title using OSC 0, with control characters removed from dynamic title text. Named sessions display only their name; unnamed sessions retain the product and directory fallback. This protocol is used by Apple Terminal, iTerm2, Ghostty, Otty, and other compatible terminals; visibility depends on the terminal's tab/window title settings. Per-tab busy state is a separate OSC 9;4 indicator controlled by `terminal.showTerminalProgress` (see [settings](settings.md)); no notification, bell, or completion status is added.

## Tree Structure

Entries form a tree:
- First entry has `parentId: null`
- Each subsequent entry points to its parent via `parentId`
- Branching creates new children from an earlier entry
- The "leaf" is the current position in the tree

```
[user msg] ─── [assistant] ─── [user msg] ─── [assistant] ─┬─ [user msg] ← current leaf
                                                            │
                                                            └─ [branch_summary] ─── [user msg] ← alternate branch
```

## Context Building

`buildContextEntries()` walks from the current leaf to the root, producing the active entry list while honoring compaction:

1. Collects all entries on the path
2. If a `CompactionEntry` is on the path:
   - Includes the compaction entry first
   - If `retainedTail` is present, it acts as a self-contained checkpoint and entries after the compaction are included
   - Otherwise entries from `firstKeptEntryId` to the compaction are included
   - Then entries after compaction are included
3. Preserves non-message entries in the selected range so interactive mode can render them

`buildSessionContext()` builds on that entry list to produce the message list for the LLM:

1. Extracts current model and thinking level settings from the full path
2. Converts selected entries to messages:
   - `message` -> stored `AgentMessage`
   - `compaction` -> `compactionSummary` plus `retainedTail` when present
   - `branch_summary` -> `branchSummary`
   - `custom_message` -> `CustomMessage`
   - `custom` -> no context message

This makes newer compactions act like self-contained checkpoints. `retainedTail` is optional only so older sessions that only store `firstKeptEntryId` continue to load correctly.

## Parsing Example

```typescript
import { readFileSync } from "fs";

const lines = readFileSync("session.jsonl", "utf8").trim().split("\n");

for (const line of lines) {
  const entry = JSON.parse(line);

  switch (entry.type) {
    case "session":
      console.log(`Session v${entry.version ?? 1}: ${entry.id}`);
      break;
    case "message":
      console.log(`[${entry.id}] ${entry.message.role}: ${JSON.stringify(entry.message.content)}`);
      break;
    case "compaction":
      console.log(`[${entry.id}] Compaction: ${entry.tokensBefore} tokens summarized`);
      break;
    case "branch_summary":
      console.log(`[${entry.id}] Branch from ${entry.fromId}`);
      break;
    case "custom":
      console.log(`[${entry.id}] Custom (${entry.customType}): ${JSON.stringify(entry.data)}`);
      break;
    case "custom_message":
      console.log(`[${entry.id}] Extension message (${entry.customType}): ${entry.content}`);
      break;
    case "label":
      console.log(`[${entry.id}] Label "${entry.label}" on ${entry.targetId}`);
      break;
    case "model_change":
      console.log(`[${entry.id}] Model: ${entry.provider}/${entry.modelId}`);
      break;
    case "thinking_level_change":
      console.log(`[${entry.id}] Thinking: ${entry.thinkingLevel}`);
      break;
  }
}
```

## SessionManager API

Key methods for working with sessions programmatically.

### Static Creation Methods
- `SessionManager.create(cwd, sessionDir?)` - New session
- `SessionManager.open(path, sessionDir?)` - Open existing session file
- `SessionManager.continueRecent(cwd, sessionDir?)` - Continue most recent or create new
- `SessionManager.inMemory(cwd?)` - No file persistence
- `SessionManager.forkFrom(sourcePath, targetCwd, sessionDir?)` - Fork session from another project

### Static Listing Methods
- `SessionManager.list(cwd, sessionDir?, onProgress?)` - List sessions for a directory
- `SessionManager.listAll(onProgress?)` - List all sessions across all projects

### Instance Methods - Session Management
- `newSession(options?)` - Start a new session (options: `{ id?, parentSession?, origin?, parentSessionId? }`)
- `setSessionFile(path)` - Switch to a different session file
- `createBranchedSession(leafId)` - Extract branch to new session file
- `getLoadDiagnostics()` - `{ skippedLines }` left out when the current file was loaded (see Unreadable Lines)

### Instance Methods - Appending (all return entry ID)
- `appendMessage(message)` - Add message
- `appendThinkingLevelChange(level)` - Record thinking change
- `appendModelChange(provider, modelId)` - Record model change
- `appendCompaction(summary, firstKeptEntryId, tokensBefore, details?, fromHook?)` - Add compaction
- `appendCustomEntry(customType, data?)` - Extension state (not in context)
- `appendSessionInfo(name)` - Set session display name
- `appendCustomMessageEntry(customType, content, display, details?)` - Extension message (in context)
- `appendLabelChange(targetId, label)` - Set/clear label

### Instance Methods - Tree Navigation
- `getLeafId()` - Current position
- `getLeafEntry()` - Get current leaf entry
- `getEntry(id)` - Get entry by ID
- `getBranch(fromId?)` - Walk from entry to root
- `getTree()` - Get full tree structure
- `getChildren(parentId)` - Get direct children
- `getLabel(id)` - Get label for entry
- `branch(entryId)` - Move leaf to earlier entry
- `resetLeaf()` - Reset leaf to null (before any entries)
- `branchWithSummary(entryId, summary, details?, fromHook?)` - Branch with context summary

### Instance Methods - Context & Info
- `buildContextEntries()` - Get active branch entries with compaction applied
- `buildSessionContext()` - Get messages, thinkingLevel, and model for LLM
- `getEntries()` - All entries (excluding header)
- `getHeader()` - Session header metadata
- `getSessionName()` - Get display name from latest session_info entry
- `getCwd()` - Working directory
- `getSessionDir()` - Session storage directory
- `getSessionId()` - Session UUID
- `getSessionFile()` - Session file path (undefined for in-memory)
- `isPersisted()` - Whether session is saved to disk
- `setFilePersistedListener(listener)` - Observe `create` / `append` / `rewrite` writes, e.g. for the [session index](session-index.md)
