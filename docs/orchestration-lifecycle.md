# Workflow and cron lifecycle

StepCode uses `workflow` for a bounded orchestration run, `/goal` for an explicit
session objective, and `cron_create` for calendar triggers. The CLI system prompt
identifies the product as **StepCode**. The executable and existing storage
namespace remain `step` and `.stepcode`.

## Ultracode and workflows

Ultracode and Ultraloop name the same workflow opt-in mode. Workflow registration
is enabled by default; `STEP_DISABLE_WORKFLOW=1` or an embedder opt-out hides the
commands and capability guidance. When the workflow
capability is registered, use these commands in the interactive editor:

| Command | Effect |
| --- | --- |
| `/ultracode on` | Enable session mode |
| `/ultracode off` | Remove the standing session opt-in |
| `/ultracode status` | Show the current session mode |
| `/ultracode help` | Show usage and the current session mode |
| `/ultracode` | Same as `help`; leaves the mode unchanged |

`/ultraloop` is an exact alias. Both names complete `on`, `off`, `status`, and
`help`, and share one state in the workflow extension. Bare commands, `help`,
and `status` leave that state unchanged. Enabling session mode projects
`Ultracode on` into the status line; disabling it or crossing a session boundary
clears the projection. The latest on/off choice is stored in the current session
journal, so reopening that session restores it; a new session without saved mode
state starts off. This state is not written to global or project settings. The UI
reads it from the extension.

For one turn, send `ultracode: <task>` or `ultraloop: <task>` in the TUI, or pass
it as a launch prompt, for example:

```sh
step -p "ultracode: Review the API changes and verify the tests"
```

A prompt containing `ultracode`, `ultraloop`, or an explicit workflow request opts
that prompt into workflow orchestration without changing session mode. The
prompt's `+500k` or `+1.5m` directive supplies a default token budget for its
workflow calls. Saved workflow invocations and skills can also authorize
workflow use.

Capability discovery is separate from consent. Welcome tips, slash completion,
and command help expose the controls to users. The workflow tool description
explains both names and the opt-in rules to the model; ordinary opted-out turns
do not append a capability tutorial. `find_tools` only searches tools; it does
not activate session mode or expand tool access.

Session-mode reminders follow the last runtime-authored state in the active
context: entering the mode adds an on reminder, unchanged turns add nothing,
and leaving an announced mode adds an off reminder that revokes standing consent.
A new per-turn opt-in still gets its own scoped reminder. The real user message
comes first, followed by the hidden runtime reminder. Internally these are custom
messages; the provider conversion represents them as `user` messages.

Compaction, live-context editing, or switching branches may remove a previous
notice. The runtime reconciles the currently visible context and supplies a
request-local mode reminder when needed, including an off transition during
streaming. These fallback notices do not accumulate in stored session history.
The dynamic system prompt still refreshes when active tools change. Opt-in is a
model-guidance and journaling contract; off-consent calls are recorded, not
rejected by a hard permission gate. Tool permissions and model thinking settings
remain separate from this mode.

A product run may contain multiple low-level attempts because of retries or
context compaction. The opt-in and prompt budget survive those attempts and
clear at `agent_settled`. The next submitted prompt replaces the prompt-specific
state. Session mode survives settlement until `/ultracode off` (or
`/ultraloop off`) or a new session with no saved mode state.

The runtime checks cancellation before entering the VM and after it returns.
A tool call whose signal was already aborted does not start a child agent.
Budget checks run after acquiring a concurrency slot and before schema retries.
Once an agent call is rejected for exhausted budget, the whole run reports
`budget_exceeded` even if the script catches the rejection and returns a value.
Finishing a successful final call at exactly the limit remains valid.

Budget accounting uses completed calls' input plus output usage. Already-running
calls can overshoot the limit by one concurrency wave; the gate stops new calls
and retries, not tokens already being generated. Workflow journals and progress
files remain the source for replay and inspection.

