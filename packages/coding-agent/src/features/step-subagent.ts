/**
 * Step's native subagent extension.
 *
 * This is intentionally a thin adapter around the public Pi ExtensionAPI. A
 * child is another Step/Pi process in JSON mode, while the parent keeps the
 * normal AgentSession loop and native TUI renderer. No second session
 * authority is created here.
 */

import { randomUUID } from "node:crypto";
import path from "node:path";
import type { AgentToolResult, AgentToolUpdateCallback, ThinkingLevel } from "@step-harness/agent-core";
import { Text } from "@step-harness/pi-tui";
import { contentBlocks, type Message, type ProviderErrorKind, StringEnum, type Usage } from "@step-harness/providers";
import { type Static, Type } from "typebox";
import { CONFIG_DIR_NAME } from "../config.ts";
import { CHILD_SESSION_ORIGIN } from "../core/child-session.ts";
import type { ExtensionAPI, ExtensionContext, ExtensionFactory, InlineExtension } from "../core/extensions/types.ts";
import type { ModelQueueState } from "../core/model-fetch.ts";
import type { AgentRunFailure } from "../core/run-failure.ts";
import type { NewSessionOptions } from "../core/session-manager.ts";
import type { StepAcpAgentsConfig } from "../step/acp-agents.ts";
import { resolveStepAgentDir, resolveStepConfigDir } from "../step/environment.ts";
import {
	isValidSubagentBackgroundTimeout,
	isValidSubagentMaxConcurrency,
	SUBAGENT_BACKGROUND_TIMEOUT_DEFAULT_SECONDS,
	SUBAGENT_BACKGROUND_TIMEOUT_MAX_SECONDS,
	SUBAGENT_BACKGROUND_TIMEOUT_MIN_SECONDS,
	SUBAGENT_MAX_CONCURRENCY_DEFAULT,
} from "../step/settings-manager.ts";
import type { StepChildRoute } from "../step/subagent-route.ts";
import type { StepTelemetryReporter } from "../step/telemetry.ts";
import {
	type GoalLifecycleChange,
	getStepGoal,
	STEP_GOAL_LIFECYCLE_CHANNEL,
	type StepGoalStatus,
} from "./step-schedule.ts";
import type { StepAgentConfig, StepAgentScope } from "./step-subagent-agents.ts";
import { runAcpSubagent } from "./subagent/acp-runner.ts";
import {
	buildStepAgentListingMessage,
	collectStepAgentListing,
	latestStepAgentListing,
	type StepAgentListingDetails,
	sameStepAgentListing,
} from "./subagent/agent-listing.ts";
import {
	executeSubagent,
	prepareSubagentRun,
	runPreparedSubagent,
	type SubagentExecutionOptions,
} from "./subagent/execute.ts";
import {
	allocateStepWorktree,
	CHILD_MARKER,
	cloneUsage,
	emptyUsage,
	isRecordValue,
	SUBAGENT_SESSION_ID_PREFIX,
} from "./subagent/helpers.ts";
import {
	type BackgroundAgentLane,
	controlResult,
	createLaneLifecycle,
	getLiveSubagentSession,
	MAX_RETAINED_FINISHED_LANES,
} from "./subagent/lane-lifecycle.ts";
import type { SubagentModelRoute } from "./subagent/model-route.ts";
import {
	renderAgentNotification,
	renderSubagentResult,
	SubagentListWidget,
	subagentListSignature,
} from "./subagent/rendering.ts";
import { createSubagentRpcSession } from "./subagent/rpc-adapter.ts";
import { buildSubagentToolDescription } from "./subagent/tool-description.ts";

// Lane-notification primitives moved to ./subagent/lane-events.ts; re-exported
// here to keep this module's public surface stable.
export type { BackgroundLaneEvent, BackgroundLaneSubscribeLevel } from "./subagent/lane-events.ts";
export {
	escapeXmlAttr,
	readLaneControl,
	SUBAGENT_LANE_CONTROL_CHANNEL,
	type SubagentLaneControl,
} from "./subagent/lane-events.ts";

// Re-export alone does not bring the names into this module's scope, and the bus
// subscription below reads them directly.
import { readLaneControl, SUBAGENT_LANE_CONTROL_CHANNEL } from "./subagent/lane-events.ts";

// Lane lifecycle (createLane/startLane/stopLane/replyToLane) moved to
// ./subagent/lane-lifecycle.ts; the lane shape is re-exported for the same reason.
export type { BackgroundAgentLane } from "./subagent/lane-lifecycle.ts";
// Rpc child plumbing (stdout pre-router + rpc session wrapper) moved to
// ./subagent/rpc-adapter.ts; re-exported for the same reason.
export type { StepSubagentRpcSession, SubagentRpcLineHandlers } from "./subagent/rpc-adapter.ts";
export { routeSubagentRpcLine } from "./subagent/rpc-adapter.ts";

// The blocking orchestrator (executeSubagent + its task/aggregation helpers)
// moved to ./subagent/execute.ts and is imported above; it was never public.

// TUI render helpers (statusIcon/renderRecordSummary/renderExpandedRecord/
// renderSubagentResult/renderAgentNotification) moved to ./subagent/rendering.ts and
// are imported above; none were public.

// Pure utilities (usage math, sanitizeLabel/normalizeChildTools, the git
// worktree allocator, currentStepInvocation, isRecordValue) moved to
// ./subagent/helpers.ts; the public ones are re-exported for the same reason.
export {
	cloneUsage,
	currentStepInvocation,
	emptyUsage,
	isChildAgentSessionId,
	isRecordValue,
	normalizeChildTools,
	SUBAGENT_SESSION_ID_PREFIX,
	sanitizeLabel,
	WORKFLOW_SESSION_ID_PREFIX,
} from "./subagent/helpers.ts";

const MAX_PARALLEL_TASKS = 1000;
export const MAX_JSON_LINE_BYTES = 2 * 1024 * 1024;
const MAX_MESSAGES = 256;
export { CHILD_MARKER };
/** Carries the parent's spawning tool call id into a child process; see `childSessionHeader`. */
export const PARENT_TOOL_CALL_ID_ENV = "STEPCODE_PARENT_TOOL_CALL_ID";

/**
 * Header fields a child agent process stamps on the session it creates, so the
 * session is recognisable as a child's without relying on its id. Empty outside
 * a child process. The env comes from `buildSubagentChildEnv`.
 */
export function childSessionHeader(
	env: NodeJS.ProcessEnv = process.env,
): Pick<NewSessionOptions, "origin" | "parentSessionId" | "parentToolCallId"> {
	if (env[CHILD_MARKER] !== "1") return {};
	const parentSessionId = env.STEPCODE_USAGE_PARENT_SESSION_ID?.trim();
	const parentToolCallId = env[PARENT_TOOL_CALL_ID_ENV]?.trim();
	return {
		origin: CHILD_SESSION_ORIGIN,
		...(parentSessionId ? { parentSessionId } : {}),
		...(parentToolCallId ? { parentToolCallId } : {}),
	};
}

export interface StepSubagentUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	contextTokens: number;
	turns: number;
}

