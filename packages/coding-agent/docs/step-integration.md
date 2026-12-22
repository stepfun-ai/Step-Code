# Step Integration

The Step entrypoint is intentionally a thin adapter around the shared
coding-agent runtime. It sets product defaults and calls `main()` with the Step
extension; it does not create a second event loop or a second TUI.

## Ownership

- `InteractiveMode`, selectors, overlays, rendering, and input decoding stay in
  the shared runtime. Step selects a presentation-only `StepEditor` subclass
  that delegates `handleInput()` to the native `CustomEditor`, plus Step
  welcome/footer components; these wrappers only format rendered lines and
  never own input or session state.
- `AgentSessionRuntime` remains the session and agent-loop authority.
- `extensions/step-provider` supplies the Step model catalog and browser OAuth
  flow through the shared provider API.
- `stepcode.ts` is a forwarding facade for hosts that need a Step-named
  boundary; it delegates prompt, queue, model, event, and disposal operations
  directly to the runtime. Event subscriptions follow the active session when
  the runtime handles `/new`, `/resume`, or `/fork`.
- `step/stdio.ts` contains the length-prefixed frame codec and the small
  transport-neutral event bridge.
- `step/feedback/` owns Step's user-initiated feedback contract: input
  validation and redaction, collector endpoint selection, optional diagnostics
  and session-bundle construction, ordered delivery, and pending retries. The
  runtime supplies the active `SessionManager` and extension UI; feedback does
  not own session state or participate in the agent loop.
- `step/stdio-host.ts` is the optional `step --sdk-stdio` adapter. It owns only
  framing, request validation, reverse UI requests, and wire projections. Query
  declared SDK tools and lifecycle hooks are installed as temporary wrappers
  around the runtime's public `Agent` callbacks; their actual execution,
  validation, transcript updates, and abort semantics still run in the shared
  agent loop. The host rebinds after session replacement and serializes writes
  so stdout stays a valid byte stream. Unsupported query options are reported in the init
  message instead of being silently ignored.

  The stdio handshake advertises `streaming-input`, `sdk-tools`,
  `permission-callback`, `hooks`, and `sessions`. Partial text events are
  emitted only when `includePartialMessages` is enabled; final assistant and
  tool-result events always come from the runtime session event stream.

## Product defaults