`phase(title)` takes one string and only labels a milestone; work runs through
`agent()`, `parallel()`, and `pipeline()`. A script that passes `phase()` a second
argument, such as a callback, is rejected before the run starts, with its line
number, and the VM rejects the same misuse when the call cannot be seen
statically. A run that completes without calling any agent returns a warning at
the top of its result instead of silently reporting success.

The foreground workflow tool streams progress snapshots while it runs. The tool
row shows running and queued counts, completed/total agents, failures, cache
hits, cancellations, token spend, and the current phase. Each accepted agent
call enters the projection before waiting for a concurrency slot. Budget or
cancellation failures also settle queued entries, so they do not remain shown
as waiting after the run ends.

Agent rows show a short label and a whitespace-normalized task summary of up to
200 characters. Calls without a label use that summary as their label. The
collapsed view prioritizes all running tasks, then previews queued and settled
tasks; the configured tool expansion action reveals the full list and result.
The workflow renderer owns its body so the generic five-line tool preview does
not hide active tasks. Phase and log updates use the same live update path.

Each `onUpdate` has readable text and a complete `WorkflowProgress` snapshot in
`details`, including for RPC consumers. Snapshots are independent of later
mutations. The final result remains `WorkflowRunResult`; the current tool row
retains its last progress snapshot when displaying that result or an error.
Updates from late child cleanup are ignored once the tool call has settled.
This projection describes assigned tasks and lifecycle states; child tool and
model output remain in the child trajectories.

Workflows run in QuickJS compiled to WebAssembly, a pure-JavaScript dependency
that needs no native build, so registration no longer depends on the runtime and
is disabled only by `enabled: false` or `STEP_DISABLE_WORKFLOW=1`. Unit tests can
inject a VM executor to check the host contract; those tests do not validate
isolation itself.

## Child fan-out and turn settlement

Fan-out is one level deep. Every rpc child spawned for a subagent or a workflow
agent carries `STEP_CLI_SUBAGENT_CHILD=1` and `STEP_DISABLE_WORKFLOW=1`, so it
registers neither the `subagent` tool nor the `workflow` tool and cannot start
another wave.

The same child carries `STEP_DISABLE_CRON=1` and `STEP_DISABLE_GOAL=1`, so it
registers no scheduling tools either. A child runs in the parent's cwd and
inherits its project trust, so a cron extension there would attach to the same
`.step-cli/cron/tasks.json`: a durable job coming due while the child sat idle
was steered into the child's session and consumed under the shared lock, and the
parent never saw it fire. A goal in a child is the same escape in time rather
than space, since it keeps requesting continuations after the parent has settled
the turn and stopped reading.

All four markers are unconditional: a process the harness spawned is by
definition already inside somebody's fan-out, so it neither fans out again nor
holds scheduling authority of its own. `buildSubagentChildEnv` owns this
contract.

A child also starts in the task's cwd, not the parent's, so anything the parent
resolved against its own cwd is made absolute before the spawn: an inherited
relative `TSX_TSCONFIG_PATH` (`buildSubagentChildEnv`) and bare or relative
`--import` / `--require` loader specifiers (`currentStepInvocation`). A child entry defaults to the parent's `argv[1]`, which is right when the parent is
the CLI. An embedded host with a different entry passes `cliPath` to
`createStepCapabilitiesExtension`. An unstructured nonzero exit now
appends a bounded, redacted stderr tail to the failure message.

The workflow path ACL (`WORKFLOW_ACL_ENV`) stays separate from that decision. It
is forwarded only when the caller supplies one, and is explicitly cleared
otherwise so a child never inherits the parent's ACL. Deriving the fan-out gate
from the ACL instead previously left `subagent -> workflow` open, because the
subagent runner passes no ACL: its children read as top-level and each started a
further wave of workflow agents, multiplying concurrent provider streams well past
the account limit and producing cascading rate-limit failures.