export interface StepSubagentRunResult {
	messages: Message[];
	stderr: string;
	exitCode: number;
	usage: StepSubagentUsage;
	model?: string;
	stopReason?: string;
	errorMessage?: string;
	/** Structured run failure reported by the child on `agent_settled`. */
	failure?: AgentRunFailure;
	/** Machine-readable projection of `failure.kind`. */
	failureKind?: AgentRunFailure["kind"];
	/** Machine-readable projection of `failure.reason`. */
	reasonCode?: AgentRunFailure["reason"];
	/** Live projection populated from Pi's JSON event stream: the reply text being streamed. */
	activeText?: string;
	/** Reasoning being streamed in the current message, kept apart from the reply text; cleared at `message_end`. */
	activeThinking?: string;
	activeTool?: string;
	activeToolArgs?: string;
	activeToolOutput?: string;
	lastEvent?: string;
	/**
	 * Where the child's model request stands in the server-side queue: the call updated last when the child
	 * has several in flight, absent once none waits. Live only; never part of a final result.
	 */
	queue?: import("../core/model-fetch.ts").ModelQueueState;
	startedAt?: number;
	updatedAt?: number;
	/** True when a keep-alive rpc child is still running and can accept replies. */
	pendingReply?: boolean;
	/** Child session id (`--session-id`); the transcript stays on disk after the child exits. */
	sessionId?: string;
	/** Child session JSONL path, when the child reported it. */
	sessionFile?: string;
	/** Titles of blocking dialogs the child raised and that were auto-cancelled (nobody can answer them). */
	cancelledPrompts?: string[];
}

/**
 * A confirmation a child process raised through its own extension UI — in
 * practice the Step permission controller asking whether a tool call may write
 * or execute.
 *
 * A child runs with `--mode rpc`, where no terminal belongs to it, so an
 * embedding host that can show the question supplies a handler and answers
 * it with the user's verdict. Without one the prompt is cancelled, which the
 * child's policy reads as a denial: the call is never executed.
 */
export interface StepSubagentApprovalPrompt {
	/** Dialog title, e.g. `Approve write_file [1a2b3c4d]`. */
	readonly title: string;
	/** Dialog body: the decision's reason and the summarized tool input. */
	readonly message: string;
	/** Aborts when the parent turn is cancelled or the lane is stopped. */
	readonly signal?: AbortSignal;
}

/** Answer a child's confirmation prompt; `true` lets the call run. */
export type StepSubagentApprovalHandler = (prompt: StepSubagentApprovalPrompt) => Promise<boolean>;

export interface StepSubagentRunInput {
	onModelRequest?: (event: import("../core/rate-limit.ts").ModelRequestProgress) => void;
	parentCwd?: string;
	parentSessionId?: string;
	/** The parent's tool call that spawned this child; stamped on the child's session header. */
	parentToolCallId?: string;
	agent: StepAgentConfig;
	task: string;
	cwd: string;
	model?: string;
	/** Exact authorized route; the RPC runner verifies it before sending a prompt. */
	expectedModelRoute?: SubagentModelRoute;
	thinkingLevel?: ThinkingLevel;
	signal?: AbortSignal;
	onUpdate?: (result: StepSubagentRunResult) => void;
	/** Called when the child emits a `{"type":"progress-report"}` event to nag the parent. */
	onNeedsInput?: (message: string) => void;
	/** Called when a prior child for this session died and a new one is spawned to resume it. */
	onChildRespawn?: () => void;
	/**
	 * Stable child session id (`--session-id`). Reusing the id across turns and
	 * respawns continues the same on-disk transcript; generated when omitted.
	 */
	sessionId?: string;
	/** Keep the rpc child alive after the turn settles so replies reuse it. */
	keepAlive?: boolean;
	/**
	 * Resolve only after a non-keep-alive child has exited, so a caller holding a
	 * shared admission slot keeps it until the process has actually stopped.
	 * Workflow calls (workflowAcl) always wait.
	 */
	awaitExit?: boolean;
	/**
	 * Abandon the turn after this many ms with no output from the child.
	 * Defaults to `resolveSubagentTurnIdleTimeoutMs()`; `0` disables the watchdog.
	 */
	turnIdleTimeoutMs?: number;
	/**
	 * Wall-clock limit for one turn in ms; output does not reset it. The turn
	 * fails when it is reached. Omitted or `0` means no limit (foreground calls).
	 */
	turnTimeoutMs?: number;
	/** Workflow-owned path ACL passed to the child-side tool_call hook. */
	workflowAcl?: {
		baseCwd: string;
		readOnly?: string[];
		writable?: string[];
	};
	/**
	 * Step CLI entry script for the child. Defaults to the current process's
	 * `argv[1]`, which is right for the CLI but not for a host such as the Web
	 * server, whose own entry does not accept `--mode rpc`.
	 */
	cliPath?: string;
	/**
	 * Answer the child's confirmation prompts with a real user decision. An
	 * embedding host with a UI sets it so a subagent's write asks the same way the
	 * main session does; without it every such prompt is cancelled.
	 */
	requestApproval?: StepSubagentApprovalHandler;
	/**
	 * Billing route the child must use instead of the global Plan route in
	 * `auth.json` (a Web session on another route). Omitted by the CLI.
	 */
	childRoute?: StepChildRoute | null;
}

/** Injectable runner used by embedders and tests. The default runner launches
 * the current Step executable/script, preserving the resolved Step provider. */
export type StepSubagentRunner = (input: StepSubagentRunInput) => Promise<StepSubagentRunResult>;

export interface StepWorktreeLease {
	path: string;
	branch: string;
	/** Remove the worktree and its temporary parent. Safe to call repeatedly. */
	cleanup(): Promise<void>;
}

export interface StepWorktreeManager {
	allocate(baseCwd: string, label: string): Promise<StepWorktreeLease>;
}

export interface StepSubagentResultRecord extends StepSubagentRunResult {
	agent: string;
	agentSource: StepAgentConfig["source"] | "unknown";
	/** Avatar colour declared by the agent definition; absent for the default neutral avatar. */
	agentColor?: string;
	task: string;
	/** Caller-supplied short label for the task; absent when the call gave none. */
	description?: string;
	/**
	 * `queued`: not started yet (a later chain step, or a parallel task waiting
	 * on maxConcurrency). `skipped`: a chain step that never started because an
	 * earlier step did not complete.
	 */
	status: "queued" | "running" | "completed" | "failed" | "aborted" | "skipped";
	step?: number;
	worktreePath?: string;
	worktreeBranch?: string;
	/** Session id of the child process; its transcript is a read-only child session. */
	sessionId?: string;
	/**
	 * When the record reached a final status (completed, failed, aborted, skipped).
	 * Absent while queued or running; a background lane reports it in its
	 * completion notice, since its tool result is written while still running.
	 */
	endedAt?: number;
}

export interface StepSubagentDetails {
	mode: "single" | "parallel" | "chain";
	agentScope: StepAgentScope;
	userAgentsDir: string;
	projectAgentsDir: string | null;
	results: StepSubagentResultRecord[];
	/**
	 * Tasks left out of a live frame to keep one frame bounded. Only set while
	 * running with a batch larger than the byte budget; the final result reports
	 * every task. Renderers add it to `results.length` for the real total.
	 */
	omittedResults?: number;
	/** Present for background lanes and useful to a renderer/list command. */
	agentId?: string;
	status?: "running" | "completed" | "failed" | "aborted";
	startedAt?: number;
	updatedAt?: number;
}

