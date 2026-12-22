# Settings

Step keeps its settings in `config.toml`, with project settings overriding
global settings per key.

| Location | Scope |
|----------|-------|
| `~/.stepcode/config.toml` | Global (all projects) |
| `.stepcode/config.toml` | Project (current directory, loaded when the project is trusted) |

`models.json` and `auth.json` sit beside the global file and keep their own
formats: they hold model definitions and credentials, not settings.

Edit directly or use `/settings` for common options. To save startup model
defaults interactively, use `/model` and press Enter on the desired model. To
save the startup thinking level, use `/effort` and press Enter.

## Editor completions and validation

Every key below is described by a JSON Schema that ships with Step:

- `step config schema` prints the `config.toml` schema; `step config schema models` prints the `models.json` schema.
- `step config init` writes both schemas next to the global config file, whose first line points at it: `#:schema ./config.schema.json`. A project `.stepcode/config.toml` gets no copy, because the repository owns that directory.
- `step config path --json` reports the resolved locations, including the two schema paths.

Nothing is downloaded: the schema always matches the binary that reads the
file, so a completion or a validation error reflects the running version. An
unknown key or an out-of-range value is what your editor flags; Step itself
reports a bad value once at startup and then uses its default.

## Project Trust

On interactive startup, step asks before trusting a project folder that contains project-local settings, resources, or project `.agents/skills` or `.claude/skills` and has no saved decision for the folder or a parent folder in `~/.stepcode/agent/trust.json`. Trusting a project allows step to load `.stepcode/config.toml` and `.stepcode` resources, install missing project packages, and execute project extensions.

Non-interactive modes (`-p`, `--mode json`, and `--mode rpc`) do not show a trust prompt. Without an applicable saved trust decision, they use `defaultProjectTrust` from global settings: `ask` (default) and `never` ignore those project resources, while `always` trusts them. Pass `--approve`/`-a` or `--no-approve`/`-na` to override project trust for one run.

If no extension or saved decision applies, `defaultProjectTrust` controls the fallback behavior. Set it to `"ask"`, `"always"`, or `"never"` in `~/.stepcode/config.toml`, or change it with `/settings`.

`step config` and package commands use the same project trust flow, except `step update` never prompts. Pass `--approve` to trust project-local settings for one command or `--no-approve` to ignore them.

Use `/trust` in interactive mode to save a project trust decision for future sessions, including trust for the immediate parent folder. It writes `~/.stepcode/agent/trust.json` only; the current session is not reloaded, so restart step for changes to take effect.

## All Settings

### Model & Thinking

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `defaultProvider` | string | - | Startup provider (e.g., `"anthropic"`, `"openai"`; saved with Enter in `/model`, or edited manually) |
| `defaultModel` | string | - | Startup model ID (saved with Enter in `/model`, or edited manually) |
| `defaultThinkingLevel` | string | - | Startup thinking level (saved with Enter in `/effort`, or edited manually): `"off"`, `"minimal"`, `"low"`, `"medium"`, `"high"`, `"xhigh"`, `"max"` |
| `modelThinkingLevels` | table | - | Per-model startup thinking levels keyed by `"provider/modelId"`; configure from `/settings` → Default thinking level per model or edit manually |
| `hideThinkingBlock` | boolean | `false` | Hide thinking blocks in output |
| `showCacheMissNotices` | boolean | `false` | Show transcript notices for significant prompt-cache misses and compaction or branch-summary usage |
| `thinkingBudgets` | table | - | Custom token budgets per thinking level. Anthropic, Google, and Bedrock use these natively. OpenAI-compatible models use them when `compat.thinkingTokenBudgetField` (or `supportsThinkingTokenBudget`) is set. |
| `recentModels` | array | - | Recently selected models, newest first. Written by Step from `/model`; not something to edit. |

#### thinkingBudgets

```toml
[thinkingBudgets]
minimal = 1024
low = 4096
medium = 10240
high = 32768
```