`buildSubagentChildEnv` also carries the parent session's billing route when an
embedded host supplies one (`childRoute` on `createStepCapabilitiesExtension`;
the CLI does not). The route follows the provider of the parent's current
model, read each time a child is spawned: `step` gives the Step Plan address and
the default key, `step-api` the platform `/v1` address and the globally selected
key, and a custom model the Plan with a subscription, else the platform address
and key. The route travels in its own variables:
`STEPCODE_SUBAGENT_STEP_API_URL` (the Step API base URL),
`STEPCODE_SUBAGENT_SEARCH_URL` (the `search_web` endpoint) and, only for a
non-default key, `STEPCODE_SUBAGENT_STEP_API_KEY`. For an official parent model,
the route also carries `STEPCODE_SUBAGENT_CONTEXT_PROVIDER`,
`STEPCODE_SUBAGENT_CONTEXT_MODEL` and `STEPCODE_SUBAGENT_CONTEXT_WINDOW`; the child
applies that effective window only to the exact provider/model during provider
normalization. A parent that has no route
sets `STEPCODE_SUBAGENT_NO_STEP_ROUTE=1` instead, so the child registers no Step
provider and its `search_web` uses no Step credential rather than falling back to
the key in `auth.json`. Without `childRoute` none of these are set and the child
reads `auth.json` as before.

When the route carries a key, the child (only then; the CLI never sets these
variables) registers a second Step provider, `step-api`, on the route's address
and key, so a `--model step-api/<id>` handed down by a parent on that provider
resolves. The child ignores any `step-api` declaration in `models.json`, and the
startup catalog refresh covers both providers.

The child reads the variables once, in `readSubagentRoute`, caches the result for
its lifetime (the Step provider registration and the CLI's `search_web` both read
the cache), and deletes them from its own `process.env`. The key variable is
deleted inside every child, even when the URL variables are missing and no route
is returned, so the child's tools (`bash` inherits `process.env`) can never print
the key. Outside a child (`CHILD_MARKER`, `STEPCODE_SUBAGENT_CHILD`, unset) the environment is left
untouched.

A turn settles on `agent_settled`, a failed prompt ack, or child exit.
Settlement is not success: a run that produced no usable answer reports it on
`agent_settled.failure`, and the lane's exit code follows that rather than the
absence of an error in the transcript. The RPC adapter validates that failure
and preserves it on the child result as `failure`, with machine-readable
projections `failureKind` and `reasonCode`; a failed turn has exit code 1 and
`stopReason: "error"`. For a guard stop, `failureKind` is `guard_stop` and
`reasonCode` is `single_turn_loop`, `repeated_reasoning_no_progress`, or
`repeated_tool_calls`. These fields also survive the bounded live and final lane
projections and appear in terminal notifications. A child guard stop is a
failed terminal turn, not a successful empty answer or a retryable provider
error. Because a child that stays alive without emitting any of those would
strand its parent indefinitely, and `executeSubagent` awaits every lane, each
turn also carries an idle watchdog. The budget is measured against child output rather than wall clock:
any stdout or stderr byte resets it, and the child forwards `message_update`
deltas, so a live generation continuously defers it. Tripping the watchdog settles
the turn as failed and ends the child even for a keep-alive lane. The default is
30 minutes, deliberately generous because a long `run_command` is silent while it
runs; `STEP_SUBAGENT_TURN_IDLE_TIMEOUT_MS` overrides it and `0` disables it.

## Child resource cleanup

The RPC adapter finalizes each child exit once, even when both `close` and the
bounded stdio drain report it. Spawn-error and exit paths share one temporary
prompt-directory removal promise. Windows transient deletion failures receive
up to three retries with 100 ms linear backoff; a failure after retries is best
effort and must not reject into the host process. `terminate()` skips synchronous
removal when that promise already owns cleanup. A successful synchronous removal
prevents another removal on exit; a failed one can be retried after the child exits.