export interface StepSubagentExtensionOptions {
	/** Global Step agent root. Defaults to `~/.stepcode/agent`. */
	agentDir?: string;
	/** Project resource directory. Defaults to `.stepcode`. */
	configDirName?: string;
	/** Include the built-in general/explore/review/planner roles. */
	includeBuiltinAgents?: boolean;
	/** Maximum batch size accepted in one parallel call; excess tasks queue instead of running. */
	maxParallelTasks?: number;
	/**
	 * Fallback number of child processes allowed to run at once, used only when
	 * `[subagent] max_concurrency` is unset; a configured value overrides it.
	 * Must be a positive integer.
	 */
	maxConcurrency?: number;
	/** Optional isolated git worktree implementation. */
	worktreeManager?: StepWorktreeManager;
	/** Optional child runner, primarily useful for embedded hosts/tests. */
	runner?: StepSubagentRunner;
	/** CLI entry the default runner launches; see `StepSubagentRunInput.cliPath`. Ignored with a custom runner. */
	cliPath?: string;
	/**
	 * Answer child confirmation prompts; see `StepSubagentRunInput.requestApproval`.
	 * Ignored with a custom runner.
	 */
	requestApproval?: StepSubagentApprovalHandler;
	/**
	 * Parent session's billing route, read on every child spawn and passed as
	 * `StepSubagentRunInput.childRoute`. Undefined keeps the child on `auth.json`;
	 * null tells it to use no Step credential (the parent has no Step route).
	 * Unlike `cliPath` / `requestApproval`, the route is attached to the run
	 * input before the runner, so custom runners receive it too (workflow
	 * custom runners do not).
	 */
	childRoute?: () => StepChildRoute | null | undefined;
	/** Optional process reporter; telemetry never owns child execution. */
	telemetry?: StepTelemetryReporter;
	/**
	 * Host-supplied background-lane settings (normally `[subagent]` in
	 * `config.toml`), read on every call so a reload takes effect.
	 */
	backgroundSettings?: () => StepSubagentBackgroundSettings | undefined;
	/**
	 * Host-supplied `[subagent] max_concurrency` (config.toml), read on every
	 * call so a reload takes effect. The settings boundary validates the value,
	 * so it is trusted here and overrides both the `maxConcurrency` option and
	 * the built-in default; it may exceed the default.
	 */
	maxConcurrencySettings?: () => StepSubagentConcurrencySettings | undefined;
	/** Host-supplied external ACP agent declarations (`[acp_agents]` in config.toml). */
	acpAgents?: () => StepAcpAgentsConfig | undefined;
}

export interface StepSubagentBackgroundSettings {
	/** `false` runs every `run_in_background` call in the foreground. */
	enabled?: boolean;
	/** Default per-turn wall-clock limit for background lanes, in seconds. */
	timeoutSeconds?: number;
}

export interface StepSubagentConcurrencySettings {
	/** Default number of child processes a parallel batch runs at once. */
	maxConcurrency?: number;
}

/**
 * Resolve the parallel-batch ceiling: a validated configured value, then a
 * validated host option, then the default. There is deliberately no CPU- or
 * provider-derived ceiling — a child waits on a remote model, not on a local
 * core — but an invalid value must never reach the shared admission window,
 * where a non-positive or non-finite capacity wedges the process-wide pool
 * instead of failing one batch.
 */
export function resolveSubagentConcurrency(configured?: number, option?: number): number {
	if (isValidSubagentMaxConcurrency(configured)) return configured;
	if (isValidSubagentMaxConcurrency(option)) return option;
	return SUBAGENT_MAX_CONCURRENCY_DEFAULT;
}

/**
 * The `model` parameter's description.
 *
 * Static by design. The catalog this points at is large and changes with
 * credentials, so it lives behind the `models` tool and is read at call time; a
 * pasted list would put the largest, most volatile text in the tool definition,
 * which is the most expensive part of the cached prompt prefix to change.
 *
 * Kept to what a caller needs *before* choosing: the accepted forms, the
 * instruction to read the catalog instead of guessing, and what omitting means.
 * The consequences of naming a route the session cannot run are left out: that
 * answer already arrives as a tool error when it matters, naming the provider's
 * models, and a tool error is not part of the cached prefix. The provider hint
 * is likewise left to the `models` tool's own parameter description, which is
 * where a caller reads it.
 *
 * The instruction to look the id up rather than guess it is the load-bearing
 * sentence: a guessed id either fails validation or, worse, resolves fuzzily to
 * a different model than the caller meant.
 */
const SUBAGENT_MODEL_DESCRIPTION = [
	"Model for this task's child, as `provider/modelId` or a bare id on this session's provider.",
	"Do not guess the ID: look it up with the `models` tool.",
	"Omit to inherit this session's model.",
].join(" ");

/**
 * The short label a task shows in lists and headings. `task` is the child's
 * full instruction and is far too long to identify a row, so a caller that
 * starts several children of one agent type names each of them here.
 */
const SUBAGENT_DESCRIPTION_LABEL = "Short label (3-5 words) naming this task in the UI";

/** A `tasks`/`chain` entry. Same shape as before plus the route. */
export interface StepDelegatedTaskItem {
	agent: string;
	task: string;
	description?: string;
	cwd?: string;
	model?: string;
	isolateWorkspace?: boolean;
	worktreeName?: string;
	retainWorktree?: boolean;
}

export const StepTaskItem = Type.Object(
	{
		agent: Type.String({ description: "Name of the agent to invoke" }),
		task: Type.String({ description: "Task to delegate to the agent" }),
		description: Type.Optional(Type.String({ description: SUBAGENT_DESCRIPTION_LABEL })),
		cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
		model: Type.Optional(Type.String({ description: SUBAGENT_MODEL_DESCRIPTION })),
	},
	{ additionalProperties: false },
);

export const StepChainItem = Type.Object(
	{
		agent: Type.String({ description: "Name of the agent to invoke" }),
		task: Type.String({ description: "Task with optional {previous} placeholder for prior output" }),
		description: Type.Optional(Type.String({ description: SUBAGENT_DESCRIPTION_LABEL })),
		cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
		model: Type.Optional(Type.String({ description: SUBAGENT_MODEL_DESCRIPTION })),
	},
	{ additionalProperties: false },
);

const StepAgentScopeSchema = StringEnum(["user", "project", "both"] as const, {
	description: 'Which agent directories to use. Default: "user". Use "both" to include project-local agents.',
	default: "user",
});

const StepSubscribeSchema = StringEnum(["final", "progress"] as const, {
	description:
		'Notification level for a background lane. "final" (default) sends one notification when the lane ends; "progress" adds throttled progress updates that need no reply.',
	default: "final",
});

