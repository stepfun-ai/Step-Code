# Step configuration files

Step creates the global `~/.stepcode/config.toml` when it first runs, together
with `config.schema.json` and `models.schema.json` beside it.
The project file `<cwd>/.stepcode/config.toml` is optional: a missing file
contributes no project settings and does not produce a startup warning.
Reading or reloading settings does not create the project file or directory.

Trusted projects can override global settings through the project file.
Explicitly saving project settings creates a valid TOML file if necessary.
Malformed TOML and filesystem errors other than a missing file are still
reported; malformed files are not overwritten by settings updates.

The retired `step-settings.json` and `settings.json` files are no longer read,
written, or covered by the project trust prompt. A project that still ships one
is ignored; move any settings it holds into the project `config.toml`.

There is no automatic import from the legacy pre-Step `config.json` layout. `models.json`
and `auth.json` keep their own formats — they hold model definitions and
credentials, not settings — and a stale Step endpoint recorded in `models.json`
by an older release is still repaired in place at startup.

## Editor schema and configuration discovery

`config.toml` and `models.json` each have a JSON Schema generated from the same
TypeBox definitions their loaders validate with, so a key exists in the schema
exactly when the runtime reads it. Nothing is published at a URL and nothing is
fetched: the schema travels with the build, which means an editor never
validates a file against a different version than the binary that wrote it.

| Command | Result |
| --- | --- |
| `step config show` | The stored global and project documents, `models.json`, and every resolved path. Values are not merged or defaulted; credentials are redacted |
| `step config path --json` | The same paths, including both schema files |
| `step config schema [config\|models]` | The schema on stdout |
| `step config schema --out <file>` | The schema written to a file |
| `step config init` | Template, `#:schema ./config.schema.json`, and both schemas beside the file |

The schemas are written beside the global `config.toml` only. A project file
does not receive a copy: the repository owns that directory, two ~80 KB files in
every checkout would show up in `git status`, and a relative directive there
would point at a file that is not present. Use `step config schema --out` when a
project needs one.

The schemas are committed at `packages/coding-agent/schema/`. `pnpm run
generate:config-schema` writes them; `pnpm run check:config-schema`, which is
part of `pnpm run check`, renders them again and fails when the committed copy
differs. The theme schema is generated the same way into
`packages/coding-agent/src/theme/theme-schema.json`, which is why the built-in
themes reference it as `./theme-schema.json` instead of a repository URL.

The global file this product creates starts with the editor directive. An
existing file keeps its own header, so adding one by hand is the only step
needed for a file written by an older release:

```toml
#:schema ./config.schema.json
```

The schema describes what a file may contain; it does not replace read-time
validation. Step still reports a bad value once at load and then uses its
default, and it still ignores an unknown key rather than refusing to start.

## Step Plan login and API-key fallback

Browser sign-in checks the selected region's `/step_plan/v1/usage` endpoint
after saving the credential. An empty interactive launch also checks a stored
Step Plan login before opening the session. The model list is not proof of an
active subscription: it can contain fallback models for an account without a
plan.

When the usage response confirms there is no active subscription or usable
top-up credit, the login screen offers an API key, the subscription page,
checking again after purchase, or another account / login method. The API-key
option opens the existing Platform key-entry screen for the same region and
only replaces the credential when the key is submitted. Canceling preserves
the stored Plan credential. Mainland and overseas profiles follow the same
flow and keep their own endpoints.

An active plan with exhausted quota remains a Plan login. A top-up-only account
with usable credit can also continue. Network failures, missing usage endpoints,
invalid responses, and uncertain account state produce a warning instead of
being classified as a missing subscription. Explicit API keys, Platform logins,
other selected providers, and non-interactive commands skip the startup Plan
check. No additional model request is made for this check.

## Mandatory command approval

Ask and Approve for Me cannot automatically approve commands matched by the
built-in command rules. In particular, `rm` with both recursive and force
options requires confirmation for every target, including `./build` and
`/tmp/cache`. Full Access is the only tier that runs them without confirmation,
and it requires the one-time risk acknowledgment; a run without an approval
channel cannot execute a dangerous command under the other tiers even with
`nonInteractiveApproval = "allow"`.