When an isolated worktree is explicitly not retained, cleanup failure does not
replace the child's completed result or its original failure. Failed worktree
allocation reports the original Git error even if removing the temporary parent
also fails. A locked directory can remain under the OS temporary root; cleanup
failure is not evidence that the child task failed. These local error boundaries
do not suppress unrelated unhandled rejections or uncaught exceptions globally.

## Subagent delegation authorization

Delegation guidance is split by owner. The `subagent` tool description is static
within a session: it names the built-in roles, keeps their explicit-request gate
(spawn a built-in only when the user, applicable AGENTS.md, or a skill explicitly
asks for subagents, delegation, or parallel agent work), carries the delegation
method and lane facts, and points at the runtime reminder that lists configured
custom subagents. The subagent extension announces that catalog in a hidden
`step-subagent-listing` custom message (a `<system-reminder>` sent as a user-role
request message): enabled user and project agent files (project overrides
user by name; disabled user definitions and their state in `agents-state.json`
are omitted, and each Host keeps its own state file in its own agent directory)
are listed by `name` and `description` after the first prompt, a
new snapshot is appended only when the catalog changed, and the `context` hook
restores it request-locally at the tail after compaction or for runs without a
user prompt. The listing is omitted when the subagent tool is not active and in
child processes. A child runs with `--no-context-files` only when its definition
sets `injectAgentsMd: false`; otherwise it loads AGENTS.md context files as
usual. A task that clearly
matches a configured custom subagent's description authorizes delegating to that
subagent without a separate explicit request; built-in roles keep the
explicit-request gate. Agent names resolve exact first, then built-in aliases,
then a unique case/whitespace/dash/underscore-insensitive match; ambiguous
normalized matches are rejected. The system prompt's `# Coordination primitives`
section only routes between direct tools, `subagent`, `workflow`, `cron_create`,
and `create_goal` once one is authorized. Session-standing ultracode is the
proactive switch: its on reminder also authorizes proactive delegation, and its
off reminder restores the built-in explicit-request gate (custom description
matching still applies). A per-turn `ultracode: <task>` opt-in authorizes a
workflow for that turn only; it does not lift the built-in subagent gate, because
the workflow already fans out its own agents. Like workflow opt-in, this is model
guidance, not a permission gate; `subagent` calls are not rejected for lacking a
request.

## Background subagent lanes

`subagent` blocks by default: the call returns once every child has finished.
With `run_in_background: true` it returns a `lane_id` (`lane_` and eight hex
digits) at once instead, and the lane runs one single, parallel, or chain call.
Every check that can reject the call (agent discovery, mode selection, the batch
limit, unknown agent names, and project-agent confirmation) runs before the lane
exists. A rejected call returns an ordinary tool error and sends no
notification.

A lane sends one terminal `<agent-notification lane="…" tasks="N">` message when
it finishes, fails, or is stopped. It wakes an idle parent. The body opens with a
summary such as `Lane lane_1a2b3c4d finished: 2 completed, 1 failed.`. That
summary is followed by duration, usage, child session ids and JSONL paths, any
dialogs the child raised that were auto-cancelled, failure reasons, and the
output. The text passes through the shared [tool-output retention
boundary](../packages/coding-agent/docs/tool-output-retention.md): oversized
output is saved under the session's `tool-output` directory and replaced by a
preview with its path. `subscribe: "progress"` adds throttled progress messages
that do not wake the parent. A child's needs-input request does wake it.

Live hosts subscribe to `SUBAGENT_LANE_CHANNEL` (`step:subagent-lane`) on the
session's extension event bus. Each `SubagentLaneSnapshot` replaces that lane's
state and carries bounded child session ids, current output, tools and usage.
This channel is independent of TUI widgets and `subscribe`, never enters model
context, and is not written to JSON/RPC records. Hosts keep the latest snapshot
for reconnects and must isolate it by session. Shutdown invalidates late callbacks.