const StepSubagentParamsSchema = Type.Object(
	{
		agent: Type.Optional(Type.String({ description: "Name of the agent to invoke (for single mode)" })),
		task: Type.Optional(Type.String({ description: "Task to delegate (for single mode)" })),
		description: Type.Optional(Type.String({ description: `${SUBAGENT_DESCRIPTION_LABEL} (for single mode)` })),
		tasks: Type.Optional(Type.Array(StepTaskItem, { description: "Array of {agent, task} for parallel execution" })),
		chain: Type.Optional(
			Type.Array(StepChainItem, { description: "Array of {agent, task} for sequential execution" }),
		),
		model: Type.Optional(Type.String({ description: `${SUBAGENT_MODEL_DESCRIPTION} (single mode)` })),
		agentScope: Type.Optional(StepAgentScopeSchema),
		confirmProjectAgents: Type.Optional(
			Type.Boolean({ description: "Prompt before running project-local agents. Default: true.", default: true }),
		),
		cwd: Type.Optional(Type.String({ description: "Working directory for the agent process (single mode)" })),
		run_in_background: Type.Optional(
			Type.Boolean({
				description:
					"Run the call as a background lane and return its lane_id immediately. Default false: the call blocks and returns the result. Use the foreground when your next step needs the result; use the background only for independent work you can continue without. A finished lane wakes you with one <agent-notification>; never sleep or poll for it.",
				default: false,
			}),
		),
		timeout_seconds: Type.Optional(
			Type.Number({
				description: `Background lanes only: wall-clock limit for each turn of the lane, in seconds (${SUBAGENT_BACKGROUND_TIMEOUT_MIN_SECONDS}-${SUBAGENT_BACKGROUND_TIMEOUT_MAX_SECONDS}). The turn fails when it is reached. Defaults to the configured limit (${SUBAGENT_BACKGROUND_TIMEOUT_DEFAULT_SECONDS}s unless changed).`,
				minimum: SUBAGENT_BACKGROUND_TIMEOUT_MIN_SECONDS,
				maximum: SUBAGENT_BACKGROUND_TIMEOUT_MAX_SECONDS,
			}),
		),
		subscribe: Type.Optional(StepSubscribeSchema),
	},
	{ additionalProperties: false },
);

type PublicSubagentParams = Static<typeof StepSubagentParamsSchema>;

/** Internal controls for embedded Step callers. They are intentionally absent
 * from the model-facing schema. */
interface StepSubagentRuntimeParams {
	isolateWorkspace?: boolean;
	worktreeName?: string;
	retainWorktree?: boolean;
}

export type SubagentParams = PublicSubagentParams & StepSubagentRuntimeParams;

function isMessage(value: unknown): value is Message {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const candidate = value as { role?: unknown; content?: unknown };
	return (
		(candidate.role === "assistant" || candidate.role === "user" || candidate.role === "toolResult") &&
		(Array.isArray(candidate.content) || typeof candidate.content === "string")
	);
}

function isAssistantMessage(message: Message): message is Extract<Message, { role: "assistant" }> {
	return message.role === "assistant";
}

function assistantText(message: Message): string {
	if (!isAssistantMessage(message)) return "";
	// A child's message comes off a JSON pipe, so `content` can be a plain string.
	// `isMessage` already accepts that shape; reading it must not throw.
	const content = contentBlocks(message);
	if (content.length === 0 && typeof message.content === "string") return message.content;
	return content
		.filter((part): part is { type: "text"; text: string } => part.type === "text")
		.map((part) => part.text)
		.join("\n");
}

export function finalOutput(messages: readonly Message[]): string {
	for (let index = messages.length - 1; index >= 0; index--) {
		const text = assistantText(messages[index]);
		if (text) return text;
	}
	return "";
}

function usageFromMessage(message: Message, usage: StepSubagentUsage): void {
	if (!isAssistantMessage(message)) return;
	usage.turns += 1;
	const messageUsage = message.usage as Usage | undefined;
	if (!messageUsage) return;
	usage.input += messageUsage.input || 0;
	usage.output += messageUsage.output || 0;
	usage.cacheRead += messageUsage.cacheRead || 0;
	usage.cacheWrite += messageUsage.cacheWrite || 0;
	usage.contextTokens = messageUsage.totalTokens || usage.contextTokens;
	usage.cost += messageUsage.cost?.total || 0;
}

/**
 * The provider's structured failure class, only while the run's terminal error is
 * still the child's own model failure. A local failure (idle timeout, abort,
 * process exit) that replaced it has no provider kind.
 */
export function providerErrorKind(
	result: Pick<StepSubagentRunResult, "messages" | "stopReason" | "errorMessage">,
): ProviderErrorKind | undefined {
	if (result.stopReason !== "error") return undefined;
	for (let index = result.messages.length - 1; index >= 0; index--) {
		const message = result.messages[index];
		if (!isAssistantMessage(message)) continue;
		return message.stopReason === "error" && message.errorMessage === result.errorMessage
			? message.errorKind
			: undefined;
	}
	return undefined;
}

export function isFailed(result: Pick<StepSubagentRunResult, "exitCode" | "stopReason">): boolean {
	return result.exitCode !== 0 || result.stopReason === "error" || result.stopReason === "aborted";
}

/**
 * The terminal outcome a settled child leaves its lane with.
 *
 * A user cancellation is not a failure: it is the caller's own stop. A settled run
 * that reported a failure is one, whatever its transcript says. Anything else is a
 * success — a provider error already reaches the lane through the assistant
 * message, so this only has to carry what the transcript cannot express.
 */
export function settledTurnOutcome(
	failure: AgentRunFailure | undefined,
	aborted: boolean,
): Pick<StepSubagentRunResult, "exitCode" | "stopReason" | "errorMessage" | "failure" | "failureKind" | "reasonCode"> {
	if (aborted) return { exitCode: 0, stopReason: "aborted", errorMessage: "Subagent was aborted" };
	if (failure) {
		return {
			exitCode: 1,
			stopReason: "error",
			errorMessage: failure.message,
			failure,
			failureKind: failure.kind,
			reasonCode: failure.reason,
		};
	}
	return { exitCode: 0 };
}

function isIncompleteTurnReason(
	value: unknown,
): value is Extract<AgentRunFailure, { kind: "incomplete_turn" }>["reason"] {
	return value === "missing_tool_call" || value === "no_visible_output" || value === "truncated_without_output";
}

function isGuardStopReason(value: unknown): value is Extract<AgentRunFailure, { kind: "guard_stop" }>["reason"] {
	return value === "single_turn_loop" || value === "repeated_reasoning_no_progress" || value === "repeated_tool_calls";
}

function isAgentRunFailure(value: Record<string, unknown>): value is AgentRunFailure {
	if (value.kind === "incomplete_turn") return isIncompleteTurnReason(value.reason);
	return value.kind === "guard_stop" && isGuardStopReason(value.reason);
}

/**
 * The run-level failure a settled child reported, if any.
 *
 * A settled run is not automatically a successful one: a terminal incomplete turn
 * keeps the provider's stop reason on its assistant message, so the child reports
 * the failure on `agent_settled` instead. Valid failures cross the RPC boundary
 * unchanged apart from a fallback message; an older malformed failure still fails
 * the run rather than being mistaken for success.
 */
export function readSettledFailure(event: Record<string, unknown>): AgentRunFailure | undefined {
	if (event.type !== "agent_settled") return undefined;
	const failure = isRecordValue(event.failure) ? event.failure : undefined;
	if (!failure) return undefined;
	const message =
		typeof failure.message === "string" && failure.message
			? failure.message
			: "The agent run ended without a usable answer.";
	if (isAgentRunFailure(failure)) return { ...failure, message };
	return { kind: "incomplete_turn", reason: "no_visible_output", message };
}

export function resultText(result: StepSubagentRunResult): string {
	if (isFailed(result)) return result.errorMessage || result.stderr || finalOutput(result.messages) || "(no output)";
	return finalOutput(result.messages) || "(no output)";
}

function appendMessage(messages: Message[], message: Message): void {
	messages.push(message);
	if (messages.length > MAX_MESSAGES) messages.splice(0, messages.length - MAX_MESSAGES);
}

/**
 * A child may have several model calls in line at once (its own parallel tools, compaction beside a turn), each
 * reported by queue id. They are folded here, off the result: a live frame is copied whole on every event, so the
 * per-call map must not ride along. The result shows the call updated last, like the host does for its own session.
 */
const childQueueCalls = new WeakMap<StepSubagentRunResult, Map<string, ModelQueueState>>();