By default, a run without an approval channel terminates after such a block.
`--non-interactive-denial continue` (or `STEP_NON_INTERACTIVE_DENIAL=continue`)
keeps a recoverable confirmation blocked but reports it as a failed tool result,
so an unattended agent can take a safer route instead of ending the run.
Unsupported shells and shell-configuration failures still terminate because the
agent cannot repair the execution environment by retrying. Explicit denials —
`deny` tool overrides — still terminate, and dangerous commands remain blocked
outside Full Access.

See [command permissions](command-permissions.md) for matching behavior and
how to extend the built-in rules.

### Full Access confirmation

Select Full Access using `/permissions full-access` or `Shift+Tab`:

- **Yes, continue anyway** enables Full Access for this session without saving the tier.
- **Yes, and don't ask again** saves Full Access and its risk acknowledgment for future launches.
- **Cancel** keeps the current tier.

A session-only acknowledgment expires when the session is replaced or closed.
Without an interactive UI, an unacknowledged Full Access selection falls back to
Approve for Me. An acknowledged Full Access selection also runs dangerous
commands unattended. Explicit per-tool `deny` and `confirm` overrides still apply.

### Upgrading permission settings and automatic continuation

Saved Bypass, Autopilot, and Read Only policies reset to Ask on upgrade, including
their old `mode`, unattended-approval and auto-resume fields. Saved policies with
only the old low-level approval mode also reset to Ask. Select a new tier through
`/permissions` or `Shift+Tab`; Full Access requires the risk acknowledgment above.
Once a new tier is saved, later launches retain it.

Both Approve for Me and Full Access enable the bounded model-error continuation
by default; Ask does not resume automatically. Selecting either automatic tier
enables continuation even if the old tier had saved `autoResume = false`.
The existing retry limits and backoff remain unchanged. Continuation applies only
to transient failures (timeouts, rate limits, 5xx, dropped connections). A
rejected request such as a 400 `invalid_request`, an authentication failure, or
an exhausted quota stops without resuming, because every continuation would fail
the same way. `STEP_AUTO_RESUME` or an
explicit `autoResume` config value can override continuation at startup without
granting extra permissions.

## Environment and shell commands

`STEP_CODING_AGENT_DIR` selects the agent directory for CLI and SDK callers.
`STEP_CODING_AGENT_SESSION_DIR` selects session storage unless `--session-dir`
is supplied. These names are fixed; the application display name does not select
another environment namespace.

The shared runtime defaults to the `step` display name. `STEPCODE_APP_NAME`
can override the name when launched through the Step entrypoint; it does not
select commands, providers, or storage paths. Step keeps using `.stepcode`,
while shared runtime callers retain their existing storage defaults. Extension
manifest keys and package import aliases remain compatible with existing plugins.

The CLI sets `AI_AGENT=step`. Shell tools inherit the shell environment and any
explicit spawn-hook changes, without injecting session, model, or reasoning
metadata. Extensions can read that metadata from their context instead.

Every model request (session turns and one-off calls such as titles) and StepFun
web search use `x-step-client` to identify the host (`stepcode-cli` by default,
overridable via `STEP_CLIENT` by embedding hosts). Subagent RPC children keep
their parent host's value.

Terminal capabilities use automatic detection and the `terminal` settings;
`showHardwareCursor` and `terminal.clearOnShrink` default to false. There are no
environment overrides for these settings, experimental tool sampling, startup
timing, raw terminal write logs, or redraw logs. Provider cache retention defaults
to `short` and remains configurable per SDK request through `cacheRetention`.

The renderer accepts an explicit crash-log directory from its host. Standalone
Step screens pass the Step agent directory; generic TUI callers default to the
system temporary directory. Rendering equivalence tests select the uncached
renderer through a test-process argument.

## Run-complete notifications

The interactive CLI can show a system notification when a
run settles — after retries and compaction, not after each turn — so a long task
can finish while the person is elsewhere.