The `step` entrypoint uses `STEP_CODING_AGENT_DIR` and
`STEP_CODING_AGENT_SESSION_DIR` when present. Without a session override, the
native layout is `~/.stepcode/agent/sessions/<encoded-cwd>`. Project-local
resources use `.stepcode/`. When no explicit theme has been saved, the
built-in `step-blue` palette is used for either terminal appearance, without
separate blue variants. `step-violet-light/step-violet` remains available for
automatic violet light/dark switching. Non-interactive
`step --export` uses the same precedence as startup: explicit `--use-theme`,
saved settings, then the Step product default.
Every Step request names the product it came from in `x-step-client`:
`stepcode-cli` (this build's default, `STEP_CLIENT`), or whatever an embedding host sets.
It also sends that product's release version in `x-step-client-version`: the
version embedded by the release build, or `STEPCODE_VERSION_OVERRIDE` when set.
Source runs report the fallback development version. The server reads the two
headers together, so each client's minimum version is configured separately.

Every model request appends the same pair to the provider `User-Agent`:

```text
stepcode (darwin 25.1.0; arm64) stepcode-cli/1.4.2
```

The first token stays the runtime identity; `stepcode-cli/1.4.2` is the client
product and release, so provider logs can attribute traffic to a specific
client release without reading Step's own headers. The model collection sets the
identity once at construction, so every request path — session turns,
compaction, and other `completeSimple()` callers — reports it.

Set `STEP_PROVIDER`, `STEP_MODEL`, `STEP_API_KEY`, or the provider endpoint
variables to override the defaults. The Step launcher also disables upstream
release and install checks so the product does not contact those services.

The Step `Working...` row measures elapsed time from `agent_start` across model
and tool turns. While a response streams, it estimates output tokens from the
normalized thinking, text, and tool-call deltas at four characters per token;
positive final `usage.output` replaces that response's estimate. Anthropic and
OpenAI-compatible providers share this normalized event path. The `thinking`
label follows thinking events and clears when text or tool output begins. The
native presentation does not run this tracker or display these metrics.

The built-in Step provider uses the `anthropic-messages` adapter, which appends
`/v1/messages` to the configured base URL, so the canonical Step base is
`https://api.stepfun.com/step_plan`. For compatibility, `STEP_BASE_URL` also
accepts the older `.../v1` and `.../v1/messages` spellings; the provider
normalizes them before registering the model so the version segment is never
sent twice. Startup also repairs the same stale spellings in an existing
`~/.stepcode/models.json`, including model-level overrides. If an older
legacy Step projection recorded a built-in Step id as an OpenAI-compatible
model, startup restores its `anthropic-messages` API and Step endpoint as well.
Upgrading from an earlier Step build therefore does not require signing
in again.

The login page offers one profile per plan and region. Each profile owns its
model endpoint, its developer-center login page and the environment variables
that override them:

| Profile | Credential | Model base URL | Login page | Overrides |
| --- | --- | --- | --- | --- |
| `step_plan` | browser | `https://api.stepfun.com/step_plan` | `https://platform.stepfun.com` | `STEPCODE_STEP_PLAN_API_URL`, `STEPCODE_DEVCENTER_AUTH_CN_URL` |
| `step_plan_oversea` | browser | `https://api.stepfun.ai/step_plan` | `https://platform.stepfun.ai` | `STEPCODE_STEP_PLAN_API_OVERSEA_URL`, `STEPCODE_DEVCENTER_AUTH_OVERSEA_URL` |
| `platform_cn` | API key | `https://api.stepfun.com/v1` | `https://platform.stepfun.com/interface-key` | `STEPCODE_PLATFORM_API_URL`, `STEPCODE_PLATFORM_AUTH_URL` |
| `platform_oversea` | API key | `https://api.stepfun.ai/v1` | `https://platform.stepfun.ai/interface-key` | `STEPCODE_PLATFORM_API_OVERSEA_URL`, `STEPCODE_DEVCENTER_AUTH_OVERSEA_URL` |

Profile resolution reads the configured URL directly, without selecting an
environment. Profile titles and API key links use the resolved developer-center
base URL.

The chosen profile is stored in `auth.json` next to the credential, and it is
the single source of the region afterwards: login writes the profile base URL to
`STEP_LOGIN_PROFILE_API_URL` and its developer center to
`STEP_LOGIN_PROFILE_AUTH_URL` for the provider, `search_web` picks its endpoint
from it, and `step login status` validates the credential against that profile's
`/v1/models` and reports `Step Plan` or `Step Plan Oversea`. Telemetry, feedback,
binary updates and the steppage plugin still use mainland endpoints regardless of
profile.

The Step tool profile also registers `search_web`, which resolves an ordered
candidate chain on every call instead of binding one endpoint when the session
starts.

The paid tier is the remote `stepsearch.web_search` Streamable HTTP MCP tool.
Its credential is resolved from an explicit `step --api-key`, then
`STEPCODE_SEARCH_API_KEY`, then the Step login entry in `auth.json`; it is sent
only as a Bearer header. Each login profile has its own endpoint, because the
endpoint decides which account the search is billed to: `step_plan` uses
`https://api.stepfun.com/step_plan/v1/mcp/web_search/mcp` and
`step_plan_oversea` uses `https://api.stepfun.ai/step_plan/v1/mcp/web_search/mcp`,
both billed to the Step Plan quota; `platform_cn` uses
`https://api.stepfun.com/v1/mcp/web_search/mcp` and `platform_oversea` uses
`https://api.stepfun.ai/v1/mcp/web_search/mcp`, both billed to the
pay-as-you-go API account. A credential with no profile falls back to the
mainland platform endpoint: a profile is absent only when the credential came
from `--api-key`, `STEPCODE_SEARCH_API_KEY`, or a hand-written `auth.json`, and
a Step Plan credential is never one of those, since it only comes from `/login`,
which always records a profile. `STEPCODE_SEARCH_WEB_MCP_URL` overrides this
profile-based selection; an override that supplies only an origin keeps the path
of the profile's own endpoint, so redirecting the host cannot move a plan user's
searches onto the billed platform path.

When the credential resolves, the paid endpoint is the first candidate. When it
does not, the paid endpoint is not attempted at all: the free candidates are
used directly, so a call that could only fail is never made. A paid-tier failure
(quota exhausted, rejected credential, unreachable endpoint) advances to the
free candidates instead of failing the tool, and the answer records which
backend served it.

The free candidates are Exa, Firecrawl, Tavily, Parallel, and TinyFish, all
called without a credential: these endpoints do not accept a Step credential and
none of them is configured with one. They answer a single stateless
`tools/call`, skipping the handshake and catalog listing the paid endpoint
performs; a provider that refuses the stateless form is retried once through the
MCP client. Their order is shuffled per call with a deterministic fallback, so
traffic is spread across per-provider free allowances instead of always spending
the first one's. A failed candidate is skipped for a cooldown instead of being
retried on the next call, the whole walk shares one 25-second budget, and a
caller cancellation stops it immediately.

Selection comes from `STEPCODE_SEARCH_PROVIDER`, then `[search] provider` in
`config.toml`, then `auto`. `auto` walks the chain; a provider id pins that one
backend and never falls back; `off` keeps the tool registered but refuses the
call. Any other value is treated as `auto`, so an older configuration or a
removed provider never disables search; selection is read on every call. This
adapter does not add a separate search credential store or
`integrations.search` settings surface. The `STEP_API_KEY` environment variable
is deliberately excluded from that chain: StepCode injects it together with
`STEP_BASE_URL` to reach its own model gateway, and because the search endpoint
never follows that base URL, reusing the value would authenticate a gateway key
against `api.stepfun.com` and fail.

Session storage is also selected through the Step wrapper. The wrapper keeps
the native `SessionManager` class, JSONL format, and tree operations unchanged,
but binds its `create`, `open`, `continueRecent`, `forkFrom`, `list`, and `listAll`
operations to the active Step agent root. Runtime replacement flows (`/new`,
`/resume`, `/fork`, and `/import`) use that same bound factory, so a later
operation cannot fall back to the default `~/.stepcode/agent/sessions`
directory.
Managed `fd` and `rg` binaries follow the same explicit `agentDir` boundary and
are installed under `<step-agent-dir>/bin`.

These presentation/runtime switches are passed to the composition root as
explicit options: `defaultTheme` selects the single blue Step palette and
`disableBackgroundServices` suppresses optional catalog, update, and install
telemetry work. It is deliberately distinct from interactive `offline` mode,
so disabling those background services does not prevent the first-run OAuth
flow. `tuiStyle: "step"` selects the Step presentation variant for the native
interactive mode. The shared `main.ts`, InteractiveMode, and theme controller
do not inspect Step-specific environment variables; callers that pass no such
options keep the default behavior.

Step also injects a settings decorator through `settingsManagerFactory`. The
decorator delegates the complete `SettingsManager` API, including global and
project merging, trust, reload, and flush. Product-only permission policy is
kept in the unified `config.toml` files at `~/.stepcode/config.toml` and
`<cwd>/.stepcode/config.toml`, with the same global-then-project precedence and
file locking. This keeps fields such as `permissionPreset` and `autoResume` out
of the native `settings.json` schema while leaving default startup unchanged.

Top-level `step feedback` and interactive `/feedback` use a Step-owned gate,
configured by `feedbackEnabled` in the Step config and the legacy feedback
opt-out environment variables. This gate is independent of Step telemetry:
disabling analytics does not disable user feedback. Submitting feedback produces
no telemetry event.

### Built-in plugins

The built-in plugins are declared in [`plugins/`](../../../plugins) and embedded
in the binary as `BUILTIN_MARKETPLACE_FILES` (`src/step/plugins.ts`); a test
keeps the two copies byte-identical. The first start pre-installs StepPage
(`PREINSTALLED_BUILTIN_PLUGINS`) into `~/.stepcode/plugins/steppage` and records
it in `.stepcode-preinstalled`, so an uninstall is never undone. StepPage
declares its MCP server and the `steppage-site` skill: build static files in the
workspace and publish them with `page_deploy` (new site, update by site ID from
the local folder the request names or else the live content, or preview only),
so a prompt asking to put a page online matches the skill in the model's skill
list, and `/skill:steppage-site` runs it explicitly.

Each time Step prepares MCP servers — every session's MCP startup, host warm-up,
and `step mcp prepare` after an install or update — `ensureBuiltinPluginsInstalled`
(concurrent callers share one pass) also brings each installed built-in plugin to
this build's files. The plugin
directory carries `.stepcode-builtin.json` with a fingerprint of the files
written and their list; a matching fingerprint writes nothing. Files are
replaced through a temporary sibling, and a file the previous build listed but
this one no longer ships is removed. A directory without that marker is
refreshed only when it is exactly what an older build pre-installed (only
`step.plugin.json`, with the same id, MCP servers and provisioning), so a
user's own plugin under the same name is left alone. A missing directory is
never recreated, and a failed refresh leaves the files as they were and reports
a warning.

### Usage telemetry

Step reports two events through the Step telemetry runtime
(`src/step/telemetry-runtime.ts`), and nothing else. The observability provider
in `src/step/usage-telemetry.ts` drops every other `track()` call; embedding
hosts reuse that provider.

| Event | When | Main fields |
| --- | --- | --- |
| `device_daily_active` | A model HTTP response (error statuses included, with or without `x-trace-id`) to a request made through the session's stream function, at most once per process, UTC+8 day, and user type. Selecting a model without sending a request does not count, nor does a request that never gets a response, a `/btw` side question (it calls the model registry directly), or an extension provider that never invokes `onResponse` / `onErrorResponse` | `user_type` (`internal` / `external` / `third_party`), `provider_kind`, `provider`, `model`, `local_day`, `client`, `opened_at` |
| `session_trace_recorded` | Every model HTTP response carrying an `x-trace-id` header, including error responses and attempts the provider retries | `session_id`, `trace_id`, `user_type`, `provider_kind`, `provider`, `model`, `status_code`, `attempt` (response count within one provider call; session-level auto-retries each start at 1), `local_day`, `client` |

`provider_kind` is `internal` for a configured internal gateway, the Step login
profile id (`step_plan`, `step_plan_oversea`, `platform_cn`, `platform_oversea`)
for a Step endpoint matching a login profile, or the configured provider id
otherwise (including a Step host on a path no profile uses); endpoint
addresses are never sent. A device that uses several kinds of endpoint in one
day reports one `device_daily_active` record per user type, so a daily-active
count de-duplicates by device id. Each record carries the `provider` and
`model` of the first counted response of that day and type; later responses of
the same type do not update it.
Envelopes carry the device id, the `auth.json` Step `uid` when present (not when
the process runs on `--api-key` or `STEP_API_KEY`, which is a different
credential), and the session id for trace records. `opened_at` is the process start time, so a launch
whose first request comes later still reports the time the app was opened; the field is
omitted when the process started on an earlier UTC+8 day, and the collector then
uses the record time. Prompts, responses, tool arguments, and API keys
are never reported.

Reporting is off unless a collector is configured (there is no built-in
default), and then nothing is sent or spooled. The configuration is one YAML document, identical for test and release
builds:

```yaml
enabled: true
endpoint: https://collector.example.com/api/v1/events
internalProviderHosts:
  - gateway.example.com
```

The file is `config/usage-telemetry.yaml`. The public tree ships it with every
key commented out, so a build from it reports nothing. Build steps read it (or
the file named by `STEPCODE_USAGE_TELEMETRY_CONFIG` to override it for one
build) and embed the result: `scripts/build-binaries.sh` for CLI binaries and
`scripts/build-coding-agent-bundle.mjs` for the coding-agent bundle. A malformed
known field fails the build instead of shipping a release that sends nothing;
unknown keys are passed through so a newer file needs no loader change.

Precedence, highest first:

| Source | Applies to |
| --- | --- |
| `STEPCODE_TELEMETRY_ENDPOINT`, `STEPCODE_INTERNAL_PROVIDER_HOSTS` | Explicit operator override, any build |
| `STEPCODE_USAGE_TELEMETRY` (JSON) or `STEPCODE_USAGE_TELEMETRY_CONFIG` (YAML or JSON file) | Running an installed build without rebuilding |
| `config.toml` `[telemetry] endpoint` | Release builds only; wins over the embedded config |
| The embedded config from the YAML above | Every channel, so local, test, and release report to the same collector |
| `STEPCODE_BUILD_INTERNAL_PROVIDER_HOSTS` | Legacy single-value build variable, still honored |

A source run has no embedded build config, so it must load the YAML explicitly:

```bash
STEPCODE_USAGE_TELEMETRY="$(node scripts/load-usage-telemetry-config.mjs)" pnpm step ...
```

Opting out: `enabled: false` in the config, `STEPCODE_DISABLE_TELEMETRY`, or
`config.toml` `[telemetry] enabled = false`.

The Step entrypoint mirrors stderr to
`<storage-root>/logs/dev-YYYY-MM-DD.log` without changing the original stderr
stream. The mirror removes credential-shaped secrets before writing, uses
`0700` directories and `0600` files, and retains seven local calendar days.
It is still a developer log rather than an anonymized record: it may contain
user text, file paths, and other process output. Feedback reads only a bounded
diagnostic or error-context excerpt from it, and uploads that excerpt only
after the attachment consent flow has shown what will be sent.

Feedback delivery uses two requests with the same client-generated
`feedbackId`. The JSON feedback body is sent first; an optional gzip session
bundle is then sent to the bundle endpoint after attachment consent. The two
results remain independent: a bundle failure does not turn an accepted body
into a failed report. Failed body/bundle files remain pending locally, and
`step feedback --retry` can converge retryable failures. For permanent 4xx
rejections, such as an oversized bundle, the CLI states that identical bytes
cannot succeed and the report or archive must be changed before resubmission.

Embedded Step hosts can use `createStepAgentSession()` or
`createStepAgentSessionServices()` from the Step surface. These are thin
wrappers around the corresponding factories: they resolve the Step global
agent directory and decorate an existing manager when one is supplied.
They do not alter the session file format or agent loop. Callers that supply a
custom or in-memory manager should pass explicit `stepSettingsPaths` when
they need to control where the Step sidecar is stored.

`/init` submits a repository-instructions prompt through the
normal user-message path. The model inspects the project and uses the native
write and approval flow; the prompt explicitly preserves an existing
`AGENTS.md` instead of replacing it.

## Model request queue

When Step's model pool is busy, the server keeps a model request sent to Step's
API in a first-come line instead of rejecting it, and the client waits its
turn (`src/step/model-queue.ts`, installed through the generic
[`modelFetch`](sdk.md#model-request-fetch) hook).

**Switch.** There is no client switch. The client always speaks the protocol
on Step's API hosts, and whether a request waits is the server's decision alone,
for every host alike (the CLI, embedded SDK hosts, and subagent
children). The server tells StepCode clients apart by `x-step-client` and
`x-step-client-version`.

**Mount points.** The CLI composition root passes the queue factory to every
mode (interactive, `-p`, `--mode json`, `--mode rpc`, and the subagent children
that run those modes). `createStepAgentSession()` and
`createStepAgentSessionServices()` install it by default for embedded hosts.

**Which requests.** Every model request sent to one of Step's API hosts
(conversation turns, compaction and branch summaries, subagent children, and
`/btw` side questions),
whatever the provider (the official `step` provider or a user's own provider
pointed at Step), login profile or route: the request host makes it a StepCode
request. The host also picks the queue:

| Request host | Status | Cancel |
| --- | --- | --- |
| `api.stepfun.com` | `GET https://api.stepfun.com/stepcode/v1/queue` | `POST https://api.stepfun.com/stepcode/v1/queue/cancel` |
| `api.stepfun.ai` | `GET https://api.stepfun.ai/stepcode/v1/queue` | `POST https://api.stepfun.ai/stepcode/v1/queue/cancel` |

Both control requests name the place by the `X-StepCode-Queue-ID` header (no
query parameter, no body) and carry the model request's own headers minus those
describing its body, so its credentials authorize them.

The queue is served from the resolved business environment's Step API hosts:
production uses the two in the table above, and a build pointed at another
environment waits in line on that environment's hosts. The hosts are never taken
from a provider's configured base URL, so a request to any other host (for
example an endpoint override through `STEP_BASE_URL`) is sent as it is, with no
header and no queue.

**Protocol.** Every such request carries a fresh
`X-StepCode-Queue-ID`; whether it waits is the server's decision:

- HTTP 429 with `X-StepCode-Queue-State: waiting` means the request holds a
  place in line (`X-StepCode-Queue-Position`). The client polls its region's
  status endpoint every `Retry-After-Ms` (status `retry_after_ms`; 5s when the
  server names none, at most 30s) and on `ready` reports the new phase and sends
  the original bytes again under the same id; a queued answer to the resend
  keeps polling. One call waits
  in line at most 20 minutes in all, across resends; past that it ends with the
  410 below, reason `max_wait_exceeded`.
  The stream idle watchdog is held only while polling.
- `closed` (a status answer, or a 429 with `X-StepCode-Queue-State: closed` and
  the code in `X-StepCode-Queue-Reason` on the first send or a resend), or a
  status answer of 404, ends the request with a
  synthesized HTTP 410 `queue_closed` error carrying `x-should-retry: false`, so
  no retry re-enters the line under a new id. Its message is readable English
  followed by the reason code. The server names only reasons a user can act on,
  a fixed list shared with it (`StepQueueClosedReason`): `queue_full`,
  `user_limit`, `max_wait_exceeded`; a place closed for any other reason, or with
  a code this client does not know, gets the generic text and no code.
  `error.reason` keeps a named code. A 401 or 403 status answer is returned to the
  caller as it is. A 429 or 5xx status answer, or a network error, is retried
  with backoff from 1s to 8s; after 30s without a good answer the original
  bytes go out again under the same id, as on `ready` (the server runs a request
  without its queue when it cannot keep one, and seats again a request whose
  place expired); a queued answer starts a fresh 30s budget. Any other status
  answer ends the request with the same 410.
- Once the server queued the call (it answered `429` with
  `X-StepCode-Queue-State: waiting`), every way this side stops waiting releases
  the place with the region's cancel endpoint (queue id header, no body; 200 on
  success): a stop, the 20-minute bound, a status endpoint that answers an
  unexpected status, or a resend that fails on the way (the failure then goes to
  the retry policy, which retries under a new id). A place the server closed is
  not cancelled again. A stop before any such
  answer sends nothing more; the server's lease ends a place the client never
  saw, so a host without the queue never gets a cancel. The stopped call awaits
  the cancel for at most 1s, and a queued call is a registered request teardown
  until it settles, so disposing the session (every exit path: `-p`/json
  signals, rpc shutdown, the TUI, or SDK session disposal) waits for it before
  the process exits. A request to a control endpoint is never wrapped or
  queued, and keeps the queue id it names.
- Any other response, including an ordinary 429, goes back to the existing retry
  policy with its status, error codes and headers unchanged. A 429 carrying
  `X-StepCode-Limit-Scope` gains a leading sentence on whose limit it hit:
  `user_quota` (the user's own usage limit) or `upstream_capacity` (Step's
  capacity).

**Presentation.** Each change of place in line, and each change of phase
(waiting → ready), is a `model_queue` session event (`{ queueId, queue:
{ state: "waiting" | "ready", position? } | null, closedReason? }`), a live
frame like `message_update`. A `ready` place has no position left: the server
admitted the request and it is about to be sent again. The TUI covers the status
row with "Queued: position N" while any request waits, "Starting..." while one
waits for its resend, and restores the covered row (working, retry or
compaction) when the last one leaves; `-p` writes each change to stderr;
`--mode json` / `--mode rpc` write the event with `--include-live-events`, which
subagent parents always pass. The status shows the place in line only, never a
wait estimate.

## Shell command execution

Foreground `run_command` calls use a 120-second timeout when `timeout_ms` is
omitted. A timed-out command and its child processes are stopped through the
native shell backend, and the agent receives an error tool result so it can
inspect the failure and continue. The timeout measures command execution after
permission handling; it does not approve or dismiss an approval request.

Set `timeout_ms` explicitly to choose a foreground timeout between 1,000 and
600,000 milliseconds. An explicit value takes precedence over an embedded
host's existing `commandTimeoutMs` context override, which takes precedence
over the 120-second default. For a server, watcher, or longer job, use
`run_in_background: true`, which returns a pid and a log path, and stop the
process with the returned command when it is no longer needed. Background
execution keeps its session-bound lifecycle and ignores the foreground timeout
fields.

When a background command exits, the session receives one
`background-command-completion` message carrying that command's label, exit
status (or terminating signal), working directory, log path, and the trailing
lines of its log, and it says the notice is the command's result. The message
opens a turn while the session is idle, up to three consecutive
completion-driven turns; past that it arrives as context, and a message the user
wrote restores the allowance. This is why the tool returns "you are notified
when it exits" instead of asking for a log poll: `bash_list` reports running
commands, not progress, and re-reading the log to wait for completion duplicates
a fact the session now delivers.
The separate native `bash` tool retains its optional timeout contract.

On Linux, timeout and abort cleanup snapshots the command's current descendants
before killing its process group. Descendants in separate process groups are
also signaled, after checking their process start times to avoid targeting a
reused PID. This snapshot cannot contain descendants already reparented outside
the command tree or new forks racing the snapshot. It does not adopt grandchildren
for reaping; the native backend waits for its direct child and drains captured
output. Normal post-exit output draining remains unchanged.

A foreground process terminated by a signal returns a failed tool result with
its captured output and signal name. Caller cancellation takes precedence over a
timeout, and both take precedence over the signal used for cleanup. These failed
tool results remain available to later model turns; caller cancellation itself
still stops the active turn.

The Step character cap applies to successful and failed command output. When it
is smaller than the native 50KiB/2,000-line limit, the existing output accumulator
saves the complete raw stream before Step removes any diagnostics. Returned
fragments preserve the command status and a readable full-output log path. Those
recovery fields can exceed a very small cap rather than truncate the path. If
this additional spool fails, Step retains the full in-memory result instead of
discarding its only diagnostic copy. A command printing a log-looking notice
cannot substitute for the accumulator's actual saved-log metadata.

Background commands keep their separate detached lifecycle and streaming log;
foreground capture limits do not apply to them. Permission decisions and explicit
denial termination still occur before command execution.

## Interactive tool rendering

Step's projected tool titles and collapsed summaries are single physical
terminal rows. Row-control whitespace in command, path, and query previews is
normalized before width clipping: CR/LF becomes a space and tabs use the same
space expansion as the native text renderer. This prevents multiline scripts
from advancing the terminal cursor outside the differential renderer's row
accounting during spinner updates. The executed arguments, persisted messages,
and native expanded call/result bodies remain unchanged.

## Interactive tool approval

When its policy requires confirmation, Step asks for tool approval in an
overlay. The heading contains the tool name and the last eight characters of
its call ID; the body includes the full ID, the policy reason, and a bounded
input summary. Long body lines can be clipped
to the terminal width. The short ID helps distinguish consecutive prompts;
compare full call IDs when diagnosing whether calls are actually identical.
Navigation, confirm, and cancel keys come from the existing keybindings. Step
wraps their hints on narrow terminals instead of clipping the cancel hint.

A parallel tool batch prepares its approvals one at a time before executing
approved tools. For example, approving `run_command [12345678]` can immediately
show `run_command [87654321]` while the first command has not executed yet.
Two prompts with the same tool name do not establish repeated execution.
Check the distinct call IDs and their eventual tool results, not just the
number of dialogs or the duration of a tool-start event.

During a confirmation, an existing working row shows static
`Waiting for approval…`, without a running verb, token count, elapsed time, or
tip. Step tool-row animation pauses too, and its elapsed suffix excludes this
approval wait. After the dialog closes, running presentation resumes with the
saved working settings, including changes made during the wait. A hidden
working row stays hidden. Turn-wide elapsed time and runtime/telemetry durations
remain wall-clock measurements; their semantics are not changed by this UI
pause. Native result text such as `Took ...` may therefore include the approval
wait. Ordinary select/input dialogs do not enable the approval-wait state.

Approval policy and batch scheduling are unchanged. Each Yes applies to that
call; No, cancel, abort, or an explicitly configured timeout do not approve it.
There is no new default timeout and no automatic approval. Replacing a simple
select/confirm/input dialog, resetting extension UI, or stopping the TUI
cancels its pending promise. Old callbacks cannot dismiss a replacement dialog;
a mount failure cleans up and rejects the pending request. While replacement
cleanup or reset/stop is running, a simple dialog requested synchronously by an
editor refocus/disposal callback is cancelled before mounting. This prevents
an orphaned promise, overlay, or timeout. Ordinary dismissal still allows the
refocused editor to open the next dialog.

### One call, several files (`apply_patch`)

`apply_patch` changes several files, or several separate places in one file, with
one call. Its input is the Codex / DeepSeek Harness patch envelope:
`*** Begin Patch`, then `*** Add File:`, `*** Update File:` (optionally followed
by `*** Move to:`), `*** Delete File:` sections, then `*** End Patch`. A hunk is
` ` unchanged, `-` removed and `+` added lines, optionally anchored by an `@@`
line naming the enclosing function or class; `*** End of File` pins a hunk to
the last lines of the file. Step's provider speaks chat completions, so the
patch travels as one JSON string parameter rather than a grammar-constrained
freeform tool as in Codex.

The whole patch is checked before the first write: every hunk must match, every
added file must not exist, every updated or deleted file must exist, and no two
sections may name one file. A patch that fails any check writes nothing. Files
are read inside `withFileMutationQueues`, which holds the mutation slot of every
named path for the whole change, so what was checked is what is written.

Matching rules and what they preserve:

- A hunk's unchanged and removed lines match exactly first, then ignoring
  trailing whitespace, then ignoring indentation. Unchanged lines are written
  back with the file's own bytes, so a lenient match never rewrites a line the
  patch calls unchanged.
- A hunk that matches more than one place is refused rather than resolved to the
  first: it is a change the model could not aim.
- Hunks are placed in order against the text as it was; a hunk that only matches
  before the previous one is refused.
- Untouched lines keep their own line terminator, so a file with mixed endings
  stays that way. Added lines take the file's detected ending, and a file that
  ended with a newline still does.

Once writing starts it is not rolled back. A failure in the middle returns an
error that names the files already written and the one it could not write, so
the model can inspect and repair rather than assume. The result records one
entry per operation in `details.operations` (`kind`, `path`, `destination`,
`status`, and `change` in the same format `write_file` records), so a host can
present and revert a patch file by file.

A move is two file changes, and its records say so: the source's `change` ends
at the empty file (it is gone from that path) and the destination's
`destinationChange` starts from it (`created: true`). Undoing the call therefore
restores the old text at the source and deletes the destination. A move whose
patch leaves the text unchanged is still written (status `written`, not
`unchanged`): the file changed location, and `unchanged` would report a move
that did not happen.

### Change records (`write_file`, `edit_file`)

`edit_file` returns the same `details.patch` as `edit`. `write_file` returns the
same change record as `write` (`writeChangeDetails`, see the
[SDK guide](sdk.md)): a unified `patch` from the replaced text to the written
text, `created` for a new file, `previous` with the overwritten file's line
ending and BOM, or `untracked` (`too_large`, `binary`) instead of a patch,
alongside its own `changed`, `bytesWritten` and `charsWritten`. A no-op write
(`changed: false`) records no patch. Hosts use these records for change
summaries, undo and per-turn file versions; sessions recorded before this
`write_file` record carry no patch, and such writes stay untracked.

### Stale-read protection (`read_file`, `write_file`, `edit_file`)

Each tool profile keeps, per session (`sessionManager.getSessionId()`), the
SHA-256 of every local file the session last read with `read_file` (the whole
file, even for a line range) or wrote with `write_file` / `edit_file`, keyed by
real path. `write_file` refuses to replace a file whose current bytes differ
from that record ("changed since this session last read it ... Re-read it with
read_file before writing."), so a full-content write built from an old read
cannot discard another session's or an editor's change. A file the session
never read or wrote is written as before; a deleted file may be recreated.
`edit_file` never refuses on the ledger alone (its matcher fails on its own
when the text moved), but advances the record only from the version the session
knew, so a later stale `write_file` is still refused; when an edit lands over an
unseen disk change, its success message reminds the model to re-read before
context-dependent edits, and when an edit misses, the error reports whether the
file was never read or changed on disk since the last read alongside bounded
closest-line diagnostics. Content written by a `run_command` of the same session
also counts as a change. Remote `read` operations and images are not recorded.

### Controlled `edit_file` matching and miss diagnostics

`edit_file` (`src/step/edit-match.ts`) normalizes common cross-harness argument
aliases (`file_path`, `old_string`/`old_str`/`oldText`,
`new_string`/`new_str`/`newText`, `replaceAll`) before validation without
dropping unknown keys, strips a leading UTF-8 BOM before matching (preserving it
on write), matches on an LF view while mapping offsets back to raw bytes so CRLF
and mixed line endings in untouched regions stay intact (explicit `\r`-only
edits still match raw bytes directly), and falls back strictly in order only
when earlier tiers find zero matches: exact match, typographic quote/dash/space
normalization (adapting straight replacement quotes to curly quotes when the
matched region uses curly quotes exclusively), `\uXXXX` vs literal Unicode
escape swapping, and line-level trailing-whitespace trimming (indentation stays
strict). Its TUI preview uses the same matcher (`computeStepEditPreview`,
including `replace_all`) and clears pre-execution previews on pre-write errors
so only the settled error renders. Zero-match errors preserve the leading `No
matches for search string in <path>.` line and add bounded recovery clues:
ledger state (unread/stale), accidental `read_file` line-number prefixes,
replacement text already present, indentation/tab-vs-space differences, or up to
12 closest numbered lines. Missing local paths (`ENOENT`) suggest a same-stem
sibling file or missing working-directory segment when one exists.

The check and the write run inside `withFileMutationQueue`, which serializes
mutations of one real path within the process only. A write from another
StepCode process (a second Host, a CLI) is caught by the same hash check when it
landed before this check; one landing between this check and this write is not
detected. The record is held in memory, so a session reopened in a new process
has none until it reads or writes the file again.

All local writes of `write`, `edit`, `write_file`, `edit_file`, and
turn revert go through `writeFileAtomic`: a temporary file in the same
directory, flushed and renamed over the target (the real file behind a
symlink, with its permission bits). A failure such as ENOSPC leaves the
original intact. Hard-linked files, non-regular files, directories that refuse
new files (EACCES/EPERM) and a Windows rename refused with EPERM/EBUSY are
written in place instead.

### Fused commands (`then_run`)

`edit_file` and `write_file` accept an optional `then_run` shell command. After
the change lands — for `write_file` including a write that leaves the file
identical, and for `edit_file` only a real change, because an edit whose search
and replacement are the same text is refused — the command uses the same execution path
as `run_command` without `cwd`: the initial working directory, the host's
configured timeout or the default 120 seconds, and the same output cap and
full-output retention. Use a separate `run_command` when a check needs custom
`cwd`, `timeout_ms`, `max_output_chars`, or background execution. Empty or
whitespace-only `then_run` values are ignored.

The command output and exit status are appended to the mutation receipt and
recorded in `details.thenRun`. When inline output is shortened, its full-log
reference remains visible and is available in `details.thenRun.fullOutputPath`;
read that log instead of rerunning the command to recover its output. A failing
or timed-out check does not mark the combined call as an error or roll back the
file change. Caller cancellation still propagates with the mutation receipt.

The Step extension gates `then_run` as an embedded `run_command` call before
performing either action: the permission decision is the stricter of the
mutation and the command (including `run_command` overrides and
dangerous-command analysis), the confirmation reason names the command,
workflow path ACLs check it, and the call is blocked when `run_command` is not
active in the session. A denied combined call does not apply the edit. SDK
`acceptEdits` does not auto-approve an edit carrying `then_run`. SDK
`PreToolUse` hooks and third-party `tool_call` handlers see it as
`input.then_run`; embedders that skip the Step extension must gate it
themselves. Plan mode blocks a `then_run` entirely, including on the plan file
itself: writing the proposal is allowed, running a shell command with it is not.

## Plans and tasks

Plans and tasks serve different purposes. A **plan** is the Markdown proposal:
approach, constraints, trade-offs, affected files, and validation. **Tasks** are
todo items in the session execution checklist: what needs doing and what is
pending, in progress, or completed. The task tools track work; they do not
execute, delegate, or schedule it. Approving a plan does not generate tasks
from Markdown.

Markdown proposals normally live at
`<cwd>/.stepcode/plans/session-<session-id>.md`. Hosts can set
`STEP_CODING_AGENT_PLAN_DIR` to keep newly selected plan files outside the
project, including in headless runs. Saved session paths take precedence on
restore; this option does not migrate existing plans or project settings.
See [plan file storage](../../../docs/step-configuration.md#plan-file-storage)
for path rules and retention responsibilities.

- Only the user enters plan mode: `/plan` and `--plan` share the same setup,
  and the model has no entry tool. Entry takes
  effect immediately; it does not request approval. An explicit `--plan`
  applies at process startup, including a continued session whose mode was off;
  later reloads and session/branch navigation do not reapply it. Plan mode does
  not remove tools from the request — that would
  invalidate the provider's cached prompt prefix — so enforcement lives in the
  `tool_call` policy: `write_file`, `edit_file`, `write`, and `edit` may only
  target the plan file, and every other target is rejected with an actionable
  denial. Other file-writing tools, including MCP servers, are not covered by
  that check. This is **not a shell sandbox**: command tools retain the existing
  permission policy, and the model is instructed to keep commands read-only
  while planning.
- The default system prompt carries no planning method. When the mode changes,
  one hidden `step-plan-mode` message is recorded in the session: a
  `<collaboration_mode>` block with the plan method and the plan path on entry,
  and a short Default block after a plan cycle ends. It is written when the mode
  changes — immediately between turns, when the running turn ends otherwise — so a
  reopened session replays the block where the first process showed it instead of
  repeating it at the new tail. A request keeps a recorded block exactly where the
  session put it; the `context` hook only adds one the request cannot carry yet (a
  block that arrived after the request was built, or one compaction summarized
  away), without writing history. An unchanged mode is never repeated, so the
  system prompt, tool block, and earlier history stay byte-identical. See
  [plan approval](../../../docs/plan-approval.md#mode-announcements).
- `exit_plan_mode` submits the written proposal for review, requiring a readable,
  nonempty regular plan file. In the TUI, the user can approve execution or
  provide refinement notes; dismissal keeps planning active and ends the turn.
  A host that declares `planReviewSurface` — an interactive app that draws the
  proposal itself — keeps plan mode on, ends the turn, and records the reviewed
  snapshot as `pendingProposalHash` in the `step-plan` entry; approval, a change
  request, or leaving clears it. Runs without that surface hand the proposal to
  their caller instead: plan mode exits, the turn ends immediately, and the
  caller must gate approval externally before allowing execution. `/plan` states
  the mode outright (`on`, `off`) and answers a submitted proposal (`approve`,
  `approve <hash>`).
- `task_create`, `task_update`, `task_get`, and `task_list` are the only task
  tools and work with or without plan mode. Each execution checklist is a
  separate task plan, distinct from the Markdown proposal. Tasks retain their
  descriptions, active labels, owners, metadata, and dependencies. Invalid dependency IDs,
  self-links, and dependency cycles reject the update before changing state.
  Status changes remain explicit; dependencies do not schedule or complete work.
- `task_list` reports each task's description (bounded to 400 characters,
  marked with an ellipsis when cut) alongside status, owner, and the unfinished
  blockers that still exist, so one call is enough to choose or resume work;
  `task_get` is for metadata, both dependency directions, and a description the
  list truncated, not for re-reading a task the list already described. `/todos`
  shows every task with its status, owner, and open blockers and belongs to the
  task extension, not the planning extension.
- For a different user request, the first `task_create` supplies `newPlan`, a
  nonempty plan title. This archives the current checklist, including unfinished
  tasks, and starts an independent active plan. Subsequent creates omit
  `newPlan` and append to that plan. The result includes its `planId`.
  The runtime does not infer topic changes from user text or turn boundaries;
  the task instructions tell the model when to start a new plan.
- `task_list({includeHistory:true})` returns plan IDs, titles, active flags and
  completed/total counts without switching plans. Only
  `task_update({resumePlanId:"plan-1"})` explicitly restores a historical plan,
  archiving the current one. Resume is a standalone operation, not combined
  with task edits. The model should use it only when the user asks to continue
  that older work; if the intended plan is ambiguous, it should ask.
  Updates, reads, and dependencies using archived task IDs are rejected with
  resume guidance rather than silently reactivating or mixing plans.
- Tasks no longer create a persistent widget. Successful `task_create` and
  `task_get` calls are hidden in the normal transcript; errors remain visible,
  and expanding tools reveals their details. `task_update` and `task_list`
  render an inline **Updated Plan (completed/total)** with every task in ID order: completed
  entries use a checkmark, pending entries an empty checkbox, and in-progress
  entries an accent-colored bold marker without a redundant status suffix. Long subjects wrap.
  Update result details carry an immutable full-list `plan` projection; the
  model-visible JSON response remains unchanged. Historical renderers consume
  only their own result, never the current task map. This visual title does not
  enter plan mode or add an `update_plan` tool. Headless execution needs no UI.
  The heading count and rows come from the same successful result snapshot;
  pending calls and partial results do not publish a completed plan update.
  Only the active plan contributes rows or counts. Deleted tasks leave the
  denominator; reopening a completed task reduces the numerator. Legacy
  single-task results have no full-list count.

Task updates synchronously mutate the session task map, append its snapshot,
and copy the full display list before returning. The TUI routes the final result
by `toolCallId`; a late result cannot overwrite a different call's plan. Earlier
rows intentionally retain their earlier counts. Creation is silent, so newly
created tasks appear in the next `task_update` or `task_list` snapshot; `/todos`
reads current state immediately. Successful bash or subagent execution does not
automatically complete a task: the model must explicitly call `task_update`
after finishing and validating the work. Dependency links report prerequisites,
not an execution scheduler.

Task creation and updates use the agent loop's existing sequential execution
mode so a batch cannot interleave plan switches with writes to another plan.
Normal user messages, turn completion, clarification, and compaction do not
reset or switch the plan. Completing or deleting every task leaves the current
plan selected; it never revives older unfinished work automatically.

For example, a three-task plan containing one completed task shows `1/3`.
Starting a new five-task plan shows `0/5`, not `1/8`. Explicitly resuming the
first plan restores `1/3` and its original dependencies and metadata; earlier
transcript rows retain their own snapshots throughout these switches.

Both extensions restore state from the active session branch on startup and
branch navigation. Task snapshots include the active plan identity and archived
plans, remain immutable, survive compaction, and use a session-wide ID high-water
mark so deleted or sibling-branch IDs are not reused. Plan IDs derive from their
first task ID. Restoring a session restores its selected plan, not every plan
into the active checklist. Existing snapshots without plan identities restore
as one plan; already-mixed historical tasks are not split by guessing intent.
The Markdown plan remains a file at its saved path; restoring mode does not version or
rewind its contents. On resume or after compaction, the model should call
`task_list` before continuing multi-step work instead of recreating tasks. The
whole task list is not injected into every turn.

The existing six tool names and `/todos` remain; the task schemas add explicit
new-plan, history-query, and resume fields. Legacy support remains limited to
migration of legacy plan-mode todos into tasks on the active branch and restoring
existing task snapshots as a single plan. Older
saved tool lists — written by builds that narrowed the active list on entry —
retain currently active plan/task tools on restore and exit; ordinary custom
tools still follow the saved branch selection. Builds that append only the plan
tools a profile lacks (`version: 2` entries) store no replaced list, so a branch
written by them never replays an older snapshot. There is no
additional `TodoWrite` / `update_plan` alias or second checklist store.

Plan mode and the task checklist remain separate tools. Step does not restrict
which task tools are available by model.

## Compatibility matrix

The following is the current audit against the previous StepCode. “Native”
means the behavior is supplied by the shared runtime and is intentionally not duplicated in
the Step layer; “adapter” means a small wrapper in `src/step/` or the Step
extension. Entries marked “separate product” require a gateway or external
service and are not silently faked by this fork.

| Previous Step surface | Current ownership | State |
| --- | --- | --- |
| Model/provider selection, compaction, resume, fork, new session | Native commands and `SessionManager` | aligned |
| StepCode OAuth login/logout and legacy credential normalization | `features/step-provider`, `step/auth.ts`, `step/models-endpoint-repair.ts` | aligned; endpoint repair is tested |
| Global/project settings and session paths | Native managers wrapped by `step/settings-manager.ts` and `step/session.ts` | aligned; writes use `.stepcode` |
| Step permissions, `/permissions`, `/init` | Step extension/facades over native selectors and hooks | aligned; `/effort` replaces the native `/thinking`, while `/permission` and `/mode` remain absent |
| Built-in `search_web` | Step tool profile backed by an ordered candidate chain: `stepsearch.web_search` over Streamable HTTP MCP, then credential-free providers | aligned; uses search-specific environment overrides, the Step login credential, and a shared failure budget |
| Top-level `step feedback` and TUI `/feedback` | `step/feedback/`, `stepcode.ts`, and the Step extension over the current session/UI | aligned; the body and optional session bundle use separate Step collector requests |
| `/status`, self-memory/skills governance, `/refresh`, `/rewind`, `/copy` full-transcript semantics | Previous gateway/TUI product layer | not yet ported; no misleading alias is registered |
| `/multi-agent`, `/connect`, `/trace`, gateway/cron | Previous gateway and external channel services | separate product; requires an explicit Step service implementation |
| Legacy top-level `models`, `serve`, `goal`, and related gateway commands | Previous command dispatcher | separate product; the package commands remain unchanged |

This distinction is deliberate: a missing external service is reported as a
gap instead of being represented by a command that appears to work but changes
session or approval semantics.

## Distribution

The npm package exposes a single `step` bin from the bundled entrypoint. The
standalone archives contain the matching `step` executable (`step.exe` on
Windows); it uses the shared Bun runtime setup before loading the Step product
adapter.

## Non-goals

This layer does not reimplement editor key handling, UTF-8 buffering, render
throttling, selectors, or agent scheduling. Step's permission extension only
defines the product tiers and dangerous-command policy; it invokes the
native `tool_call` confirmation and `ui.select` flows. Auto-resume likewise
toggles the native retry setting and adds only a bounded continuation after a
settled retryable failure. Changes to the underlying interaction or scheduling
behavior belong in the shared packages and should be consumed here through
their public APIs.