A child assistant's successful final answer (`stopReason: "stop"`) is a separate
fact from full lane settlement. Each answer is retained once as a
`step-subagent-response` custom entry in the parent journal. Oversized text uses
the shared output-retention boundary. A queued follow-up, a failed later response,
or stopping the lane does not replace that completed answer. Terminal notifications
and `agent_send status` include completed answers alongside the current outcome;
an interrupted lane remains interrupted, not falsely successful. Retention errors
are reported in the terminal notification, with the child's own transcript still
available. Progress frames contain no completed-response history.

Outcome and failure diagnostics precede historical answer bodies. Status and
notification views use independent byte budgets for diagnostics, current output,
session metadata and recent answers, report omitted
answers explicitly, and refer to the journal/child transcripts for the complete
history. This does not remove durable answers. A normalized full-answer hash
prevents a retained preview or trailing whitespace from duplicating the current
answer; substring matches never discard an independent answer. Clipped views
retain their complete lane snapshot in the owned tool-output namespace and show
its file path. Answer views keep both the introduction and conclusion. Only
32 recent answers and 128,000 characters of answer/task payload remain cached in
memory; all completed-answer journal facts and child transcripts stay intact.
Each new reply immediately publishes its running state and starts a fresh
retention-error scope. Stopping a lane publishes its settled roster after cleanup, so skipped
steps do not remain queued in a reconnect snapshot. Consumers validate bus input
with `readSubagentLaneSnapshot`, which re-projects the bounded live allowlist.

Embedded hosts that stream live updates forward `SubagentLaneSnapshot` events
and retain only running lanes plus the sixteen most recently updated finished
lanes. Journal entry order determines whether a control or notification is
newer, so rebuilding history cannot let an old reply revive an already settled
lane, and omitted roster entries preserve uncertainty rather than inheriting the
lane's aggregate terminal status.

`agent_send` takes `{lane_id, action, prompt?, interrupt?}`:

- `reply` continues a single-agent lane's transcript. While the turn runs it is a
  steer (`interrupt: true`) or a queued follow-up; after the lane has ended it
  starts another turn of the same agent on the same child session. Parallel and
  chain lanes refuse replies; start a new call instead.
- `stop` aborts the run and ends the lane's children. The terminal notification
  follows once the run has wound down.
- `status` reads the lane's in-memory state: status, elapsed time, usage, child
  sessions, and the last 32,000 characters of its last output. Without `lane_id`
  it lists the session's lanes. It never waits.

A host can stop a lane without a model call by emitting
`{ action: "stop", laneId }` on the session-local `SUBAGENT_LANE_CONTROL_CHANNEL`
(`step:subagent-lane-control`). The subagent extension validates it with
`readLaneControl` and runs the same `stopLane` as `agent_send stop`, so the lane
settles and notifies exactly as above. Unknown ids and other verbs are ignored; the
bus is per session, so a caller can only stop its own session's lanes.

The same channel also accepts `{ action: "stop", sessionId }`, naming one running
task by its child session id. It stops that child alone, whether it belongs to a
blocking call or a background lane; the other tasks of the parallel call or lane
keep running, and a chain skips its remaining steps as for any failed step. The
stopped task reports `aborted` with an error saying the user stopped it, so the
parent does not read it as a crash. A lane whose other tasks finished is
reported as finished (`background_done`, with the stopped task in its counts);
only a lane with nothing else finished reads as stopped. A parallel or chain
lane's child stopped this way is ended at once instead of idling until the lane
expires, since no reply can reach it. A host may pass `onResult`, which the
extension calls synchronously with whether something running was stopped.