```toml
[notifications]
# "unfocused" (default) | "always" | "never"
turnComplete = "unfocused"
```

`unfocused` notifies only while the window does not have the keyboard focus, and
is the default: a settled run matters when it is not on screen. `always`
notifies after every settled run. `never` turns the feature off. A run the
person stopped with Esc is not announced; a run that ended without a usable
answer is announced as `Run failed: <reason>`.

`unfocused` needs to know the focus. In the terminal that means a terminal that
reports focus (DECSET 1004, which the TUI enables at startup): the state starts
unknown because terminals report only changes, so the terminal shows nothing
until it reports focus at least once — switch away from the window and back. A
terminal that never reports focus can still use `always`. This is the rule
OpenCode applies to its own notifications.

The CLI delivers through `osascript` on macOS, a WinRT toast through
`powershell.exe` on Windows, and `notify-send` on Linux. Delivery is best
effort: a missing tool, a disabled notification permission, or a headless
session produces no notification and never delays the next prompt. The
notification names the session when it has a name, and otherwise the app name
plus the working directory's folder name.

### Repeat guards

Repeat Guard v2 has three independent detectors. Cross-turn tool calls and
single-response detection default to `true`; cross-turn reasoning defaults to
`false`. Disabling one does not disable the other two.

| Guard | TOML | StepCode JSON | Detection |
| --- | --- | --- | --- |
| Cross-turn tool calls | `[tools] repeat_call_guard` | `tools.repeatCallGuard` | The same tool-call batch keeps returning byte-identical output across assistant turns. Tool name and complete arguments identify the batch; call order is ignored, and a generated retention path for oversized output is excluded from the comparison. Different output is new evidence and resets the repetition count. |
| Cross-turn reasoning | `[tools] repeat_reasoning_guard` | `tools.repeatReasoningGuard` | The exact exposed-thinking fingerprint is unchanged across turns without new evidence. The guard compares fingerprints and does not retain or display raw thinking. |
| Single response | `[tools] repeat_single_turn_guard` | `tools.repeatSingleTurnGuard` | One physical assistant response repeats reasoning or text units, produces run-on output, or issues the same tool call repeatedly. Streaming deltas and final non-streaming content use the same bounded detector. |

```toml
[tools]
repeat_call_guard = true
repeat_reasoning_guard = false # default; set true to enable cross-turn reasoning detection
repeat_single_turn_guard = true
```

For example, `repeat_call_guard = false` disables only the cross-turn tool-call
detector. Cross-turn reasoning is already disabled by default (set
`repeat_reasoning_guard = true` to enable it), and single-response detection
remains enabled.
The flat root keys `repeatToolCallGuard`, `repeatReasoningGuard`, and
`repeatSingleTurnGuard` are accepted as aliases for the three TOML settings.
Settings are read on every turn, so a config reload takes effect without a
restart.

In an interactive session, a detector asks before stopping the task. The
cross-turn tool guard names the repeated tools and lets the person stop or
continue; continuing exempts that batch and restarts its count. Cancelling the
clarification is treated as stopping. A stop from any enabled guard refuses the
offending work and ends the current run.

Without an interactive UI there is no clarification prompt:

- The cross-turn tool guard returns the first refusal to the model without
  running the batch. Issuing the same batch again after that refusal stops the
  run.
- The cross-turn reasoning guard stops only on an explicit `no_progress`
  classification; a repeated fingerprint alone is not enough in headless mode.
- The single-response guard stops the run directly when it detects repetition.

Stop is durable session state, not an in-memory counter. It is saved in the
session branch marker and restored with that branch, so reloading the session,
retrying or compacting the model request, and automatic Goal, cron, or
model-error continuation do not clear it. Only a real user message or
`/goal resume` resumes a stopped task. Internal continuation messages do not.

### Tool search