### UI & Display

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `theme` | string | `"dark"` | Theme name (`"dark"`, `"light"`, or custom) |
| `externalEditor` | string | `$VISUAL`, then `$EDITOR`, then Notepad on Windows or `nano` elsewhere | Command for Ctrl+G external editor; takes precedence over environment variables |
| `quietStartup` | boolean | `false` | Hide startup header |
| `defaultProjectTrust` | string | `"ask"` | Fallback project trust behavior: `"ask"`, `"always"`, or `"never"`. Global setting only |
| `collapseChangelog` | boolean | `false` | Show condensed changelog after updates |
| `enableAnalytics` | boolean | `false` | Opt-in analytics data sharing. |
| `trackingId` | string | - | Analytics tracking identifier, generated when `enableAnalytics` is turned on. Written by Step; no need to set it. |
| `doubleEscapeAction` | string | `"tree"` | Action for double-escape: `"tree"`, `"fork"`, or `"none"` |
| `treeFilterMode` | string | `"default"` | Default filter for `/tree`: `"default"`, `"no-tools"`, `"user-only"`, `"labeled-only"`, `"all"` |
| `editorPaddingX` | number | `0` | Horizontal padding for input editor (0-3) |
| `outputPad` | number | `1` | Horizontal padding for user messages, assistant messages, and thinking (0 or 1) |
| `autocompleteMaxVisible` | number | `5` | Max visible items in autocomplete dropdown (3-20) |
| `showHardwareCursor` | boolean | `false` | Show the terminal cursor while TUI positions it for IME support |
| `tuiMode` | string | `"regular"` | Interactive TUI mode: `"regular"` or experimental `"fullscreen"`. Changes from `/settings` apply immediately; `--tui-mode` overrides this setting at startup |
| `fullscreenExitOutput` | string | `"transcript"` | Fullscreen exit output: `"transcript"` prints the final transcript and resume hint, while `"resume-hint"` restores the previous screen and prints only the resume hint. Has no effect in regular TUI mode |
| `fullscreenScrollbar` | string | `"auto"` | Fullscreen transcript scrollbar: `"auto"` shows it temporarily while scrolling, `"always"` reserves the rightmost column and keeps it visible, and `"hidden"` hides it. Has no effect in regular TUI mode |
| `fullscreenCopyOnSelect` | boolean | `true` | Automatically copy selected text in fullscreen mode. When disabled, selections stay highlighted and `Ctrl+X` copies the active selection |
| `statusTips` | boolean | `true` | Show one short tip per turn under the working status row |

For VS Code, include `--wait` so step resumes after the editor exits:

```toml
externalEditor = "code --wait"
```

### Network

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `httpProxy` | string | - | HTTP proxy URL applied as `HTTP_PROXY` and `HTTPS_PROXY`. Global setting only. |
| `httpIdleTimeoutMs` | number | `300000` | HTTP header/body idle timeout in milliseconds, also used by providers with explicit stream idle timeouts. Set to `0` to disable. |
| `websocketConnectTimeoutMs` | number | `15000` | WebSocket connect/open handshake timeout in milliseconds for providers that support WebSocket transports. Set to `0` to disable. |

```toml
httpProxy = "http://127.0.0.1:7890"
```

### Warnings

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `warnings.anthropicExtraUsage` | boolean | `true` | Show a warning when Anthropic subscription auth may use paid extra usage |

```toml
[warnings]
anthropicExtraUsage = false
```