A lane started while a session goal is active is stopped when the goal is
paused, blocked, usage-limited, budget-limited, or cleared. That stop's terminal
notification names the reason and does not wake the parent (`triggerTurn:
false`), so a stopped goal is not restarted by its own lane. See
[session goal lifecycle](goal-lifecycle.md#background-subagents).

A session keeps its running lanes and the 16 most recently finished ones. Once an
older finished lane's notification has been sent, the lane is forgotten and its
idle children are stopped; `agent_send` then reports the id as unknown, and the
child transcripts named in the notification stay on disk.

Each background turn has a wall-clock limit, unlike the idle watchdog above, and
output does not reset it. The limit comes from `timeout_seconds` (60–7,200), then
`[subagent] background_timeout_seconds`, then 3,600 seconds. Reaching it fails
the turn with a "timed out" error and ends the child; there is no separate
timed-out status. Lane children stay alive between turns so replies reuse them.
After 10 idle minutes they are stopped, and a later reply respawns the child with
the same session id, which resumes its transcript from disk. A session holds at
most eight running lanes. A ninth call is refused rather than queued; the check
and the reservation happen in one synchronous step, so a concurrent batch of
calls cannot overshoot.

Lanes belong to the session runtime that started them. `session_shutdown`
(quit, signals, `/new`, `/resume`, `/fork`, and reload) aborts every lane of that
runtime, stops its children, and waits up to three seconds. Children still
running after that are killed, and their temporary directories are removed.
The lane list and widget are cleared, and results that arrive later are dropped. Background lanes
draw no widget above the editor: `/subagents` reads their live state on demand.
Lanes are not persisted or resumed. Lane children are also registered for the
host's process-exit sweep. Shutting down one runtime never touches another
runtime's lanes. An embedded host that keeps several sessions open therefore
keeps one runtime per session, and switching which session is viewed
does not stop any lane. Interactive quit prints one `Stopping N background
agents...` line on stderr without asking for confirmation.

Background execution follows the extension mode (`ctx.mode`). It is available in
the TUI, RPC, and SDK stdio hosts, and in SDK embeddings that bind extensions
with a `tui` or `rpc` mode. Print and JSON runs, and the default `print` mode of
an unbound session, end with their prompt, so a background request there runs in
the foreground. Its result starts with `Background execution is not available in
this run mode; ran in the foreground.`. `STEP_DISABLE_SUBAGENT_BACKGROUND=1` or
`[subagent] background = false` does the same everywhere, with a matching
notice.

## Background commands and process ownership

`run_command` with `run_in_background: true` starts a detached process tree for
long-lived work such as a dev server. The tree is registered in the process
registry under the calling session, with `kind: "bash"`.

Kind decides whether a tree counts as unfinished work. `subagent` and
`workflow` are the session's own work, so they count. `bash` is a side effect
the user inspects afterwards: a session with a running dev server is still a
finished session, and its row does not read as busy.

Ownership decides when the tree stops:

| Event | Background command |
| --- | --- |
| Switching which session is viewed | keeps running |
| Forking a session | keeps running; the new session starts with none of them |
| Starting a new session, or resuming another one | keeps running |
| Reloading settings or extensions | keeps running |
| The owning session is deleted | stopped |
| The host exits | stopped |

Stopping goes through three layers, from narrowest to widest:

1. `releaseOwnerGracefully(ownerId)` sends `SIGTERM` to the tree's process
   group, then `SIGKILL` after `PROCESS_TREE_TERM_GRACE_MS` (3s). The owning
   session calls it from its `session_shutdown` handler. A command the user
   interrupted uses the shorter `INTERRUPTED_COMMAND_GRACE_MS` (500ms) instead:
   an Escape or an elapsed deadline must look stopped immediately, and the call
   still waits for the tree to exit.
2. `releaseAllProcessesSync()` runs from a `process.exit` listener registered
   inside the registry module. Every host inherits it, including hosts that do
   not write their own shutdown path.
3. A detached parent-death supervisor holds one IPC lease per armed group.
   When the channel closes — including when the host is `SIGKILL`ed — the
   supervisor signals the group. No in-process handler can cover that case.
   Every command arms it, foreground or background: both are spawned detached,
   so both would otherwise outlive a killed host. The supervisor is one process
   per host, so a foreground command costs a lease, not a process.
   A host that shuts down on purpose calls `shutdownParentDeathGuard()` before
   `process.exit` instead of leaving the channel to close. The supervisor
   force-signals every group it still holds and then exits: it is a copy of the
   same executable the host runs from, so an installer cannot replace that file
   while it is alive. `stopped: false` in the result means it could not be
   reaped, which is the caller's cue to report rather than proceed. If the IPC
   channel is already disconnected, the host does not kill the supervisor:
   its disconnect handler is already reclaiming leases. The host waits briefly
   and reports `stopped: false` if it outlives the host.

The registry also decides what the model and the UI can see. `bash_list` returns
the calling session's own commands with pid, status, and log path; `bash_kill`
stops one or all of them and refuses pids owned by another session. A fork
therefore starts with an empty list even though the parent's commands keep
running.

Log files survive their command: they are the only record of what a dev server
printed before it was stopped, so the registry keeps the `logPath` and does not
delete it.

### When a command is released

`session_shutdown` fires for more reasons than `quit`, and only `quit` ends the
session. `new`, `resume` and `fork` replace the runtime while the old
conversation stays on disk — and, in a multi-session host, on screen — `reload`
keeps the same session object, and `reclaim` is a host dropping a live object
that it reopens under the same id (an idle sweep, a rebuild after a credential
change). Releasing on those would stop a dev server the user is still
watching, so the release is gated on `reason === "quit"`, which covers a host
that is exiting and a session that is deleted. A host killed outright is covered
by the `process.exit` sweep.

### Reading them from a terminal

`/ps` lists this session's background commands with pid, state, elapsed time and
log path, and stops one or all of them. `/subagents` lists the running subagent
lanes with the step each child is on. Both print into the transcript and fold
when long. Both are terminal commands. A graphical host is expected to project
this state itself, where it can stay live instead of being a snapshot; the
concrete reason the commands refuse elsewhere is that the `notify` they depend on
is a no-op in an RPC host, so they would appear to do nothing.

Background lanes draw no widget above the editor. A permanent panel competes
with the conversation for as long as a lane runs, and its rows cannot show which
step a child is on — the question a user actually has. Progress notifications to
the model stay out of the transcript for the same reason; completion and
needs-input still display.

## Cron scheduling and delivery

A fired job is delivered as one execution of an existing task. Its stored
message stays `[cron] <prompt>`; the model sees the `renderCronExecution`
assignment, rebuilt from the message details on every request, and a
`CronExecutionScope` refuses cron write tools until the run fully settles,
without removing their definitions or rewriting the system prompt. The cron
extension owns that scope for jobs it fires; an embedding host that admits
saved tasks itself passes its own scope and owns admission, retries,
cancellation and cleanup. See
[scheduled execution](../packages/coding-agent/docs/scheduled-execution.md)
for the API and lifecycle contract.

`cron_create` accepts numeric five-field local-time cron expressions. Fields
support wildcards, lists, ascending ranges, and integer steps on a wildcard or
range. Seconds and timezone fields are unsupported. Invalid tokens and prompts
longer than 16,000 characters are rejected before a job is added.

At most 50 jobs can be created in the runtime, counting session jobs and loaded
project jobs. Existing records are never dropped to enforce that creation limit.
The scheduler checks every second. It delivers only when the host is idle with
no pending user messages, rechecking that state before each delivery. It also
drains at `agent_settled`, after retry and compaction recovery. Due work waits
while the current turn runs; missed intervals do not create a burst of catch-up
turns.

A runtime task stop is a hard barrier for automatic starters. Cron delivery and
background wake-ups remain deferred, and Goal continuation cannot start. Step's
model-error auto-resume is cancelled on `task_stop`; settlement cannot re-arm it
while the task is stopped. Only a real user message or `/goal resume` clears the
latch. Retry, length recovery, automatic compaction recovery, and
incomplete-turn recovery are blocked by the same session state rather than by
feature-specific checks.

Offsets are derived from the task ID by default:

| Task | Offset from the matching local-time minute |
| --- | --- |
| Recurring | Zero to 30 minutes late, capped at half the interval |
| One-shot at `:00` or `:30` | Zero to 90 seconds early, never before creation |
| Other one-shot minute | No offset |

`nextFireAt` includes the offset. Finding a matching minute walks elapsed time
while comparing local calendar fields, so both occurrences of a repeated hour
at the autumn DST transition remain schedulable. The search window is 366 days.
`/cron`, `/cron list`, and `/cron status` show prompts and local next-fire times.
`/cron delete <id>` and `/cron remove <id>` remove a job.

Recurring jobs expire after seven days, with one final due delivery. A job whose
next occurrence is still in the future at expiry is removed without delivery.
One-shot jobs are removed after successful handoff to the host.

## Durable project jobs

Embedding hosts that execute saved tasks can opt into coding-agent's
`CronExecutionScope` and `renderCronExecution`. The scope isolates schedule
management from an admitted execution without changing CLI defaults. It remains
active through retries and recovery and releases after full settlement or
cancellation. See [scheduled execution](../packages/coding-agent/docs/scheduled-execution.md)
for the host API and model-facing assignment.

Session jobs live in memory. `durable:true` requires project trust and stores
versioned JSONL records in `.stepcode/cron/tasks.json`. Persistence carries a job
across restarts; **the CLI must be running for tasks to fire**.

Each mutation rereads the latest durable records under the file lock. The lock
covers schedule selection, host handoff, and atomic file replacement. Two active
runtimes using the same project store preserve each other's creates and deletes,
and do not normally hand off the same due occurrence twice. List operations
refresh the durable view from disk.

The store is attached only once `.stepcode/cron/tasks.json` exists; `cron_create`
with `durable:true` creates it. A session that schedules no durable work therefore
performs no cron storage I/O, and the file is not created just because the project
is trusted. Firing precision comes from the in-memory view, so the one-second tick
does not reread the shared file: another runtime's edits are picked up at most 30
seconds later, and `/cron list` and every mutation still read it immediately. A
tick takes the storage lock only when a delivery or a removal can actually happen;
while the host is busy, due jobs are marked deferred in memory.

The runtime loads the whole file before any startup delivery. A missed durable
one-shot stays on disk until its batched notice, including the task ID and full
prompt, is accepted. Missed recurring jobs advance to the next occurrence.
Malformed or unsupported records are ignored for execution and preserved during
writes. A persisted recurrence with no next occurrence in the supported search
window is retained with a warning; it does not block other jobs from recovering
or firing. Read failures other than a missing file propagate instead of
masquerading as an empty schedule. A failed mutation rolls back the in-memory
change.

A synchronous delivery rejection leaves a job due for retry and produces a
warning. Successful delivery means handoff to the extension host, not completion
of the resulting agent work. The extension API has no asynchronous acceptance
acknowledgment; later model or session errors follow the host's error handling.
If the process crashes or a disk write fails after handoff, the stored occurrence
can be delivered again on recovery. Atomic exactly-once execution would require
an acknowledged outbox/consumer protocol across that boundary.

## Follow-ups

| Area | Current StepCode behavior | Follow-up |
| --- | --- | --- |
| Workflow entry | `/ultracode` and `/ultraloop` share session controls; `ultracode: <task>` and `ultraloop: <task>` opt in for one turn | — |
| Workflow execution | Foreground tool with live agent counts/tasks, journals, cancellation, replay | Background workflow task view with pause/resume controls |
| Goal completion | Working agent calls `update_goal`; user pause/resume and persisted budgets | Independent completion evaluator with visible verdict/reason and a no-progress stop policy |
| Interval scheduling | `cron_create`, `cron_list`, `cron_delete`, `/cron` | `/loop` convenience command, including a design for completion-relative intervals |
| Scheduling persistence | Optional shared project store | Keep the project-store persistence contract explicit |

See [session goal lifecycle](goal-lifecycle.md) for goal controls, budget recovery,
and cancellation semantics. The prior
[design exploration](plan-loop-cron-workflow-hoh.md) records the original design;
this document describes the implemented runtime contract.