function foldModelQueue(current: StepSubagentRunResult, event: Record<string, unknown>): void {
	const queueId = typeof event.queueId === "string" ? event.queueId : "";
	if (!queueId) return;
	let calls = childQueueCalls.get(current);
	if (!calls) {
		calls = new Map();
		childQueueCalls.set(current, calls);
	}
	// Re-inserted so the map's last entry is the call updated last.
	calls.delete(queueId);
	const queue = event.queue;
	if (isRecordValue(queue) && (queue.state === "waiting" || queue.state === "ready")) {
		const position = queue.position;
		calls.set(queueId, {
			state: queue.state,
			...(typeof position === "number" && Number.isSafeInteger(position) && position >= 0 ? { position } : {}),
		});
	}
	const newest = [...calls.values()].at(-1);
	if (newest) current.queue = newest;
	else delete current.queue;
}

export function parseJsonEvent(
	line: string,
	current: StepSubagentRunResult,
	onUpdate: ((result: StepSubagentRunResult) => void) | undefined,
): void {
	if (line.length === 0 || Buffer.byteLength(line, "utf8") > MAX_JSON_LINE_BYTES) return;
	let event: unknown;
	try {
		event = JSON.parse(line);
	} catch {
		return;
	}
	if (!event || typeof event !== "object" || Array.isArray(event)) return;
	const candidate = event as Record<string, unknown>;
	const type = typeof candidate.type === "string" ? candidate.type : "";
	current.lastEvent = type || current.lastEvent;
	current.updatedAt = Date.now();

	// JSON mode emits deltas without the cumulative assistant snapshot. Keep a
	// small live projection for the parent renderer while retaining final
	// messages as the authoritative result.
	if (type === "model_queue") {
		foldModelQueue(current, candidate);
	} else if (type === "message_start") {
		current.activeText = "";
		current.activeThinking = undefined;
		current.activeTool = undefined;
		current.activeToolArgs = undefined;
		current.activeToolOutput = undefined;
	} else if (type === "message_update") {
		const update = isRecordValue(candidate.assistantMessageEvent) ? candidate.assistantMessageEvent : undefined;
		const updateType = typeof update?.type === "string" ? update.type : "";
		const delta =
			typeof update?.delta === "string" ? update.delta : typeof update?.text === "string" ? update.text : "";
		// Only reply text is `activeText`; reasoning is a separate stream so hosts can
		// render it as thinking, and tool-call argument JSON belongs to the tool.
		if (delta && updateType === "text_delta") {
			current.activeText = `${current.activeText ?? ""}${delta}`.slice(-50_000);
		} else if (delta && updateType === "thinking_delta") {
			current.activeThinking = `${current.activeThinking ?? ""}${delta}`.slice(-50_000);
		}
		if (update && updateType === "toolcall_start") {
			current.activeTool =
				typeof update.toolName === "string"
					? update.toolName
					: typeof update.name === "string"
						? update.name
						: "tool";
			current.activeToolArgs = "";
		} else if (updateType === "toolcall_delta" && delta) {
			current.activeToolArgs = `${current.activeToolArgs ?? ""}${delta}`.slice(-20_000);
		}
	} else if (type === "tool_execution_start") {
		current.activeTool = typeof candidate.toolName === "string" ? candidate.toolName : "tool";
		current.activeToolArgs = stringifyLiveValue(candidate.args);
		current.activeToolOutput = undefined;
	} else if (type === "tool_execution_update") {
		current.activeToolOutput = stringifyLiveValue(candidate.partialResult);
	} else if (type === "tool_execution_end") {
		current.activeToolOutput = stringifyLiveValue(candidate.result);
		current.activeTool = undefined;
		current.activeToolArgs = undefined;
	}

	const message = candidate.message;
	if ((type === "message_end" || type === "tool_result_end") && isMessage(message)) {
		appendMessage(current.messages, message);
		usageFromMessage(message, current.usage);
		if (isAssistantMessage(message)) {
			if (message.model) current.model = message.model;
			current.stopReason = message.stopReason;
			current.errorMessage = message.errorMessage;
			current.activeText = assistantText(message) || current.activeText;
			current.activeThinking = undefined;
			current.activeTool = undefined;
			current.activeToolArgs = undefined;
		}
	}
	onUpdate?.({
		...current,
		messages: [...current.messages],
		usage: cloneUsage(current.usage),
	});
}

function stringifyLiveValue(value: unknown): string | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value === "string") return value.slice(-20_000);
	try {
		return JSON.stringify(value).slice(-20_000);
	} catch {
		return String(value).slice(-20_000);
	}
}

/**
 * Default child runner (S2a): one long-running `--mode rpc --session-id` child
 * per subagent session. Each call sends one `{type:"prompt"}` turn and resolves
 * when the child's run settles; with `keepAlive` the child survives the turn so
 * follow-up replies reuse its provider cache and transcript. A dead child is
 * respawned with the same session id and resumes the transcript from disk.
 */
/** Session ids that ever spawned a child in this process; a hit with no live
 * child means the previous child died and the new spawn is a recovery. */
const spawnedSubagentSessions = new Set<string>();

export async function runStepSubagentProcess(input: StepSubagentRunInput): Promise<StepSubagentRunResult> {
	const sessionId = input.sessionId?.trim() || `${SUBAGENT_SESSION_ID_PREFIX}${randomUUID()}`;
	const live = getLiveSubagentSession(sessionId);
	if (live) {
		const result = await live.runTurn(input);
		if ((input.workflowAcl || input.awaitExit) && !input.keepAlive) await live.exited;
		return result;
	}
	// A run cancelled before its child existed (session shutdown, a stopped lane)
	// must not spawn one: a keep-alive child would outlive the cancellation.
	if (input.signal?.aborted) {
		return {
			messages: [],
			stderr: "",
			exitCode: 0,
			usage: emptyUsage(),
			stopReason: "aborted",
			errorMessage: "Subagent was aborted",
			sessionId,
		};
	}
	if (spawnedSubagentSessions.has(sessionId)) input.onChildRespawn?.();
	spawnedSubagentSessions.add(sessionId);
	const session = await createSubagentRpcSession(input, sessionId);
	const result = await session.runTurn(input);
	// Cancelled while the child was starting: a keep-alive child would stay up with nobody to stop it.
	if (input.signal?.aborted && input.keepAlive) session.stop();
	// A workflow node or admitted subagent owns its child through process exit, not
	// just agent_settled. This keeps its shared admission slot until cancellation
	// has actually stopped the child, and lets queued work start without orphaned requests.
	if ((input.workflowAcl || input.awaitExit) && !input.keepAlive) await session.exited;
	return result;
}

export function makeToolResult(
	details: StepSubagentDetails,
	text: string,
	isError = false,
): AgentToolResult<StepSubagentDetails> {
	return {
		content: [{ type: "text", text }],
		details,
		...(isError || details.results.some((record) => record.status === "failed" || record.status === "aborted")
			? { isError: true }
			: {}),
	};
}

const AgentSendSchema = Type.Object(
	{
		lane_id: Type.Optional(
			Type.String({
				description:
					'Lane id returned by subagent with run_in_background:true (for example "lane_1a2b3c4d"). Required for reply and stop; omit with status to list every lane.',
			}),
		),
		action: StringEnum(["reply", "stop", "status"] as const, {
			description:
				'"reply" sends prompt into a single-agent lane\'s ongoing transcript; "stop" interrupts the lane and ends it; "status" returns the lane\'s state, usage, child session paths, and the tail of its last output.',
		}),
		prompt: Type.Optional(Type.String({ description: 'Message to deliver for action:"reply"' })),
		interrupt: Type.Optional(
			Type.Boolean({
				description:
					'With action:"reply": true steers the lane immediately, false (default) queues the prompt to run after the lane\'s current turn.',
			}),
		),
	},
	{ additionalProperties: false },
);