### Compaction

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `compaction.enabled` | boolean | `true` | Enable auto-compaction |
| `compaction.triggerRatio` | number | `0.9` | Fraction of the context window that triggers auto-compaction (0.5-0.95); small windows trigger earlier to keep response room |
| `compaction.modelTriggerRatios` | table | `{}` | Per-model trigger ratios keyed by `provider/model-id` |
| `compaction.tokenLimit` | number | - | Absolute trigger ceiling; can only trigger earlier |
| `compaction.triggerPolicy` | string | `"v2"` | `"legacy"` restores the previous `contextWindow - reserveTokens` trigger and checkpoints |
| `compaction.reserveTokens` | number | `16384` | Legacy trigger headroom; under v2 an explicit value also caps the trigger at `contextWindow - reserveTokens` |
| `compaction.thinkingLevel` | string | `"low"` | Thinking-level ceiling for standalone/cold summarization requests and branch summaries (never climbs above the ceiling); `"inherit"` keeps the session level. Warm prefix replay keeps the cached live request's level to preserve prompt cache hits |
| `compaction.summaryTargetTokens` | number | `16000` | Prompt-level token target for the summary (capped at half the model's output limit); its resolved ceiling also caps the HTTP output budget |
| `compaction.contextProjection` | string | `"off"` | `off` selects native compaction, `lightweight-v1` selects deterministic projection, `clm-v1` opts into CLM |
| `compaction.autoClm.enabled` | boolean | `true` | Attempt bounded CLM maintenance before native compaction |

```toml
[compaction]
enabled = true
triggerRatio = 0.9
thinkingLevel = "low"
summaryTargetTokens = 16000
```

Compaction summaries send an explicit HTTP output cap derived from the summary
length budget (32K tokens by default), shared by reasoning and the summary body.
The provider then clamps that cap to the remaining context. `compaction.reserveTokens`
does not set the summary output cap.

Reasoning shares that output cap with the summary body, so for standalone/cold
summarization requests (overflow recovery, expired cache windows, warm fallback,
and branch summaries) the session's thinking level is capped by
`compaction.thinkingLevel` rather than passed through (never climbing above the
ceiling). Warm prefix replay preserves the cached live request's thinking level
so reasoning providers do not break the prefix prompt cache. `compaction.summaryTargetTokens`
sets the prompt-level length target and therefore the resolved HTTP cap. A summary
that still hits the output limit retries with reasoning removed (when enabled) and
then with a tightened prompt target before it fails.

### Branch Summary

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `branchSummary.reserveTokens` | number | `16384` | Headroom left when selecting branch history; the summary output cap comes from the shared summary budget |
| `branchSummary.skipPrompt` | boolean | `false` | Skip "Summarize branch?" prompt on `/tree` navigation (defaults to no summary) |

Branch summaries use the shared explicit output cap. A length-stop is reported as an error; branch summarization does not run the compaction thinking-off and tight-target recovery sequence.

### Retry

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `retry.enabled` | boolean | `true` | Enable automatic agent-level retry on transient errors |
| `retry.maxRetries` | number | `3` | Maximum agent-level retry attempts |
| `retry.rateLimitMaxRetries` | number | `3` | Independent 429 retry budget per model request (0 disables, maximum 20); does not consume schema or other transient retries |
| `retry.baseDelayMs` | number | `2000` | Base delay for agent-level exponential backoff (2s, 4s, 8s) |
| `retry.provider.timeoutMs` | number | SDK default | Provider/SDK request timeout in milliseconds |
| `retry.provider.maxRetries` | number | `0` | Provider/SDK retry attempts |
| `retry.provider.maxRetryDelayMs` | number | `60000` | Max server-requested delay before failing (60s) |
| `retry.provider.streamIdleTimeoutMs` | number | `300000` | Longest wait for the next parsed provider event before the request is cancelled and retried as a transient error; keep-alive bytes do not count. `0` disables it |

When a provider requests a retry delay longer than `retry.provider.maxRetryDelayMs`, the request fails immediately with an informative error instead of waiting silently. Set it to `0` to disable the limit.

Keep `retry.provider.maxRetries` at `0` unless provider-level retries are explicitly needed. Setting it above `0` can make SDK/provider retries handle out-of-usage-limit errors before Step sees them, which may block the agent until the provider quota resets in some circumstances.

Temporary 429/concurrency errors retry the current model request, preserving completed tool calls. They honor `Retry-After` when available; otherwise delays grow from 1 second to at most 30 seconds with jitter. Cancellation interrupts the wait. Explicit billing/quota exhaustion is not retried. `retry.enabled: false` disables both session retry budgets.

```toml
[retry]
enabled = true
maxRetries = 3
baseDelayMs = 2000

[retry.provider]
timeoutMs = 3600000
maxRetries = 0
maxRetryDelayMs = 60000
```

### Workflow concurrency and failures

The harness does not pattern-match requests such as `开10个子agent` / `launch 10 subagents`; the model decides whether they call for the `subagent` tool's parallel mode or a workflow, and whether the message is a request at all. The `subagent` tool accepts batches larger than its own window (`[subagent] max_concurrency`, default 8, at most `maxParallelTasks` = 1,000 by default) and queues the excess. Its children and workflow nodes take slots from the same process-wide admission window, whose capacity is the smallest ceiling among the runs currently attached: a batch and a workflow running together are bound by the more conservative of the two, and a 429 seen by either lowers it for both.

The workflow ceiling is `max(1, min(16, CPU count - 2))`. Model-authored `maxConcurrency` can only lower this ceiling. Set `STEP_WORKFLOW_CONCURRENCY_LIMIT=8` to impose a lower trusted provider limit on workflow `agent()` calls (for example, a backend allowing eight simultaneous requests); it does not bound subagent batches, which use `[subagent] max_concurrency`. The effective workflow ceiling is the minimum of the machine and configured limits; the final result reports requested, effective, and current concurrency.

Rate limits are recognized from the provider's structured classification (HTTP 429 or a rate-limit error code), never from text: error messages, agent output, and node labels that mention "429" or "rate limit" are not treated as congestion, and a 429 whose error code reports exhausted quota or billing (`insufficient_quota`, `GoUsageLimitError`, HTTP 402) is terminal. Temporary 429s reduce the admission cap by 25% (minimum one), once per congestion epoch. New nodes wait during backoff; running nodes keep their slots and retry their current request. Four successful responses allow a one-slot recovery when work is queued. Concurrent workflows share a process-wide host window, in addition to each run's lower limit. This conservatively covers all model overrides; it is not a cross-process/account-wide quota lock.

A node's own retry honors the server's `Retry-After` verbatim, however large, including when the provider's own `maxRetryDelayMs` cap rejected the wait. The admission cooldown that follows a 429 is capped at 30 seconds, because that window is process-wide and its queue time is excluded from node timeouts: an unbounded server delay would otherwise stall unrelated workflows with no error and no timeout. The cap reduction above, not the cooldown length, is what protects the provider.

`parallel()` accepts both lazy functions (`parallel(items.map(x => () => agent(String(x))))`) and eager promises (`parallel(items.map(x => agent(String(x))))`). Always await or return the operation. Invalid entries reject the batch. A script error or an early return with unfinished calls cancels running and queued nodes and waits for cleanup before publishing the terminal state; production child processes retain their shared slots until they exit. The UI shows concurrency clamping as a Notice, and script failure/cancellation separately.

Node timeouts cover model requests, tool execution, and retries **after admission**, not time waiting in either queue. Tokens a node reports after it is cancelled or timed out (within the cleanup grace) are still charged to the budget. The deadline is armed per schema attempt, so a node retried for schema mismatches can take up to three times `agentTimeoutMs`. For experiments that report sleep durations or random choices, generate, capture and print all required values in one command, then require structured output with `agent(..., {schema})`. An empty sleep output is not evidence of the chosen duration. See [Workflow experiments](workflow-experiments.md).

Failed nodes are retained in the journal and final `failures` list even if the script catches errors or filters `parallel()`'s null results. Final status is `partial_failed` for mixed outcomes and `failed` when all nodes fail; both are error tool results with successful output preserved. `summary.completed` counts successful/cached nodes, not attempted calls. Request retry counts (`rateLimitRetries`) are separate from schema `attempt`.

A callback that catches an agent-node failure and rethrows a **new** error is counted twice, as one failed node and one callback failure, because the node-failure marker travels with the original error object. Rethrow the caught error itself to keep a single count. The shared admission window covers concurrent workflows. When the last one finishes, a window that was never throttled is discarded; a window that was lowered or is cooling down after a 429 is remembered for 60 seconds, so back-to-back workflows do not restart at the full ceiling straight after a 429. After that it starts fresh.

### Subagent

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `subagent.background` | boolean | `true` | `false` runs `run_in_background` subagent calls in the foreground |
| `subagent.background_timeout_seconds` | integer | `3600` | Per-turn wall-clock limit of a background lane (60-7200). A call's own `timeout_seconds` takes precedence |
| `subagent.max_concurrency` | integer | `8` | Child processes a parallel batch runs at once, with no upper bound; the batch is still capped by `maxParallelTasks` |

```toml
[subagent]
background = true
background_timeout_seconds = 3600
max_concurrency = 8
```

The same three values are also accepted as `subagentBackground`,
`subagentBackgroundTimeoutSeconds` and `subagentMaxConcurrency` at the document
root, which is the shape the older StepCode JSON config used. Prefer the
`[subagent]` table.

### External ACP agents

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `acp_agents` | table | `{}` | External ACP agents keyed by agent name; each entry has `command`, optional `args`, `env`, `description`, and `permission` (`"reject"` default or `"allow"`). A trusted project's entries over the global ones. Also accepted as the flat JSON alias `acpAgents` |
| `acpAgents` | table | - | Flat alias of `acp_agents`; prefer `[acp_agents]` |

```toml
[acp_agents.opencode]
description = "Delegate to OpenCode over ACP"
command = "/path/to/opencode"
args = ["acp"]
permission = "allow"
```

Each delegated task starts a fresh child ACP agent process and keeps the child's own
model configuration. See [ACP support](../../docs/acp.md) for the full contract.

### Subagent models

A `subagent` call may name the model its child runs on through an optional `model` parameter, written as `provider/modelId` or as a bare model id on the calling session's provider. `tasks` and `chain` entries take the same field.

There is no allowlist: any model the session can run is selectable. The `models` tool lists that catalog, and a refusal names the models the requested provider offers. An explicit `model` outranks an agent definition's own `model` frontmatter, which acts as a default; omitting `model`, or passing an empty or whitespace-only string, uses that same default (the agent definition's model when present, otherwise the calling session's model). An agent definition's `model` is passed through as written, because it predates this parameter and the CLI already resolves it.

The catalog is not copied into the tool definition. It is large and changes with credentials, so it lives in the `models` tool's result, read at call time; the parameter description only tells the caller to look an id up there. A tool definition is part of the cached prompt prefix, so keeping the catalog out of it keeps the prefix stable.

An explicit `model` is checked against the catalog before any child starts. A host with no catalog to consult skips that check and leaves the CLI as the authority.

### Permissions

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `permissionPreset` | string | `"ask"` | Initial approval tier: `"ask"`, `"approve-for-me"`, or `"full-access"`. Also accepted as `[approval] preset` |
| `approvalMode` | string | tier default | Low-level override: `"confirm"` or `"auto"`. Also accepted as `[approval] mode` |
| `nonInteractiveApproval` | string | `"deny"` | Fallback when no UI can answer: `"allow"` or `"deny"`. Also accepted as `[approval] nonInteractive` |
| `autoResume` | boolean | tier default | Resume after a bounded model error without asking again. Also accepted as `[approval] autoResume` |
| `fullAccessAcknowledged` | boolean | `false` | Recorded risk acknowledgment from the Full Access prompt. Written by Step |
| `permissionMode` | string | - | Older spelling of `permissionPreset`; migrated on load |
| `noninteractiveApproval` | string | - | Older spelling of `nonInteractiveApproval` |
| `autopilot` | boolean | - | Older spelling of `autoResume` |
| `tools.approval.preset` | string | - | Older spelling of `[approval] preset`; `[tools.approval]` accepts the same keys as `[approval]` |
| `feedback.enabled` | boolean | `true` | Older spelling of `feedbackEnabled` |

```toml
[approval]
preset = "approve-for-me"
```

`[tools.approval]` is accepted as an older spelling of `[approval]`. See
[command permissions](../../../docs/command-permissions.md) for what each tier allows.

### Feedback

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `feedbackEnabled` | boolean | `true` | Allow the feedback submission flow. `[feedback] enabled` is the older spelling |

### Repeat guards

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `repeatToolCallGuard` | boolean | `true` | Detect the same tool-call batch returning identical output across turns. `[tools] repeat_call_guard` is the same setting |
| `repeatReasoningGuard` | boolean | `false` | Detect an unchanged exact exposed-thinking fingerprint across turns. `[tools] repeat_reasoning_guard` is the same setting |
| `repeatSingleTurnGuard` | boolean | `true` | Detect repeated reasoning/text units, run-on output, or duplicate tool calls within one assistant response. `[tools] repeat_single_turn_guard` is the same setting |

The three switches are independent: `repeat_call_guard = false` disables only
the cross-turn tool-call detector. In an interactive session, detection asks
before stopping the task. Without a UI, the tool guard refuses once and stops if
the batch repeats, the reasoning guard stops only on explicit `no_progress`, and
the single-response guard stops directly. Stop is persisted with the session
branch and resumes only after a real user message or `/goal resume`; retries,
compaction, and automatic continuation do not clear it. See
[repeat guards](../../../docs/step-configuration.md#repeat-guards) for the
detection and recovery contract.

### Tool search

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `toolSearchMode` | string | `"off"` | Deferred tool loading mode: `"off"`, `"auto"`, `"local"`, or `"native"`. `[tools] tool_search_mode` is the same setting; `--toolsearch-mode` overrides it for one launch |
| `tool_search_mode` | string | `"off"` | Flat alias of `toolSearchMode`; prefer `[tools] tool_search_mode` |

`off` sends the full active tool catalog, exactly as before. `local` keeps
deferred tool schemas out of the request, exposes `LocalToolSearch` and
`DeferredToolCall`, and expands the matched definitions into `<functions>` text
at the search result. `auto` picks `native` for an Anthropic Messages model
that declares `supportsToolReferences` and `local` for every other tool-calling
provider. `native` requires such a provider and fails the request before sending
otherwise (it also needs the provider's native deferred-tool support). MCP
server tools are deferred by default; `always_load = true` on a server keeps its
tools resident. Applies to new sessions and sessions restored after a reload.

```toml
[tools]
tool_search_mode = "off"
```

### Search

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `search.provider` | string | `"auto"` | Web search backend: `"auto"`, `"step"`, `"exa"`, `"firecrawl"`, `"parallel"`, `"tavily"`, `"tinyfish"`, or `"off"` |

```toml
[search]
provider = "auto"
```

`STEPCODE_SEARCH_PROVIDER` takes precedence over this key. An unrecognized
value is treated as `auto` rather than disabling search.

### Telemetry

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `telemetry.enabled` | boolean | build default | Send product telemetry. An explicit `false` is honored |
| `telemetry.spool` | boolean | - | Buffer events on disk when the endpoint is unreachable |
| `telemetry.endpoint` | string | build default | Endpoint override |

```toml
[telemetry]
enabled = false
```

### Plugins

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `plugins.<id>.enabled` | boolean | `true` | Set `false` to keep a plugin installed but inactive. Keyed by plugin id |

```toml
[plugins.step-skills]
enabled = false
```

A plugin's own gate wins over its individual contribution preferences, so a
disabled plugin contributes no servers, tools, or skills.

### MCP servers

The `mcp_servers` table declares servers: each `[mcp_servers.<name>]` entry is
one server. `step mcp add|remove|login` writes this table; the keys
(`command`, `args`, `url`, `env`, `enabled`, `enabled_tools`, and the rest) are
documented in [MCP catalogs](mcp-catalog.md).

```toml
[mcp_servers.local-files]
command = "node"
args = ["server.js"]
```

The `mcp_import` table records which foreign MCP configs the first-launch
prompt already offered, so it does not ask again:

```toml
[mcp_import]
reviewed = []   # one directory name per import source already offered
```

Step writes it. It is a record, not a setting.

### Migrated keys

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `queueMode` | string | - | Older spelling of `steeringMode`; migrated on load |
| `websockets` | boolean | - | Older spelling of `transport`; migrated on load (`true` means `websocket`) |
| `retry.maxDelayMs` | number | - | Older spelling of `retry.provider.maxRetryDelayMs`; migrated on load |
| `skills` as a table | table | - | Older shape with `customDirectories` and `enableSkillCommands`; migrated to the array plus the boolean on load |

Step rewrites these when it reads the file, so they keep working. Prefer the
current spelling.

### Message Delivery

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `steeringMode` | string | `"one-at-a-time"` | How steering messages are sent: `"all"` or `"one-at-a-time"` |
| `followUpMode` | string | `"one-at-a-time"` | How follow-up messages are sent: `"all"` or `"one-at-a-time"` |
| `transport` | string | `"auto"` | Preferred transport for providers that support multiple transports: `"sse"`, `"websocket"`, `"websocket-cached"`, or `"auto"` |

### Notifications

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `notifications.turnComplete` | string | `"unfocused"` | System notification when a run settles, after retries and compaction: `"unfocused"` only while the window lacks focus, `"always"` after every run, `"never"` off |

`/settings` writes this key. A run stopped with Esc is not announced, and one that ended without a usable answer is announced as `Run failed: <reason>`. `"unfocused"` needs a host that reports focus: the state starts unknown, so the terminal stays quiet until it reports focus once, and a terminal that never does can use `"always"`. See [run-complete notifications](../../../docs/step-configuration.md#run-complete-notifications).

### Terminal & Images

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `terminal.showImages` | boolean | `true` | Show images in terminal (if supported) |
| `terminal.imageWidthCells` | number | `60` | Preferred inline image width in terminal cells |
| `terminal.clearOnShrink` | boolean | `false` | Clear empty rows when content shrinks (can cause flicker) |
| `terminal.showTerminalProgress` | boolean | auto | Show an OSC 9;4 busy indicator on the terminal tab while the agent works or compacts. Unset enables it in Otty and Ghostty only, outside tmux/screen; set `true` to force it in other terminals that support OSC 9;4, `false` to disable |
| `terminal.hyperlinks` | boolean or `"auto"` | `"auto"` | Override OSC 8 hyperlink support (advanced) |
| `terminal.images` | string or boolean | `"auto"` | Override image protocol support with `"kitty"`, `"iterm2"`, `false`, or `"auto"` (advanced) |
| `terminal.trueColor` | boolean or `"auto"` | `"auto"` | Override truecolor support (advanced) |
| `images.autoResize` | boolean | `true` | Resize images to 2000x2000 max. Applies to `@file` attachments, `read`, and images returned by tools |
| `images.blockImages` | boolean | `false` | Block all images from being sent to LLM |

Changing terminal progress in `/settings` applies immediately. Disabling it clears any active indicator and stops its keepalive; agent and compaction completion always clear progress even if the setting changed during the operation.

### Shell

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `shellPath` | string | - | Custom shell path (e.g., for Cygwin on Windows); supports a leading `~` for the home directory |
| `shellCommandPrefix` | string | - | Prefix for every bash command (e.g., `"shopt -s expand_aliases"`) |
| `npmCommand` | string[] | - | Command argv used for npm package lookup/install operations (e.g., `["mise", "exec", "node@20", "--", "npm"]`) |

TOML strings escape backslashes, so a Windows path is written with forward
slashes or doubled backslashes:

```toml
shellPath = "C:/Program Files/Git/bin/bash.exe"
```

```toml
npmCommand = ["mise", "exec", "node@20", "--", "npm"]
```

`npmCommand` is used for all npm package-manager operations, including installs, uninstalls, and dependency installs inside git packages. User-scoped npm packages install under `~/.stepcode/agent/npm/`; project-scoped npm packages install under `.stepcode/npm/`. Use argv-style entries exactly as the process should be launched. When `npmCommand` is configured, git package dependency installs use plain `install` to avoid npm-specific flags in wrappers or alternate package managers.

### Tools

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `defaultTools` | string[] | - | Built-in tools enabled initially. When omitted, Step uses its standard defaults |

`defaultTools` selects the built-in tools enabled at startup. Extension and SDK custom tools remain enabled. Available built-ins are `read`, `bash`, `powershell`, `edit`, `write`, `grep`, `find`, and `ls`:

```toml
defaultTools = ["bash", "edit", "write"]
```

On Windows, select `powershell` instead of `bash`, or include both:

```toml
defaultTools = ["read", "powershell", "edit", "write"]
```

An empty array starts with no built-in tools while preserving extension and SDK custom tools. `--tools` replaces this behavior with a strict allowlist for all tools, `--no-tools` disables all tools, and `--no-builtin-tools` disables the built-in defaults. `--exclude-tools` filters the resulting list. A project `defaultTools` array replaces the global array.

### Sessions

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `sessionDir` | string | - | Directory where session files are stored. Accepts absolute or relative paths, plus `~`. |

```toml
sessionDir = ".stepcode/sessions"
```

When multiple sources specify a session directory, precedence is `--session-dir`, `STEP_CODING_AGENT_SESSION_DIR`, then `sessionDir` in `config.toml`.

### Model Cycling

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `enabledModels` | string[] | - | Model patterns for Ctrl+P cycling (same format as `--models` CLI flag) |

```toml
enabledModels = ["claude-*", "gpt-4o", "gemini-2*"]
```

### Markdown

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `markdown.codeBlockIndent` | string | `"  "` | Indentation for code blocks |
| `markdown.mermaid` | string | `"streaming"` | Mermaid rendering mode: `"off"`, `"final"`, or `"streaming"` |

### Resources

These settings define where to load extensions, skills, prompts, and themes from.

Paths in `~/.stepcode/config.toml` resolve relative to `~/.stepcode/agent`. Paths in `.stepcode/config.toml` resolve relative to `.stepcode`. Absolute paths and `~` are supported.

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `packages` | array | `[]` | npm/git packages to load resources from |
| `extensions` | string[] | `[]` | Local extension file paths or directories |
| `skills` | string[] | `[]` | Local skill file paths or directories |
| `prompts` | string[] | `[]` | Local prompt template paths or directories |
| `themes` | string[] | `[]` | Local theme file paths or directories |
| `enableSkillCommands` | boolean | `true` | Register skills as `/skill:name` commands |

Arrays support glob patterns and exclusions. Use `!pattern` to exclude. Use `+path` to force-include an exact path and `-path` to force-exclude an exact path.

#### packages

String form loads all resources from a package:

```toml
packages = ["step-skills", "@org/my-extension"]
```

Table form filters which resources to load:

```toml
[[packages]]
source = "step-skills"
skills = ["brave-search", "transcribe"]
extensions = []
```

See [packages.md](packages.md) for package management details.

## Example

```toml
defaultProvider = "anthropic"
defaultModel = "claude-sonnet-4-20250514"
defaultThinkingLevel = "medium"
theme = "dark"
enabledModels = ["claude-*", "gpt-4o"]
packages = ["step-skills"]

[modelThinkingLevels]
"anthropic/claude-sonnet-4-20250514" = "high"

[compaction]
enabled = true
triggerRatio = 0.9

[retry]
enabled = true
maxRetries = 3

[warnings]
anthropicExtraUsage = true
```

## Project Overrides

Project settings (`.stepcode/config.toml`) override global settings per key.
Tables are merged key by key, so a project only states what differs:

```toml
# ~/.stepcode/config.toml (global)
theme = "dark"

[compaction]
enabled = true
triggerRatio = 0.9
```

```toml
# .stepcode/config.toml (project)
[compaction]
triggerRatio = 0.8
```

```toml
# Result
theme = "dark"

[compaction]
enabled = true
triggerRatio = 0.8
```

### Model-managed context

`compaction.contextProjection` defaults to `off`: native summary compaction.
CLM is opt-in with `contextProjection = "clm-v1"` (or `/clm on` for the current
session); `lightweight-v1` selects the deterministic request projection.
Explicit settings remain unchanged. When enabled, CLM maintenance inherits native
compaction's `contextWindow * compaction.triggerRatio` threshold and falls back
to native compaction if no valid useful edit can be accepted.

`compaction.autoClm.enabled = false` disables automatic CLM maintenance while
retaining the working view, manual edits, and native compaction.
`compaction.enabled = false` disables automatic compaction and implicit CLM.
An explicit `contextProjection = "clm-v1"` retains manual CLM with automatic
compaction disabled. See [Model-managed working context](context-management.md)
for commands, maintenance bounds, cache behavior, and recovery.