`[tools] tool_search_mode` (setting `toolSearchMode` or CLI `--toolsearch-mode`)
chooses how deferred tool schemas reach the
model. `off` (the default) sends the complete active catalog unchanged. `local`
exposes `LocalToolSearch` and `DeferredToolCall` and expands matched definitions
into `<functions>` text at the search result, leaving the provider tool list and
system prompt stable across turns so the prompt cache stays valid. `auto`
resolves to `native` for an Anthropic Messages model that supports tool
references and to `local` otherwise. `native` requires such a provider and fails
before sending a request when the provider does not declare it. The mode applies
to a new session (or a reloaded session); the first request in a search mode is
preceded by a hidden `step-tool-search-announcement` message describing deferred
tools and MCP server state. Compact promotes tools discovered before the
checkpoint to resident tools in `local` mode.

```toml
[tools]
tool_search_mode = "off" # off | auto | local | native
```

MCP tools are deferred in these modes. Set `always_load = true` on an
`mcp_servers` entry to keep that server's tools resident, or annotate an
individual tool on the server side with `_meta["anthropic/alwaysLoad"]` (and
`_meta["anthropic/searchHint"]` to improve its search ranking).

### Subagents

The `[subagent]` table controls subagent concurrency and background lanes:

```toml
[subagent]
background = true                  # false runs run_in_background calls in the foreground
background_timeout_seconds = 3600  # default per-turn wall-clock limit of a lane
max_concurrency = 8                # children running at once across parallel batches
```

A trusted project's `config.toml` overrides the global values.
`background_timeout_seconds` must be an integer from 60 to 7,200; any other
value is reported as a settings warning and ignored, so the 3,600-second default
applies. A call's own `timeout_seconds` takes precedence.

