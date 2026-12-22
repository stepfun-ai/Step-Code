# Session goal lifecycle

Step keeps one explicit goal per session. `create_goal` starts it, `get_goal`
inspects it, and `update_goal` records verified completion or a genuine blocker.
The host schedules an active goal's next turn after the current run settles.

## User controls

- `/goal pause` preserves the goal and stops automatic continuation. It interrupts
  an in-flight goal continuation, while leaving a user-initiated turn running.
- `/goal resume` reactivates a resumable goal. It first calls
  `ctx.resumeTask()` to clear a runtime guard stop, then changes the goal to
  active; a rejected resume call leaves the goal unchanged and reports a warning.
- `/goal clear` removes the goal and interrupts the current run if the session is
  busy, including a turn that created the goal before its first continuation.
  Clearing an idle goal starts no work. With no goal set, the command leaves an
  unrelated running conversation alone.

Clear persists the cleared snapshot and revokes continuation before requesting
cancellation through the session's abort path. The subsequent aborted
message and settlement cannot restore the goal or schedule another goal turn.
A goal continuation already handed to the host queue is recognized and aborted
if it starts after clear.

If persistence fails, clear reports a warning and does not claim the goal was
removed or interrupt the run. If the host cannot interrupt a successfully
cleared goal's run, the cleared state remains authoritative and the command
reports the cancellation failure. These semantics apply to both TUI and RPC.

## Runtime task stops

A `task_stop` event pauses an active goal immediately and cancels its queued
continuation. A settled `agent_settled.failure` with `kind: "guard_stop"` is also
authoritative and applies the same pause. Guard stops therefore leave the goal
`paused`, not `blocked` or `usage_limited`, and settlement cannot schedule another
goal turn.

The stopped session state is independent of the goal snapshot. A real user
message clears the task stop but does not reactivate the paused goal; use
`/goal resume` to do both. Until then, Goal continuation, cron delivery,
background wake-ups, and model-error auto-resume remain blocked.

## Background subagents

A background subagent lane started while a goal is active works for that goal.
The lane records the active goal each time it starts a turn (its first run, a
reply, or a queued follow-up). When the goal leaves `active` for `paused`,
`blocked`, `usage_limited`, or `budget_limited`, or is cleared, every running
lane that started under a goal is stopped. A runtime task stop pauses the active
goal, so it also stops those lanes through this path. This covers `/goal pause`,
a budget exhausted at settlement, and a run error, not only the parent's own turn. A
session has one goal at a time, so lanes started under a goal that
`/goal <objective>` replaced stop with its successor too.

The lane's terminal notification still arrives once, but it names the reason
(`Lane lane_… was stopped because the goal was paused: …`) and lands as context
without starting a turn. Otherwise the notice would wake the parent and restart
the work the stop just ended. The parent model reads it on the next turn, for
example after `/goal resume`.

A lane started while no goal was active, or while the goal was paused, is not
the goal's and keeps running. A goal that becomes `complete` leaves its lanes
running: completion is the agent's own call, and their results wake the parent
as usual. Lane usage is not counted against the goal's token budget.

Only running lanes are stopped. A lane that finished just before the goal
stopped may still have its terminal notification pending; that notice wakes
the parent as usual.

## Cancellation across attempts

An agent run includes model requests, retry backoff, and automatic context
compaction. Session cancellation aborts all three and records cancellation for
the lifetime of that run. A runtime task stop is different: it does not abort
the active task stream or tools, but it cancels independent maintenance requests
and blocks every new task attempt. The host checks the stop
before and after post-run recovery, so a stop received at `agent_end` or
`compaction_end` cannot start a retry, length recovery, compaction retry, or
incomplete-turn recovery. Cancellation received while compaction resolves
credentials is checked before it starts a summary request. A cancelled compaction extension
also cannot fall back to the default summary request.

`ExtensionContext.abort()` always cancels the session run before invoking the
optional host UI cleanup hook. The TUI uses that hook to restore queued input;
RPC uses the same session cancellation without UI cleanup.

Here “busy” means an active agent run, including its retry and automatic
compaction. A standalone manual `/compact` or tree-summary operation does not
make the session's `isIdle()` false; clearing an idle goal does not cancel those
separate operations.

## Budget recovery and status

`/goal budget <positive integer|none>` changes the current goal's token limit.
The command preserves its objective, identity, iterations, and token/time usage.
`none` removes the limit. Only the user controls this limit; `update_goal` still
accepts only `complete` or `blocked`.

A budget-limited goal becomes paused when the revised limit leaves room for more
work. Run `/goal resume` to continue. A limit at or below the tokens already spent
keeps it budget-limited. Lowering the limit while a goal continuation is running
accounts finalized messages first and interrupts that continuation if the new
limit is exhausted. Editing the objective alone does not increase the budget.
A completed goal stays complete when its budget changes.

The new snapshot must persist before the budget takes effect. A persistence
failure leaves the prior limit authoritative. `/goal status` shows spent tokens
even when the goal has no limit, for example `Tokens: 123 (unbounded)`.

The persisted `timeUsedSeconds` advances only at accounting boundaries, such as
a run settling, so during a round it lags the real
active time. Hosts that display a live clock read `elapsedActiveSeconds()` from
the runtime instead: `createStepGoalExtension({ onRuntime })` hands them the
runtime the extension owns, without transferring persistence or continuation.

The exact arguments `stop`, `off`, `reset`, `none`, and `cancel` are aliases for
`clear`. Longer text such as `/goal stop flaky tests from
failing` is still an objective. If a pause persists but the host cannot interrupt
the continuation, the paused footer remains visible and the command reports the
interruption failure instead of claiming the run stopped.

A run that ends in an error stops an active goal. When the error names a provider
or account limit (usage, quota, credit, balance, billing, rate limit, capacity,
overload, unavailable service, HTTP 429 or 402), the goal becomes
`usage_limited`; any other error makes it `blocked`. Both resume with
`/goal resume`. A settled `guard_stop` failure instead pauses the goal.
`budget_limited` is reserved for the goal's own token limit.

## Completion decisions and follow-ups

StepCode uses explicit `update_goal` tool results from the working agent for
completion and blocker decisions. It has no separate completion evaluator.
An evaluator that judges the conversation after each turn and records a verdict
and reason is a separate follow-up: it needs a provider/model selection policy,
evidence inputs, token accounting, and a failure policy. Runtime repeat guards
already provide the no-progress task stop.

StepCode also preserves counters on resume. Replacing an unfinished goal is
the user's decision: an interactive `/goal <objective>` asks before superseding
it, and a headless session refuses and points at `/goal resume` or
`/goal clear`. Goal budgets count uncached
input plus output and gate subsequent continuations; an in-flight model request
can exceed the remaining limit.

See [workflow and cron lifecycle](orchestration-lifecycle.md) for the neighboring
coordination primitives and remaining follow-ups.