/** Environment switch that runs every `run_in_background` call in the foreground. */
export const SUBAGENT_BACKGROUND_DISABLE_ENV = "STEP_DISABLE_SUBAGENT_BACKGROUND";

function envFlagEnabled(value: string | undefined): boolean {
	return value === "1" || value?.toLowerCase() === "true" || value?.toLowerCase() === "on";
}

/** The session goal that is active on `ctx`'s branch right now, if any. */
function activeGoalId(ctx: ExtensionContext): string | undefined {
	const manager = ctx.sessionManager;
	if (!manager) return undefined;
	const entries = typeof manager.getBranch === "function" ? manager.getBranch() : manager.getEntries();
	const goal = getStepGoal(entries, manager.getSessionId());
	return goal?.status === "active" ? goal.id : undefined;
}

/**
 * Goal states that stop the goal's background lanes, with the reason their
 * notification gives. `complete` is absent: the agent decided the goal is done,
 * and work it still has running is its own to collect.
 */
const GOAL_LANE_STOP_REASONS: Partial<Record<StepGoalStatus, string>> = {
	paused: "the goal was paused",
	blocked: "the goal was marked blocked",
	usage_limited: "the goal stopped on a usage limit",
	budget_limited: "the goal's token budget ran out",
};

/**
 * Why a goal change stops the lanes working for that goal, or undefined when
 * the goal is still running (or finished). Only a goal leaving `active` counts:
 * its lanes started while it was active.
 */
export function goalLaneStopReason(payload: unknown): { goalId: string; reason: string } | undefined {
	if (!isRecordValue(payload)) return undefined;
	const change = payload as Partial<GoalLifecycleChange>;
	const goalId = isRecordValue(change.goal) && typeof change.goal.id === "string" ? change.goal.id : undefined;
	if (!goalId) return undefined;
	if (change.changeKind === "cleared") return { goalId, reason: "the goal was cleared" };
	if (change.changeKind !== "status_changed" || change.stateBefore !== "active" || !change.stateAfter)
		return undefined;
	const reason = GOAL_LANE_STOP_REASONS[change.stateAfter];
	return reason ? { goalId, reason } : undefined;
}

/**
 * Why a `run_in_background` call must run in the foreground, or undefined when
 * it may detach. print and json runs end with their single prompt, so a lane
 * would be stopped before it could report; tui, rpc, and SDK hosts stay up.
 */
function backgroundUnavailableReason(
	ctx: ExtensionContext,
	settings: StepSubagentBackgroundSettings | undefined,
): string | undefined {
	if (ctx.mode === "print" || ctx.mode === "json") {
		return "Background execution is not available in this run mode; ran in the foreground.";
	}
	if (envFlagEnabled(process.env[SUBAGENT_BACKGROUND_DISABLE_ENV]) || settings?.enabled === false) {
		return "Background execution is disabled by configuration; ran in the foreground.";
	}
	return undefined;
}

/**
 * Per-turn wall-clock limit: the call's value, else the configured default,
 * else 3600s. The schema already bounds the call's value; an out-of-bounds
 * configured value is rejected by settings validation and reported at load,
 * so it falls back to the default here instead of being silently clamped.
 */
export function resolveBackgroundTimeoutMs(requested: number | undefined, configured: number | undefined): number {
	if (typeof requested === "number" && Number.isFinite(requested)) {
		const seconds = Math.min(
			SUBAGENT_BACKGROUND_TIMEOUT_MAX_SECONDS,
			Math.max(SUBAGENT_BACKGROUND_TIMEOUT_MIN_SECONDS, requested),
		);
		return Math.round(seconds) * 1000;
	}
	const seconds = isValidSubagentBackgroundTimeout(configured)
		? configured
		: SUBAGENT_BACKGROUND_TIMEOUT_DEFAULT_SECONDS;
	return seconds * 1000;
}

function prependNotice(
	result: AgentToolResult<StepSubagentDetails>,
	notice: string,
): AgentToolResult<StepSubagentDetails> {
	const [first, ...rest] = result.content;
	if (first?.type === "text")
		return { ...result, content: [{ ...first, text: `${notice}\n\n${first.text}` }, ...rest] };
	return { ...result, content: [{ type: "text", text: notice }, ...result.content] };
}

/**
 * Show a live lane list under the editor for the duration of a blocking
 * subagent call.
 *
 * Only the blocking path draws this: it is the turn's own output, it ends with
 * the turn, and there is nothing left to ask about afterwards. Background lanes
 * are read through `/subagents` instead, so they add no surface while they run.
 * A parallel run's only other surface is the transcript tool row, which the
 * generic collapsed shell truncates. One component instance is reused across
 * updates: `setExtensionWidget` disposes the component it replaces, so the
 * instance deliberately has no `dispose` and the factory returns it again.
 */
async function withSubagentListWidget(
	toolCallId: string,
	ctx: ExtensionContext,
	onUpdate: AgentToolUpdateCallback<StepSubagentDetails> | undefined,
	run: (
		update: AgentToolUpdateCallback<StepSubagentDetails> | undefined,
	) => Promise<AgentToolResult<StepSubagentDetails>>,
): Promise<AgentToolResult<StepSubagentDetails>> {
	if (!ctx.hasUI) return run(onUpdate);
	const key = `step-subagent-list:${toolCallId}`;
	let widget: SubagentListWidget | undefined;
	// Last signature actually handed to the host. Children emit an update per
	// streamed delta, and every publish makes the host dispose the widget and
	// redraw; the rows only move on status and token changes, so the rest are
	// dropped here rather than paid for. The widget still takes each `details`,
	// so a later publish draws from the newest records.
	let published: string | undefined;
	const update: AgentToolUpdateCallback<StepSubagentDetails> = (result) => {
		onUpdate?.(result);
		const details = result.details;
		if (!details) return;
		widget?.setDetails(details);
		const signature = subagentListSignature(details);
		if (signature === published) return;
		published = signature;
		try {
			ctx.ui.setWidget(
				key,
				(_tui, theme) => {
					widget ??= new SubagentListWidget(details, theme);
					return widget;
				},
				{ placement: "belowEditor" },
			);
		} catch {
			// A host may tear its UI down mid-run; the list stays best-effort.
		}
	};
	try {
		return await run(update);
	} finally {
		try {
			ctx.ui.setWidget(key, undefined);
		} catch {
			// Never let widget cleanup mask the tool result.
		}
	}
}

/** Stamp the parent's current billing route on every child spawn; no-op without a route source. */
function withChildRoute(
	runner: StepSubagentRunner,
	childRoute: (() => StepChildRoute | null | undefined) | undefined,
): StepSubagentRunner {
	if (!childRoute) return runner;
	return (input) => {
		const route = childRoute();
		return runner(route !== undefined ? { ...input, childRoute: route } : input);
	};
}