`max_concurrency` sets how many child processes run at once across parallel
subagent batches. It applies to foreground and print batches too, not only to
background lanes, and is a different limit from the at most eight running lanes
per session described in the [orchestration
lifecycle](orchestration-lifecycle.md#background-subagent-lanes). It defaults to
8 and must be a positive integer; there is no separate upper bound, so a
configured value may raise the limit above the default, and the batch itself is
still capped by `maxParallelTasks` (1,000 by default). Batches take slots from
the same process-wide admission window as workflow nodes, whose capacity is the
smallest ceiling among the runs currently attached: a concurrent workflow with a
lower ceiling also lowers a batch, and a 429 seen by either lowers both. The
value is read on every call, so a config reload takes effect without a restart.
When `STEPCODE_CONFIG_PATH` selects a StepCode JSON config, the same settings
live under `subagent.background` and `subagent.backgroundTimeoutSeconds`;
`max_concurrency` lives under `subagent.maxConcurrency`.
`STEP_DISABLE_SUBAGENT_BACKGROUND=1` disables background lanes regardless of the
file. Print and JSON runs never start lanes. See the [orchestration
lifecycle](orchestration-lifecycle.md#background-subagent-lanes) for lane
behavior.

#### Naming a child model

A `subagent` call may name the model its child runs on through an optional
`model` parameter, written as `provider/modelId` or as a bare model id on the
calling session's provider. The same field exists on `tasks` and `chain` entries,
so a batch can route each task separately.

Any model the session can run is selectable — there is no separate allowlist to
configure. The `models` tool lists the catalog, and the parameter description
tells the model to look an id up there rather than guess one. That catalog is
deliberately not pasted into the tool definition: it is large and changes with
credentials, and a tool definition is the most expensive part of the cached
prompt prefix to change.

An explicit `model` outranks an agent definition's own `model` frontmatter, which
therefore acts as a default. Omit `model`, or pass an empty or whitespace-only
string, to use that same default: the agent definition's model when present,
otherwise the calling session's model. A call that names no route is never
checked. An agent definition's `model` is host configuration that predates this
parameter, so it is passed through to the CLI as written and is never rejected.

An explicit `model` is resolved against the catalog before any child starts, so a
typo fails as an ordinary tool error naming the models that provider offers,
rather than as a spawned process with a provider failure. The RPC runner then
confirms the child's actual route after it starts, rejecting CLI fuzzy matches or
falls back to a different model. A background lane keeps the route it was launched with
when a reply respawns its child.

#### External ACP agents

The `acp_agents` table (also accepted as the flat JSON alias `acpAgents`) registers
external ACP agents that the `subagent` tool can delegate to over the Agent Client
Protocol. Entries in a trusted project's `config.toml`
are merged over the global table; the same agent name in both overrides the
global declaration.

```toml
[acp_agents.opencode]
description = "Delegate to OpenCode over ACP"   # optional; shown in the agent catalog
command = "/path/to/opencode"
args = ["acp"]
permission = "reject"                          # "reject" (default) | "allow"

[acp_agents.dsh]
command = "/path/to/dsh"
args = ["--profile", "acp"]
permission = "allow"
env = { DEEPSEEK_API_KEY = "..." }             # optional; layered over the cleaned parent env
```

Each delegated task spawns a fresh child process, performs `initialize` →
`session/new` → `session/prompt`, and tears the child down through a bounded
stdin-EOF → SIGTERM → SIGKILL ladder. The child keeps its own model, tools, and
session; the `model` parameter of a `subagent` call does not apply to ACP
agents. `permission = "reject"` answers every child
`session/request_permission` with `cancelled`; `"allow"` selects the first
`allow_once` or `allow_always` option when the child offers one. A host-supplied
`requestApproval` handler takes precedence when it can show the question. The
child environment starts from `childEnvironment()` with StepCode's subagent
markers and routing variables removed, then applies the explicit `env` table.
An invalid entry is skipped with a settings warning; `step config check`
reports it. See [ACP support](acp.md) for the full client and server contract.

### Model request queue

When Step's model pool is busy, the server can keep a model request sent to
Step's API in a first-come line instead of rejecting it. Every model request sent
to `api.stepfun.com` or `api.stepfun.ai` takes part, whichever provider sends it.
There is no client setting: whether a request waits is decided by the server. See
[Step integration](../packages/coding-agent/docs/step-integration.md#model-request-queue)
for the protocol.

### Plan file storage

Native Markdown plans default to
`<cwd>/.stepcode/plans/session-<session-id>.md`. Headless clients can keep
these runtime files outside the project Git worktree by setting
`STEP_CODING_AGENT_PLAN_DIR` before starting Step, for example:

```sh
export STEP_CODING_AGENT_PLAN_DIR="$HOME/.cache/step/plans"
```

The selected directory directly contains `session-<session-id>.md`. Absolute
paths and `~/` paths are accepted; relative paths resolve from the session's
project working directory. Surrounding whitespace is trimmed, and unset or
blank values preserve the project-local default in every mode. The override
is explicit and also applies to interactive launches when set. It does not
create a directory or file until the proposal is written through the normal
file tools, with their existing permissions. An unwritable location produces
the normal file-tool error; it does not fall back to writing in the project.

The session saves its selected plan path. Resume, branch navigation, and
re-entering plan mode keep that saved path even if the environment changes;
a fresh session selects the current setting. Existing plans are not moved,
deleted, or rewritten by this option. Keep external storage available for as
long as the session needs its plan; retention and cleanup belong to the host.

This setting affects only generated plan paths. Agent/session storage options
do not select it, and project `.stepcode/config.toml`, skills, task checklists,
and user-created or tracked files keep their existing behavior. Git ignore
files and [completion checks](completion-check.md) are unchanged. Choose a
directory outside the worktree when the goal is to avoid untracked plan files.

## First-run theme prompt

The first interactive launch asks which theme reads best in the terminal, after
the startup login and the MCP import offer. Like that offer, it runs before the
main UI is built and owns the screen while it does, so the logo and the input
box are not painted and then replaced a frame later. Moving through the list
applies the highlighted theme immediately, and a small sample below the list
shows the syntax and diff colors. The chosen setting is written before the UI is
built, so the session opens in the theme just chosen.

Escape answers too: it takes the product default (`step-blue`, a single bright-blue
palette) and writes that. The picker lists it first as `step-blue (default)`.
The violet palettes remain available as `step-violet` and `step-violet-light`.
So the `theme` key
in the global `config.toml` is the whole record — there is no separate "we asked
you" flag, because every way out of the screen leaves a theme behind. A config
that already has a `theme`, written here or through `/settings` or by hand, skips
the prompt; deleting that line asks again. `/theme` changes the theme later, and
launches that already carry work (an initial prompt, a resumed session) skip the
prompt entirely.

## Shared MCP connections

All sessions in one Step process share one connection per MCP server: `/new`, `/resume`, `/fork`, and reload reuse the servers already running instead of starting another set. Long-running SDK hosts can also warm global servers at startup through `createStepMcpHostWarmup()`. Project plugin servers connect when the first session in that project needs them.

Set `shared = false` on a server that keeps per-session state (for example a browser or REPL) to give every session its own connection:

```toml
[mcp_servers.node_repl]
command = "node_repl"
shared = false
```

Set `always_load = true` on an `mcp_servers` entry to keep every tool from that
server resident when tool search is enabled (`_meta["anthropic/alwaysLoad"]` on a
single tool does the same for that tool).

Subagents run as separate processes and still start their own MCP connections.

## Web search backend selection

`search_web` picks its backend from `[search] provider` in `config.toml`, or the
`STEPCODE_SEARCH_PROVIDER` environment variable, which takes precedence:

```toml
[search]
provider = "auto"   # auto | step | exa | firecrawl | parallel | tavily | tinyfish | off
```

`auto` walks an ordered chain. The Step search endpoint comes first when the
current login resolves a search credential; otherwise the credential-free
providers are used directly, without attempting the paid endpoint. A paid-tier
failure falls through to the free providers. A provider id pins that backend and
never falls back, and `off` keeps the tool registered but refuses the call.
Any other value is treated as `auto`, so an older configuration or a removed
provider never disables search. Selection is read on every call, so an edit
applies to the next search rather than requiring a new session.

The free providers are called without a credential. They have no configured key
and do not accept a Step credential, so their free allowance is the ceiling.
Their order is shuffled per call, which spreads traffic across the per-provider
allowances rather than always spending the first provider's.

## ACP server mode

`step --mode acp` runs StepCode as an ACP v1 agent over ndjson stdio, for
example from an editor or another harness. `step --mode acp` inherits StepCode's
normal model, permission-preset, trust, and extension configuration; stdout
carries only JSON-RPC frames and diagnostics go to stderr. The server supports
`initialize`, `authenticate`, `session/new`, `session/list`, `session/resume`,
`session/close`, `session/set_config_option` (`model` and `thinking_level`),
`session/prompt`, `session/cancel`, `session/update`, and
`session/request_permission`. Each session gets an independent runtime; an
untrusted working directory does not load project configuration or extensions.
Session-level `mcpServers` declarations, `session/load`, and live token deltas
are not supported. See [ACP support](acp.md) for the method matrix, prompt
admission, update mapping, and stop-reason contract.

## MCP startup in the terminal

Interactive Step sessions start MCP discovery and connections in the background.
The editor and `/mcp` do not wait for every server to finish initializing.
`/mcp` reports `connecting` until a server's tools are registered, then `connected`
with its tool count, or `failed` when initialization fails. Each server publishes
independently, so a slow server does not delay a ready server's tools.

When startup fails with HTTP 401 or an SDK authentication error, the warning
includes `step mcp login <name>`. Run that command to authenticate, then restart
Step to reconnect the server. The warning preserves the original error details.

Each server publishes its whole catalog in one registry refresh, after yielding to
terminal input, so publication cost does not grow with the number of tools. Tools
becoming available after a model request has started are available to subsequent
requests. Print and RPC sessions still wait for the initial tool catalog before
accepting work.
Closing or replacing a session cancels pending MCP connections and prevents their
late tools or warnings from reaching the new session.

A running session also picks up MCP declarations that change while it runs:
`/plugin install` or `/plugin remove`, `step mcp add` or `step mcp remove` in
another terminal, or a command the agent runs itself. Before each prompt, and
after each turn that ran tools, the session leases new servers, re-leases
changed ones, and releases removed or disabled ones, so the next model request
already has the new tools. A failed server is retried only when its declaration
changes or a new session starts. See
[MCP catalogs](../packages/coding-agent/docs/mcp-catalog.md#changes-during-a-session).

The macOS/Linux installer and `step update` run `step mcp prepare` after
installing the new binary. This prepares the built-in StepPage executable before
the installer finishes. StepPage requires Node.js 20 or newer on PATH; Step itself
does not require a separately installed Node.js. Download or prerequisite failures
show a warning and leave Step usable.

For manual stdio MCP commands, when a command resolves to a bundled Node shim or
an Electron host binary and a real Node.js executable is available on PATH, the
MCP child uses real Node instead so macOS does not register a foreground Dock
process. If no real Node is available, Step keeps the original command.

Before connecting `steppage__steppage`, Step verifies `steppage-mcp --version`
and repairs a missing or broken managed executable. Existing preinstallation
markers do not suppress this repair. Healthy executables in `~/.local/bin` can
be used even when the current shell's PATH lacks that directory. Failed setup is
retried on the next session; `step mcp prepare` also retries without requiring
sign-in. The server name combines the plugin ID and its server name with `__`.
Automatic StepPage installation is supported on macOS/Linux, including WSL, where
it runs the official `install.sh`. On Windows, which cannot run that script, Step
downloads the same `latest/steppage-mcp.mjs` bundle (resolved beside the installer
URL, so `STEPCODE_STEPPAGE_INSTALLER_URL` also redirects it) to
`~/.steppage-mcp/bin/` and writes a `~/.local/bin/steppage-mcp.cmd` wrapper; the
health check runs that wrapper through the same launcher as the MCP transport.

Preparation preserves credentials, custom server commands, global overrides,
disabled servers, and intentionally uninstalled plugins. A global declaration
that still uses the default `steppage-mcp` command without arguments shares the
built-in executable repair; its environment and other settings remain unchanged.
Global configuration takes precedence over user plugins, which take precedence
over trusted project plugins. An explicit disable prevents a lower-priority copy
from starting. Standalone interactive
startup also repairs the managed Step PATH block for users upgraded by an older
updater. The installer checks the shell profile even when the current terminal
already has Step on PATH. Set `STEP_NO_MODIFY_PATH=1` to manage PATH yourself.

`STEP_NO_MODIFY_PATH` applies to both installers. `install.ps1` checks it before
touching the registry, so an opted-out Windows run leaves the persistent and
in-session PATH unchanged and only prints the directories to add. Step's own
self-update always sets it: an update writes files into the directory the running
binary already lives in, which is not necessarily the user's install directory, so
registering it would persist a build or test path that outlives the checkout.
`install.ps1` additionally refuses to persist a candidate directory that sits
under the process temp root, inside a repository working tree (a `.git` ancestor),
or under a `test`, `tests`, `__tests__`, `test-workspace` or `tmp` segment; refused
directories are printed instead of written.

`install.ps1` also records what it added under `HKCU\Software\StepCode\Command`
(`Directories`, plus `PathWasAbsent` when the `Path` value did not exist before),
so the entries can be taken back:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1 -Unregister
```

Removal runs before the base-URL guard, so it works offline and against an
unrendered template. It removes only the exact strings StepCode appended, leaves
unrelated entries, `%VAR%` references, empty segments and user-made duplicates
byte-identical, preserves the registry value kind, and deletes the value again when
it was absent before installation. Without an ownership record (an install made
before this existed) the switch removes nothing and exits non-zero: a byte-identical
PATH entry is not proof that StepCode created it, so the operator gets the two
directories to review by hand instead.

The built-in StepPage plugin also carries the `steppage-site` skill, which builds
a static page in the workspace and publishes it with StepPage. Preparation and
every session's MCP startup bring an installed built-in plugin's files up to the
running build (an uninstalled plugin stays uninstalled, and a user's own plugin
under the same name is not touched); see
[Step integration](../packages/coding-agent/docs/step-integration.md#built-in-plugins).