/** Construct the hidden inline extension used by the Step launcher. */
export function createStepSubagentExtension(options: StepSubagentExtensionOptions = {}): ExtensionFactory {
	// The configured setting is validated where it is read; a host option is a
	// programming error, so reject it here while the caller can still see it.
	if (options.maxConcurrency !== undefined && !isValidSubagentMaxConcurrency(options.maxConcurrency)) {
		throw new Error(
			`Invalid Step subagent maxConcurrency option: ${String(options.maxConcurrency)} (expected a positive integer)`,
		);
	}
	const resolved = {
		agentDir: path.resolve(options.agentDir ?? resolveStepAgentDir()),
		configDirName: options.configDirName?.trim() || resolveStepConfigDir() || CONFIG_DIR_NAME,
		includeBuiltinAgents: options.includeBuiltinAgents !== false,
		maxParallelTasks: Math.max(1, Math.min(MAX_PARALLEL_TASKS, options.maxParallelTasks ?? MAX_PARALLEL_TASKS)),
		maxConcurrency: resolveSubagentConcurrency(undefined, options.maxConcurrency),
		telemetry: options.telemetry,
		worktreeManager: options.worktreeManager ?? {
			allocate: allocateStepWorktree,
		},
		runner: withChildRoute(
			options.runner ??
				((input: StepSubagentRunInput) => {
					if (input.agent.backend === "acp") return runAcpSubagent(input);
					return runStepSubagentProcess({
						...input,
						...(options.cliPath === undefined ? {} : { cliPath: options.cliPath }),
						...(options.requestApproval === undefined ? {} : { requestApproval: options.requestApproval }),
					});
				}),
			options.childRoute,
		),
		maxConcurrencySettings: options.maxConcurrencySettings,
		acpAgents: options.acpAgents,
	};
	return (pi: ExtensionAPI): void => {
		// The child process inherits this marker. It still gets Step's provider and
		// tool profile, but does not recursively expose another subagent tool.
		if (process.env[CHILD_MARKER] === "1") return;

		// Custom-agent listing: announce the configured catalog in a hidden
		// runtime-context reminder instead of embedding it in the static tool
		// description, so history stays append-only and the provider's cached
		// tools/system prefix never changes when an agent file is added or removed.
		let agentListing: StepAgentListingDetails | undefined;
		const listingSource = () => ({
			agentDir: resolved.agentDir,
			configDirName: resolved.configDirName,
			acpAgents: resolved.acpAgents?.(),
		});
		const subagentToolActive = () => pi.getActiveTools().includes("subagent");

		pi.on("session_start", () => {
			agentListing = undefined;
		});

		pi.on("before_agent_start", async (_event, ctx) => {
			if (!subagentToolActive()) return undefined;
			// Read every context getter before awaiting discovery: a session replaced
			// during the read would make later reads throw on a dead runner.
			const cwd = ctx.cwd;
			const previous = latestStepAgentListing(
				ctx.sessionManager.buildContextEntries().filter((entry) => entry.type === "custom_message"),
			);
			const source = listingSource();
			const next = await collectStepAgentListing(cwd, source);
			agentListing = next;
			if (sameStepAgentListing(previous, next)) return undefined;
			// An empty catalog with no earlier announcement has nothing to state.
			if (previous === undefined && next.agents.length === 0) return undefined;
			return { message: buildStepAgentListingMessage(next) };
		});

		pi.on("context", async (event, ctx) => {
			if (!subagentToolActive()) return undefined;
			let current = agentListing;
			if (current === undefined) {
				const cwd = ctx.cwd;
				const source = listingSource();
				current = await collectStepAgentListing(cwd, source);
				agentListing = current;
			}
			const visible = latestStepAgentListing(event.messages.filter((message) => message.role === "custom"));
			if (sameStepAgentListing(visible, current)) return undefined;
			// Compaction may have summarized the persisted listing away, or a run
			// started without a user prompt; restore it request-locally at the tail.
			if (visible === undefined && current.agents.length === 0) return undefined;
			return {
				messages: [
					...event.messages,
					{ role: "custom" as const, ...buildStepAgentListingMessage(current), timestamp: Date.now() },
				],
			};
		});

		const lanes = new Map<string, BackgroundAgentLane>();
		// Background lanes are not drawn under the editor. A panel that sits above the editor for as
		// long as a lane runs competes with the conversation, and its rows cannot show what a user
		// actually wants next — which step each child is on. `/subagents` answers that on demand; the
		// lane snapshots it reads are published by the lifecycle (`publishLaneSnapshot`), so nothing
		// here needs to observe lanes for display.
		//
		// A blocking `subagent` call still renders its list inline: it is the turn's own output, it
		// ends with the turn, and there is nothing to ask about afterwards.
		const updateLaneWidget = (_lane: BackgroundAgentLane): void => {
			// Retained as the lifecycle host hook: lane snapshots are published there, and a
			// replacement host that wants a live view has somewhere to put it.
		};
		const clearLaneWidget = (): void => {
			// Nothing to clear: this host draws no lane surface.
		};
		// Running tasks of this session by child session id, foreground and background,
		// so a page can stop one child without stopping its siblings or its lane.
		const runningTasks = new Map<string, AbortController>();
		const session: SubagentExecutionOptions = {
			...resolved,
			taskControl: {
				register: (sessionId, controller) => {
					runningTasks.set(sessionId, controller);
					return () => {
						if (runningTasks.get(sessionId) === controller) runningTasks.delete(sessionId);
					};
				},
			},
		};
		const lifecycle = createLaneLifecycle({
			pi,
			lanes,
			prepare: (runParams, ctx) => prepareSubagentRun(runParams, ctx, session, { requireKnownAgents: true }),
			run: (prepared, signal, onUpdate, ctx, laneRuntime) =>
				runPreparedSubagent(prepared, signal, onUpdate, ctx, session, laneRuntime),
			outputDirectory: (ctx) => path.join(ctx.sessionManager?.getSessionDir?.() || resolved.agentDir, "tool-output"),
			updateLaneWidget,
			clearLaneWidget,
			activeGoalId,
		});

		// A goal's lanes stop with the goal. Without this, `/goal pause` or an
		// exhausted budget stops only the parent: the lane keeps spending tokens,
		// and its terminal notification wakes the parent into another turn of the
		// goal it was told to stop. The stop is quiet, so its notice lands as
		// context instead of waking the parent.
		//
		// Every lane started under a goal stops, not only lanes of the goal that
		// changed: a session has one goal at a time, and a goal replaced by
		// `/goal <objective>` leaves lanes tagged with the old id that would
		// otherwise outlive a pause of its successor.
		pi.events?.on?.(STEP_GOAL_LIFECYCLE_CHANNEL, (payload: unknown) => {
			const stop = goalLaneStopReason(payload);
			if (!stop) return;
			for (const lane of [...lanes.values()]) {
				if (lane.status === "running" && lane.goalId !== undefined) {
					lifecycle.stopLane(lane, { quietReason: stop.reason });
				}
			}
		});

		// A graphical host's stop button. A lane id runs the same `lifecycle.stopLane`
		// the model's `agent_send action:"stop"` reaches; a child session id stops that
		// one task only. The bus is session-local, so a page can only stop its own
		// session's agents. The answer is synchronous, so the host can refuse a stale id.
		pi.events?.on?.(SUBAGENT_LANE_CONTROL_CHANNEL, (payload: unknown) => {
			const control = readLaneControl(payload);
			if (!control) return;
			let stopped = false;
			if ("laneId" in control) {
				const lane = lanes.get(control.laneId);
				if (lane) {
					stopped = lane.status === "running";
					lifecycle.stopLane(lane);
				}
			} else {
				const task = runningTasks.get(control.sessionId);
				if (task && !task.signal.aborted) {
					task.abort();
					stopped = true;
				}
			}
			control.onResult?.(stopped);
		});

		// Lanes belong to this session runtime. Quit, signals, /new, /resume,
		// /fork, and reload all tear the runtime down through session_shutdown;
		// lanes are stopped rather than carried into the next session.
		pi.on("session_shutdown", async (event, ctx) => {
			const running = [...lanes.values()].filter((lane) => lane.status === "running").length;
			if (running > 0 && event.reason === "quit" && ctx.mode === "tui") {
				// The terminal UI has already stopped; tell the user why exit pauses.
				process.stderr.write(`Stopping ${running} background agent${running === 1 ? "" : "s"}...\n`);
			}
			await lifecycle.shutdown();
		});

		pi.registerMessageRenderer("agent-notification", renderAgentNotification);

		pi.registerTool<typeof StepSubagentParamsSchema, StepSubagentDetails>({
			name: "subagent",
			label: "Subagent",
			description: buildSubagentToolDescription({
				userAgentsDir: path.join(resolved.agentDir, "agents"),
				configDirName: resolved.configDirName,
			}),
			parameters: StepSubagentParamsSchema,
			execute: async (toolCallId, params, signal, onUpdate, ctx) => {
				const callParams = params as SubagentParams;
				const foreground = (runParams: SubagentParams) =>
					withSubagentListWidget(toolCallId, ctx, onUpdate, (update) =>
						executeSubagent(runParams, signal, update, ctx, session, undefined, toolCallId),
					);
				if (!callParams.run_in_background) return foreground(callParams);

				const settings = options.backgroundSettings?.();
				const unavailable = backgroundUnavailableReason(ctx, settings);
				if (unavailable) {
					return prependNotice(await foreground({ ...callParams, run_in_background: false }), unavailable);
				}
				// Every check that can reject the call runs before the lane exists, so
				// a bad call returns an ordinary error and never sends a notification.
				const preflight = await prepareSubagentRun(callParams, ctx, session, { requireKnownAgents: true });
				if (!preflight.ok) return preflight.result;
				const lane = lifecycle.launchLane(
					callParams,
					ctx,
					{ ...preflight.run, parentToolCallId: toolCallId },
					resolveBackgroundTimeoutMs(callParams.timeout_seconds, settings?.timeoutSeconds),
				);
				if (typeof lane === "string") {
					const { mode, scope, discovery } = preflight.run;
					return makeToolResult(
						{
							mode,
							agentScope: scope,
							userAgentsDir: discovery.userAgentsDir,
							projectAgentsDir: discovery.projectAgentsDir,
							results: [],
						},
						lane,
						true,
					);
				}
				const details: StepSubagentDetails = { ...lane.details, results: [...lane.details.results] };
				return makeToolResult(
					details,
					[
						`Started background lane ${lane.id} (${preflight.run.mode}, ${preflight.run.tasks.length} task${preflight.run.tasks.length === 1 ? "" : "s"}; ${Math.round(lane.turnTimeoutMs / 1000)}s limit per turn).`,
						// Without this the parent, told to "wait for the lane", has no wait
						// primitive and falls back to `sleep` loops that delay the result.
						"Do not wait for it with sleep or polling: end your turn, or carry on with other work.",
						"You are woken with one <agent-notification> when the lane ends.",
						lane.subscribe === "progress"
							? "Progress <agent-notification> messages are informational; they need no reply."
							: "",
					]
						.filter(Boolean)
						.join(" "),
				);
			},
			renderCall: (params, theme) => {
				const background = params.run_in_background ? theme.fg("muted", " (background)") : "";
				if (params.chain && params.chain.length > 0) {
					return new Text(
						`${theme.fg("toolTitle", theme.bold("subagent "))}${theme.fg("accent", `chain (${params.chain.length} steps)`)}${background}\n  ${theme.fg("dim", params.chain[0]?.task ?? "...")}`,
						0,
						0,
					);
				}
				if (params.tasks && params.tasks.length > 0) {
					return new Text(
						`${theme.fg("toolTitle", theme.bold("subagent "))}${theme.fg("accent", `parallel (${params.tasks.length} tasks)`)}${background}\n  ${theme.fg("dim", params.tasks[0]?.task ?? "...")}`,
						0,
						0,
					);
				}
				return new Text(
					`${theme.fg("toolTitle", theme.bold("subagent "))}${theme.fg("accent", params.agent ?? "...")}${background}\n  ${theme.fg("dim", params.task ?? "...")}`,
					0,
					0,
				);
			},
			renderResult: (result, renderOptions, theme) => renderSubagentResult(result, renderOptions, theme),
		});

		pi.registerTool<typeof AgentSendSchema>({
			name: "agent_send",
			label: "Agent send",
			shouldDefer: true,
			searchHint: "send messages to or manage background subagent lanes",
			description: [
				"Manage a background lane created by subagent with run_in_background:true.",
				'action:"reply" delivers prompt into a single-agent lane\'s ongoing transcript (interrupt:false queues it after the current turn, interrupt:true steers immediately); parallel and chain lanes cannot take replies.',
				'action:"stop" interrupts the lane and ends its child processes.',
				'action:"status" reports the lane\'s state, usage, child session paths, and the tail of its last output; omit lane_id to list every lane. Lanes notify you when they end, so status is for a specific question, not for polling.',
			].join(" "),
			parameters: AgentSendSchema,
			executionMode: "sequential",
			execute: async (_id, params) => {
				const laneId = params.lane_id?.trim();
				if (!laneId) {
					if (params.action !== "status") {
						return controlResult(`agent_send: lane_id is required for action:"${params.action}"`);
					}
					const all = [...lanes.values()];
					if (all.length === 0) return controlResult("agent_send: this session has no background lanes");
					return controlResult(
						all
							.map((lane) => {
								const agents = [...new Set(lane.details.results.map((record) => record.agent))];
								return `${lane.id}: ${lane.status} (${lane.details.mode}${agents.length > 0 ? `; ${agents.join(", ")}` : ""})`;
							})
							.join("\n"),
						all.map((lane) => lane.details),
					);
				}
				const lane = lanes.get(laneId);
				if (!lane) {
					const known = [...lanes.keys()];
					return controlResult(
						`agent_send: no background lane "${laneId}" in this session${known.length > 0 ? `; known lanes: ${known.join(", ")}` : ""}. Only the ${MAX_RETAINED_FINISHED_LANES} most recent finished lanes are kept; an older lane's child session paths are in its notification. Start a new subagent call for further work.`,
					);
				}
				if (params.action === "status") return controlResult(lifecycle.laneStatus(lane), [lane.details]);
				if (params.action === "reply") {
					const prompt = params.prompt?.trim();
					if (!prompt) return controlResult('agent_send: prompt is required for action:"reply"');
					return controlResult(lifecycle.replyToLane(lane, prompt, params.interrupt === true), [lane.details]);
				}
				return controlResult(lifecycle.stopLane(lane), [lane.details]);
			},
		});

		// agent_reply/agent_wait/agent_interrupt/agent_list no longer exist.
		// agent_send covers reply (follow_up), steer (reply + interrupt), stop,
		// and a non-blocking status read; a lane's end arrives as one
		// <agent-notification> instead of wait/list polling.
	};
}

export const stepSubagentExtensionInline: InlineExtension = {
	name: "Step subagent",
	factory: createStepSubagentExtension(),
	hidden: true,
};
