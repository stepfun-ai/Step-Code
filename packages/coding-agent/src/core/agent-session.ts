/**
 * AgentSession - Core abstraction for agent lifecycle and session management.
 *
 * This class is shared between all run modes (interactive, print, rpc).
 * It encapsulates:
 * - Agent state access
 * - Event subscription with automatic session persistence
 * - Model and thinking level management
 * - Compaction (manual and auto)
 * - Bash execution
 * - Session switching and branching
 *
 * Modes use this class and add their own I/O layer on top.
 */

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type {
	Agent,
	AgentContext,
	AgentEvent,
	AgentMessage,
	AgentState,
	AgentTool,
	PrepareNextTurnContext,
	ThinkingLevel,
} from "@step-harness/agent-core";
import {
	classifyIncompleteAssistantTurn,
	contentBlocks,
	contentText,
	estimateTextTokens,
	INCOMPLETE_TURN_MESSAGES,
	type IncompleteTurnReason,
	isIncompleteAssistantTurn,
	isTruncatedWithoutOutput,
	promptCacheTtlMs,
	resolveToolSearchCapability,
} from "@step-harness/providers";
import type {
	AssistantMessage,
	AuthResult,
	Context,
	ImageContent,
	Message,
	Model,
	ProviderHeaders,
	SimpleStreamOptions,
	SkillInvocation,
	TextContent,
	Tool,
	ToolResultMessage,
	Usage,
} from "@step-harness/providers/compat";
import {
	clampThinkingLevel,
	cleanupSessionResources,
	getSupportedThinkingLevels,
	isContextOverflow,
	isRecoverableLength,
	isRetryableAssistantError,
	isUnnamedOverflowRejection,
	modelsAreEqual,
	type RetryCallbacks,
	resetApiProviders,
	streamSimple,
} from "@step-harness/providers/compat";
import { getAgentDir } from "../config.ts";
import { getStepMcpStatuses } from "../step/mcp.ts";
import { AUTO_RESUME_PROMPT } from "../step/permissions.ts";
import { redactSecretString } from "../step/secret-redaction.ts";
import { getThemeByName, theme } from "../theme/theme.ts";
import { stripFrontmatter } from "../utils/frontmatter.ts";
import {
	renderLeadingSkillBlocks,
	renderSkillInstructions,
	type SkillInstructionsInput,
	takeLeadingSkillCommands,
} from "../utils/skill-block.ts";
import { sleep } from "../utils/sleep.ts";
import { normalizeToolResultImages } from "../utils/tool-result-images.ts";
import { type AttachedImageContent, imageAttachmentPath } from "./attachments/image-store.ts";
import { formatNoApiKeyFoundMessage, formatNoModelSelectedMessage } from "./auth-guidance.ts";
import { type BashResult, executeBashWithOperations } from "./bash-executor.ts";
import {
	assistantTextCapFor,
	type CompactionPreparation,
	type CompactionResult,
	type CompactionSettings,
	calculateContextTokens,
	capOversizedAssistantText,
	collectEntriesForBranchSummary,
	compact,
	estimateContextTokens,
	estimateTokens,
	generateBranchSummary,
	type ProjectionByRuleStats,
	prepareCompaction,
	projectContextForRequest,
	resolveCompactionThinkingLevel,
	resolveCompactionThreshold,
	shouldCompact,
	type WarmSummaryRequest,
} from "./compaction/index.ts";
import { AutoClmController, type AutoClmResult } from "./compaction/live-context/auto-compaction.ts";
import { digestMessages } from "./compaction/live-context/document.ts";
import {
	LiveContextManager,
	type LiveContextOutcome,
	type LiveContextStatus,
} from "./compaction/live-context/manager.ts";
import { StableContextNotices } from "./compaction/live-context/stable-notices.ts";
import {
	formatRetryPolicy,
	formatSummaryDiagnostics,
	isTruncatedSummaryFailure,
	SummaryFailure,
} from "./compaction/summary-diagnostics.ts";
import { DEFAULT_THINKING_LEVEL, THINKING_LEVEL_OPTIONS } from "./defaults.ts";
import { SessionExecutionTrace } from "./execution-trace.ts";
import {
	type ExportOptions,
	exportSessionToHtml,
	renderSessionToHtml,
	type ToolHtmlRenderer,
} from "./export-html/index.ts";
import { createToolHtmlRenderer } from "./export-html/tool-renderer.ts";
import {
	type ContextUsage,
	type ExtensionCommandContextActions,
	type ExtensionError,
	type ExtensionErrorListener,
	type ExtensionMode,
	ExtensionRunner,
	type ExtensionUIContext,
	type InputSource,
	type MessageEndEvent,
	type MessageStartEvent,
	type MessageUpdateEvent,
	type ReplacedSessionContext,
	type SessionBeforeCompactResult,
	type SessionBeforeTreeResult,
	type SessionCompactFailedEvent,
	type SessionStartEvent,
	type ShutdownHandler,
	type TaskStopEvent,
	type ToolDefinition,
	type ToolExecutionEndEvent,
	type ToolExecutionStartEvent,
	type ToolExecutionUpdateEvent,
	type ToolInfo,
	type TreePreparation,
	type TurnEndEvent,
	type TurnStartEvent,
	wrapRegisteredTools,
} from "./extensions/index.ts";
import { emitSessionShutdownEvent } from "./extensions/runner.ts";
import {
	IMAGE_OFFLOAD_ENTRY,
	missingImageOccurrences,
	offloadedImageOccurrences,
	projectOffloadedImages,
	selectImageOffload,
} from "./image-offload.ts";
import {
	createIncompleteTurnRecoveryMessage,
	INCOMPLETE_TURN_RECOVERY_ATTEMPTS,
	incompleteTurnFailureMessage,
	recordIncompleteTurn,
} from "./incomplete-turn-recovery.ts";
import { type BashExecutionMessage, type CustomMessage, convertToLlm } from "./messages.ts";
import type { ModelQueueChannel, ModelQueueState } from "./model-fetch.ts";
import { ModelRegistry } from "./model-registry.ts";
import type { ModelRuntime } from "./model-runtime.ts";
import { expandPromptTemplate, type PromptTemplate } from "./prompt-templates.ts";
import { isRateLimitError, rateLimitDelay } from "./rate-limit.ts";
import type { RequestLedger } from "./request-provenance.ts";
import type { RequestTeardowns } from "./request-teardowns.ts";
import type { ResourceExtensionPaths, ResourceLoader } from "./resource-loader.ts";
import type { AgentRunFailure, GuardStopReason } from "./run-failure.ts";
import { exportSessionToJsonl, serializeSessionToJsonl, snapshotSessionForExport } from "./session-export.ts";
import type { BranchSummaryEntry, CompactionEntry, SessionEntry, SessionManager } from "./session-manager.ts";
import { getLatestCompactionEntry, sessionEntryToContextMessages } from "./session-manager.ts";
import type { SettingsManager } from "./settings-manager.ts";
import type { SlashCommandInfo } from "./slash-commands.ts";
import { createSyntheticSourceInfo, type SourceInfo } from "./source-info.ts";
import { type BuildSystemPromptOptions, buildSystemPrompt, type SystemPromptProduct } from "./system-prompt.ts";
import {
	agentMessagesToToolSearchEntries,
	buildToolExposure,
	buildToolSearchAnnouncement,
	type CompactionToolSearchMetadata,
	collectDiscoveredTools,
	compactDiscoveryMetadata,
	compactToolSearchDelivery,
	createToolSearchControlDefinitions,
	DEFERRED_TOOL_CALL_NAME,
	isDeferredTool,
	resolveDeferredToolCall,
	sanitizeMcpDiagnostic,
	TOOL_SEARCH_ANNOUNCEMENT_TYPE,
	TOOL_SEARCH_NAME,
	type ToolSearchControlHost,
	type ToolSearchDelivery,
	type ToolSearchEntry,
	type ToolSearchExecutionContext,
	type ToolSearchExposure,
	type ToolSearchLiveView,
	type ToolSearchMcpState,
	type ToolSearchMode,
	type ToolSearchToolContract,
	toolSearchEntriesToMessages,
} from "./tool-search/index.ts";
import { writeFileAtomic } from "./tools/atomic-write.ts";
import { type BashOperations, createLocalBashOperations } from "./tools/bash.ts";
import { createAllToolDefinitions } from "./tools/index.ts";
import { createToolDefinitionFromAgentTool } from "./tools/tool-definition-wrapper.ts";
import { boundToolResultContent, boundToolResultDetails } from "./tools/tool-output.ts";
import {
	opaqueWrites,
	planTurnRevert,
	readTextFile,
	revertedText,
	TurnRevertError,
	turnChanges,
} from "./turn-changes.ts";
import { addUsageToTotals, createUsageTotals, entryUsage } from "./usage-totals.ts";

export {
	MAX_SKILL_COMMANDS,
	type MessageSkillInvocations,
	messageSkillInvocations,
	type ParsedSkillBlock,
	parseSkillBlock,
	type SkillInstructionView,
} from "../utils/skill-block.ts";
export type { AgentRunFailure, GuardStopReason } from "./run-failure.ts";

/** Session-specific events that extend the core AgentEvent */
export type AgentSessionEvent =
	| Exclude<AgentEvent, { type: "agent_end" }>
	| {
			type: "agent_end";
			messages: AgentMessage[];
			willRetry: boolean;
	  }
	| { type: "agent_settled"; failure?: AgentRunFailure; aborted?: boolean }
	| TaskStopEvent
	| { type: "live_context"; outcome: LiveContextOutcome }
	| { type: "auto_clm_start"; reason: "native-threshold" | "soft-threshold" }
	| { type: "auto_clm_end"; result: AutoClmResult }
	| {
			type: "queue_update";
			steering: readonly string[];
			followUp: readonly string[];
	  }
	| { type: "compaction_start"; reason: "manual" | "threshold" | "overflow" }
	| { type: "entry_appended"; entry: SessionEntry }
	| { type: "session_info_changed"; name: string | undefined }
	| { type: "thinking_level_changed"; level: ThinkingLevel }
	| {
			type: "compaction_end";
			reason: "manual" | "threshold" | "overflow";
			result: CompactionResult | undefined;
			aborted: boolean;
			willRetry: boolean;
			errorMessage?: string;
	  }
	| {
			type: "auto_retry_start";
			attempt: number;
			/** `attempt`'s cap, or `0` when an elapsed-time budget bounds the series instead. */
			maxAttempts: number;
			delayMs: number;
			errorMessage: string;
			reason?: "rate_limit";
	  }
	| { type: "auto_retry_end"; success: boolean; attempt: number; finalError?: string }
	| {
			type: "summarization_retry_scheduled";
			attempt: number;
			maxAttempts: number;
			delayMs: number;
			errorMessage: string;
	  }
	| { type: "summarization_retry_attempt_start"; source: "branchSummary" }
	| {
			type: "summarization_retry_attempt_start";
			source: "compaction";
			reason: "manual" | "threshold" | "overflow";
	  }
	| { type: "summarization_retry_finished" }
	| { type: "auto_retry_end"; success: boolean; attempt: number; finalError?: string }
	| { type: "bash_execution_update"; id?: string; delta: string }
	| {
			/**
			 * A model request is in a server-side line (`queue`: waiting with its
			 * place, or ready once admitted), or left it (`queue: null`, with
			 * `closedReason` when the server closed its place). Reported by the
			 * host's model-fetch wrapper. A live frame (see
			 * `session-event-durability.ts`): records skip it, live consumers and
			 * `--include-live-events` streams (a subagent's parent) receive it.
			 */
			type: "model_queue";
			queueId: string;
			queue: ModelQueueState | null;
			closedReason?: string;
	  }
	| {
			/** Request-time lightweight context projection telemetry (step.compaction.contextProjection). */
			type: "context_projection";
			originalTokens: number;
			projectedTokens: number;
			bytesRemoved: number;
			cutsByRule: ProjectionByRuleStats;
			invariantsPassed: boolean;
			invariantViolation?: string;
	  };

/** Listener function for agent session events */
export type AgentSessionEventListener = (event: AgentSessionEvent) => void;

// ============================================================================
// Types
// ============================================================================

/** Whether an assistant message carries a tool call the loop can execute. */
function hasToolCall(message: AssistantMessage): boolean {
	return contentBlocks(message).some((block) => block.type === "toolCall");
}

/**
 * Whether a finished turn actually produced something.
 *
 * Visible text or a structured tool call is progress: the model answered, or it
 * asked for work it can have executed. Everything else — an empty turn, a
 * provider error, an abort, a truncated reply — left the task where it was, so it
 * must not refill a recovery budget.
 */
function turnMadeProgress(message: AssistantMessage): boolean {
	if (hasToolCall(message)) return true;
	return contentBlocks(message).some(
		(block) => block.type === "text" && typeof block.text === "string" && block.text.trim().length > 0,
	);
}

/**
 * A view of the message that silent-overflow detection can read.
 *
 * Silent overflow is defined for a completed `stop`, because that is the response
 * a provider accepted while the request no longer fit. A tool-use turn that carries
 * no call never delivered the work it promised, so it belongs in the same bucket:
 * without this, an oversized empty tool-use turn would spend the incomplete-turn
 * recovery on a request that cannot fit.
 *
 * A tool-use turn that does carry calls is deliberately excluded. Overflow recovery
 * removes the assistant message and replays the turn, which would separate those
 * calls from the results already appended after them.
 */
function silentOverflowCandidate(message: AssistantMessage): AssistantMessage {
	if (message.stopReason !== "toolUse") return message;
	if (hasToolCall(message)) return message;
	return { ...message, stopReason: "stop" };
}

function withoutDeletedHeaders(headers: ProviderHeaders | undefined): Record<string, string> | undefined {
	return headers
		? Object.fromEntries(Object.entries(headers).filter((entry): entry is [string, string] => entry[1] !== null))
		: undefined;
}

export interface AgentSessionConfig {
	agent: Agent;
	sessionManager: SessionManager;
	settingsManager: SettingsManager;
	cwd: string;
	/** Agent directory used by built-in tools and runtime-local persistence. */
	agentDir?: string;
	/** Models to cycle through with Ctrl+P (from --models flag) */
	scopedModels?: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;
	/** Resource loader for extensions, skills, prompts, themes, context files, and system prompt */
	resourceLoader: ResourceLoader;
	/** SDK custom tools registered outside extensions */
	customTools?: ToolDefinition[];
	/** Canonical model/auth runtime used by coding-agent internals. */
	modelRuntime: ModelRuntime;
	/** Initial active built-in tool names. Default: [read, bash, edit, write] */
	initialActiveToolNames?: string[];
	/** Optional allowlist of tool names. When provided, only these tool names are exposed. */
	allowedToolNames?: string[];
	/** Optional denylist of tool names. When provided, these tool names are not exposed. */
	excludedToolNames?: string[];
	/**
	 * Override base tools (useful for custom runtimes).
	 *
	 * These are synthesized into minimal ToolDefinitions internally so AgentSession can keep
	 * a definition-first registry even when callers provide plain AgentTool instances.
	 */
	baseToolsOverride?: Record<string, AgentTool>;
	/** Mutable ref used by Agent to access the current ExtensionRunner */
	extensionRunnerRef?: { current?: ExtensionRunner };
	/** Session start event metadata emitted when extensions bind to this runtime. */
	sessionStartEvent?: SessionStartEvent;
	/** Optional product identity used by the default system prompt. */
	systemPromptProduct?: SystemPromptProduct;
	/**
	 * Settled model requests from the agent's stream function, so the session can
	 * record every request (failures and summaries included) as
	 * `step.usage_provenance`. Without one only replies whose provenance rides on
	 * the message are recorded.
	 */
	requestLedger?: RequestLedger;
	/** Queue reports from the model-fetch wrappers of this session's requests, published as `model_queue`. */
	modelQueue?: ModelQueueChannel;
	/** Work this session's model requests still owe; see {@link AgentSession.settleRequestTeardowns}. */
	requestTeardowns?: RequestTeardowns;
}

export interface ExtensionBindings {
	uiContext?: ExtensionUIContext;
	mode?: ExtensionMode;
	/**
	 * The host can show a plan proposal and collect a decision for it.
	 *
	 * `mode` and `hasUI` cannot answer this: every rpc host passes a dialog
	 * bridge, including clients with no plan-review surface. A host that has one
	 * sets this, and the plan tool hands the proposal over instead of leaving the
	 * mode by itself.
	 */
	planReviewSurface?: boolean;
	commandContextActions?: ExtensionCommandContextActions;
	/** Host UI cleanup after the session cancels its run (for example, restore queued input). */
	abortHandler?: () => void;
	shutdownHandler?: ShutdownHandler;
	onError?: ExtensionErrorListener;
}

/** Options for AgentSession.prompt() */
export interface PromptOptions {
	/** Whether to dispatch extension commands and expand skill commands and prompt templates (default: true) */
	expandPromptTemplates?: boolean;
	/** Image attachments */
	images?: ImageContent[];
	/** When streaming, how to queue the message: "steer" (interrupt) or "followUp" (wait). Required if streaming. */
	streamingBehavior?: "steer" | "followUp";
	/** Source of input for extension input event handlers. Defaults to "interactive". */
	source?: InputSource;
	/** Internal hook used by RPC mode to observe prompt preflight acceptance or rejection. */
	preflightResult?: (success: boolean) => void;
}

/** Options for model/thinking mutations. */
export interface ModelMutationOptions {
	/** Persist the new value to global defaults. Defaults to session-only. */
	persist?: boolean;
}

/**
 * Options for `AgentSession.submit()`: everything `prompt()` takes, except the
 * queueing choice, which is a preference rather than a requirement because
 * `submit()` reads the run state itself.
 */
export interface SubmitOptions extends Omit<PromptOptions, "streamingBehavior"> {
	/** How the input joins a run that is already going. Defaults to "steer". */
	duringRun?: "steer" | "followUp";
}

/** Result from cycleModel() */
export interface ModelCycleResult {
	model: Model<any>;
	thinkingLevel: ThinkingLevel;
	/** Whether cycling through scoped models (--models flag) or all available */
	isScoped: boolean;
}

/** Session statistics for /session command */
export interface SessionStats {
	sessionFile: string | undefined;
	sessionId: string;
	userMessages: number;
	assistantMessages: number;
	toolCalls: number;
	toolResults: number;
	totalMessages: number;
	tokens: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	};
	cost: number;
	contextUsage?: ContextUsage;
}

interface ToolDefinitionEntry {
	definition: ToolDefinition;
	sourceInfo: SourceInfo;
}

function estimateMessagesTokens(messages: AgentMessage[]): number {
	let tokens = 0;
	for (const message of messages) {
		tokens += estimateTokens(message);
	}
	return tokens;
}

/** Approximate tokens of the system prompt and tool schemas, priced like messages (UTF-8 bytes / 4). */
function estimateRequestOverheadTokens(context: AgentContext): number {
	const tools = (context.tools ?? []).map(({ name, description, parameters }) => ({ name, description, parameters }));
	return estimateTextTokens(context.systemPrompt ?? "") + estimateTextTokens(JSON.stringify(tools));
}

const TOOL_SEARCH_MODE_VALUES: readonly ToolSearchMode[] = ["off", "auto", "local", "native"];

/** Product tool-search mode, read from the Step settings decorator when present. */
function readRequestedToolSearchMode(settingsManager: SettingsManager): ToolSearchMode {
	const carrier = settingsManager as unknown as { getStepSettings?: () => { toolSearchMode?: unknown } };
	if (typeof carrier.getStepSettings === "function") {
		try {
			const mode = carrier.getStepSettings().toolSearchMode;
			if (typeof mode === "string" && (TOOL_SEARCH_MODE_VALUES as readonly string[]).includes(mode)) {
				return mode as ToolSearchMode;
			}
		} catch {
			// Product settings that cannot be read leave tool search off.
		}
	}
	return "off";
}

/** Whether persisted history carries tool-search facts whose request projection depends on the mode. */
function hasToolSearchHistory(agentMessages: readonly AgentMessage[]): boolean {
	for (const message of agentMessages) {
		if (message.role === "custom" && message.customType === TOOL_SEARCH_ANNOUNCEMENT_TYPE) return true;
		if (message.role === "compactionSummary" && (message as { toolSearch?: unknown }).toolSearch !== undefined) {
			return true;
		}
		if (message.role === "assistant") {
			if ((message as { toolSearchDelivery?: unknown }).toolSearchDelivery !== undefined) return true;
			if (
				Array.isArray(message.content) &&
				message.content.some((block) => block.type === "toolCall" && block.modelCallWrapper !== undefined)
			) {
				return true;
			}
		}
		if (
			message.role === "toolResult" &&
			((message.toolReferences?.length ?? 0) > 0 || message.modelCallWrapper !== undefined)
		) {
			return true;
		}
	}
	return false;
}

// ============================================================================
// Constants
// ============================================================================

const TASK_STOP_ENTRY_TYPE = "step-task-stop";
const TASK_RESUME_ENTRY_TYPE = "step-task-resume";
const GUARD_STOP_REASONS: ReadonlySet<string> = new Set([
	"single_turn_loop",
	"repeated_reasoning_no_progress",
	"repeated_tool_calls",
]);
const GUARD_STOP_MESSAGES: Record<GuardStopReason, string> = {
	single_turn_loop: "The task was stopped because the assistant repeated one turn without making progress.",
	repeated_reasoning_no_progress:
		"The task was stopped because the assistant repeated reasoning without making progress.",
	repeated_tool_calls: "The task was stopped because the assistant repeated tool calls without making progress.",
};

/** Consecutive automatic threshold-compaction failures after which v2 pauses automatic compaction. */
const AUTO_COMPACTION_FAILURE_LIMIT = 3;

/** Maximum distinct attempt fingerprints retained in the threshold-compaction breaker. */
const MAX_THRESHOLD_COMPACTION_FAILURE_FINGERPRINTS = 16;

function formatDeterministicCompactionPauseMessage(degradations?: string[]): string {
	const droppedReasoning = degradations?.includes("thinking-off") ?? false;
	const tightenedTarget = degradations?.includes("tight-target") ?? false;
	const qualifier =
		droppedReasoning && tightenedTarget
			? "even after dropping reasoning and tightening the target"
			: tightenedTarget
				? "even after tightening the target"
				: droppedReasoning
					? "even after dropping reasoning"
					: "even after truncation recovery";
	return `\nAutomatic compaction is paused: the summary hit the output limit ${qualifier}. Run /compact to retry; a successful compaction resumes it.`;
}

/**
 * Share of the cache lifetime a summary may still replay its prefix for. Claude Code uses the same
 * margin, which leaves room for the provider to expire the entry between the two requests rather
 * than starting a summary on a cache that is about to go cold.
 */
const WARM_SUMMARY_TTL_MARGIN = 0.9;

/**
 * Slash commands whose handler replaces this session (new session file and id).
 * They stay available from the composer; an edit must not silently move the page
 * to another session after it cut this one's history.
 */
const SESSION_REPLACING_COMMANDS: ReadonlySet<string> = new Set(["new", "clear"]);

/**
 * Commands `_handleLiveContextCommand` answers itself, before any registered
 * extension command. They are dispatched by `prompt()` like any other command,
 * so a host that queues or steers them as text sends the literal line to the
 * model instead.
 */
const LIVE_CONTEXT_COMMAND_NAMES: ReadonlySet<string> = new Set(["clm", "clm-compact"]);

/**
 * The `<name>` of a leading `/<name>` line, split the way the kernel splits it
 * (up to the first space), or undefined when `text` is not one. `/skill:x` and
 * `/template` are names too — they are simply not commands.
 */
function slashCommandNameOf(text: string): string | undefined {
	if (!text.startsWith("/")) return undefined;
	const spaceIndex = text.indexOf(" ");
	return spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
}

// ============================================================================
// Prompt undo
// ============================================================================

/** A file the undone turn changed and that can be reverted. */
export interface PromptUndoFile {
	/** The path as the turn's tool call named it. */
	readonly path: string;
	/** The turn's own `write` created it. */
	readonly created: boolean;
}

/** A write the undo cannot revert (a command, MCP, a subagent, an unrecorded write). */
export interface PromptUndoBlocked {
	readonly path: string;
	readonly reason: string;
}

export type PromptUndoScope = "conversation" | "files";

/**
 * What undoing the latest prompt would remove, before anything changes. The
 * host asks the user for a scope from this; `files` is only offered when it is
 * non-empty and `blocked` is empty.
 */
export interface PromptUndoPreview {
	readonly entryId: string;
	/** The prompt as the user typed it, before skill/template expansion. */
	readonly text: string;
	/** Images attached to that prompt, for a host that can restore them. */
	readonly images: readonly ImageContent[];
	readonly files: readonly PromptUndoFile[];
	readonly blocked: readonly PromptUndoBlocked[];
}

export interface PromptUndoResult {
	readonly operationId: string;
	readonly entryId: string;
	readonly text: string;
	readonly images: readonly ImageContent[];
	readonly scope: PromptUndoScope;
	/** Absolute paths restored (or prepared to restore, for a replayed result). */
	readonly files: readonly string[];
	/** The result was already committed and is being replayed for an acknowledgement. */
	readonly replayed: boolean;
}

export type PromptUndoErrorCode = "empty" | "busy" | "modified" | "missing" | "untracked" | "changed" | "timeout";

export class PromptUndoError extends Error {
	readonly code: PromptUndoErrorCode;
	/** The file a `modified` or `missing` refusal names. */
	readonly path?: string;

	constructor(code: PromptUndoErrorCode, message: string, path?: string) {
		super(message);
		this.code = code;
		this.path = path;
	}
}

/** The custom entry a host may recover: scope and the reverted text, journaled after the branch cut. */
interface PromptUndoRecord {
	readonly operationId: string;
	readonly entryId: string;
	readonly scope: PromptUndoScope;
	readonly text: string;
	/** Present when the prompt carried images; replayed to the host that restores them. */
	readonly images?: readonly ImageContent[];
	readonly previousLeafId: string | null;
	readonly files: readonly { readonly path: string; readonly content?: string; readonly deleted?: boolean }[];
}

const PROMPT_INPUT_TYPE = "prompt-input";
const PROMPT_UNDO_TYPE = "prompt-undo";
const PROMPT_UNDO_COMMITTED_TYPE = "prompt-undo-committed";
const PROMPT_UNDO_ACKED_TYPE = "prompt-undo-acked";

/** How long an undo waits for the interrupted run to settle before giving up. */
const PROMPT_UNDO_SETTLE_TIMEOUT_MS = 30_000;

// ============================================================================
// AgentSession Class
// ============================================================================

export class AgentSession {
	readonly agent: Agent;
	readonly sessionManager: SessionManager;
	readonly settingsManager: SettingsManager;

	private _scopedModels: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;

	// Event subscription state
	private _unsubscribeAgent?: () => void;
	private _eventListeners: AgentSessionEventListener[] = [];
	private _isAgentRunActive = false;
	private _promptAdmissions = 0;
	private _rewritePending: { accept: () => void } | undefined;
	/**
	 * An undo that has stopped the run and is waiting for the host's scope
	 * decision. While it is set, a new prompt must wait: it would enter the turn
	 * the undo is about to cut.
	 */
	private _undoPending:
		| {
				readonly preview: PromptUndoPreview;
				readonly previousLeafId: string | null;
		  }
		| undefined;
	/**
	 * The pre-expansion text of a prompt, keyed by the user message object. The
	 * `prompt-input` entry is written when that message is persisted, so an undo
	 * can restore `/skill:name request` instead of the skill's instructions.
	 */
	private readonly _promptInputOriginals = new WeakMap<AgentMessage, { readonly text: string }>();
	/**
	 * A run is active but its prompt has not reached the journal yet: the pre-run
	 * maintenance (threshold compaction, CLM) runs before `agent.prompt` emits the
	 * user message. An edit in that window would target the previous prompt and
	 * drop the one the user just sent.
	 */
	private _runInputPending = false;
	private _agentRunAbortController: AbortController | undefined;
	private _idleWaitPromise: Promise<void> | undefined;
	private _resolveIdleWait: (() => void) | undefined;
	/** Guard-stop latch. It blocks new task work without cancelling the active task stream or tools. */
	private _taskStopVersion = 0;
	private _pendingTaskStop: { reason: GuardStopReason } | undefined;
	private _unpersistedTaskStop: { reason: GuardStopReason; leafId: string | null } | undefined;
	private _pendingTaskStopMarkerErrors: ExtensionError[] = [];
	private _reportedTaskStopMarkerErrors = new Set<string>();

	/** Tracks pending steering messages for UI display. Removed when delivered. */
	private _steeringMessages: string[] = [];
	/** Tracks pending follow-up messages for UI display. Removed when delivered. */
	private _followUpMessages: string[] = [];
	/**
	 * Queued messages a person wrote, by identity, so the decision gate below can
	 * tell the user's own words from work a feature queued on their behalf.
	 *
	 * Identity, not text: the same words can be queued by both, and queued
	 * messages are delivered as objects the agent holds. A weak set keeps this
	 * from outliving the queue.
	 */
	private _queuedFromUser = new WeakSet<AgentMessage>();
	/** Messages queued to be included with the next user prompt as context ("asides"). */
	private _pendingNextTurnMessages: CustomMessage[] = [];
	/** Context-only custom messages queued during a run, flushed once the current turn's tool results are in. */
	private _pendingCustomMessages: CustomMessage[] = [];

	// Compaction state
	private _compactionAbortController: AbortController | undefined = undefined;
	private _autoCompactionAbortController: AbortController | undefined = undefined;
	private _overflowRecoveryAttempted = false;
	private _liveContext?: LiveContextManager;
	private _liveContextStream?: Agent["streamFunction"];
	private _liveContextBaseStream?: Agent["streamFunction"];
	/** Requested product tool-search mode; `off` keeps every existing request path unchanged. */
	private _toolSearchMode: ToolSearchMode = "off";
	/** The agent's original AgentMessage -> Message conversion, captured when projection is installed. */
	private _baseConvertToLlm?: (messages: AgentMessage[]) => Message[] | Promise<Message[]>;
	/** Exposure computed by the current convertToLlm call, keyed by the request's message array. */
	private readonly _toolSearchExposures = new WeakMap<Message[], { exposure: ToolSearchExposure; tools: Tool[] }>();
	/** Execution context of the latest main model request, read by ToolSearch / DeferredToolCall. */
	private _lastToolSearchRequestContext?: ToolSearchExecutionContext;
	/** Native definitions delivered by the latest stream, committed on its first non-empty assistant message. */
	private _pendingToolSearchDelivery?: ToolSearchDelivery;
	/** DeferredToolCall rejections recorded at message_end, consumed by the wrapper stub. */
	private readonly _deferredToolCallRejections = new Map<string, string>();
	private _lastClmRequest?: {
		sessionId: string;
		modelKey: string;
		revision: number;
		sourceLength: number;
		sourceDigest: string;
		context: Context;
	};
	private _autoClm?: AutoClmController;
	private _autoClmAbortController?: AbortController;
	private _manualClm = false;
	private _nativeThresholdBoundary?: string;
	/**
	 * When the agent last sent a request, to which model, and with what reasoning settings. Only
	 * the cache-matching metadata is recorded: the replayed context itself is rebuilt from the
	 * session, so nothing here can go stale when a compaction replaces the message list. Branch
	 * navigation does clear it — the conversation that follows is one the provider has most likely
	 * never seen.
	 */
	private _lastRequest?: {
		sessionId: string;
		provider: string;
		model: string;
		at: number;
		thinkingLevel: ThinkingLevel;
		thinkingBudgets?: SimpleStreamOptions["thinkingBudgets"];
	};
	/**
	 * Consecutive failed automatic threshold compactions, keyed by the identity of each
	 * attempt that failed (bounded to {@link MAX_THRESHOLD_COMPACTION_FAILURE_FINGERPRINTS}).
	 * A different summarizer, output cap, context window or thinking level is a genuinely
	 * new attempt whose failures start from zero without overwriting earlier fingerprints;
	 * switching back to a previously failed key resumes its count until a compaction succeeds.
	 */
	private readonly _thresholdCompactionFailures = new Map<string, number>();
	/**
	 * What `_runAgentPrompt` measured for the prompt's first request. The before-request hook skips its
	 * check only when the outgoing request still matches, so input added afterwards is measured again.
	 */
	private _checkedInitialRequest: { messageCount: number; lastMessage: AgentMessage; model: Model<any> } | undefined;

	// Branch summarization state
	private _branchSummaryAbortController: AbortController | undefined = undefined;

	// Retry state
	private _retryAbortController: AbortController | undefined = undefined;
	private _retryAttempt = 0;
	private _rateLimitRetryAttempt = 0;
	/**
	 * When the current run's first retryable failure was seen, for the elapsed-time
	 * budget (`retry.maxElapsedMs`).
	 */
	private _retryWindowStartedAt: number | undefined;

	// Bash execution state
	private readonly _bashAbortControllers = new Set<AbortController>();
	private _pendingBashMessages: BashExecutionMessage[] = [];

	// Extension system
	private _extensionRunner!: ExtensionRunner;
	private _turnIndex = 0;

	private _resourceLoader: ResourceLoader;
	private _customTools: ToolDefinition[];
	private _baseToolDefinitions: Map<string, ToolDefinition> = new Map();
	private _cwd: string;
	private _extensionRunnerRef?: { current?: ExtensionRunner };
	private _initialActiveToolNames?: string[];
	private _allowedToolNames?: Set<string>;
	private _excludedToolNames?: Set<string>;
	/** Requested selection includes tools temporarily hidden by extension availability. */
	private _requestedActiveToolNames: string[] = [];
	private _baseToolsOverride?: Record<string, AgentTool>;
	private _sessionStartEvent: SessionStartEvent;
	private _extensionUIContext?: ExtensionUIContext;
	private _extensionMode: ExtensionMode = "print";
	/** Whether the bound host can show a plan proposal and collect a decision. */
	private _extensionPlanReviewSurface = false;
	private _extensionCommandContextActions?: ExtensionCommandContextActions;
	private _extensionAbortHandler?: () => void;
	/** Predicates that block automatic turn starts until the user answers. */
	private _automaticTurnGuards = new Set<() => boolean>();
	/** Guards already reported as failing, so a timer read does not repeat the report. */
	private _failingTurnGuards = new Set<() => boolean>();
	private _extensionShutdownHandler?: ShutdownHandler;
	private _extensionErrorListener?: ExtensionErrorListener;
	private _extensionErrorUnsubscriber?: () => void;
	/**
	 * Open extension command handlers and the turns each one started.
	 *
	 * `pi.sendUserMessage` and `pi.sendMessage({ triggerTurn })` are
	 * fire-and-forget bindings, so a command like `/plan <task>` returns while its
	 * turn is still running. `prompt()` must settle that turn before reporting
	 * completion: a host that tears down afterwards (print/JSON mode) would
	 * otherwise dispose the session mid-turn and every in-flight extension would
	 * observe a stale context.
	 *
	 * A stack, not a single slot: two handlers can overlap (one parked on a
	 * dialog while another is dispatched), and they need not finish in the order
	 * they started. Every open tracker is charged, so a turn can be over-awaited
	 * by an unrelated command but never lost — losing it is the bug being fixed.
	 */
	private _openCommandTurns: Promise<unknown>[][] = [];
	/**
	 * Source of the prompt that is currently running an extension command.
	 *
	 * A command handler forwards work with `sendUserMessage`, and whether that
	 * text may answer a pending decision depends on who typed the command, not on
	 * the API it used. Tracking the source here keeps every command — built-in or
	 * third-party — from having to repeat it at each call site.
	 *
	 * The images attached to the command line belong to the same input: the first
	 * turn the handler forwards takes them (`_takeCommandImages`), whether the
	 * command was sent normally or as a prompt edit. `args` is the task text they
	 * travel with when the forwarded turn has no user message of its own.
	 */
	private _commandSources: Array<{
		source: InputSource;
		ready?: Promise<void>;
		args: string;
		images?: ImageContent[];
	}> = [];

	private _modelRuntime: ModelRuntime;
	private _agentDir?: string;

	// Tool registry for extension getTools/setTools
	private _toolRegistry: Map<string, AgentTool> = new Map();
	private _toolDefinitions: Map<string, ToolDefinitionEntry> = new Map();
	private _toolPromptSnippets: Map<string, string> = new Map();
	private _toolPromptGuidelines: Map<string, string[]> = new Map();

	// Base system prompt (without extension appends) - used to apply fresh appends each turn
	private _baseSystemPrompt = "";
	private _baseSystemPromptOptions!: BuildSystemPromptOptions;
	private _systemPromptOverride?: string;
	private _systemPromptProduct?: SystemPromptProduct;

	constructor(config: AgentSessionConfig) {
		this.agent = config.agent;
		const previousShouldStopAfterTurn = this.agent.shouldStopAfterTurn;
		this.agent.shouldStopAfterTurn = async (context, signal) => {
			const previousResult = await previousShouldStopAfterTurn?.(context, signal);
			return this.isTaskStopped() || previousResult === true;
		};
		// Installed once: the loop drains the queues long after a run-start check,
		// so the decision has to be consulted at delivery time.
		this.agent.setQueueDeliveryFilter(this._queueDeliveryAllowed);
		this.sessionManager = config.sessionManager;
		this.settingsManager = config.settingsManager;
		this._toolSearchMode = readRequestedToolSearchMode(this.settingsManager);
		this._restoreTaskStopState();
		this._scopedModels = config.scopedModels ?? [];
		this._resourceLoader = config.resourceLoader;
		this._customTools = config.customTools ?? [];
		this._cwd = config.cwd;
		this._agentDir = config.agentDir;
		this._modelRuntime = config.modelRuntime;
		this._extensionRunnerRef = config.extensionRunnerRef;
		this._initialActiveToolNames = config.initialActiveToolNames;
		this._allowedToolNames = config.allowedToolNames ? new Set(config.allowedToolNames) : undefined;
		this._excludedToolNames = config.excludedToolNames ? new Set(config.excludedToolNames) : undefined;
		this._baseToolsOverride = config.baseToolsOverride;
		this._sessionStartEvent = config.sessionStartEvent ?? { type: "session_start", reason: "startup" };
		this._systemPromptProduct = config.systemPromptProduct;
		this._trace = new SessionExecutionTrace({
			append: (customType, data) => this.sessionManager.appendCustomEntry(customType, data),
			sessionId: () => this.sessionManager.getSessionId(),
			...(config.requestLedger ? { ledger: config.requestLedger } : {}),
		});
		this._modelQueue = config.modelQueue;
		this._requestTeardowns = config.requestTeardowns;
		this._modelQueue?.connect((queueId, queue, exit) =>
			this._emit({
				type: "model_queue",
				queueId,
				queue,
				...(exit?.closedReason === undefined ? {} : { closedReason: exit.closedReason }),
			}),
		);

		// Always subscribe to agent events for internal handling
		// (session persistence, extensions, auto-compaction, retry logic)
		this._unsubscribeAgent = this.agent.subscribe(this._handleAgentEvent);
		this._installAgentToolHooks();
		this._installAgentNextTurnRefresh();
		this._installBeforeModelRequestCompaction();
		this._installToolSearchAnnouncement();
		this._installContextProjection();
		this._installLiveContext();

		this._buildRuntime({
			activeToolNames: this._initialActiveToolNames,
			includeAllExtensionTools: true,
		});
	}

	get modelRuntime(): ModelRuntime {
		return this._modelRuntime;
	}

	private async _getRequiredRequestAuth(
		model: Model<any>,
		signal?: AbortSignal,
	): Promise<{
		model: Model<any>;
		apiKey?: string;
		headers?: Record<string, string>;
		env?: Record<string, string>;
	}> {
		let result: AuthResult | undefined;
		try {
			result = await this._modelRuntime.getAuth(model, { signal });
		} catch (error) {
			const cause = error instanceof Error ? error.cause : undefined;
			if (cause instanceof Error && cause.message === "authHeader requires a resolved API key") {
				throw new Error(formatNoApiKeyFoundMessage(model.provider));
			}
			throw error;
		}
		if (result && (result.auth.apiKey || result.auth.headers)) {
			const requestModel = result.auth.baseUrl ? { ...model, baseUrl: result.auth.baseUrl } : model;
			return {
				model: requestModel,
				apiKey: result.auth.apiKey,
				headers: withoutDeletedHeaders(result.auth.headers),
				env: result.env,
			};
		}

		const isOAuth = this._modelRuntime.isUsingOAuth(model.provider);
		if (isOAuth) {
			throw new Error(
				`Authentication failed for "${model.provider}". ` +
					`Credentials may have expired or network is unavailable. ` +
					`Run '/login ${model.provider}' to re-authenticate.`,
			);
		}
		throw new Error(formatNoApiKeyFoundMessage(model.provider));
	}

	private async _getSummarizationRequestAuth(
		model: Model<any>,
		signal?: AbortSignal,
	): Promise<{
		model: Model<any>;
		apiKey?: string;
		headers?: Record<string, string>;
		env?: Record<string, string>;
	}> {
		if (
			this.agent.streamFunction === streamSimple ||
			(this.agent.streamFunction === this._liveContextStream && this._liveContextBaseStream === streamSimple)
		) {
			return this._getRequiredRequestAuth(model, signal);
		}

		try {
			const result = await this._modelRuntime.getAuth(model, { signal });
			if (!result) return { model };
			const requestModel = result.auth.baseUrl ? { ...model, baseUrl: result.auth.baseUrl } : model;
			return {
				model: requestModel,
				apiKey: result.auth.apiKey,
				headers: withoutDeletedHeaders(result.auth.headers),
				env: result.env,
			};
		} catch {
			signal?.throwIfAborted();
			return { model };
		}
	}

	private _boundToolContent(content: ToolResultMessage["content"], signal?: AbortSignal) {
		return boundToolResultContent(
			content,
			join(this.sessionManager.getSessionDir() || this._agentDir || getAgentDir(), "tool-output"),
			signal,
		);
	}

	/**
	 * Install tool hooks once on the Agent instance.
	 *
	 * The callbacks read `this._extensionRunner` at execution time, so extension reload swaps in the
	 * new runner without reinstalling hooks. Extension-specific tool wrappers are still used to adapt
	 * registered tool execution to the extension context. Tool call and tool result interception now
	 * happens here instead of in wrappers.
	 */
	private _installAgentToolHooks(): void {
		this.agent.transformToolResult = (content, signal) => this._boundToolContent(content, signal);
		this.agent.onToolExecutionStarted = this._trace.onToolStarted;

		this.agent.beforeToolCall = async ({ toolCall, args }) => {
			if (this.isTaskStopped()) {
				return {
					block: true,
					terminate: true,
					stopTurn: true,
					blockedBy: "task_stop_pending",
					reason: "Task is stopped. Tool execution is blocked until the user resumes the task.",
				};
			}
			const runner = this._extensionRunner;
			if (!runner.hasHandlers("tool_call")) {
				return undefined;
			}

			try {
				return await runner.emitToolCall({
					type: "tool_call",
					toolName: toolCall.name,
					toolCallId: toolCall.id,
					input: args as Record<string, unknown>,
				});
			} catch (err) {
				if (err instanceof Error) {
					throw err;
				}
				throw new Error(`Extension failed, blocking execution: ${String(err)}`);
			}
		};

		this.agent.afterToolCall = async ({ toolCall, args, result, isError }) => {
			const runner = this._extensionRunner;
			const hookResult = runner.hasHandlers("tool_result")
				? await runner.emitToolResult({
						type: "tool_result",
						toolName: toolCall.name,
						toolCallId: toolCall.id,
						input: args as Record<string, unknown>,
						content: result.content,
						details: result.details,
						isError,
						usage: result.usage,
					})
				: undefined;

			const content = hookResult?.content ?? result.content ?? [];
			// Runs after the extension hook so images injected or replaced by extensions are normalized too.
			const normalizedContent = await normalizeToolResultImages(content, {
				autoResizeImages: this.settingsManager.getImageAutoResize(),
			});
			const details = hookResult?.details ?? result.details;
			const finalIsError = hookResult?.isError ?? isError;
			const view = this._getLiveContext()?.boundReadOutput(
				{ toolName: toolCall.name, args, content: normalizedContent, isError: finalIsError, details },
				this._cwd,
			);
			// Images leave the result here, before events, the loop context or agent state hold them:
			// the session's attachment store keeps the bytes, history keeps a reference.
			const finalContent = this._attachImages(view?.content ?? normalizedContent);
			const viewDetails =
				view && (details == null || (typeof details === "object" && !Array.isArray(details)))
					? {
							...(details as Record<string, unknown> | undefined),
							truncation: undefined,
							stepTruncated: undefined,
							liveContextRead: { kind: view.kind },
						}
					: details;
			// Details may copy the content, images included (an MCP tool keeps its raw result).
			const attachedDetails =
				this.sessionManager.getImageAttachmentStore()?.attachDetails(viewDetails) ?? viewDetails;
			// Details are persisted with the result; bound what a producer copied into them.
			const finalDetails = boundToolResultDetails(attachedDetails);

			if (!hookResult && finalContent === content && finalDetails === viewDetails) {
				return undefined;
			}

			return {
				content: finalContent,
				details: finalDetails,
				isError: finalIsError,
				usage: hookResult?.usage,
			};
		};
	}

	/**
	 * Keep a request's images within the offload budget (see `image-offload.ts`):
	 * occurrences the branch already offloaded become notes, and when the rest
	 * still exceed the budget a new batch of the oldest is recorded first, so
	 * this and every later request leave them out. Never fails a request.
	 */
	private _withImageOffload<T extends Context>(context: T): T {
		try {
			const hasImages = context.messages.some(
				(message) =>
					(message.role === "user" || message.role === "toolResult") &&
					typeof message.content !== "string" &&
					message.content.some((block) => block.type === "image"),
			);
			if (!hasImages) return context;
			const path = (image: ImageContent) =>
				image.attachment ? imageAttachmentPath(image as AttachedImageContent) : undefined;
			const offloaded = offloadedImageOccurrences(this.sessionManager.getBranch());
			// A stored file that is gone becomes a note too, instead of failing every later request.
			const omitted = new Set([...offloaded, ...missingImageOccurrences(context.messages, offloaded, path)]);
			// Summaries run inside compaction and branch navigation; only the agent's own requests record a batch.
			const chosen =
				this.isCompacting || this._branchSummaryAbortController
					? []
					: selectImageOffload(context.messages, omitted);
			if (chosen.length > 0) {
				this.sessionManager.appendCustomEntry(IMAGE_OFFLOAD_ENTRY, { version: 1, occurrences: chosen });
				for (const occurrence of chosen) omitted.add(occurrence);
			}
			const messages = projectOffloadedImages(context.messages, omitted, path);
			return messages === context.messages ? context : { ...context, messages };
		} catch {
			// Offload only saves room; a failure to record it must not cost the request.
			return context;
		}
	}

	/** Move inline images of tool output into the session's attachment store; the same array when there are none. */
	private _attachImages<T extends TextContent | ImageContent>(content: T[]): T[] {
		const store = this.sessionManager.getImageAttachmentStore();
		return store ? store.attachContent(content) : content;
	}

	/**
	 * Hold the persisted copy of a message the session just wrote.
	 *
	 * Persistence can change what a message is: images move into the attachment
	 * store, and a custom message's entry records the moment it was written, which
	 * is what a reopened runtime replays. Only an object the state holds is replaced.
	 */
	private _adoptStoredMessage(original: AgentMessage, entryId: string): void {
		const entry = this.sessionManager.getEntry(entryId);
		// A custom message is the entry it was written as, whichever side of the
		// clock it came from.
		if (original.role === "custom") original.entryId = entryId;
		const stored =
			entry?.type === "message"
				? entry.message
				: entry?.type === "custom_message" && original.role === "custom"
					? { ...original, content: entry.content, timestamp: Date.parse(entry.timestamp), entryId }
					: undefined;
		if (!stored || stored === original) return;
		if (
			entry?.type === "custom_message" &&
			original.role === "custom" &&
			entry.content === original.content &&
			original.timestamp === stored.timestamp
		) {
			return;
		}
		const messages = this.agent.state.messages;
		const index = messages.lastIndexOf(original);
		if (index < 0) return;
		const next = messages.slice();
		next[index] = stored as AgentMessage;
		this.agent.state.messages = next;
	}

	private async _compactBeforeNextAssistantResponse(context: AgentContext): Promise<AgentContext> {
		if (this.isTaskStopped()) return context;
		const model = this.model;

		if (
			!model ||
			this._blocksNativeThreshold() ||
			model.contextWindow <= 0 ||
			!shouldCompact(
				this._workingContextTokens(context),
				model.contextWindow,
				this._triggerCompactionSettings(model),
			)
		) {
			return context;
		}

		await this._runAutoCompaction("threshold", false);
		return {
			...context,
			messages: this.agent.state.messages.slice(),
		};
	}

	/**
	 * Run automatic CLM maintenance or native threshold compaction for the request about to be sent.
	 * Returns the input context unless native compaction rebuilt canonical state.
	 */
	private async _compactForRequest(context: AgentContext, signal?: AbortSignal): Promise<AgentContext> {
		// While paused, skip measurement too: a persistent estimator fault must stop being retried.
		if (this.isTaskStopped() || this._thresholdCompactionPaused()) return context;
		const previousCompaction = getLatestCompactionEntry(this.sessionManager.getBranch())?.id;
		// The model and attempt identity the request will use; a maintenance fault is counted against it.
		const model = this.model;
		const attemptFingerprint = model ? this._thresholdCompactionFingerprint(model) : undefined;
		try {
			const automatic = await this._runAutomaticClm(context, signal);
			if (this.isTaskStopped()) return context;
			if (!automatic?.attempted) {
				if (
					model &&
					model.contextWindow > 0 &&
					!this._blocksNativeThreshold() &&
					shouldCompact(
						this._workingContextTokens(context),
						model.contextWindow,
						this._triggerCompactionSettings(model),
					)
				) {
					if (!this.isTaskStopped()) await this._runAutoCompaction("threshold", false);
				}
			}
		} catch (error) {
			// Maintenance is optional for this request: send it as-is, and let overflow recovery cover a
			// request that does not fit. _runAutoCompaction reports its own failures.
			if (!signal?.aborted) this._recordMaintenanceFault(error, model, attemptFingerprint);
		}
		// Only native compaction rebuilds canonical state. Otherwise keep the loop context
		// while CLM overlays its existing prefix.
		if (getLatestCompactionEntry(this.sessionManager.getBranch())?.id === previousCompaction) return context;
		return { ...context, messages: this.agent.state.messages.slice() };
	}

	private _installBeforeModelRequestCompaction(): void {
		const previous = this.agent.beforeModelRequest;
		this.agent.beforeModelRequest = async (request, signal) => {
			let context = request.context;
			const checked = this._checkedInitialRequest;
			this._checkedInitialRequest = undefined;
			const alreadyChecked =
				request.phase === "initial" &&
				checked !== undefined &&
				context.messages.length === checked.messageCount &&
				context.messages.at(-1) === checked.lastMessage &&
				// Same model object: a registry refresh replaces it even for the same id (e.g. a new window).
				this.model === checked.model;
			if (this._usesTriggerPolicyV2() && !alreadyChecked && !signal?.aborted) {
				context = await this._compactForRequest(context, signal);
			}
			const previousUpdate = await previous?.({ ...request, context }, signal);
			// A model/thinking-only update from a chained hook must not drop the compacted context.
			const nextContext = previousUpdate?.context ?? context;
			if (!previousUpdate && nextContext === request.context) return undefined;
			return { ...previousUpdate, context: nextContext };
		};
	}

	// =========================================================================
	// Tool search / deferred tool loading
	// =========================================================================

	private _toolSearchResolution(): {
		capability: ReturnType<typeof resolveToolSearchCapability>;
		supportsToolCall: boolean;
	} {
		const model = this.model;
		return {
			capability: model ? resolveToolSearchCapability(model) : { protocolSupported: false, defaultEnabled: false },
			supportsToolCall: true,
		};
	}

	private _toolSearchControlHost(): ToolSearchControlHost {
		return {
			context: () => this._lastToolSearchRequestContext ?? this._currentToolSearchContext(),
			readLatest: () => this._readToolSearchLiveView(),
			waitForPending: (servers, timeoutMs, signal) => this._waitForToolSearchPending(servers, timeoutMs, signal),
			takeDeferredRejection: (toolCallId) => {
				const rejection = this._deferredToolCallRejections.get(toolCallId);
				if (rejection === undefined) return undefined;
				this._deferredToolCallRejections.delete(toolCallId);
				return rejection;
			},
		};
	}

	private _convertBaseOne(message: AgentMessage): Message[] {
		const convert = this._baseConvertToLlm ?? convertToLlm;
		const result = convert([message]);
		if (result instanceof Promise) {
			throw new Error("Tool search requires a synchronous base convertToLlm.");
		}
		return result;
	}

	private _toolSearchEntriesFromAgentMessages(messages: readonly AgentMessage[]): ToolSearchEntry[] {
		const converted = new Map<AgentMessage, Message[]>();
		for (const message of messages) {
			if (!converted.has(message)) converted.set(message, this._convertBaseOne(message));
		}
		return agentMessagesToToolSearchEntries(messages, (message) => converted.get(message) ?? []);
	}

	private _toolSearchDefinitionByExposedName(name: string): ToolDefinition | undefined {
		const direct = this._toolDefinitions.get(name)?.definition;
		if (direct) return direct;
		for (const { definition } of this._toolDefinitions.values()) {
			if (definition.aliases?.includes(name)) return definition;
		}
		return undefined;
	}

	private _toolSearchToolContracts(): ToolSearchToolContract[] {
		const contracts: ToolSearchToolContract[] = [];
		for (const tool of this.agent.state.tools) {
			const definition = this._toolSearchDefinitionByExposedName(tool.name);
			if (!definition) continue;
			const providerNative = (definition as { providerNative?: boolean }).providerNative === true;
			contracts.push({
				name: definition.name,
				description: definition.description,
				inputSchema: definition.parameters,
				...(definition.aliases?.length ? { aliases: definition.aliases } : {}),
				...(definition.searchHint !== undefined ? { searchHint: definition.searchHint } : {}),
				...(definition.mcpPresentation ? { mcpPresentation: definition.mcpPresentation } : {}),
				...(definition.shouldDefer !== undefined ? { shouldDefer: definition.shouldDefer } : {}),
				...(definition.alwaysLoad !== undefined ? { alwaysLoad: definition.alwaysLoad } : {}),
				...(providerNative ? { providerNative: true } : {}),
			});
		}
		return contracts;
	}

	private _getToolSearchMcpFacts(): {
		state: ToolSearchMcpState;
		sources: Record<string, string>;
		deniedTools?: readonly string[];
	} {
		const pending: string[] = [];
		const needsAuth: string[] = [];
		const failed: ToolSearchMcpState["failed"][number][] = [];
		const sources: Record<string, string> = {};
		let statuses: ReturnType<typeof getStepMcpStatuses> = [];
		try {
			statuses = getStepMcpStatuses(this.sessionManager);
		} catch {
			statuses = [];
		}
		for (const status of statuses) {
			if (status.status === "disabled") {
				sources[status.name] = "disabled";
				continue;
			}
			sources[status.name] = "configured";
			if (status.status === "connecting") pending.push(status.name);
			else if (status.status === "failed") {
				if (status.authRequired) needsAuth.push(status.name);
				else {
					failed.push({
						name: status.name,
						...(status.error ? { error: sanitizeMcpDiagnostic(status.error) } : {}),
					});
				}
			}
		}
		return {
			state: { pending, ...(needsAuth.length ? { needsAuth } : {}), failed },
			sources,
		};
	}

	private _buildToolSearchExposure(
		entries: readonly ToolSearchEntry[],
		mcpFacts = this._getToolSearchMcpFacts(),
	): ToolSearchExposure {
		const resolution = this._toolSearchResolution();
		return buildToolExposure({
			...resolution,
			mode: this._toolSearchMode,
			tools: this._toolSearchToolContracts(),
			entries,
			mcp: mcpFacts.state,
			isRegistered: (name) => this._toolDefinitions.has(name) || this._toolRegistry.has(name),
			mcpSources: mcpFacts.sources,
			deniedTools: mcpFacts.deniedTools,
		});
	}

	private _providerToolsForExposure(exposure: ToolSearchExposure): Tool[] {
		return exposure.tools.map((contract) => {
			const definition = this._toolSearchDefinitionByExposedName(contract.name);
			return {
				name: contract.name,
				description: contract.description ?? "",
				parameters: contract.inputSchema as Tool["parameters"],
				...(definition?.constrainedSampling !== undefined
					? { constrainedSampling: definition.constrainedSampling }
					: {}),
				...(contract.deferLoading === true ? { deferLoading: true as const } : {}),
			};
		});
	}

	private _projectToolSearchMessages(agentMessages: readonly AgentMessage[]): {
		exposure: ToolSearchExposure;
		messages: Message[];
		tools: Tool[];
	} {
		const entries = this._toolSearchEntriesFromAgentMessages(agentMessages);
		const exposure = this._buildToolSearchExposure(entries);
		const messages = toolSearchEntriesToMessages(exposure.entries, exposure.loadedToolCallIds);
		return { exposure, messages, tools: this._providerToolsForExposure(exposure) };
	}

	private _toolSearchEstimateProjection(
		agentMessages: readonly AgentMessage[],
	): { messages: Message[]; tools: Tool[] } | undefined {
		if (this._toolSearchMode === "off" && !hasToolSearchHistory(agentMessages)) return undefined;
		try {
			const projected = this._projectToolSearchMessages(agentMessages);
			return { messages: projected.messages, tools: projected.tools };
		} catch {
			return undefined;
		}
	}

	private _currentToolSearchContext(): ToolSearchExecutionContext {
		const entries = this._toolSearchEntriesFromAgentMessages(this.agent.state.messages);
		return this._buildToolSearchExposure(entries).context;
	}

	private _readToolSearchLiveView(): ToolSearchLiveView {
		const mcpFacts = this._getToolSearchMcpFacts();
		const entries = this._toolSearchEntriesFromAgentMessages(this.agent.state.messages);
		const exposure = this._buildToolSearchExposure(entries, mcpFacts);
		return {
			catalog: exposure.context.catalog,
			pending: mcpFacts.state.pending,
			failed: mcpFacts.state.failed,
		};
	}

	private async _waitForToolSearchPending(
		servers: readonly string[],
		timeoutMs: number,
		signal?: AbortSignal,
	): Promise<void> {
		const targets = new Set(servers);
		if (targets.size === 0) return;
		const deadline = Date.now() + Math.max(0, timeoutMs);
		while (!signal?.aborted) {
			let statuses: ReturnType<typeof getStepMcpStatuses> = [];
			try {
				statuses = getStepMcpStatuses(this.sessionManager);
			} catch {
				statuses = [];
			}
			if (!statuses.some((status) => status.status === "connecting" && targets.has(status.name))) return;
			const remaining = deadline - Date.now();
			if (remaining <= 0) return;
			await new Promise<void>((resolve) => {
				const finish = () => {
					clearTimeout(timer);
					signal?.removeEventListener("abort", finish);
					resolve();
				};
				const timer = setTimeout(finish, Math.min(100, remaining));
				signal?.addEventListener("abort", finish, { once: true });
			});
		}
	}

	private _toolSearchAnnouncementInput(entries: readonly ToolSearchEntry[], mcpFacts = this._getToolSearchMcpFacts()) {
		return {
			...this._toolSearchResolution(),
			mode: this._toolSearchMode,
			tools: this._toolSearchToolContracts(),
			entries,
			mcp: mcpFacts.state,
			isRegistered: (name: string) => this._toolDefinitions.has(name) || this._toolRegistry.has(name),
			mcpSources: mcpFacts.sources,
			deniedTools: mcpFacts.deniedTools,
		};
	}

	private _createToolSearchAnnouncementMessage(
		announcement: NonNullable<ReturnType<typeof buildToolSearchAnnouncement>>,
	): CustomMessage {
		return {
			role: "custom",
			customType: TOOL_SEARCH_ANNOUNCEMENT_TYPE,
			content: announcement.content,
			display: false,
			details: announcement.details,
			timestamp: Date.now(),
		};
	}

	private _installToolSearchAnnouncement(): void {
		const previous = this.agent.beforeModelRequest;
		this.agent.beforeModelRequest = async (request, signal) => {
			const previousCompaction = getLatestCompactionEntry(this.sessionManager.getBranch())?.id;
			const update = await previous?.(request, signal);
			if (this._toolSearchMode === "off") return update;
			const context = update?.context ?? request.context;
			// A compaction made by the previous hook already built its boundary announcement.
			if (getLatestCompactionEntry(this.sessionManager.getBranch())?.id !== previousCompaction) return update;
			const entries = this._toolSearchEntriesFromAgentMessages(context.messages);
			const announcement = buildToolSearchAnnouncement(this._toolSearchAnnouncementInput(entries));
			if (!announcement) return update;
			const message = this._createToolSearchAnnouncementMessage(announcement);
			this._appendCustomMessage(message);
			return {
				...(update ?? {}),
				context: { ...context, messages: [...context.messages, message] },
			};
		};
	}

	private _resolveToolSearchDeferredCalls(message: AssistantMessage): void {
		if (message.stopReason === "error" || message.stopReason === "aborted") return;
		// Extension replacements (and legacy session files) may carry plain string content.
		if (!Array.isArray(message.content)) return;
		const context = this._lastToolSearchRequestContext;
		let changed = false;
		const content = message.content.map((block) => {
			if (block.type !== "toolCall" || block.name !== DEFERRED_TOOL_CALL_NAME) return block;
			const resolved = resolveDeferredToolCall(block, context, {
				get: (name) => {
					const definition = this._toolSearchDefinitionByExposedName(name);
					if (!definition) return undefined;
					return (definition as { providerNative?: boolean }).providerNative === true
						? { providerNative: true }
						: {};
				},
			});
			if (resolved.error) {
				this._deferredToolCallRejections.set(block.id, resolved.error.message);
				return block;
			}
			if (resolved.call !== block) changed = true;
			return resolved.call;
		});
		if (changed) this._replaceMessageInPlace(message, { ...message, content });
	}

	private _commitToolSearchDelivery(message: AssistantMessage): void {
		const delivery = this._pendingToolSearchDelivery;
		this._pendingToolSearchDelivery = undefined;
		if (!delivery) return;
		if (message.stopReason === "error" || message.stopReason === "aborted") return;
		if (!message.content || message.content.length === 0) return;
		(message as AssistantMessage & { toolSearchDelivery?: ToolSearchDelivery }).toolSearchDelivery = delivery;
	}

	private _buildCompactionToolSearchMetadata(
		firstKeptEntryId: string | undefined,
	): CompactionToolSearchMetadata | undefined {
		if (this._toolSearchMode === "off") return undefined;
		const activeEntries = this._toolSearchEntriesFromAgentMessages(this.agent.state.messages);
		const preCompactDiscoveredTools = collectDiscoveredTools(activeEntries);
		const branchEntries = this.sessionManager.getBranch();
		const keptIndex = firstKeptEntryId ? branchEntries.findIndex((entry) => entry.id === firstKeptEntryId) : -1;
		const preservedMessages =
			keptIndex >= 0 ? branchEntries.slice(keptIndex).flatMap((entry) => sessionEntryToContextMessages(entry)) : [];
		const preservedEntries = this._toolSearchEntriesFromAgentMessages(preservedMessages);
		const isAvailable = (name: string) => this._toolDefinitions.has(name) || this._toolRegistry.has(name);
		const delivery = compactToolSearchDelivery(activeEntries, preservedEntries, isAvailable);
		return {
			...compactDiscoveryMetadata({ preCompactDiscoveredTools: [...preCompactDiscoveredTools] }),
			...(delivery ? { toolSearchDelivery: delivery } : {}),
		};
	}

	private _appendCompactionToolSearchAnnouncement(preCompactDiscoveredTools: ReadonlySet<string>): void {
		if (this._toolSearchMode === "off") return;
		const entries = this._toolSearchEntriesFromAgentMessages(this.agent.state.messages);
		const announcement = buildToolSearchAnnouncement(
			this._toolSearchAnnouncementInput(entries),
			preCompactDiscoveredTools,
		);
		if (!announcement) return;
		this._appendCustomMessage(this._createToolSearchAnnouncementMessage(announcement));
	}

	private _usesTriggerPolicyV2(): boolean {
		return this.settingsManager.getCompactionTriggerSettings().policy === "v2";
	}

	/**
	 * Compaction settings whose `reserveTokens` encodes the active automatic trigger, so
	 * `shouldCompact()` and CLM decisions fire above `resolveCompactionThreshold()` under v2.
	 * Only trigger decisions read this value; summary requests do not set an output cap.
	 */
	private _triggerCompactionSettings(model: Model<any>): CompactionSettings {
		const settings = this.settingsManager.getCompactionSettings();
		const trigger = this.settingsManager.getCompactionTriggerSettings();
		if (trigger.policy !== "v2") return settings;
		const threshold = resolveCompactionThreshold(model, trigger);
		if (threshold === undefined) return settings;
		return { ...settings, reserveTokens: model.contextWindow - threshold };
	}

	/** Automatic threshold maintenance pauses after repeated failures until a compaction succeeds. */
	private _thresholdCompactionPaused(fingerprint?: string): boolean {
		if (!this._usesTriggerPolicyV2()) return false;
		const key = fingerprint ?? (this.model ? this._thresholdCompactionFingerprint(this.model) : undefined);
		if (!key) return false;
		// Only the attempt that failed is paused. A different summarizer, output cap,
		// window or thinking level gets its own chance, so the pause must not follow it.
		return (this._thresholdCompactionFailures.get(key) ?? 0) >= AUTO_COMPACTION_FAILURE_LIMIT;
	}

	/**
	 * Identity of an automatic threshold compaction attempt. Everything that decides
	 * whether the same request can succeed again is part of it: the summarizer, its
	 * output cap, the context window that sets the trigger, and the thinking level the
	 * summary request will use. Switching models to another key gets its own count;
	 * switching back resumes the original key's count.
	 */
	private _thresholdCompactionFingerprint(model: Model<any>, thinkingLevel?: ThinkingLevel): string {
		const effectiveThinking =
			thinkingLevel ??
			resolveCompactionThinkingLevel(model, this.thinkingLevel, this.settingsManager.getCompactionThinkingLevel());
		return [
			`${model.provider}/${model.id}`,
			`maxTokens=${model.maxTokens}`,
			`window=${model.contextWindow}`,
			`thinking=${effectiveThinking}`,
		].join("|");
	}

	/** Record a threshold-compaction failure against the snapshotted attempt fingerprint. */
	private _recordThresholdCompactionFailure(fingerprint: string, deterministic = false): void {
		const previous = this._thresholdCompactionFailures.get(fingerprint) ?? 0;
		// Refresh insertion order so recently active keys are kept over older ones.
		this._thresholdCompactionFailures.delete(fingerprint);
		// A deterministic failure (the recovery ladder is spent) cannot succeed on an
		// identical retry, so it saturates the budget instead of spending it one by one.
		this._thresholdCompactionFailures.set(fingerprint, deterministic ? AUTO_COMPACTION_FAILURE_LIMIT : previous + 1);
		while (this._thresholdCompactionFailures.size > MAX_THRESHOLD_COMPACTION_FAILURE_FINGERPRINTS) {
			const oldest = this._thresholdCompactionFailures.keys().next().value;
			if (oldest === undefined) break;
			this._thresholdCompactionFailures.delete(oldest);
		}
	}

	/** Clear recorded failure counts after a compaction or CLM edit succeeded. */
	private _clearThresholdCompactionFailures(): void {
		this._thresholdCompactionFailures.clear();
	}

	/**
	 * Record an unexpected throw while measuring or preparing automatic maintenance. It is persisted as a
	 * compaction failure diagnostic and counts toward the pause, so a persistent fault stops being retried.
	 */
	private _recordMaintenanceFault(
		error: unknown,
		model: Model<any> | undefined = this.model,
		fingerprint?: string,
	): void {
		const key = fingerprint ?? (model ? this._thresholdCompactionFingerprint(model) : undefined);
		if (key) this._recordThresholdCompactionFailure(key);
		try {
			this._recordCompactionFailure(error, "threshold", { model, fingerprint: key });
		} catch {
			// Callers must not throw; the counted failure above still bounds retries.
		}
	}

	private _installAgentNextTurnRefresh(): void {
		const previousPrepareNextTurnWithContext =
			this.agent.prepareNextTurnWithContext ??
			(this.agent.prepareNextTurn
				? async (_turn: PrepareNextTurnContext, signal?: AbortSignal) => await this.agent.prepareNextTurn?.(signal)
				: undefined);
		this.agent.prepareNextTurnWithContext = async (turn, signal) => {
			let context = turn.context;
			// Under v2 the before-request hook owns automatic compaction, after steering is injected.
			if (!this._usesTriggerPolicyV2()) {
				const previousCompaction = getLatestCompactionEntry(this.sessionManager.getBranch())?.id;
				const automatic = await this._runAutomaticClm(turn.context, signal);
				if (!automatic?.attempted) {
					context = await this._compactBeforeNextAssistantResponse(turn.context);
				} else if (getLatestCompactionEntry(this.sessionManager.getBranch())?.id !== previousCompaction) {
					// Only native compaction rebuilds canonical state. Keep the loop context
					// while CLM overlays its existing prefix.
					context = { ...turn.context, messages: this.agent.state.messages.slice() };
				}
			}
			const previousSnapshot = await previousPrepareNextTurnWithContext?.({ ...turn, context }, signal);
			const nextContext = previousSnapshot?.context ?? context;

			return {
				...previousSnapshot,
				context: {
					...nextContext,
					systemPrompt: this._systemPromptOverride ?? this._baseSystemPrompt,
					tools: this.agent.state.tools.slice(),
				},
				model: this.agent.state.model,
				thinkingLevel: this.agent.state.thinkingLevel,
			};
		};
	}

	/**
	 * Wrap the agent's `convertToLlm` with request-time lightweight context
	 * projection. Runs right before each model request, after the base
	 * AgentMessage -> Message conversion. The transcript is never modified, only
	 * the outgoing request messages.
	 *
	 * Two things happen here, and they differ in when they apply:
	 * - Oversized historical assistant replies are capped unconditionally. A reply
	 *   that filled its output budget with a loop is unsafe to replay at any
	 *   context size, so this is not subject to the projection setting.
	 * - Everything else is controlled by
	 *   `step.compaction.contextProjection = "lightweight-v1"`.
	 */
	private _installContextProjection(): void {
		const baseConvertToLlm = this.agent.convertToLlm;
		this._baseConvertToLlm = baseConvertToLlm;
		this.agent.convertToLlm = async (agentMessages: AgentMessage[]): Promise<Message[]> => {
			let llmMessages: Message[];
			let toolSearch: { exposure: ToolSearchExposure; tools: Tool[] } | undefined;
			if (this._toolSearchMode === "off" && !hasToolSearchHistory(agentMessages)) {
				this._lastToolSearchRequestContext = undefined;
				llmMessages = await baseConvertToLlm(agentMessages);
			} else {
				const converted = new Map<AgentMessage, Message[]>();
				for (const message of agentMessages) {
					if (!converted.has(message)) converted.set(message, await baseConvertToLlm([message]));
				}
				const entries = agentMessagesToToolSearchEntries(agentMessages, (message) => converted.get(message) ?? []);
				const exposure = this._buildToolSearchExposure(entries);
				this._lastToolSearchRequestContext = exposure.context;
				toolSearch = { exposure, tools: this._providerToolsForExposure(exposure) };
				llmMessages = toolSearchEntriesToMessages(exposure.entries, exposure.loadedToolCallIds);
			}
			// The cap follows the active model: a reply the model could legitimately
			// have produced is never shortened.
			const capped = capOversizedAssistantText(llmMessages, {
				maxChars: assistantTextCapFor(this.model?.maxTokens),
			});
			const finalMessages = this._projectLlmContext(agentMessages, capped);
			if (toolSearch) this._toolSearchExposures.set(finalMessages, toolSearch);
			return finalMessages;
		};
	}

	/** Apply lightweight projection to the outgoing LLM messages (fail-safe: never throws). */
	private _projectLlmContext(agentMessages: AgentMessage[], llmMessages: Message[]): Message[] {
		try {
			if (this.settingsManager.getContextProjectionMode() !== "lightweight-v1") return llmMessages;
			const contextWindow = this.model?.contextWindow ?? 0;
			if (contextWindow <= 0) return llmMessages;
			// Trigger on the unprojected context, preferring usage-derived token counts.
			const contextTokens = estimateContextTokens(agentMessages).tokens;
			// The projection protects its own recent window; compaction no longer retains a tail.
			const { messages: projected, stats } = projectContextForRequest(llmMessages, { contextWindow, contextTokens });
			if (stats.applied || stats.invariantViolation !== undefined) {
				this._emit({
					type: "context_projection",
					originalTokens: stats.originalTokens,
					projectedTokens: stats.projectedTokens,
					bytesRemoved: Math.max(0, stats.originalChars - stats.projectedChars),
					cutsByRule: stats.byRule,
					invariantsPassed: stats.invariantsPassed,
					invariantViolation: stats.invariantViolation,
				});
			}
			return projected;
		} catch {
			// convertToLlm must never throw; fall back to the unprojected messages.
			return llmMessages;
		}
	}

	private _getLiveContext(): LiveContextManager | undefined {
		if (this.settingsManager.getContextProjectionMode() !== "clm-v1") return undefined;
		this._liveContext ??= new LiveContextManager(this.sessionManager, { directory: this._agentDir });
		return this._liveContext;
	}

	private _nativeThresholdKey(): string {
		const boundary = [...this.sessionManager.getBranch()]
			.reverse()
			.find(
				(entry) =>
					entry.type === "message" ||
					entry.type === "compaction" ||
					entry.type === "branch_summary" ||
					(entry.type === "custom" && entry.customType === "step-live-context"),
			);
		return `${this.sessionId}:${this.model?.provider}/${this.model?.id}:${boundary?.id ?? "root"}:${digestMessages(this.agent.state.messages)}`;
	}

	private _blocksNativeThreshold(): boolean {
		return (
			this.settingsManager.getContextProjectionMode() === "clm-v1" &&
			this._nativeThresholdBoundary !== undefined &&
			this._nativeThresholdBoundary === this._nativeThresholdKey()
		);
	}

	/** Reuse only a proven unchanged actor prefix; request-local metadata stays historical data. */
	private _cachedClmContext(context: AgentContext): Context | undefined {
		const cached = this._lastClmRequest;
		const live = this._getLiveContext();
		const canonical = this.agent.state.messages;
		if (
			!cached ||
			!live ||
			cached.sessionId !== this.sessionId ||
			cached.modelKey !== `${this.model?.provider}/${this.model?.id}` ||
			cached.revision !== live.status().revision ||
			cached.sourceLength > canonical.length ||
			digestMessages(context.messages) !== digestMessages(canonical) ||
			digestMessages(canonical.slice(0, cached.sourceLength)) !== cached.sourceDigest
		)
			return undefined;
		const system = (context.systemPrompt ?? "") + live.guidance(this._liveContextGuidanceOptions());
		const tools = this.agent.state.tools.map(({ name, description, parameters }) => ({
			name,
			description,
			parameters,
		}));
		if (
			cached.context.systemPrompt !== system ||
			JSON.stringify(cached.context.tools ?? []) !== JSON.stringify(tools)
		)
			return undefined;
		const reused = JSON.parse(JSON.stringify(cached.context)) as Context;
		delete reused.estimatedInputTokens;
		reused.messages.push(...convertToLlm(canonical.slice(cached.sourceLength)));
		return reused;
	}

	/** Maintenance is a separate model request at a safe boundary, never a recursive task prompt. */
	private async _runAutomaticClm(
		context: AgentContext,
		signal?: AbortSignal,
		incoming: AgentMessage[] = [],
	): Promise<AutoClmResult | undefined> {
		const live = this._getLiveContext();
		const settings = this.settingsManager.getAutoClmSettings();
		const model = this.model;
		const interrupted = () =>
			this.isTaskStopped() ||
			this.agent.hasQueuedMessages() ||
			this.pendingMessageCount > 0 ||
			!this.settingsManager.getCompactionEnabled() ||
			!this.settingsManager.getAutoClmSettings().enabled ||
			this.settingsManager.getContextProjectionMode() !== "clm-v1" ||
			this.model?.provider !== model?.provider ||
			this.model?.id !== model?.id;
		if (
			!live ||
			!model ||
			!settings.enabled ||
			!this.settingsManager.getCompactionEnabled() ||
			this._manualClm ||
			this._autoClmAbortController ||
			this._blocksNativeThreshold() ||
			this._thresholdCompactionPaused() ||
			signal?.aborted ||
			interrupted()
		)
			return undefined;
		const tokens = this._workingContextTokens({ ...context, messages: [...context.messages, ...incoming] });
		const native = this._triggerCompactionSettings(model);
		if (
			tokens < settings.minContextTokens ||
			tokens >= model.contextWindow ||
			(!shouldCompact(tokens, model.contextWindow, native) &&
				(settings.softThresholdRatio === undefined || tokens < model.contextWindow * settings.softThresholdRatio))
		)
			return undefined;
		this._autoClm ??= new AutoClmController(this.sessionManager, live);
		const controller = new AbortController();
		this._autoClmAbortController = controller;
		let result: AutoClmResult;
		try {
			result = await this._autoClm.run({
				context,
				cachedContext: this._cachedClmContext(context),
				canonical: this.agent.state.messages,
				incoming,
				model,
				thinkingLevel: this.thinkingLevel,
				settings,
				reserveTokens: native.reserveTokens,
				stream: this.agent.streamFunction,
				resolveAuth: (maintenanceSignal) => this._getSummarizationRequestAuth(model, maintenanceSignal),
				onPayload: this.agent.onPayload,
				onResponse: this.agent.onResponse,
				controller,
				signal,
				isInterrupted: interrupted,
				currentCanonical: () => this.agent.state.messages,
				onStart: (reason) => this._emit({ type: "auto_clm_start", reason }),
			});
		} catch (error) {
			live.invalidate();
			result = {
				attempted: true,
				accepted: false,
				fallback: !signal?.aborted && !controller.signal.aborted && !interrupted(),
				reason: error instanceof Error ? error.message : String(error),
				requests: 0,
			};
		} finally {
			this._autoClmAbortController = undefined;
		}
		if (!result.attempted) return result;
		// An accepted CLM edit is a successful automatic maintenance; it ends a failure streak.
		if (result.accepted) this._clearThresholdCompactionFailures();
		if (result.outcome) this._emit({ type: "live_context", outcome: result.outcome });
		this._emit({ type: "auto_clm_end", result });
		if (result.fallback && !signal?.aborted && !interrupted()) {
			await this._runAutoCompaction("threshold", false);
		}
		return result;
	}

	private _workingContextTokens(context: AgentContext): number {
		const live = this._getLiveContext();
		if (!live) {
			const projected = this._toolSearchEstimateProjection(context.messages);
			const messages = projected ? (projected.messages as unknown as AgentMessage[]) : context.messages;
			const estimate = estimateContextTokens(messages);
			// The legacy trigger policy keeps its original measurement for a faithful rollback.
			if (!this._usesTriggerPolicyV2()) return estimate.tokens;
			const usageMessage = estimate.lastUsageIndex === null ? undefined : messages[estimate.lastUsageIndex];
			const compaction = getLatestCompactionEntry(this.sessionManager.getBranch());
			// Usage reported before the latest compaction measured the old, larger context;
			// trusting it would retrigger compaction immediately after one completed.
			const staleUsage =
				compaction !== null &&
				usageMessage?.role === "assistant" &&
				usageMessage.timestamp <= new Date(compaction.timestamp).getTime();
			if (estimate.lastUsageIndex !== null && !staleUsage) return estimate.tokens;
			// Without trustworthy usage, estimate everything the provider will receive: provider usage
			// includes the system prompt and tool schemas, so a message-only estimate would undercount.
			return (
				estimateMessagesTokens(messages) +
				estimateRequestOverheadTokens(
					projected ? { ...context, tools: projected.tools as unknown as AgentTool[] } : context,
				)
			);
		}
		const liveSource = live.project(context.messages);
		const projected = this._toolSearchEstimateProjection(liveSource);
		return live.estimate({
			systemPrompt: context.systemPrompt + live.guidance(this._liveContextGuidanceOptions()),
			messages: projected ? projected.messages : convertToLlm(liveSource),
			tools: projected ? projected.tools : context.tools,
		});
	}

	private _liveContextGuidanceOptions(): { automaticMaintenance: boolean } {
		return {
			automaticMaintenance:
				this.settingsManager.getCompactionEnabled() &&
				this.settingsManager.getAutoClmSettings().enabled &&
				!this._manualClm,
		};
	}

	private _installLiveContext(): void {
		const transform = this.agent.transformContext;
		const notices = new StableContextNotices();
		this.agent.transformContext = async (raw, signal) => {
			const live = this._getLiveContext();
			if (!live) return transform ? transform(raw, signal) : raw;
			let projected = live.project(raw);
			try {
				projected = await live.prepare(raw, this.agent.state.messages);
			} catch (error) {
				live.invalidate();
				this._emit({
					type: "live_context",
					outcome: {
						accepted: false,
						revision: live.status().revision,
						reason: `Could not prepare context mirror: ${error instanceof Error ? error.message : String(error)}`,
					},
				});
			}
			const messages = transform ? await transform(projected, signal) : projected;
			const notice = live.takeNotice();
			const guidanceOptions = this._liveContextGuidanceOptions();
			const pressureProjection = this._toolSearchEstimateProjection(messages);
			const pressure = live.budgetNotice(
				live.estimate({
					systemPrompt: this.systemPrompt + live.guidance(guidanceOptions),
					messages: pressureProjection ? pressureProjection.messages : convertToLlm(messages),
					tools: pressureProjection ? pressureProjection.tools : this.agent.state.tools,
				}),
				this.model?.contextWindow ?? 0,
				guidanceOptions,
			);
			return notices.project(messages, [...(notice ? [notice] : []), ...(pressure ? [pressure] : [])]);
		};
		const stream = this.agent.streamFunction;
		this._liveContextBaseStream = stream;
		this._liveContextStream = (model, requestContext, options) => {
			// Every request this agent makes passes here, whatever the projection mode.
			const toolSearch = this._toolSearchExposures.get(requestContext.messages);
			this._pendingToolSearchDelivery = toolSearch?.exposure.delivery;
			const withTools = toolSearch ? { ...requestContext, tools: toolSearch.tools } : requestContext;
			const context = this._withImageOffload(withTools);
			this._recordLastRequest(model, options);
			const live = this._getLiveContext();
			if (!live || this.isCompacting || this._branchSummaryAbortController) return stream(model, context, options);
			const request = {
				...context,
				systemPrompt: (context.systemPrompt ?? "") + live.guidance(this._liveContextGuidanceOptions()),
			};
			try {
				this._lastClmRequest = {
					sessionId: this.sessionId,
					modelKey: `${model.provider}/${model.id}`,
					revision: live.status().revision,
					sourceLength: this.agent.state.messages.length,
					sourceDigest: digestMessages(this.agent.state.messages),
					context: JSON.parse(
						JSON.stringify({
							...request,
							tools: request.tools?.map(({ name, description, parameters }) => ({
								name,
								description,
								parameters,
							})),
						}),
					) as Context,
				};
			} catch {
				// An uncacheable context must not prevent an ordinary model request.
				this._lastClmRequest = undefined;
			}
			return stream(
				model,
				{
					...request,
					estimatedInputTokens: live.recordRequest(request, `${model.provider}/${model.id}`),
				},
				options,
			);
		};
		this.agent.streamFunction = this._liveContextStream;
	}

	/**
	 * Remember the request that was just sent. Only the agent's own requests qualify: a summary or a
	 * branch summary sends a different prompt, and recording it would make the next compaction replay a
	 * prefix the conversation never wrote.
	 */
	private _recordLastRequest(model: Model<any>, options?: SimpleStreamOptions): void {
		if (this.isCompacting || this._branchSummaryAbortController) return;
		this._lastRequest = {
			sessionId: this.sessionId,
			provider: model.provider,
			model: model.id,
			at: Date.now(),
			thinkingLevel: options?.reasoning ?? "off",
			...(options?.thinkingBudgets ? { thinkingBudgets: options.thinkingBudgets } : {}),
		};
	}

	/**
	 * The conversation a compaction summary can replay, or undefined when a replay cannot hit the
	 * cache: another model wrote it, it is older than the provider's cache lifetime, or a request-time
	 * projection rewrites the bytes. Claude Code forks the conversation being summarized
	 * (`[...forkContextMessages, ...promptMessages]`), not the request that preceded it, and this is
	 * the same thing — built from the session on every call, so it always includes the newest turn
	 * and cannot describe a branch the user has left.
	 */
	private async _warmSummaryRequest(model: Model<any>, signal?: AbortSignal): Promise<WarmSummaryRequest | undefined> {
		const last = this._lastRequest;
		if (!last || last.sessionId !== this.sessionId || last.provider !== model.provider || last.model !== model.id) {
			return undefined;
		}
		// A replay only saves the system prompt and tool schemas while the provider still holds the
		// prefix. The lifetime belongs to the provider, not to one constant: Anthropic's ephemeral
		// cache is documented as five minutes, its `1h` variant as an hour, and the OpenAI-compatible
		// servers keep their own cache for as long as they keep it.
		const ttlMs = promptCacheTtlMs(model);
		if (ttlMs === 0 || Date.now() - last.at > ttlMs * WARM_SUMMARY_TTL_MARGIN) return undefined;
		if (this.settingsManager.getContextProjectionMode() !== "off") return undefined;
		try {
			const context = this.sessionManager.buildSessionContext();
			// The outgoing request runs the context hooks before converting; a replay that skipped them
			// would send bytes the provider never cached. With projection off, the live-context wrapper
			// passes straight through to the extension hooks.
			const transformed = this.agent.transformContext
				? await this.agent.transformContext(context.messages, signal)
				: context.messages;
			// The same conversion the outgoing request uses, so the replayed prefix matches it byte for
			// byte: the agent's convertToLlm also caps oversized replies.
			const converted = await this.agent.convertToLlm(transformed);
			const toolSearch = this._toolSearchExposures.get(converted);
			const projected = this._withImageOffload({
				messages: converted,
				...(toolSearch ? { tools: toolSearch.tools } : {}),
			});
			return {
				systemPrompt: this.systemPrompt,
				tools: toolSearch ? toolSearch.tools : this.agent.state.tools,
				messages: projected.messages,
				provider: model.provider,
				model: model.id,
				// Match the cached prefix's reasoning effort so the provider does not invalidate the
				// prompt cache at token 0; if that causes a length stop, summarizeWarmPrefix drops
				// reasoning via its thinking-off degradation step.
				thinkingLevel: last.thinkingLevel,
				...(last.thinkingBudgets ? { thinkingBudgets: last.thinkingBudgets } : {}),
			};
		} catch {
			// Replaying is an optimization; a projection failure must not cost the compaction.
			return undefined;
		}
	}

	getLiveContextStatus(): LiveContextStatus | undefined {
		const live = this._getLiveContext();
		if (!live) return undefined;
		live.project(this.agent.state.messages);
		return {
			...live.status(),
			tokens: this._workingContextTokens({
				systemPrompt: this.systemPrompt,
				messages: this.agent.state.messages,
				tools: this.agent.state.tools,
			}),
		};
	}

	private async _handleLiveContextCommand(name: string, args: string): Promise<boolean> {
		if (!LIVE_CONTEXT_COMMAND_NAMES.has(name)) return false;
		const ctx = this._extensionRunner.createCommandContext();
		const action = name === "clm-compact" ? "compact" : args.trim() || "status";
		if ((action === "on" || action === "off" || action === "reset" || action === "compact") && !this.isIdle) {
			ctx.ui.notify("Wait for the current run to settle before changing working context.", "warning");
			return true;
		}
		if (action === "on" || action === "off") {
			this._liveContext?.invalidate();
			this.settingsManager.applyOverrides({ compaction: { contextProjection: action === "on" ? "clm-v1" : "off" } });
			ctx.ui.notify(`CLM working context ${action === "on" ? "enabled" : "disabled"} for this session.`, "info");
			return true;
		}
		const live = this._getLiveContext();
		if (!live) {
			ctx.ui.notify("CLM is off. Use /clm on or --context-projection clm-v1.", "info");
			return true;
		}
		live.project(this.agent.state.messages);
		if (action === "compact") {
			const instructions = name === "clm-compact" ? args.trim() : "";
			await live.prepare(this.agent.state.messages);
			const index = readFileSync(live.status().indexPath, "utf8");
			const recipe = [
				"Example atomic body replacement in a Python-capable shell (equivalent code in another available runtime is fine):",
				"from pathlib import Path",
				"import re",
				`p = Path(${JSON.stringify(live.status().path)})`,
				'replacements = {"ID_FROM_INDEX": "Your concise summary preserving exact useful findings"}',
				'text = p.read_bytes().decode("utf-8")',
				String.raw`parts = re.split(r"(?m)(^\[\[CTX_TURN [^\n]*\]\]\n)", text)`,
				"seen = set()",
				"for i in range(1, len(parts), 2):",
				'    key = re.search(r" id=([A-Za-z0-9-]+) ", parts[i]).group(1)',
				"    if key in replacements:",
				'        assert "protected=false" in parts[i]',
				String.raw`        parts[i + 1] = replacements[key] + ("\n\n" if i + 2 < len(parts) else "")`,
				"        seen.add(key)",
				"assert seen == set(replacements), 'Re-read the index if selected IDs changed'",
				'p.write_bytes("".join(parts).encode("utf-8"))',
				"print('Updated', len(seen), 'context blocks')",
			].join("\n");
			const previousStop = this.agent.shouldStopAfterTurn;
			let currentTurn: AssistantMessage | undefined;
			let acceptedTurn: AssistantMessage | undefined;
			let acceptedRevision: number | undefined;
			const stopAfterEdit: NonNullable<Agent["shouldStopAfterTurn"]> = async (turn, signal) => {
				const previousResult = await previousStop?.(turn, signal);
				return previousResult === true || turn.message === acceptedTurn;
			};
			this.agent.shouldStopAfterTurn = stopAfterEdit;
			this._manualClm = true;
			const unsubscribe = this.subscribe((event) => {
				if (event.type === "turn_end" && event.message.role === "assistant") currentTurn = event.message;
				if (event.type !== "live_context" || !event.outcome.accepted || acceptedTurn) return;
				acceptedTurn = currentTurn;
				acceptedRevision = event.outcome.revision;
				// The active loop has captured stopAfterEdit; queued user continuations
				// must use the caller's original policy when they start a new loop.
				if (this.agent.shouldStopAfterTurn === stopAfterEdit) this.agent.shouldStopAfterTurn = previousStop;
			});
			try {
				await this.prompt(
					`Organize your working context using the current index below. The conversation is already in context; no preliminary mirror read is needed. Select useful reductions and make one atomic batched edit of ${JSON.stringify(live.status().path)} with ordinary tools. Read and write the current file inside the same tool call, preserving metadata and headers. Retain the user's requirements, exact findings, failed approaches and remaining work. Keep protected messages and tool-call groups intact. Use actual IDs and your own summaries in the example. Once an edit is accepted, finish briefly. If no useful safe edit is available, explain that briefly.${instructions ? ` Additional guidance: ${instructions}` : ""}\n\n${index}\n\n${recipe}`,
					{ expandPromptTemplates: false },
				);
			} finally {
				this._manualClm = false;
				unsubscribe();
				if (this.agent.shouldStopAfterTurn === stopAfterEdit) this.agent.shouldStopAfterTurn = previousStop;
			}
			if (acceptedRevision !== undefined)
				ctx.ui.notify(`Working context revision ${acceptedRevision} accepted.`, "info");
		} else if (action === "reset") {
			live.reset();
			ctx.ui.notify("Working context reset. The next request uses the current session history.", "info");
		} else if (action === "diff") {
			ctx.ui.notify(live.diff(), "info");
		} else if (action === "status") {
			const status = this.getLiveContextStatus()!;
			ctx.ui.notify(
				`CLM revision ${status.revision}; ~${status.tokens} context tokens.\nIndex: ${status.indexPath}\nMirror: ${status.path}\nArchive: ${status.archiveDirectory}`,
				"info",
			);
		} else ctx.ui.notify("Usage: /clm [status|on|off|diff|reset] or /clm-compact [instructions]", "warning");
		return true;
	}

	// =========================================================================
	// Event Subscription
	// =========================================================================

	/** Append a custom entry through the same persistence and public-event path as extensions. */
	private _appendEntry(customType: string, data?: unknown): void {
		const entryId = this.sessionManager.appendCustomEntry(customType, data);
		const entry = this.sessionManager.getEntry(entryId);
		if (entry) this._emit({ type: "entry_appended", entry });
	}

	/** Emit an event to all listeners */
	private _emit(event: AgentSessionEvent): void {
		for (const l of this._eventListeners) {
			l(event);
		}
		if (event.type === "task_stop") {
			void this._extensionRunner.emit(event).catch((error: unknown) => {
				this._extensionErrorListener?.({
					extensionPath: "task-stop-state",
					event: event.type,
					error: error instanceof Error ? error.message : String(error),
					stack: error instanceof Error ? error.stack : undefined,
				});
			});
		}
	}

	private _emitQueueUpdate(): void {
		this._emit({
			type: "queue_update",
			steering: [...this._steeringMessages],
			followUp: [...this._followUpMessages],
		});
	}

	private _recordCompactionFailure(
		error: unknown,
		reason: "manual" | "threshold" | "overflow",
		context?: { model?: Model<any>; fingerprint?: string },
	): string {
		const settings = this.settingsManager.getCompactionSettings();
		const retry = this.settingsManager.getRetrySettings();
		const message = redactSecretString(error instanceof Error ? error.message : String(error));
		const rawDiagnostics = error instanceof SummaryFailure ? error.diagnostics : undefined;
		const diagnostics =
			rawDiagnostics && context?.fingerprint && !rawDiagnostics.fingerprint
				? { ...rawDiagnostics, fingerprint: context.fingerprint }
				: rawDiagnostics;
		const model = context?.model ?? this.model;
		const configuration = `Compaction settings: reserveTokens=${settings.reserveTokens}, thinkingLevel=${settings.thinkingLevel}, summaryTargetTokens=${settings.summaryTargetTokens}; ${formatRetryPolicy(retry)}; configurationSource=unknown.`;
		const request = diagnostics
			? formatSummaryDiagnostics(diagnostics)
			: `Selected model (request not observed): provider=${model?.provider ?? "unknown"}, model=${model?.id ?? "unknown"}, contextWindow=${model?.contextWindow ?? "unknown"}, model.maxTokens=${model?.maxTokens ?? "unknown"}${context?.fingerprint ? `, fingerprint=${context.fingerprint}` : ""}.`;
		let result = redactSecretString(`${message}\n${request}\n${configuration}`);
		try {
			this.sessionManager.appendCustomEntry("step-compaction-failure", {
				version: 1,
				reason,
				errorMessage: message,
				diagnostics,
				...(context?.fingerprint ? { fingerprint: context.fingerprint } : {}),
				settings: {
					reserveTokens: settings.reserveTokens,
					thinkingLevel: settings.thinkingLevel,
					summaryTargetTokens: settings.summaryTargetTokens,
				},
				retry: { enabled: retry.enabled, maxRetries: retry.maxRetries, baseDelayMs: retry.baseDelayMs },
				configurationSource: "unknown",
			});
		} catch {
			result += "\nCould not persist compaction diagnostics; original failure retained.";
		}
		return result;
	}

	private async _emitSessionCompactFailed(event: Omit<SessionCompactFailedEvent, "type">): Promise<void> {
		if (this._extensionRunner.hasHandlers("session_compact_failed")) {
			await this._extensionRunner.emit({ type: "session_compact_failed", ...event });
		}
	}

	private _getIdleWaitPromise(): Promise<void> {
		if (!this._idleWaitPromise) {
			this._idleWaitPromise = new Promise((resolve) => {
				this._resolveIdleWait = resolve;
			});
		}
		return this._idleWaitPromise;
	}

	private _resolveIdleWaitIfIdle(): void {
		if (this._isAgentRunActive || !this._resolveIdleWait) {
			return;
		}
		const resolve = this._resolveIdleWait;
		this._idleWaitPromise = undefined;
		this._resolveIdleWait = undefined;
		resolve();
	}

	private async _emitAgentSettled(aborted = false): Promise<void> {
		this._isAgentRunActive = false;
		// A run that never journaled its prompt (aborted during maintenance) leaves
		// nothing to protect; the previous input stays the latest one.
		this._runInputPending = false;
		// Capture and clear before notifying: a listener may start the next run, and
		// that run must not inherit this one's failure.
		const failure = this._runFailure;
		this._runFailure = undefined;
		// Close the turn before listeners run: one of them may start the next turn.
		this._trace.onRunSettled(failure !== undefined, aborted);
		try {
			const settled: Extract<AgentSessionEvent, { type: "agent_settled" }> = {
				type: "agent_settled",
				...(failure ? { failure } : {}),
				...(aborted ? { aborted: true } : {}),
			};
			await this._extensionRunner.emit(settled);
			this._emit(settled);
		} finally {
			this._resolveIdleWaitIfIdle();
		}
	}

	// Track last assistant message for auto-compaction check
	private _lastAssistantMessage: AssistantMessage | undefined = undefined;
	/** Whether a thinking-only or missing-response turn may start one recovery continuation. */
	private _incompleteTurnRecoveryEnabled = true;
	/**
	 * Consecutive incomplete turns. Any actionable turn, or any user input, resets
	 * it, so one transient empty response in a long autonomous run recovers while a
	 * model that keeps producing nothing cannot loop.
	 */
	private _incompleteTurnStreak = 0;
	/** Run-level failure the transcript cannot express; reported on `agent_settled`. */
	private _runFailure: AgentRunFailure | undefined = undefined;
	/** Last automatic-compaction failure detail, used to explain a failed incomplete-turn recovery. */
	private _lastAutoCompactionFailure: string | undefined = undefined;
	/** Session entry the last assistant message was persisted as, for pairing a recovery. */
	private _lastAssistantEntryId: string | undefined = undefined;
	/** What the session writes about how it ran (tool calls, turns, thinking, requests); see `execution-trace.ts`. */
	private readonly _trace: SessionExecutionTrace;
	/** Queue reports from this session's model-fetch wrappers; disconnected on dispose. */
	private readonly _modelQueue: ModelQueueChannel | undefined;
	private readonly _requestTeardowns: RequestTeardowns | undefined;
	/** Recovery prompt selected at the end of a turn and waiting for its continuation to start. */
	private _pendingIncompleteTurnRecovery: CustomMessage | undefined = undefined;

	/** Internal handler for agent events - shared by subscribe and reconnect */
	private _handleAgentEvent = async (event: AgentEvent, signal?: AbortSignal): Promise<void> => {
		// Record tool timing before anything else awaits: the entries carry the loop's
		// own timestamps, and writing the end first keeps it ahead of the result message.
		this._trace.onAgentEvent(event, signal?.aborted === true);

		// When a user message starts, check if it's from either queue and remove it BEFORE emitting
		// This ensures the UI sees the updated queue state
		if (event.type === "message_start" && event.message.role === "user") {
			if (this._queuedFromUser.has(event.message)) {
				try {
					this.resumeTask();
				} catch {
					// Resume marker persistence is reported by resumeTask; the latch stays closed.
				}
			}
			this._overflowRecoveryAttempted = false;
			// User input is a new attempt and the run's outcome is theirs to decide: a
			// run that recovered once must not turn the next empty response into a
			// terminal failure, and an earlier empty turn is no longer the outcome.
			this._incompleteTurnStreak = 0;
			this._runFailure = undefined;
			// Blank text is a real queue key: an image-only message is queued under "".
			const messageText = contentText(event.message.content, "");
			// Check steering queue first
			const steeringIndex = this._steeringMessages.indexOf(messageText);
			this._trace.onUserMessageStart(steeringIndex !== -1);
			if (steeringIndex !== -1) {
				this._steeringMessages.splice(steeringIndex, 1);
				this._emitQueueUpdate();
			} else {
				// Check follow-up queue
				const followUpIndex = this._followUpMessages.indexOf(messageText);
				if (followUpIndex !== -1) {
					this._followUpMessages.splice(followUpIndex, 1);
					this._emitQueueUpdate();
				}
			}
		}

		// Let message_end handlers replace content first. Classification and every
		// later consumer must describe the message that is actually persisted.
		await this._emitExtensionEvent(event, signal);

		if (event.type === "message_end" && event.message.role === "assistant") {
			this._resolveToolSearchDeferredCalls(event.message as AssistantMessage);
			this._commitToolSearchDelivery(event.message as AssistantMessage);
			this._classifyAssistantTurn(event.message as AssistantMessage);
		}

		// Notify all listeners
		this._emit(event.type === "agent_end" ? { ...event, willRetry: this._willRetryAfterAgentEnd(event) } : event);

		// Handle session persistence
		if (event.type === "message_end") {
			// Check if this is a custom message from extensions
			if (event.message.role === "custom") {
				// Persist as CustomMessageEntry
				const entryId = this.sessionManager.appendCustomMessageEntry(
					event.message.customType,
					event.message.content,
					event.message.display,
					event.message.details,
					event.message.timestamp,
				);
				this._adoptStoredMessage(event.message, entryId);
				this._trace.onCustomMessagePersisted(entryId, event.message.customType, this._isAgentRunActive);
			} else if (
				event.message.role === "user" ||
				event.message.role === "assistant" ||
				event.message.role === "toolResult"
			) {
				// Regular LLM message - persist as SessionMessageEntry
				const entryId = this.sessionManager.appendMessage(event.message);
				this._adoptStoredMessage(event.message, entryId);
				// The run's own prompt has arrived: the previous input is no longer latest.
				if (event.message.role === "user") {
					this._runInputPending = false;
					// The pre-expansion line this prompt carried, for `/undo`. A
					// state-only entry: it never enters model context.
					const original = this._promptInputOriginals.get(event.message);
					if (original) this.sessionManager.appendCustomEntry(PROMPT_INPUT_TYPE, { entryId, text: original.text });
					this._trace.onUserMessagePersisted(entryId, contentText(event.message.content, ""), AUTO_RESUME_PROMPT);
				}
				// The entry id lets a later recovery message name the turn it answers.
				if (event.message.role === "assistant") {
					this._lastAssistantEntryId = entryId;
					const provenance = this._trace.onReplyPersisted(event.message as AssistantMessage, entryId);
					if (provenance && this._extensionRunner?.hasHandlers("usage_recorded"))
						await this._extensionRunner.emit({ type: "usage_recorded", entryId, provenance });
				}
			}
			// Other message types (bashExecution, compactionSummary, branchSummary) are persisted elsewhere

			// Track assistant message for auto-compaction (checked on agent_end)
			if (event.message.role === "assistant") {
				this._lastAssistantMessage = event.message;
				this._getLiveContext()?.observeUsage(event.message);

				const assistantMsg = event.message as AssistantMessage;
				if (assistantMsg.stopReason !== "error" && assistantMsg.stopReason !== "length") {
					this._overflowRecoveryAttempted = false;
				}

				// Reset retry counter immediately on successful assistant response
				// This prevents accumulation across multiple LLM calls within a turn
				if (assistantMsg.stopReason !== "error" && this._retryAttempt > 0) {
					this._emit({
						type: "auto_retry_end",
						success: true,
						attempt: this._retryAttempt,
					});
					this._retryAttempt = 0;
					this._rateLimitRetryAttempt = 0;
					this._retryWindowStartedAt = undefined;
				}
			}
		}

		// A turn ends after its assistant message and every tool result has been appended,
		// so this is the first point in the run where a context-only custom message can be
		// inserted without landing between a tool call and its result. Flushing after the
		// extension and listener dispatch above also picks up messages that turn_end
		// handlers queued.
		if (event.type === "turn_end") {
			this._flushPendingCustomMessages();
			const outcome = await this._getLiveContext()?.accept(
				this.agent.state.messages,
				signal ?? this._agentRunAbortController?.signal,
			);
			if (outcome?.accepted) this._clearThresholdCompactionFailures();
			if (outcome) this._emit({ type: "live_context", outcome });
		}
	};

	/**
	 * Record the turn's structural classification on the message.
	 *
	 * The classification is re-derived after extension `message_end` replacement,
	 * so it always describes the message that is persisted. The provider's stop
	 * reason is left untouched: only the diagnostic and `incomplete` describe the
	 * outcome, and consumers that map a run to success read
	 * `assistantTerminalFailure()`.
	 */
	private _classifyAssistantTurn(message: AssistantMessage): void {
		const reason = classifyIncompleteAssistantTurn(message);
		// A turn that hit the output limit with nothing actionable is terminal: no
		// recovery prompt can help, and replaying it would resend whatever filled
		// the budget. Classify it so the persisted message says what happened.
		const truncated = reason === undefined && isTruncatedWithoutOutput(message);
		// Always describe the message that is persisted, even when this host owns
		// completion: `incomplete` is a property of the turn, not of our policy.
		message.incomplete = reason ?? (truncated ? "truncated_without_output" : undefined);
		if (truncated) {
			recordIncompleteTurn(message, "truncated_without_output", {
				streak: this._incompleteTurnStreak + 1,
				maxAttempts: INCOMPLETE_TURN_RECOVERY_ATTEMPTS,
			});
			this._recordIncompleteRunFailure(
				"truncated_without_output",
				`${INCOMPLETE_TURN_MESSAGES.truncated_without_output} Raise the model's max output, or ask for the work in smaller pieces.`,
			);
			return;
		}
		if (!reason) {
			// Only real progress refills the budget and resolves the run. An error, an
			// abort, or a truncated turn also fails to classify as incomplete, but
			// counting it as progress is what would let "empty, error, empty, error"
			// recover forever.
			if (turnMadeProgress(message)) {
				this._incompleteTurnStreak = 0;
				this._runFailure = undefined;
			}
			return;
		}
		const overflowKind = this._getOverflowKind(message);
		// Record the classification on the message here, before it is persisted, so
		// the diagnostic survives a reload. A later decision must not edit a message
		// the transcript already holds.
		recordIncompleteTurn(message, reason, {
			streak: this._incompleteTurnStreak + 1,
			maxAttempts: INCOMPLETE_TURN_RECOVERY_ATTEMPTS,
			details: { ...(overflowKind ? { overflowKind } : {}) },
		});
		if (!this._incompleteTurnRecoveryEnabled) {
			// The host owns completion: it decides the run's outcome from `incomplete`.
			// The streak still counts, because the diagnostic records what happened
			// rather than what this host chose to do about it.
			this._incompleteTurnStreak += 1;
			this._runFailure = undefined;
			return;
		}
		this._incompleteTurnStreak += 1;
		if (this._incompleteTurnStreak > INCOMPLETE_TURN_RECOVERY_ATTEMPTS) {
			this._recordIncompleteRunFailure(
				reason,
				incompleteTurnFailureMessage(reason, {
					maxAttempts: INCOMPLETE_TURN_RECOVERY_ATTEMPTS,
				}),
			);
			return;
		}
		if (overflowKind && !this.settingsManager.getCompactionSettings().enabled) {
			this._recordIncompleteRunFailure(
				reason,
				`${INCOMPLETE_TURN_MESSAGES[reason]} The response also exceeded the model context window, and automatic compaction is disabled.`,
			);
			return;
		}
		// The recovery continuation may still resolve the run, so this attempt is not
		// the run's outcome yet.
		this._runFailure = undefined;
	}

	private _recordIncompleteRunFailure(reason: IncompleteTurnReason, message_: string): void {
		this._runFailure ??= { kind: "incomplete_turn", reason, message: message_ };
	}

	/** Let a host that already owns turn completion suppress the generic recovery. */
	setIncompleteTurnRecoveryEnabled(enabled: boolean): void {
		this._incompleteTurnRecoveryEnabled = enabled;
	}

	private _willRetryAfterAgentEnd(event: Extract<AgentEvent, { type: "agent_end" }>): boolean {
		if (this.isTaskStopped()) return false;
		for (let i = event.messages.length - 1; i >= 0; i--) {
			const message = event.messages[i];
			// The event's `willRetry` must agree with what `_prepareRetry` will do,
			// including the elapsed-time budget, or a run would be announced as
			// retrying and then settle as a failure.
			if (message.role === "assistant") return this._retryPolicy(message as AssistantMessage).retryable;
		}
		return false;
	}

	/** Find the last assistant message in agent state (including aborted ones) */
	private _findLastAssistantMessage(): AssistantMessage | undefined {
		const messages = this.agent.state.messages;
		for (let i = messages.length - 1; i >= 0; i--) {
			const msg = messages[i];
			if (msg.role === "assistant") {
				return msg as AssistantMessage;
			}
		}
		return undefined;
	}

	private _replaceMessageInPlace(target: AgentMessage, replacement: AgentMessage): void {
		// Agent-core stores the finalized message object in its state before emitting message_end.
		// SessionManager persistence happens later in _handleAgentEvent() with event.message.
		// Mutating this object in place keeps agent state, later turn/agent events, listeners,
		// and the eventual SessionManager.appendMessage(event.message) persistence in sync.
		if (target === replacement) {
			return;
		}

		const targetRecord = target as unknown as Record<string, unknown>;
		for (const key of Object.keys(targetRecord)) {
			delete targetRecord[key];
		}
		Object.assign(targetRecord, replacement);
	}

	/** Emit extension events based on agent events */
	private async _emitExtensionEvent(event: AgentEvent, signal?: AbortSignal): Promise<void> {
		if (event.type === "agent_start") {
			this._turnIndex = 0;
			await this._extensionRunner.emit({ type: "agent_start" });
		} else if (event.type === "agent_end") {
			await this._extensionRunner.emit({ type: "agent_end", messages: event.messages });
		} else if (event.type === "turn_start") {
			const extensionEvent: TurnStartEvent = {
				type: "turn_start",
				turnIndex: this._turnIndex,
				timestamp: Date.now(),
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "turn_end") {
			const extensionEvent: TurnEndEvent = {
				type: "turn_end",
				turnIndex: this._turnIndex,
				message: event.message,
				toolResults: event.toolResults,
			};
			await this._extensionRunner.emit(extensionEvent);
			this._turnIndex++;
		} else if (event.type === "message_start") {
			const extensionEvent: MessageStartEvent = {
				type: "message_start",
				message: event.message,
				...(event.message.role === "user" ? { fromUser: this._queuedFromUser.has(event.message) } : {}),
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "message_update") {
			const extensionEvent: MessageUpdateEvent = {
				type: "message_update",
				message: event.message,
				assistantMessageEvent: event.assistantMessageEvent,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "message_end") {
			const extensionEvent: MessageEndEvent = {
				type: "message_end",
				message: event.message,
			};
			const replacement = await this._extensionRunner.emitMessageEnd(extensionEvent);
			if (replacement) {
				// Untyped extension handlers can return messages with null/missing content;
				// normalize so it never enters agent state or session history.
				let normalized =
					(replacement.role === "user" ||
						replacement.role === "assistant" ||
						replacement.role === "toolResult" ||
						replacement.role === "custom") &&
					replacement.content == null
						? ({ ...replacement, content: [] } as AgentMessage)
						: replacement;
				// message_end replacements happen after terminal tool events. Bound an
				// accepted replacement before the shared message is persisted or replayed.
				if (normalized.role === "toolResult") {
					try {
						normalized = {
							...normalized,
							content: await this._boundToolContent(normalized.content, signal),
							details: boundToolResultDetails(normalized.details),
						};
					} catch (error) {
						const reason = error instanceof Error ? error.message.slice(0, 512) : "Unknown retention error";
						normalized = {
							...normalized,
							isError: true,
							content: [
								{
									type: "text",
									text: `Tool result replacement could not be retained: ${reason}. The tool may already have run; check its effects before repeating a state-changing call.`,
								},
								...(Array.isArray(normalized.content)
									? normalized.content.filter((part) => part?.type === "image")
									: []),
							],
						};
					}
				}
				this._replaceMessageInPlace(event.message, normalized);
			}
		} else if (event.type === "tool_execution_start") {
			const extensionEvent: ToolExecutionStartEvent = {
				type: "tool_execution_start",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				args: event.args,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "tool_execution_update") {
			const extensionEvent: ToolExecutionUpdateEvent = {
				type: "tool_execution_update",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				args: event.args,
				partialResult: event.partialResult,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "tool_execution_end") {
			const started = this._trace.takeEndingToolStart(event.toolCallId);
			const extensionEvent: ToolExecutionEndEvent = {
				type: "tool_execution_end",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				result: event.result,
				isError: event.isError,
				...(event.executed === undefined ? {} : { executed: event.executed }),
				...(started ?? {}),
			};
			await this._extensionRunner.emit(extensionEvent);
		}
	}

	/**
	 * Subscribe to agent events.
	 * Session persistence is handled internally (saves messages on message_end).
	 * Multiple listeners can be added. Returns unsubscribe function for this listener.
	 */
	subscribe(listener: AgentSessionEventListener): () => void {
		this._eventListeners.push(listener);

		// Return unsubscribe function for this specific listener
		return () => {
			const index = this._eventListeners.indexOf(listener);
			if (index !== -1) {
				this._eventListeners.splice(index, 1);
			}
		};
	}

	/** Disconnect from agent events during disposal. */
	private _disconnectFromAgent(): void {
		if (this._unsubscribeAgent) {
			this._unsubscribeAgent();
			this._unsubscribeAgent = undefined;
		}
	}

	/**
	 * Wait, at most `limitMs`, for the work this session's model requests still
	 * owe after `dispose()` stopped them (for example releasing a server-side
	 * reservation). Returns at once when there is none. Owners that dispose a
	 * session (runtime dispose and replacement) await it before going on.
	 */
	async settleRequestTeardowns(limitMs?: number): Promise<void> {
		await this._requestTeardowns?.settle(limitMs);
	}

	/**
	 * Remove all listeners and disconnect from agent.
	 * Call this when completely done with the session.
	 */
	dispose(): void {
		// The filter is this session's, not the agent's: a caller that keeps the
		// agent must not inherit a rule about a decision nobody owns any more.
		this.agent.setQueueDeliveryFilter(undefined);
		this._modelQueue?.connect(undefined);
		try {
			this.abortRetry();
			this.abortCompaction();
			this.abortBranchSummary();
			this.abortBash();
			this.agent.abort();
		} catch {
			// Dispose must succeed even if an abort hook throws.
		}

		this._extensionRunner.invalidate(
			"This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx after ctx.newSession(), ctx.fork(), ctx.switchSession(), or ctx.reload(). For newSession, fork, and switchSession, move post-replacement work into withSession and use the ctx passed to withSession. For reload, do not use the old ctx after await ctx.reload().",
		);
		this._liveContext?.dispose();
		this._disconnectFromAgent();
		// Calls still running were aborted above and their end events will not reach
		// this session any more; close them in the trace now. A caller that keeps the
		// agent must not keep writing this session's trace either.
		if (this.agent.onToolExecutionStarted === this._trace.onToolStarted)
			this.agent.onToolExecutionStarted = undefined;
		this._trace.dispose();
		this._eventListeners = [];
		this._automaticTurnGuards.clear();
		this._failingTurnGuards.clear();
		cleanupSessionResources(this.sessionId);
	}

	// =========================================================================
	// Task Stop State
	// =========================================================================

	/** Stop new task work without aborting the active stream or tools. */
	stopTask(reason: GuardStopReason): void {
		if (this.isTaskStopped()) return;
		this._taskStopVersion++;
		this._pendingTaskStop = { reason };
		this._autoClmAbortController?.abort(new Error("Task stopped."));
		this._compactionAbortController?.abort(new Error("Task stopped."));
		this._autoCompactionAbortController?.abort(new Error("Task stopped."));
		let persistenceError: string | undefined;
		try {
			this._appendEntry(TASK_STOP_ENTRY_TYPE, { version: 1, reason });
			this._unpersistedTaskStop = undefined;
		} catch (error) {
			persistenceError = error instanceof Error ? error.message : String(error);
			this._unpersistedTaskStop = { reason, leafId: this.sessionManager.getLeafId() };
		}
		this._emit({ type: "task_stop", reason, ...(persistenceError === undefined ? {} : { persistenceError }) });
	}

	/** Resume a stopped task after its resume marker has been persisted. */
	resumeTask(): void {
		if (!this.isTaskStopped()) return;
		try {
			this._appendEntry(TASK_RESUME_ENTRY_TYPE, { version: 1 });
		} catch (error) {
			this._reportTaskStopPersistenceError("resume", error);
			throw error;
		}
		this._taskStopVersion++;
		this._pendingTaskStop = undefined;
		this._unpersistedTaskStop = undefined;
	}

	isTaskStopped(): boolean {
		return this._pendingTaskStop !== undefined;
	}

	get taskStopReason(): GuardStopReason | undefined {
		return this._pendingTaskStop?.reason;
	}

	private _reportTaskStopPersistenceError(action: "resume", error: unknown): void {
		const extensionError: ExtensionError = {
			extensionPath: "task-stop-state",
			event: "task_stop_resume",
			error: `Could not persist task ${action}: ${error instanceof Error ? error.message : String(error)}`,
		};
		if (this._extensionErrorListener) this._extensionErrorListener(extensionError);
		else this._pendingTaskStopMarkerErrors.push(extensionError);
	}

	private _reportInvalidTaskStopMarker(entryId: string, customType: string, message: string): void {
		if (this._reportedTaskStopMarkerErrors.has(entryId)) return;
		this._reportedTaskStopMarkerErrors.add(entryId);
		const error: ExtensionError = {
			extensionPath: "task-stop-state",
			event: "task_stop_restore",
			error: `Ignoring invalid ${customType} marker ${entryId}: ${message}`,
		};
		if (this._extensionErrorListener) this._extensionErrorListener(error);
		else this._pendingTaskStopMarkerErrors.push(error);
	}

	private _flushTaskStopMarkerErrors(): void {
		if (!this._extensionErrorListener || this._pendingTaskStopMarkerErrors.length === 0) return;
		const errors = this._pendingTaskStopMarkerErrors;
		this._pendingTaskStopMarkerErrors = [];
		for (const error of errors) this._extensionErrorListener(error);
	}

	/** Replay only the active branch, from its root to the current leaf. */
	private _restoreTaskStopState(): void {
		if (this._unpersistedTaskStop) {
			const sourceLeafId = this._unpersistedTaskStop.leafId;
			const onSourceBranch =
				sourceLeafId === null
					? this.sessionManager.getLeafId() === null
					: this.sessionManager.getBranch().some((entry) => entry.id === sourceLeafId);
			if (!onSourceBranch) this._unpersistedTaskStop = undefined;
		}
		if (this._unpersistedTaskStop) {
			try {
				this._appendEntry(TASK_STOP_ENTRY_TYPE, { version: 1, reason: this._unpersistedTaskStop.reason });
				this._unpersistedTaskStop = undefined;
			} catch {
				// Keep the fail-closed latch until its marker can be persisted.
			}
		}
		let stopped: { reason: GuardStopReason } | undefined;
		for (const entry of this.sessionManager.getBranch()) {
			if (entry.type !== "custom") continue;
			if (entry.customType !== TASK_STOP_ENTRY_TYPE && entry.customType !== TASK_RESUME_ENTRY_TYPE) continue;
			const data = entry.data;
			if (data === null || typeof data !== "object" || !("version" in data) || data.version !== 1) {
				this._reportInvalidTaskStopMarker(entry.id, entry.customType, "expected data.version to be 1");
				continue;
			}
			if (entry.customType === TASK_RESUME_ENTRY_TYPE) {
				stopped = undefined;
				continue;
			}
			if (!("reason" in data) || typeof data.reason !== "string" || !GUARD_STOP_REASONS.has(data.reason)) {
				this._reportInvalidTaskStopMarker(entry.id, entry.customType, "expected a known guard-stop reason");
				continue;
			}
			stopped = { reason: data.reason as GuardStopReason };
		}
		this._pendingTaskStop = this._unpersistedTaskStop ?? stopped;
		this._flushTaskStopMarkerErrors();
	}

	private _hasDeliverableUserMessage(messages?: AgentMessage | AgentMessage[]): boolean {
		const incoming = messages === undefined ? [] : Array.isArray(messages) ? messages : [messages];
		return (
			incoming.some((message) => message.role === "user" && this._queuedFromUser.has(message)) ||
			this.agent.hasDeliverableQueuedMessage(this._queueDeliveryAllowed)
		);
	}

	private _taskStopBlocksNewWork(messages?: AgentMessage | AgentMessage[]): boolean {
		return this.isTaskStopped() && !this._hasDeliverableUserMessage(messages);
	}

	private _recordGuardStopFailure(): "stop" {
		if (this._pendingTaskStop) {
			this._runFailure = {
				kind: "guard_stop",
				reason: this._pendingTaskStop.reason,
				message: GUARD_STOP_MESSAGES[this._pendingTaskStop.reason],
			};
		}
		return "stop";
	}

	// =========================================================================
	// Read-only State Access
	// =========================================================================

	/** Full agent state */
	get state(): AgentState {
		return this.agent.state;
	}

	/** Current model (may be undefined if not yet selected) */
	get model(): Model<any> | undefined {
		return this.agent.state.model;
	}

	/** Current thinking level */
	get thinkingLevel(): ThinkingLevel {
		return this.agent.state.thinkingLevel;
	}

	/** Whether the session is currently processing an agent run or post-run continuation. */
	get isStreaming(): boolean {
		return this._isAgentRunActive;
	}

	/** Whether the session has no active agent run, retry, auto-compaction, or queued continuation. */
	get isIdle(): boolean {
		return !this._isAgentRunActive;
	}

	/**
	 * Whether an undo can safely cut the branch: no run, retry, compaction,
	 * queued prompt or bash command is in motion. `hasPendingUserDecision` is
	 * deliberately not part of this — a pending dialog is cancelled by the
	 * interrupt the host runs first, and a stopped task would otherwise never
	 * settle.
	 */
	get isSettled(): boolean {
		return (
			!this._isAgentRunActive &&
			!this.isCompacting &&
			this.pendingMessageCount === 0 &&
			!this._runInputPending &&
			!this.isBashRunning
		);
	}

	/** Current effective system prompt (includes any per-turn extension modifications) */
	get systemPrompt(): string {
		return this.agent.state.systemPrompt;
	}

	/**
	 * Register a predicate that blocks automatic turn starts.
	 *
	 * A turn the user sends always runs: that message is how a pending decision
	 * gets answered. Everything that would start a turn on the user's behalf —
	 * an extension's `triggerTurn` message, cron, goal continuation, a background
	 * lane waking its parent, post-run recovery — asks these predicates first, so
	 * a feature does not have to know every other starter to keep its own gate.
	 *
	 * The predicate reads current session state, so it needs no clearing: once the
	 * conversation no longer holds the pending decision, it returns false again.
	 * A throwing guard counts as pending, because a guard that fails must not
	 * authorize a turn the user has not approved; the error is reported so the
	 * failure is not silent.
	 *
	 * Guards belong to the extension generation that registered them. A reload
	 * drops them with the runner that owned their context, and the new generation
	 * registers its own.
	 *
	 * @returns unregister function
	 */
	registerAutomaticTurnGuard(guard: () => boolean): () => void {
		this._automaticTurnGuards.add(guard);
		return () => {
			this._automaticTurnGuards.delete(guard);
			this._failingTurnGuards.delete(guard);
		};
	}

	/** Whether any guard currently blocks an automatic turn start. */
	get hasPendingUserDecision(): boolean {
		if (this.isTaskStopped()) return true;
		for (const guard of this._automaticTurnGuards) {
			try {
				if (guard()) return true;
			} catch (error) {
				// Fail closed, but say so: a guard that always throws would otherwise
				// stop every automatic turn with no visible cause. Report once per
				// guard — the check runs on a timer path — and only while the runner
				// that registered it is still the live one.
				if (!this._failingTurnGuards.has(guard)) {
					this._failingTurnGuards.add(guard);
					this._extensionErrorListener?.({
						extensionPath: "automatic-turn-guard",
						event: "automatic_turn_guard",
						error: error instanceof Error ? error.message : String(error),
						stack: error instanceof Error ? error.stack : undefined,
					});
				}
				return true;
			}
		}
		return false;
	}

	/** Current retry attempt (0 if not retrying) */
	get retryAttempt(): number {
		return this._retryAttempt;
	}

	/**
	 * Get the names of currently active tools.
	 * Returns the names of tools currently set on the agent.
	 */
	getActiveToolNames(): string[] {
		return this.agent.state.tools.map((t) => t.name);
	}

	/**
	 * Get all configured tools with name, description, parameter schema, prompt guidelines, and source metadata.
	 */
	getAllTools(): ToolInfo[] {
		const unavailable = this._extensionRunner.getUnavailableToolNames();
		return Array.from(this._toolDefinitions.values())
			.filter(({ definition }) => !unavailable.has(definition.name))
			.map(({ definition, sourceInfo }) => ({
				name: definition.name,
				description: definition.description,
				parameters: definition.parameters,
				promptGuidelines: definition.promptGuidelines,
				sourceInfo,
			}));
	}

	getToolDefinition(name: string): ToolDefinition | undefined {
		return this._toolDefinitions.get(name)?.definition;
	}

	/**
	 * Report `--tools` / `--exclude-tools` selector names that match no real tool,
	 * alongside the names that were available to choose from.
	 *
	 * `_refreshToolRegistry` filters the tool set by these selectors, so a misspelled
	 * name simply selects nothing and the run proceeds as if it were never passed.
	 * This compares the selectors against the unfiltered universe (built-in +
	 * extension + SDK tools) so the caller can warn about names that will be ignored.
	 * `knownTools` is that same unfiltered universe — `getAllTools()` reports the
	 * post-filter available set, which may also be empty due to extension availability.
	 * Call it only after extensions have finished registering, otherwise
	 * not-yet-registered tools look unknown.
	 */
	getUnknownToolSelectors(): { tools: string[]; excludeTools: string[]; knownTools: string[] } {
		const known = new Set<string>([
			...this._baseToolDefinitions.keys(),
			...this._extensionRunner.getAllRegisteredTools().map((tool) => tool.definition.name),
			...this._customTools.map((definition) => definition.name),
		]);
		const unknown = (names: Set<string> | undefined): string[] =>
			names ? [...names].filter((name) => !known.has(name)) : [];
		return {
			tools: unknown(this._allowedToolNames),
			excludeTools: unknown(this._excludedToolNames),
			knownTools: [...known].sort(),
		};
	}

	/**
	 * Set active tools by name.
	 * Only tools in the registry can be enabled. Unknown tool names are ignored.
	 * Also rebuilds the system prompt to reflect the new tool set.
	 * Changes take effect on the next agent turn.
	 */
	setActiveToolsByName(toolNames: string[]): void {
		const tools: AgentTool[] = [];
		const validToolNames: string[] = [];
		const requestedToolNames: string[] = [];
		const unavailable = this._extensionRunner.getUnavailableToolNames();
		for (const name of toolNames) {
			const tool = this._toolRegistry.get(name);
			if (tool) {
				requestedToolNames.push(name);
				if (unavailable.has(name)) continue;
				tools.push(tool);
				validToolNames.push(name);
			}
		}
		if (this._toolSearchMode !== "off") {
			for (const controlName of [TOOL_SEARCH_NAME, DEFERRED_TOOL_CALL_NAME]) {
				if (validToolNames.includes(controlName) || unavailable.has(controlName)) continue;
				const control = this._toolRegistry.get(controlName);
				if (!control) continue;
				tools.push(control);
				validToolNames.push(controlName);
				requestedToolNames.push(controlName);
			}
		}
		this._requestedActiveToolNames = requestedToolNames;
		this.agent.state.tools = tools;

		// Rebuild base system prompt with new tool set
		this._baseSystemPrompt = this._rebuildSystemPrompt(validToolNames);
		this.agent.state.systemPrompt = this._systemPromptOverride ?? this._baseSystemPrompt;
	}

	/** Whether compaction or branch summarization is currently running */
	get isCompacting(): boolean {
		return (
			this._autoClmAbortController !== undefined ||
			this._autoCompactionAbortController !== undefined ||
			this._compactionAbortController !== undefined ||
			this._branchSummaryAbortController !== undefined
		);
	}

	/** Automatic CLM keeps task input in the ordinary queue so user steering can interrupt it. */
	get isAutoClmCompacting(): boolean {
		return this._autoClmAbortController !== undefined;
	}

	/** All messages including custom types like BashExecutionMessage */
	get messages(): AgentMessage[] {
		return this.agent.state.messages;
	}

	/** Current steering mode */
	get steeringMode(): "all" | "one-at-a-time" {
		return this.agent.steeringMode;
	}

	/** Current follow-up mode */
	get followUpMode(): "all" | "one-at-a-time" {
		return this.agent.followUpMode;
	}

	/** Current session file path, or undefined if sessions are disabled */
	get sessionFile(): string | undefined {
		return this.sessionManager.getSessionFile();
	}

	/** Current session ID */
	get sessionId(): string {
		return this.sessionManager.getSessionId();
	}

	/** Current session display name, if set */
	get sessionName(): string | undefined {
		return this.sessionManager.getSessionName();
	}

	/** Scoped models for cycling (from --models flag) */
	get scopedModels(): ReadonlyArray<{ model: Model<any>; thinkingLevel?: ThinkingLevel }> {
		return this._scopedModels;
	}

	/** Update scoped models for cycling */
	setScopedModels(scopedModels: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>): void {
		this._scopedModels = scopedModels;
	}

	/** File-based prompt templates */
	get promptTemplates(): ReadonlyArray<PromptTemplate> {
		return this._resourceLoader.getPrompts().prompts;
	}

	private _normalizePromptSnippet(text: string | undefined): string | undefined {
		if (!text) return undefined;
		const oneLine = text
			.replace(/[\r\n]+/g, " ")
			.replace(/\s+/g, " ")
			.trim();
		return oneLine.length > 0 ? oneLine : undefined;
	}

	private _normalizePromptGuidelines(guidelines: string[] | undefined): string[] {
		if (!guidelines || guidelines.length === 0) {
			return [];
		}

		const unique = new Set<string>();
		for (const guideline of guidelines) {
			const normalized = guideline.trim();
			if (normalized.length > 0) {
				unique.add(normalized);
			}
		}
		return Array.from(unique);
	}

	private _rebuildSystemPrompt(toolNames: string[]): string {
		const validToolNames = toolNames.filter((name) => this._toolRegistry.has(name));
		const toolSnippets: Record<string, string> = {};
		const promptGuidelines: string[] = [];
		const toolSearchActiveInPrompt = this._toolSearchMode !== "off" && validToolNames.includes(TOOL_SEARCH_NAME);
		for (const name of validToolNames) {
			if (toolSearchActiveInPrompt) {
				const definition = this._toolDefinitions.get(name)?.definition;
				if (
					definition &&
					isDeferredTool({
						name: definition.name,
						description: definition.description,
						inputSchema: definition.parameters,
						aliases: definition.aliases,
						searchHint: definition.searchHint,
						mcpPresentation: definition.mcpPresentation,
						shouldDefer: definition.shouldDefer,
						alwaysLoad: definition.alwaysLoad,
					})
				) {
					continue;
				}
			}
			const snippet = this._toolPromptSnippets.get(name);
			if (snippet) {
				toolSnippets[name] = snippet;
			}

			const toolGuidelines = this._toolPromptGuidelines.get(name);
			if (toolGuidelines) {
				promptGuidelines.push(...toolGuidelines);
			}
		}

		const loaderSystemPrompt = this._resourceLoader.getSystemPrompt();
		const loaderAppendSystemPrompt = this._resourceLoader.getAppendSystemPrompt();
		const appendSystemPrompt =
			loaderAppendSystemPrompt.length > 0 ? loaderAppendSystemPrompt.join("\n\n") : undefined;
		const loadedSkills = this._resourceLoader.getSkills().skills;
		const loadedContextFiles = this._resourceLoader.getAgentsFiles().agentsFiles;

		const includeDate = !(
			this.sessionManager.getHeader()?.dateContext === "runtime" &&
			this._systemPromptProduct?.runtimeDateContext === true
		);
		this._baseSystemPromptOptions = {
			product: this._systemPromptProduct,
			cwd: this._cwd,
			skills: loadedSkills,
			contextFiles: loadedContextFiles,
			customPrompt: loaderSystemPrompt,
			appendSystemPrompt,
			includeDate,
			promptDate: includeDate ? this.sessionManager.getSystemPromptDate() : undefined,
			selectedTools: validToolNames,
			toolSnippets,
			promptGuidelines,
		};
		return buildSystemPrompt(this._baseSystemPromptOptions);
	}

	// =========================================================================
	// Prompting
	// =========================================================================

	private async _runAgentPrompt(
		messages: AgentMessage | AgentMessage[],
		stopVersionAtAdmission = this._taskStopVersion,
	): Promise<void> {
		const runAbortController = new AbortController();
		this._agentRunAbortController = runAbortController;
		this._isAgentRunActive = true;
		// Only a run whose own input is a user prompt can leave the branch's latest
		// prompt stale. A continuation, retry or recovery hands over a custom message,
		// so the branch already names the prompt an edit would replace — and blocking
		// there would refuse edits for the whole of a goal turn.
		this._runInputPending = (Array.isArray(messages) ? messages : [messages]).some(
			(message) => message.role === "user",
		);
		// A run starts with a clean recovery budget. The streak itself survives only
		// as the count of consecutive empty turns, which user input resets.
		this._incompleteTurnStreak = 0;
		this._runFailure = undefined;
		this._lastAutoCompactionFailure = undefined;
		try {
			const incoming = Array.isArray(messages) ? messages : [messages];
			const userInputResumesStop =
				this.isTaskStopped() &&
				this._taskStopVersion === stopVersionAtAdmission &&
				incoming.some((message) => message.role === "user" && this._queuedFromUser.has(message));
			const context = {
				systemPrompt: this.systemPrompt,
				messages: this.agent.state.messages,
				tools: this.agent.state.tools,
			};
			const triggerV2 = this._usesTriggerPolicyV2();
			// Under v2 a maintenance fault must not reject the prompt (same fail-open contract as the
			// before-request hook). It is recorded and counted, and the first request stays unmarked so
			// the hook checks it again. Cancellation and the legacy policy keep propagating errors.
			let maintenanceFailed = false;
			const failOpen = async <T>(step: () => T | Promise<T>): Promise<T | undefined> => {
				if (!triggerV2) return await step();
				try {
					return await step();
				} catch (error) {
					if (runAbortController.signal.aborted) throw error;
					this._recordMaintenanceFault(error);
					maintenanceFailed = true;
					return undefined;
				}
			};
			const automatic = await failOpen(() => this._runAutomaticClm(context, runAbortController.signal, incoming));
			if (this.isTaskStopped() && !userInputResumesStop) {
				this._recordGuardStopFailure();
				return;
			}
			const model = this.model;
			// The pre-run check measures the incoming prompt before it is persisted, so CLM can
			// protect it. Queued input defers the check to the loop's before-request hook.
			const preRunCheck =
				!runAbortController.signal.aborted &&
				!this.agent.hasQueuedMessages() &&
				this.pendingMessageCount === 0 &&
				(triggerV2 || this._getLiveContext() !== undefined);
			if (
				!automatic?.attempted &&
				!maintenanceFailed &&
				preRunCheck &&
				model &&
				model.contextWindow > 0 &&
				!this._thresholdCompactionPaused() &&
				(await failOpen(() =>
					shouldCompact(
						this._workingContextTokens({ ...context, messages: [...context.messages, ...incoming] }),
						model.contextWindow,
						this._triggerCompactionSettings(model),
					),
				))
			) {
				await this._runAutoCompaction("threshold", false);
			}
			if (runAbortController.signal.aborted) return;
			if (this.isTaskStopped() && !userInputResumesStop) {
				this._recordGuardStopFailure();
				return;
			}
			// Record what was measured. The before-request hook re-checks if the actual first request
			// differs, e.g. steering queued during the pre-run compaction or by an agent_start listener.
			const maintenanceSuppressedByStop = userInputResumesStop && this.isTaskStopped();
			const taskStopChangedDuringAdmission = this._taskStopVersion !== stopVersionAtAdmission;
			this._checkedInitialRequest =
				triggerV2 &&
				model &&
				!maintenanceFailed &&
				!maintenanceSuppressedByStop &&
				!taskStopChangedDuringAdmission &&
				(automatic?.attempted === true || preRunCheck)
					? {
							messageCount: this.agent.state.messages.length + incoming.length,
							lastMessage: incoming[incoming.length - 1],
							model,
						}
					: undefined;
			if (this.isTaskStopped() && !userInputResumesStop) {
				this._recordGuardStopFailure();
				return;
			}
			await this.agent.prompt(messages);
			while (!runAbortController.signal.aborted) {
				const next = await this._handlePostAgentRun();
				if (next === "stop" || runAbortController.signal.aborted) {
					// A guard stop still lets the person's own queued words reach the loop:
					// their message_start resumes the task before any new model work.
					if (!runAbortController.signal.aborted && this.isTaskStopped() && this._hasDeliverableUserMessage()) {
						await this.agent.continue({ deliverQueued: true });
						continue;
					}
					break;
				}
				if (this._taskStopBlocksNewWork()) break;
				// The recovery is a prompt of its own: the empty turn is the last message, so
				// `continue()` would have nothing to continue from, and the follow-up has to
				// reach the model as new input rather than as a queued steering line.
				const recovery = this._pendingIncompleteTurnRecovery;
				this._pendingIncompleteTurnRecovery = undefined;
				if (recovery) {
					if (this._taskStopBlocksNewWork(recovery)) break;
					await this.agent.prompt(recovery);
					continue;
				}
				// Only the queued-work decision turns a waiting message into this turn's
				// input. A retry or a context repair resumes the same work, and a message
				// the person queued behind it is meant to arrive after it finishes.
				if (this._taskStopBlocksNewWork()) break;
				await this.agent.continue({ deliverQueued: next === "deliver" });
			}
		} finally {
			// The user's cancellation outranks our diagnosis: a terminal empty turn can
			// be classified before they stop the run, and reporting that as the outcome
			// of a run they ended themselves would turn their pause into a failure.
			if (runAbortController.signal.aborted) this._runFailure = undefined;
			this._pendingIncompleteTurnRecovery = undefined;
			this._lastAssistantEntryId = undefined;
			this._incompleteTurnStreak = 0;
			this._checkedInitialRequest = undefined;
			this._systemPromptOverride = undefined;
			this._flushPendingBashMessages();
			this._flushPendingCustomMessages();
			this._agentRunAbortController = undefined;
			await this._emitAgentSettled(runAbortController.signal.aborted);
			// _retryAttempt is per-run state. The three normal exits already zero it
			// (successful response, retries exhausted, backoff cancelled), but an
			// exception escaping agent.continue() on a retry continuation bypasses
			// all of them and would leave a stale count for the next prompt to read.
			// Cleared last so agent_settled listeners still see the final count.
			this._retryAttempt = 0;
			this._rateLimitRetryAttempt = 0;
			this._retryWindowStartedAt = undefined;
		}
	}

	private async _handlePostAgentRun(): Promise<"stop" | "retry" | "recover" | "deliver" | "recover-incomplete"> {
		if (this.isTaskStopped()) {
			this._lastAssistantMessage = undefined;
			return this._recordGuardStopFailure();
		}
		const msg = this._lastAssistantMessage;
		this._lastAssistantMessage = undefined;
		if (!msg) {
			return "stop";
		}

		if (this._isRetryableError(msg) && (await this._prepareRetry(msg))) {
			return "retry";
		}
		if (this.isTaskStopped()) {
			this._lastAssistantMessage = undefined;
			return this._recordGuardStopFailure();
		}

		if (this._agentRunAbortController?.signal.aborted) return "stop";

		if (msg.stopReason === "error" && this._retryAttempt > 0) {
			this._emit({
				type: "auto_retry_end",
				success: false,
				attempt: this._retryAttempt,
				finalError: msg.errorMessage,
			});
			this._retryAttempt = 0;
			this._rateLimitRetryAttempt = 0;
			this._retryWindowStartedAt = undefined;
		}

		// The turn ended on a decision the user has not answered yet. Continuing here
		// would run a queued input, or a compaction recovery request, on the user's
		// behalf; the recovered work starts from the user's next prompt instead.
		//
		// The user's own words are not that. A prompt they typed before the decision
		// existed is how they answer it, whether it arrived mid-turn or after, so it
		// still runs — otherwise their request waits behind a gate only they can
		// open, with nothing left on screen to open it.
		if (this.hasPendingUserDecision && !this.agent.hasDeliverableQueuedMessage(this._queueDeliveryAllowed)) {
			// Overflow and truncation recovery repair the transcript so the next
			// request fits. They are maintenance, not work on the user's behalf, so a
			// decision still holds them off from *starting* anything but lets them run:
			// threshold compaction stays deferred to the next request either way. An
			// empty turn's recovery is the opposite — it is work on the user's behalf —
			// so it waits for the decision to be answered.
			const compacted = await this._checkCompaction(msg, true, true);
			if (this.isTaskStopped()) return this._recordGuardStopFailure();
			return compacted ? "recover" : "stop";
		}

		const incompleteReason = this._incompleteTurnRecoveryEnabled ? msg.incomplete : undefined;
		const incomplete = incompleteReason !== undefined;
		const overflowKind = incomplete ? this._getOverflowKind(msg) : undefined;
		const compactionBefore = getLatestCompactionEntry(this.sessionManager.getBranch())?.id;

		// CLM maintains context for a future request. A successful settled answer
		// needs no extra model call; the next prompt/continuation performs the
		// same threshold check with its new instructions. Explicit maintenance
		// commands, recovery and extension-queued continuations retain their path.
		if (
			!incomplete &&
			this.settingsManager.getContextProjectionMode() === "clm-v1" &&
			!this._manualClm &&
			msg.stopReason === "stop" &&
			!this.agent.hasQueuedMessages() &&
			this.pendingMessageCount === 0
		) {
			return "stop";
		}

		// Under the v2 trigger policy, threshold compaction waits for the next request's
		// before-request check; only overflow and truncation recovery run here.
		const compacted = await this._checkCompaction(msg, true, this._usesTriggerPolicyV2());
		if (this.isTaskStopped()) return this._recordGuardStopFailure();
		if (compacted) {
			return "recover";
		}

		if (incomplete) {
			// A cancellation during compaction must settle quietly: the user already
			// ended the run, and their cancellation outranks our diagnosis.
			if (this._agentRunAbortController?.signal.aborted) {
				this._runFailure = undefined;
				return "stop";
			}
			// Silent overflow must compact before another request. If compaction did
			// not commit, do not spend the recovery on a context that cannot fit.
			// An incomplete turn can only carry a context overflow here: the classifier
			// excludes length stops, which are the only other overflow kind. This is the
			// one place where even the person's own queued words do not run first: the
			// request they would join cannot fit, so it would fail as well.
			if (
				overflowKind &&
				// Compaction being disabled was already terminal at classification time.
				this.settingsManager.getCompactionSettings().enabled &&
				getLatestCompactionEntry(this.sessionManager.getBranch())?.id === compactionBefore
			) {
				// The assistant message already reached listeners and the transcript at
				// message_end, and its stop reason is the provider's own value. Report the
				// run-level failure instead of rewriting the message: a message the
				// transcript already holds must not change under it.
				const detail = this._lastAutoCompactionFailure;
				const message = detail
					? `Cannot recover an incomplete assistant turn because automatic compaction did not complete: ${detail}`
					: "Cannot recover an incomplete assistant turn because automatic compaction did not complete.";
				this._recordIncompleteRunFailure(incompleteReason, message);
				return "stop";
			}
			// Let the user's own queued input run first. If it resolves the turn, the old
			// incomplete response stays in context without forcing a stale retry. This runs
			// after the overflow guard because queued input cannot make a request that still
			// exceeds the context window succeed, and before the decision gate because the
			// person's own words are how they answer it.
			if (this.agent.hasDeliverableQueuedMessage(this._queueDeliveryAllowed)) return "deliver";
			// Compaction awaits provider auth and extension hooks, so a decision may have
			// become pending while it ran; re-check it here, after that window. The recovery
			// itself is work on the user's behalf and waits for their answer — the queue
			// above already released the words they wrote.
			if (this.hasPendingUserDecision) return "stop";
			// The turn is already terminal — a repeated empty turn, or an overflow that
			// could not be compacted because compaction is disabled. Nothing left to try
			// here; a compaction may still have run above, which only helps the next
			// prompt fit.
			if (this._runFailure) return "stop";
			this._pendingIncompleteTurnRecovery = createIncompleteTurnRecoveryMessage(incompleteReason, {
				recoversEntryId: this._lastAssistantEntryId,
				attempt: this._incompleteTurnStreak,
				maxAttempts: INCOMPLETE_TURN_RECOVERY_ATTEMPTS,
			});
			return "recover-incomplete";
		}

		// The agent loop drains both queues before emitting agent_end, except when a
		// tool result ended the turn first. Messages here were queued by `agent_end`
		// handlers, or were still pending when a control barrier ended the run.
		return this.agent.hasDeliverableQueuedMessage(this._queueDeliveryAllowed) ? "deliver" : "stop";
	}

	/**
	 * Whether `text` is a line the kernel runs on the spot instead of handing to
	 * the model: a live-context command (`/clm`) or a registered extension command
	 * (`/goal`, `/btw`, a plugin's own). Prompt templates and `/skill:` lines are
	 * not — they expand into a message.
	 *
	 * A host that keeps its own queue asks this before queueing, because a command
	 * must never wait there: `prompt()` dispatches it immediately, and `steer()` /
	 * `followUp()` refuse it outright.
	 */
	isCommandInput(text: string): boolean {
		const name = slashCommandNameOf(text);
		return name !== undefined && this._isCommandName(name);
	}

	/** Whether a command is registered under `name`, in the order `prompt()` dispatches. */
	private _isCommandName(name: string): boolean {
		return LIVE_CONTEXT_COMMAND_NAMES.has(name) || this._extensionRunner.getCommand(name) !== undefined;
	}

	/**
	 * Submit input the user just produced, from any host surface.
	 *
	 * This is the entry that cannot get the order wrong, and the one a host should
	 * call: `prompt()` dispatches a command before it looks at the run, so a
	 * command runs here immediately whether or not one is in flight. Everything
	 * else starts a turn when idle and joins the running one otherwise, as
	 * `duringRun` asks — decided here, from the state at the call, so a run that
	 * starts in between cannot turn the input into a rejected prompt.
	 *
	 * `steer()` and `followUp()` remain for a host that has already decided; they
	 * throw for commands, which is the mistake this method exists to prevent.
	 */
	async submit(text: string, options?: SubmitOptions): Promise<void> {
		const { duringRun, ...rest } = options ?? {};
		return this.prompt(text, { ...rest, streamingBehavior: duringRun ?? "steer" });
	}

	/**
	 * Send a prompt to the agent.
	 * - Handles extension commands (registered via pi.registerCommand) immediately, even during streaming
	 * - Expands file-based prompt templates by default
	 * - During streaming, queues via steer() or followUp() based on streamingBehavior option
	 * - Validates model and API key before sending (when not streaming)
	 * @throws Error if streaming and no streamingBehavior specified
	 * @throws Error if no model selected or no API key available (when not streaming)
	 */
	async prompt(text: string, options?: PromptOptions): Promise<void> {
		if (this._rewritePending && this._commandSources.length === 0) {
			throw new Error("Wait for the prompt edit to finish");
		}
		if (this._undoPending) throw new Error("Wait for the undo to finish");
		this._promptAdmissions++;
		try {
			await this._prompt(text, options);
		} finally {
			this._promptAdmissions--;
		}
	}

	/**
	 * Replace input from an active-branch entry without changing session identity.
	 * Hosts validate their latest editable input; the session owns the branch and
	 * restores it if prompt preparation rejects. Existing records remain on disk.
	 */
	async rewritePrompt(
		entryId: string,
		text: string,
		options: PromptOptions & {
			beforePrompt?: () => void;
			expectedLeafId?: string;
			validateTarget?: () => void;
			/** Host stop adapter also retains queued input; it must await this session's abort. */
			interrupt?: () => Promise<void>;
		} = {},
	): Promise<void> {
		if (
			this._rewritePending ||
			// Queued input does not block: replacing the prompt discards it, the same
			// way an edit discards a pending decision.
			(!this.isStreaming && (this._promptAdmissions > 0 || this.isCompacting)) ||
			// The run holds a prompt that has not reached the journal: the latest
			// input on the branch is still the previous one, and replacing it would
			// silently drop what the user just sent.
			(this.isStreaming && this._runInputPending) ||
			this.isBashRunning
		) {
			throw new Error("Wait for the current session work to finish before editing a prompt");
		}
		const branch = this.sessionManager.getBranch();
		if (!branch.some((entry) => entry.id === entryId))
			throw new Error("The edited entry is no longer on the active branch");
		if (!text.trim() && !options.images?.length) throw new Error("The edited prompt must not be empty");
		// A rewrite stays in this session: an edit that replaces the session instead would
		// move the page to another file after its history was already cut here.
		const editedName = /^\/([A-Za-z0-9][\w.:-]*)(?:\s|$)/u.exec(text.trimStart())?.[1];
		if (editedName && SESSION_REPLACING_COMMANDS.has(editedName)) {
			throw new Error(`/${editedName} starts a new session and cannot be edited into a prompt`);
		}
		let previousLeaf = this.sessionManager.getLeafId();
		const latestUserId = [...branch]
			.reverse()
			.find((entry) => entry.type === "message" && entry.message.role === "user")?.id;
		if (options.expectedLeafId !== undefined && options.expectedLeafId !== previousLeaf) {
			throw new Error("The session changed before the prompt edit was accepted; refresh and try again");
		}
		const model = this.model;
		const thinkingLevel = this.thinkingLevel;
		let navigated = false;
		let accepted = false;
		let allowCommandTurns = false;
		const rewrite = {
			accept: () => {
				accepted = true;
				if (this._rewritePending === rewrite) this._rewritePending = undefined;
				options.preflightResult?.(true);
			},
		};
		this._rewritePending = rewrite;
		const release = this.registerAutomaticTurnGuard(
			() => this._rewritePending === rewrite && (!allowCommandTurns || this._commandSources.length === 0),
		);
		const validateTarget = () => {
			const current = this.sessionManager.getBranch();
			if (
				!current.some((entry) => entry.id === entryId) ||
				[...current].reverse().find((entry) => entry.type === "message" && entry.message.role === "user")?.id !==
					latestUserId ||
				this.model !== model
			)
				throw new Error("The session changed while preparing the prompt edit; try again");
			options.validateTarget?.();
		};
		try {
			if (!model) throw new Error(formatNoModelSelectedMessage());
			if (
				!this._modelRuntime.hasConfiguredAuth(model.provider) &&
				!(await this._modelRuntime.checkAuth(model.provider))
			) {
				throw new Error(formatNoApiKeyFoundMessage(model.provider));
			}
			validateTarget();
			// Editing itself leaves the run alone. Only a validated submission stops it,
			// and the old response/tool results must settle before its history is replaced.
			// A parked decision or queued input belongs to the state being replaced, so the
			// same stop clears it — otherwise it would fire into the rewritten branch.
			// (`hasPendingUserDecision` is not usable here: this rewrite registers its own
			// guard there while it prepares.)
			if (this.isStreaming || this.pendingMessageCount > 0) {
				await (options.interrupt ? options.interrupt() : this.abort());
			}
			if (this.isStreaming || this.isCompacting || this.pendingMessageCount) {
				throw new Error("Wait for the interrupted session work to settle before editing a prompt");
			}
			validateTarget();
			previousLeaf = this.sessionManager.getLeafId();
			let result: { cancelled: boolean };
			try {
				result = await this.navigateTree(entryId, { position: "before", cause: "prompt-rewrite" });
			} finally {
				navigated = this.sessionManager.getLeafId() !== previousLeaf;
			}
			if (result.cancelled) throw new Error("Prompt edit cancelled");
			// Keep the current selection on the new path, including after a restart.
			this.sessionManager.appendModelChange(model.provider, model.id);
			this.sessionManager.appendThinkingLevelChange(thinkingLevel);
			options.beforePrompt?.();
			allowCommandTurns = true;
			await this._prompt(text, {
				...options,
				preflightResult: (success) => {
					if (success) rewrite.accept();
				},
			});
			// Nothing started a turn: the command only toggled state, so the old turn
			// would have been replaced by nothing. Restore it instead of accepting.
			if (!accepted) throw new Error("That command does not start a turn; the prompt was not replaced");
		} catch (error) {
			if (navigated && !accepted && previousLeaf) {
				const restored = await this.navigateTree(previousLeaf, { position: "at" });
				if (restored.cancelled)
					throw new Error("Prompt edit failed and history restoration was cancelled", { cause: error });
				// A leaf move is in-memory until something is appended. Persist the restored path.
				this.sessionManager.appendCustomEntry("prompt-edit-restored", { entryId });
			}
			if (!accepted) options.preflightResult?.(false);
			throw error;
		} finally {
			if (this._rewritePending === rewrite) this._rewritePending = undefined;
			release();
		}
	}

	/**
	 * The committed undo whose prompt has not been handed back to a host yet, if
	 * any. A `prompt-undo` journal left without its committed marker (the process
	 * died between the cut and the file writes) is finished here from the journal
	 * it carries, so the undo never stays half-applied.
	 */
	async resolvePendingUndo(): Promise<PromptUndoResult | undefined> {
		const entries = this.sessionManager.getEntries();
		let record: (PromptUndoRecord & { id: string }) | undefined;
		const committed = new Set<string>();
		const acked = new Set<string>();
		for (const entry of entries) {
			if (entry.type !== "custom") continue;
			const data = entry.data as { operationId?: unknown } | undefined;
			const operationId = typeof data?.operationId === "string" ? data.operationId : undefined;
			if (entry.customType === PROMPT_UNDO_TYPE) {
				const value = entry.data as PromptUndoRecord | undefined;
				if (value && typeof value.operationId === "string") record = { ...value, id: entry.id };
			} else if (entry.customType === PROMPT_UNDO_COMMITTED_TYPE && operationId) committed.add(operationId);
			else if (entry.customType === PROMPT_UNDO_ACKED_TYPE && operationId) acked.add(operationId);
		}
		if (!record || acked.has(record.operationId)) return undefined;
		const pending = record;
		if (!committed.has(pending.operationId)) {
			const journal = (pending.files ?? []).map((file) => ({
				path: file.path,
				...(file.deleted ? { deleted: true } : { content: file.content ?? "" }),
			}));
			await this._writeUndoJournal(journal);
			this.sessionManager.appendCustomEntry(PROMPT_UNDO_COMMITTED_TYPE, { operationId: pending.operationId });
		}
		return {
			operationId: pending.operationId,
			entryId: pending.entryId,
			text: pending.text,
			images: pending.images ?? [],
			scope: pending.scope,
			files: (pending.files ?? []).map((file) => file.path),
			replayed: true,
		};
	}

	/** Mark an undo result as restored by the host; a later `/undo` then targets the turn before it. */
	ackPromptUndo(operationId: string): void {
		this.sessionManager.appendCustomEntry(PROMPT_UNDO_ACKED_TYPE, { operationId });
	}

	/**
	 * Stop the run if one is active, then describe what undoing the latest prompt
	 * would remove. Nothing is written; the branch is cut only by `commitUndo`.
	 * The host decides the scope from the preview and either commits or cancels.
	 */
	async beginUndo(options: { interrupt?: () => Promise<void> } = {}): Promise<PromptUndoPreview> {
		if (this._undoPending) throw new PromptUndoError("busy", "An undo is already in progress");
		if (this._rewritePending) throw new PromptUndoError("busy", "Finish editing the prompt first");
		// A host that skipped `resolvePendingUndo` must replay that result before
		// this call could remove the turn before it.
		if (await this.resolvePendingUndo())
			throw new PromptUndoError("busy", "An earlier undo has not been acknowledged yet");
		const target = this._latestUndoablePrompt();
		if (!target) throw new PromptUndoError("empty", "Nothing to undo");
		const previousLeafId = this.sessionManager.getLeafId();
		if (!this.isSettled) {
			await (options.interrupt ? options.interrupt() : this.abort());
			// Queued steer/follow-up input belongs to the turn being removed; the
			// host's stop may already have taken it, and a host without that adapter
			// must not leave it to fire into the restored branch.
			if (this.pendingMessageCount > 0) this.clearQueue();
			await this._waitForUndoSettlement();
		}
		// The run may have appended records while it settled; the target must still
		// be the latest prompt on the branch.
		const branch = this.sessionManager.getBranch();
		if (this._latestUndoablePrompt(branch)?.id !== target.id)
			throw new PromptUndoError("changed", "The session changed while the turn was stopping; try again");
		const turn = turnChanges(branch, target.id);
		const opaque = opaqueWrites(branch, target.id);
		const files: PromptUndoFile[] = [];
		const seen = new Set<string>();
		for (const change of turn.changes) {
			if (seen.has(change.path)) continue;
			seen.add(change.path);
			files.push({ path: change.path, created: change.created });
		}
		const preview: PromptUndoPreview = {
			entryId: target.id,
			text: this._originalPromptText(target),
			images: this._promptImages(target),
			files,
			blocked: [
				...turn.skipped.map((skip) => ({ path: skip.path, reason: skip.reason })),
				// A command or another agent wrote files nobody recorded. Restoring the
				// tracked ones around it would undo the turn only halfway.
				...opaque.map((write) => ({ path: write.tool, reason: "unrecorded" })),
			],
		};
		this._undoPending = { preview, previousLeafId };
		return preview;
	}

	/** Cut the branch for the preview `beginUndo` returned and, for `files`, restore them. */
	async commitUndo(scope: PromptUndoScope): Promise<PromptUndoResult> {
		const pending = this._undoPending;
		if (!pending) throw new PromptUndoError("busy", "No undo is in progress");
		try {
			const { preview } = pending;
			const branch = this.sessionManager.getBranch();
			if (this._latestUndoablePrompt(branch)?.id !== preview.entryId)
				throw new PromptUndoError("changed", "The session changed before the undo was accepted; try again");
			let journal: { path: string; content?: string; deleted?: boolean }[] = [];
			if (scope === "files") {
				if (preview.blocked.length)
					throw new PromptUndoError(
						"untracked",
						`${preview.blocked[0]?.path} was changed by a command or tool that cannot be reverted`,
						preview.blocked[0]?.path,
					);
				const turn = turnChanges(branch, preview.entryId);
				try {
					const planned = await planTurnRevert(turn.changes, turn.skipped, this._cwd, readTextFile);
					journal = [...planned.values()].map((file) => ({
						path: file.absolute,
						...(file.deleted ? { deleted: true } : { content: revertedText(file) }),
					}));
				} catch (error) {
					if (error instanceof TurnRevertError) {
						const code = error.code === "missing" ? "missing" : "modified";
						throw new PromptUndoError(code, error.message, error.path);
					}
					throw error;
				}
			}
			const model = this.model;
			const thinkingLevel = this.thinkingLevel;
			const operationId = randomUUID();
			const record: PromptUndoRecord = {
				operationId,
				entryId: preview.entryId,
				scope,
				text: preview.text,
				...(preview.images.length ? { images: preview.images } : {}),
				previousLeafId: pending.previousLeafId,
				files: journal,
			};
			const navigated = await this.navigateTree(preview.entryId, {
				position: "before",
				cause: "prompt-undo",
				onLeafCut: () => {
					// The prepared record is the first entry after the cut: a crash from
					// here on is recoverable from it, and the branch already points here.
					this.sessionManager.appendCustomEntry(PROMPT_UNDO_TYPE, record);
				},
			});
			if (navigated.cancelled) throw new PromptUndoError("changed", "The undo was cancelled");
			// Keep the current selection on the restored path, including after a restart.
			if (model) this.sessionManager.appendModelChange(model.provider, model.id);
			this.sessionManager.appendThinkingLevelChange(thinkingLevel);
			const paths = await this._writeUndoJournal(journal);
			this.sessionManager.appendCustomEntry(PROMPT_UNDO_COMMITTED_TYPE, { operationId });
			return {
				operationId,
				entryId: preview.entryId,
				text: preview.text,
				images: preview.images,
				scope,
				files: paths,
				replayed: false,
			};
		} finally {
			this._undoPending = undefined;
		}
	}

	/** The user changed their mind about the scope: nothing was written. */
	cancelUndo(): void {
		this._undoPending = undefined;
	}

	private _latestUndoablePrompt(
		branch: readonly SessionEntry[] = this.sessionManager.getBranch(),
	): SessionEntry | undefined {
		for (let index = branch.length - 1; index >= 0; index -= 1) {
			const entry = branch[index];
			if (entry?.type === "message" && entry.message.role === "user") return entry;
		}
		return undefined;
	}

	/** The prompt as typed: its `prompt-input` record, else the recorded message text. */
	private _originalPromptText(entry: SessionEntry): string {
		if (entry.type !== "message") return "";
		for (const candidate of [...this.sessionManager.getEntries()].reverse()) {
			if (candidate.type !== "custom" || candidate.customType !== PROMPT_INPUT_TYPE) continue;
			const data = candidate.data as { entryId?: unknown; text?: unknown } | undefined;
			if (data?.entryId === entry.id && typeof data.text === "string") return data.text;
		}
		const message = entry.message as { content?: unknown };
		return contentText(message.content as Parameters<typeof contentText>[0], "");
	}

	/** Images the prompt carried, from the recorded user message. */
	private _promptImages(entry: SessionEntry): ImageContent[] {
		const message = entry.type === "message" ? (entry.message as { content?: unknown }) : undefined;
		if (!Array.isArray(message?.content)) return [];
		return (message.content as Array<{ type?: string }>).filter(
			(part): part is ImageContent => part?.type === "image",
		) as ImageContent[];
	}

	private async _waitForUndoSettlement(): Promise<void> {
		const deadline = Date.now() + PROMPT_UNDO_SETTLE_TIMEOUT_MS;
		while (!this.isSettled) {
			if (Date.now() >= deadline)
				throw new PromptUndoError("timeout", "The interrupted turn did not settle in time");
			await sleep(50);
		}
	}

	/** Write the journaled files; a delete that is already gone is not an error. */
	private async _writeUndoJournal(
		journal: readonly { readonly path: string; readonly content?: string; readonly deleted?: boolean }[],
	): Promise<string[]> {
		for (const file of journal) {
			if (file.deleted)
				await unlink(file.path).catch((error: NodeJS.ErrnoException) => {
					if (error.code !== "ENOENT") throw error;
				});
			else await writeFileAtomic(file.path, file.content ?? "");
		}
		return journal.map((file) => file.path);
	}

	private async _prompt(text: string, options?: PromptOptions): Promise<void> {
		const stopVersionAtAdmission = this._taskStopVersion;
		const forwardedBy = this._commandSources.at(-1);
		const expandPromptTemplates = options?.expandPromptTemplates ?? true;
		const preflightResult = options?.preflightResult;
		// What the user produced, before skill/template expansion: an undo puts
		// this line back, not the instructions the model received.
		const originalInputText = text;
		let messages: AgentMessage[] | undefined;

		try {
			// Handle extension commands first (execute immediately, even during streaming)
			// Extension commands manage their own LLM interaction via pi.sendMessage()
			if (expandPromptTemplates && text.startsWith("/")) {
				// A command is accepted as soon as its handler returns for prompt
				// purposes, even though the turn it started may still be running.
				const handled = await this._tryExecuteExtensionCommand(
					text,
					() => preflightResult?.(true),
					options?.source ?? "interactive",
					options?.images,
				);
				if (handled) {
					// Extension command executed, no prompt to send
					return;
				}
			}

			if (this._compactionAbortController !== undefined) {
				throw new Error(
					"Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.",
				);
			}

			// Emit input event for extension interception (before skill/template expansion)
			let currentText = text;
			let currentImages = options?.images;
			if (this._extensionRunner.hasHandlers("input")) {
				const inputResult = await this._extensionRunner.emitInput(
					currentText,
					currentImages,
					options?.source ?? "interactive",
					this.isStreaming ? options?.streamingBehavior : undefined,
				);
				if (inputResult.action === "handled") {
					if (!this._rewritePending) preflightResult?.(true);
					return;
				}
				if (inputResult.action === "transform") {
					currentText = inputResult.text;
					currentImages = inputResult.images ?? currentImages;
				}
			}

			// Expand skill commands (/skill:name args) and prompt templates (/template args)
			let expandedText = currentText;
			let skills: SkillInvocation[] | undefined;
			if (expandPromptTemplates) {
				const expanded = this._expandSkillCommands(expandedText);
				expandedText = expanded.text;
				skills = expanded.skills;
				// A template only matches text that leads with its command; expanded
				// instructions lead instead, so the recorded spans stay valid.
				expandedText = expandPromptTemplate(expandedText, [...this.promptTemplates]);
			}

			// If streaming, queue via steer() or followUp() based on option
			if (this.isStreaming) {
				if (!options?.streamingBehavior) {
					throw new Error(
						"Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
					);
				}
				if (options.streamingBehavior === "followUp") {
					await this._queueFollowUp(expandedText, currentImages, options?.source, skills);
				} else {
					await this._queueSteer(expandedText, currentImages, options?.source, skills);
				}
				preflightResult?.(true);
				return;
			}

			// An extension-started turn must not run past a decision the user has not
			// answered; the message waits for the turn that answers it. A user's own
			// message always runs, because that is how the decision gets answered.
			if (options?.source === "extension" && this.hasPendingUserDecision) {
				await this._queueFollowUp(expandedText, currentImages, options.source, skills);
				preflightResult?.(true);
				return;
			}

			// Flush any pending bash and custom messages before the new prompt
			this._flushPendingBashMessages();
			this._flushPendingCustomMessages();

			// Validate model
			if (!this.model) {
				throw new Error(formatNoModelSelectedMessage());
			}

			const hasConfiguredAuth =
				this._modelRuntime.hasConfiguredAuth(this.model.provider) ||
				(await this._modelRuntime.checkAuth(this.model.provider)) !== undefined;
			if (!hasConfiguredAuth) {
				const isOAuth = this._modelRuntime.isUsingOAuth(this.model.provider);
				if (isOAuth) {
					throw new Error(
						`Authentication failed for "${this.model.provider}". ` +
							`Credentials may have expired or network is unavailable. ` +
							`Run '/login ${this.model.provider}' to re-authenticate.`,
					);
				}
				throw new Error(formatNoApiKeyFoundMessage(this.model.provider));
			}

			// Check if we need to compact before sending (catches aborted responses).
			// The user's new prompt is sent below, so do not call agent.continue() here.
			const lastAssistant = this._findLastAssistantMessage();
			if (lastAssistant) {
				// Threshold maintenance needs the incoming prompt assembled below: CLM and the v2
				// trigger policy check it in _runAgentPrompt. Real overflow recovery still runs immediately.
				await this._checkCompaction(
					lastAssistant,
					false,
					this._usesTriggerPolicyV2() ||
						(!!this._getLiveContext() && this.settingsManager.getAutoClmSettings().enabled && !this._manualClm),
				);
			}

			// Build messages array (custom message if any, then user message)
			messages = [];

			// Add user message
			const userContent: (TextContent | ImageContent)[] = [{ type: "text", text: expandedText }];
			if (currentImages) {
				userContent.push(...currentImages);
			}
			const userMessage: AgentMessage = {
				role: "user",
				content: userContent,
				...(skills?.length ? { skills } : {}),
				timestamp: Date.now(),
			};
			// A prompt a person typed is theirs, whatever delivered it. Recorded by
			// identity so the delivery rule and the delivery event can tell it from
			// work an extension queued on their behalf.
			if ((options?.source ?? "interactive") !== "extension") this._queuedFromUser.add(userMessage);
			// `prompt-input` is written when this message is persisted (message_end):
			// by then the entry id it links to exists.
			if ((options?.source ?? "interactive") !== "extension")
				this._promptInputOriginals.set(userMessage, { text: originalInputText });
			messages.push(userMessage);

			// Inject any pending "nextTurn" messages as context alongside the user message
			for (const msg of this._pendingNextTurnMessages) {
				messages.push(msg);
			}
			this._pendingNextTurnMessages = [];

			// Emit before_agent_start extension event
			const result = await this._extensionRunner.emitBeforeAgentStart(
				expandedText,
				currentImages,
				this._baseSystemPrompt,
				this._baseSystemPromptOptions,
			);
			// Add all custom messages from extensions
			if (result?.messages) {
				for (const msg of result.messages) {
					messages.push({
						role: "custom",
						customType: msg.customType,
						// Untyped extensions can pass null/missing content; normalize at ingestion.
						content: msg.content ?? [],
						display: msg.display,
						details: msg.details,
						timestamp: Date.now(),
					});
				}
			}
			// Apply extension-modified system prompt, or reset to base
			if (result?.systemPrompt !== undefined) {
				this._systemPromptOverride = result.systemPrompt;
				this.agent.state.systemPrompt = result.systemPrompt;
			} else {
				// Ensure we're using the base prompt (in case previous turn had modifications)
				this._systemPromptOverride = undefined;
				this.agent.state.systemPrompt = this._baseSystemPrompt;
			}
		} catch (error) {
			preflightResult?.(false);
			throw error;
		}

		if (!messages) {
			return;
		}

		// During an edit, a failed handler must not start the input it forwarded.
		if (forwardedBy?.ready) await forwardedBy.ready;
		preflightResult?.(true);
		if (forwardedBy) this._rewritePending?.accept();
		await this._runAgentPrompt(messages, stopVersionAtAdmission);
	}

	/**
	 * The command line's images for the turn its handler forwards, once: a second
	 * forwarded message (or one that brought its own images) does not repeat them.
	 */
	private _takeCommandImages(entry: { images?: ImageContent[] } | undefined): ImageContent[] | undefined {
		const images = entry?.images;
		if (entry) entry.images = undefined;
		return images;
	}

	/**
	 * Try to execute an extension command. Returns true if command was found and executed.
	 */
	private async _tryExecuteExtensionCommand(
		text: string,
		onAccepted?: () => void,
		source: InputSource = "interactive",
		images?: ImageContent[],
	): Promise<boolean> {
		// Parse command name and args
		const commandName = slashCommandNameOf(text) ?? "";
		const spaceIndex = text.indexOf(" ");
		const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1);

		if (await this._handleLiveContextCommand(commandName, args)) {
			onAccepted?.();
			return true;
		}

		const command = this._extensionRunner.getCommand(commandName);
		if (!command) return false;

		// Get command context from extension runner (includes session control methods)
		const ctx = this._extensionRunner.createCommandContext();

		const turns: Promise<unknown>[] = [];
		const rewriting = this._rewritePending !== undefined;
		// The source entry travels with its own handler: two commands can overlap and
		// finish out of order, and removing by position keeps each one's source with
		// the work it forwarded.
		let finishHandler: (() => void) | undefined;
		let failHandler: ((error: unknown) => void) | undefined;
		const ready = rewriting
			? new Promise<void>((resolve, reject) => {
					finishHandler = resolve;
					failHandler = reject;
				})
			: undefined;
		void ready?.catch(() => {});
		const sourceEntry = { source, ready, args: args.trim(), images: images?.length ? images : undefined };
		let handlerFailed = false;
		let handlerError: unknown;
		this._openCommandTurns.push(turns);
		this._commandSources.push(sourceEntry);
		try {
			await command.handler(args, ctx);
			finishHandler?.();
		} catch (err) {
			handlerFailed = true;
			handlerError = err;
			failHandler?.(err);
			// Emit error via extension runner
			this._extensionRunner.emitError({
				extensionPath: `command:${commandName}`,
				event: "command",
				error: err instanceof Error ? err.message : String(err),
			});
		} finally {
			const turnIndex = this._openCommandTurns.indexOf(turns);
			if (turnIndex !== -1) this._openCommandTurns.splice(turnIndex, 1);
			const sourceIndex = this._commandSources.indexOf(sourceEntry);
			if (sourceIndex !== -1) this._commandSources.splice(sourceIndex, 1);
		}

		// The handler may have handed work to the agent and returned. Acceptance is
		// known now — a caller gating on it (RPC) must not wait for the turn — but
		// completion is not, so settle before letting the caller tear the session
		// down. Each binding already reports its own failure; settling must not
		// rethrow or mask the command's result.
		if (!rewriting) onAccepted?.();
		if (turns.length > 0) {
			const results = await Promise.allSettled(turns);
			const rejected = results.find((result) => result.status === "rejected");
			if (rewriting && this._rewritePending && rejected?.status === "rejected") throw rejected.reason;
		}
		if (rewriting && handlerFailed) throw handlerError;
		return true;
	}

	/** Record a turn started by any open command handler, so its prompt can wait. */
	private _trackDeferredCommandTurn(turn: Promise<unknown>): void {
		for (const tracker of this._openCommandTurns) tracker.push(turn);
	}

	/**
	 * Read the instruction bodies of `names` from the skills this session loaded.
	 *
	 * A name that no longer resolves is skipped rather than raised: the catalog in
	 * the system prompt still lists what exists, and a run must not fail because a
	 * skill file was removed between discovery and use. A read failure is reported
	 * through the extension error channel, as the single-command expander always did.
	 */
	private _readSkillEntries(names: readonly string[]): SkillInstructionsInput[] {
		const available = this.resourceLoader.getSkills().skills;
		const entries: SkillInstructionsInput[] = [];
		for (const name of names) {
			const skill = available.find((candidate) => candidate.name === name);
			if (!skill) continue;
			try {
				const content = readFileSync(skill.filePath, "utf-8");
				entries.push({
					name: skill.name,
					location: skill.filePath,
					baseDir: skill.baseDir,
					body: stripFrontmatter(content).trim(),
				});
			} catch (err) {
				// Emit error like extension commands do
				this._extensionRunner.emitError({
					extensionPath: skill.filePath,
					event: "skill_expansion",
					error: err instanceof Error ? err.message : String(err),
				});
			}
		}
		return entries;
	}

	/**
	 * Put the instructions of `names` in front of a message the host assembled.
	 *
	 * A goal continuation and a scheduled execution are not text a person typed:
	 * their prompt and objective are already in the message. The instructions ride
	 * in front of it as encoded blocks, which is what keeps them readable after
	 * compaction and what a later turn reads instead of loading the skill again.
	 */
	private _withLeadingSkills(
		content: string | (TextContent | ImageContent)[],
		names: readonly string[],
	): string | (TextContent | ImageContent)[] {
		const entries = this._readSkillEntries(names);
		if (entries.length === 0) return content;
		const blocks = renderLeadingSkillBlocks(entries);
		if (typeof content === "string") return `${blocks}\n\n${content}`;
		// One text block carries both, so a reader that joins text parts still sees
		// the blank line the block separator needs.
		const text = content
			.filter((part): part is TextContent => part.type === "text")
			.map((part) => part.text)
			.join("\n");
		const images = content.filter((part): part is ImageContent => part.type === "image");
		const merged = text ? `${blocks}\n\n${text}` : blocks;
		return images.length > 0 ? [{ type: "text", text: merged }, ...images] : merged;
	}

	/**
	 * Expand the skill commands that lead a prompt.
	 *
	 * Every `/skill:<name>` before the first other word loads its instructions,
	 * in the order the user named them, up to {@link MAX_SKILL_COMMANDS}. Repeats
	 * load once and anything past the cap stays in the request as text, so no
	 * word the user typed disappears and the model can still read a skill the
	 * prompt names but this message did not expand.
	 *
	 * The expansion is the recorded message: the returned text is what the model
	 * reads from now on, and `skills` records where each body sits inside it.
	 * Nothing re-runs this for a recorded message, so earlier turns keep the
	 * bytes they were sent with.
	 */
	private _expandSkillCommands(text: string): { text: string; skills?: SkillInvocation[] } {
		const commands = takeLeadingSkillCommands(text);
		if (commands.names.length === 0) return { text };

		const entries = this._readSkillEntries(commands.names);
		if (entries.length === 0) return { text };

		const unread = commands.names.filter((name) => !entries.some((entry) => entry.name === name));
		const request = [unread.map((name) => `/skill:${name}`).join(" "), commands.rest].filter(Boolean).join(" ");
		const rendered = renderSkillInstructions(entries, request);
		return { text: rendered.text, skills: rendered.skills };
	}

	/**
	 * Queue a steering message while the agent is running.
	 * Delivered after the current assistant turn finishes executing its tool calls,
	 * before the next LLM call.
	 * Expands skill commands and prompt templates. Refuses commands.
	 * @param images Optional image attachments to include with the message
	 * @throws Error if text is a command
	 */
	async steer(text: string, images?: ImageContent[]): Promise<void> {
		// A command is not a message: it runs on the spot, so it cannot be queued.
		this._throwIfCommand(text);

		// Expand skill commands and prompt templates
		const expanded = this._expandSkillCommands(text);
		const expandedText = expandPromptTemplate(expanded.text, [...this.promptTemplates]);

		await this._queueSteer(expandedText, images, undefined, expanded.skills);
	}

	/**
	 * Queue a follow-up message to be processed after the agent finishes.
	 * Delivered only when agent has no more tool calls or steering messages.
	 * Expands skill commands and prompt templates. Refuses commands.
	 * @param images Optional image attachments to include with the message
	 * @throws Error if text is a command
	 */
	async followUp(text: string, images?: ImageContent[]): Promise<void> {
		// A command is not a message: it runs on the spot, so it cannot be queued.
		this._throwIfCommand(text);

		// Expand skill commands and prompt templates
		const expanded = this._expandSkillCommands(text);
		const expandedText = expandPromptTemplate(expanded.text, [...this.promptTemplates]);

		await this._queueFollowUp(expandedText, images, undefined, expanded.skills);
	}

	/**
	 * Internal: Queue a steering message (already expanded, no extension command check).
	 */
	/**
	 * Whether this queued message may be delivered now.
	 *
	 * A pending decision holds work that would run on the user's behalf — a goal
	 * continuation, a cron delivery, a lane waking its parent. It does not hold
	 * what the user wrote: their message is how they answer, and it may be waiting
	 * in the queue from before the decision existed. Asked per message, because
	 * the loop delivers a batch at a time and would otherwise carry the refused
	 * work along with the allowed one.
	 */
	private _queueDeliveryAllowed = (message: AgentMessage): boolean =>
		!this.hasPendingUserDecision || this._queuedFromUser.has(message);

	private async _queueSteer(
		text: string,
		images?: ImageContent[],
		source?: InputSource,
		skills?: SkillInvocation[],
	): Promise<void> {
		this._steeringMessages.push(text);
		this._emitQueueUpdate();
		const content: (TextContent | ImageContent)[] = [{ type: "text", text }];
		if (images) {
			content.push(...images);
		}
		const message: AgentMessage = {
			role: "user",
			content,
			...(skills?.length ? { skills } : {}),
			timestamp: Date.now(),
		};
		if (source !== "extension") this._queuedFromUser.add(message);
		this.agent.steer(message);
	}

	/**
	 * Internal: Queue a follow-up message (already expanded, no extension command check).
	 */
	private async _queueFollowUp(
		text: string,
		images?: ImageContent[],
		source?: InputSource,
		skills?: SkillInvocation[],
	): Promise<void> {
		this._followUpMessages.push(text);
		this._emitQueueUpdate();
		const content: (TextContent | ImageContent)[] = [{ type: "text", text }];
		if (images) {
			content.push(...images);
		}
		const message: AgentMessage = {
			role: "user",
			content,
			...(skills?.length ? { skills } : {}),
			timestamp: Date.now(),
		};
		if (source !== "extension") this._queuedFromUser.add(message);
		this.agent.followUp(message);
	}

	/**
	 * Throw an error if `text` is a command the kernel runs immediately.
	 *
	 * A command is not a message: it would be dispatched by `prompt()` (or
	 * `submit()`) whether or not a run is going, and running it as a queued user
	 * turn would either be refused or send the literal line to the model.
	 */
	private _throwIfCommand(text: string): void {
		const commandName = slashCommandNameOf(text);
		if (commandName === undefined || !this._isCommandName(commandName)) return;
		throw new Error(
			`Command "/${commandName}" cannot be queued as a message. Use prompt() or submit() to run it, during or between runs.`,
		);
	}

	/**
	 * Send a custom message to the session. Creates a CustomMessageEntry.
	 *
	 * Handles four cases:
	 * - Streaming: queues message, processed when loop pulls from queue
	 * - Streaming + triggerTurn false: appended to state/session once the current turn ends
	 * - Not streaming + triggerTurn: appends to state/session, starts new turn
	 * - Not streaming + no trigger: appends to state/session, no turn
	 *
	 * @param message Custom message with customType, content, display, details
	 * @param options.triggerTurn If true and not streaming, triggers a new LLM turn
	 * @param options.deliverAs Delivery mode: "steer", "followUp", or "nextTurn"
	 */
	async sendCustomMessage<T = unknown>(
		message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details">,
		options?: {
			triggerTurn?: boolean;
			deliverAs?: "steer" | "followUp" | "nextTurn";
			/** Skills whose instructions lead this message. See {@link _withLeadingSkills}. */
			expandSkills?: readonly string[];
		},
	): Promise<void> {
		const forwardedBy = this._commandSources.at(-1);
		const appMessage = {
			role: "custom" as const,
			customType: message.customType,
			// Untyped extensions can pass null/missing content; normalize at ingestion.
			content: options?.expandSkills?.length
				? this._withLeadingSkills(message.content ?? [], options.expandSkills)
				: (message.content ?? []),
			display: message.display,
			details: message.details,
			timestamp: Date.now(),
		} satisfies CustomMessage<T>;
		if (options?.deliverAs === "nextTurn") {
			this._pendingNextTurnMessages.push(appMessage);
		} else if (this.isStreaming && options?.triggerTurn !== false) {
			if (options?.deliverAs === "followUp") {
				this.agent.followUp(appMessage);
			} else {
				this.agent.steer(appMessage);
			}
		} else if (options?.triggerTurn) {
			// A message forwarded by the edited command is that edit's own input: the
			// only pending decision here is the rewrite guard protecting it, so holding
			// it back would report that the edit started nothing.
			if (this.hasPendingUserDecision) {
				// A decision the user has not answered blocks automatic starts. Hold the
				// message in the pending set the session already owns, so it lands as
				// context in the turn that answers the decision: queuing it on the agent
				// would bypass the queue ledger and vanish on abort.
				this._pendingCustomMessages.push(appMessage);
			} else {
				if (forwardedBy?.ready) await forwardedBy.ready;
				// The command line's images have no message to ride in a custom-message turn,
				// so they arrive as the user's own task message ahead of it.
				const images = this._takeCommandImages(forwardedBy);
				if (forwardedBy) this._rewritePending?.accept();
				await this._runAgentPrompt(
					images && forwardedBy
						? [
								{
									role: "user",
									content: [{ type: "text", text: forwardedBy.args }, ...images],
									timestamp: Date.now(),
								},
								appMessage,
							]
						: appMessage,
				);
			}
		} else if (this.isStreaming) {
			// Appending now would put the message between an assistant tool call and its
			// result, which providers that validate message order reject on replay. Defer
			// to the end of the turn. Nothing is emitted yet: message events must not
			// describe messages the session tree does not contain.
			this._pendingCustomMessages.push(appMessage);
		} else {
			this._appendCustomMessage(appMessage);
		}
	}

	private _appendCustomMessage(appMessage: CustomMessage): void {
		const entryId = this.sessionManager.appendCustomMessageEntry(
			appMessage.customType,
			appMessage.content,
			appMessage.display,
			appMessage.details,
			appMessage.timestamp,
		);
		// One fact, one time: the entry is what a reopened runtime replays, so the
		// live message takes its timestamp from the record instead of a second clock
		// read, which could land on the next millisecond.
		const entry = this.sessionManager.getEntry(entryId);
		if (entry?.type === "custom_message") {
			appMessage.timestamp = Date.parse(entry.timestamp);
			// The live message is the entry, so it answers to the same identity.
			appMessage.entryId = entryId;
		}
		this.agent.state.messages.push(appMessage);
		this._emit({ type: "message_start", message: appMessage });
		this._emit({ type: "message_end", message: appMessage });
	}

	/**
	 * Append custom messages queued while the agent was running.
	 * Called once the current turn's tool results are in agent state and session history.
	 *
	 * A pending decision holds them, like every other message no person wrote: these
	 * are context an extension queued on the user's behalf, and the rule that keeps
	 * automatic work out of a turn applies to them too. They flush once the decision
	 * is answered — at that turn's end, or at the next one.
	 */
	private _flushPendingCustomMessages(): void {
		if (this._pendingCustomMessages.length === 0) return;
		// Held like any other message no person wrote: it flushes once the decision is
		// answered, not into a question typed while it waits.
		if (this.hasPendingUserDecision) return;
		const pending = this._pendingCustomMessages;
		this._pendingCustomMessages = [];
		for (const appMessage of pending) {
			this._appendCustomMessage(appMessage);
		}
	}

	/**
	 * Send a user message to the agent. Always triggers a turn.
	 * When the agent is streaming, use deliverAs to specify how to queue the message.
	 *
	 * @param content User message content (string or content array)
	 * @param options.deliverAs Delivery mode when streaming: "steer" or "followUp"
	 * @param options.expandPromptTemplates Whether to dispatch extension commands and expand skill commands and prompt templates. Default: false.
	 */
	async sendUserMessage(
		content: string | (TextContent | ImageContent)[],
		options?: {
			deliverAs?: "steer" | "followUp";
			expandPromptTemplates?: boolean;
			/** Origin used by input extension hooks; extension callers keep the default. */
			source?: InputSource;
		},
	): Promise<void> {
		// Normalize content to text string + optional images
		let text: string;
		let images: ImageContent[] | undefined;

		if (typeof content === "string") {
			text = content;
		} else {
			const textParts: string[] = [];
			images = [];
			for (const part of content) {
				if (part.type === "text") {
					textParts.push(part.text);
				} else {
					images.push(part);
				}
			}
			text = textParts.join("\n");
			if (images.length === 0) images = undefined;
		}

		// A handler forwarding the task text also forwards the command line's images.
		// Taken even when this message brings its own, so a later one does not repeat them.
		const commandImages = this._takeCommandImages(this._commandSources.at(-1));
		await this.prompt(text, {
			expandPromptTemplates: options?.expandPromptTemplates ?? false,
			streamingBehavior: options?.deliverAs,
			images: images ?? commandImages,
			// A command handler forwarding the user's own request passes that origin
			// through: the user typed the command, so the text may answer a pending
			// decision. Outside a command, the default keeps extension-generated
			// text behind the gate.
			source: options?.source ?? this._commandSources.at(-1)?.source ?? "extension",
		});
	}

	/**
	 * Clear all queued messages and return them.
	 * Useful for restoring to editor when user aborts.
	 * @returns Object with steering and followUp arrays
	 */
	clearQueue(): { steering: string[]; followUp: string[] } {
		const steering = [...this._steeringMessages];
		const followUp = [...this._followUpMessages];
		this._steeringMessages = [];
		this._followUpMessages = [];
		// Custom messages held behind a pending decision are queue entries too:
		// leaving them would deliver content the caller believes it cleared.
		this._pendingCustomMessages = [];
		this.agent.clearAllQueues();
		this._emitQueueUpdate();
		return { steering, followUp };
	}

	/** Number of pending messages (includes both steering and follow-up) */
	get pendingMessageCount(): number {
		return this._steeringMessages.length + this._followUpMessages.length + this._pendingCustomMessages.length;
	}

	/** Get pending steering messages (read-only) */
	getSteeringMessages(): readonly string[] {
		return this._steeringMessages;
	}

	/** Get pending follow-up messages (read-only) */
	getFollowUpMessages(): readonly string[] {
		return this._followUpMessages;
	}

	get resourceLoader(): ResourceLoader {
		return this._resourceLoader;
	}

	/**
	 * Abort current operation and wait for agent to become idle.
	 */
	async abort(): Promise<void> {
		this._abortCurrentRun();
		await this.waitForIdle();
	}

	private _abortCurrentRun(): void {
		// Cancellation spans the whole run, including gaps between agent attempts.
		this._agentRunAbortController?.abort();
		this.abortRetry();
		this.abortCompaction();
		this.agent.abort();
	}

	async waitForIdle(): Promise<void> {
		if (this.isIdle) {
			return;
		}
		await this._getIdleWaitPromise();
	}

	// =========================================================================
	// Model Management
	// =========================================================================

	private async _emitModelSelect(
		nextModel: Model<any>,
		previousModel: Model<any> | undefined,
		source: "set" | "cycle" | "restore",
	): Promise<void> {
		if (modelsAreEqual(previousModel, nextModel)) return;
		await this._extensionRunner.emit({
			type: "model_select",
			model: nextModel,
			previousModel,
			source,
		});
	}

	/**
	 * Set model directly.
	 * Validates that auth is configured and saves to the session transcript.
	 * Persists to global defaults only when options.persist is true.
	 * @throws Error if no auth is configured for the model
	 */
	async setModel(model: Model<any>, options: ModelMutationOptions = {}): Promise<void> {
		if (!(await this._modelRuntime.checkAuth(model.provider))) {
			throw new Error(`No API key for ${model.provider}/${model.id}`);
		}

		const previousModel = this.model;
		const thinkingLevel = this._getThinkingLevelForModelSwitch(model);
		this.agent.state.model = model;
		this.sessionManager.appendModelChange(model.provider, model.id);
		if (options.persist) {
			this.settingsManager.setDefaultModelAndProvider(model.provider, model.id);
			this._addPersistedDefaultToNonEmptyScope(model);
		}

		// Apply thinking level for the new model.
		// Per-model thinking level overrides take priority over the global default.
		// Model persistence does not implicitly rewrite the global thinking default.
		this.setThinkingLevel(thinkingLevel);

		await this._emitModelSelect(model, previousModel, "set");
	}

	/**
	 * Replace the active model object without changing model selection, thinking
	 * level or persisted model records. The provider/id must stay the same; this
	 * is for effective metadata such as a host-selected context budget.
	 */
	rebindModel(model: Model<any>): void {
		const previous = this.model;
		if (!previous || !modelsAreEqual(previous, model)) {
			throw new Error("rebindModel requires the same provider and model id");
		}
		const rebound: Model<any> = {
			...model,
			thinkingLevelMap: model.thinkingLevelMap ?? previous.thinkingLevelMap,
			reasoning: model.reasoning || previous.reasoning,
		};
		this.agent.state.model = rebound;
		this._scopedModels = this._scopedModels.map((entry) =>
			modelsAreEqual(entry.model, rebound) ? { ...entry, model: rebound } : entry,
		);
	}

	private _addPersistedDefaultToNonEmptyScope(model: Model<any>): void {
		if (this._scopedModels.length === 0) return;
		if (this._scopedModels.some((scoped) => modelsAreEqual(scoped.model, model))) return;

		this._scopedModels = [...this._scopedModels, { model }];

		const enabledModels = this.settingsManager.getEnabledModels();
		if (!enabledModels?.length) return;

		const modelReference = `${model.provider}/${model.id}`;
		if (enabledModels.some((pattern) => pattern.toLowerCase() === modelReference.toLowerCase())) return;
		this.settingsManager.setEnabledModels([...enabledModels, modelReference]);
	}

	/**
	 * Cycle to next/previous model.
	 * Uses scoped models (from --models flag) if available, otherwise all available models.
	 * @param direction - "forward" (default) or "backward"
	 * @returns The new model info, or undefined if only one model available
	 */
	async cycleModel(
		direction: "forward" | "backward" = "forward",
		options: ModelMutationOptions = {},
	): Promise<ModelCycleResult | undefined> {
		if (this._scopedModels.length > 0) {
			return this._cycleScopedModel(direction, options);
		}
		return this._cycleAvailableModel(direction, options);
	}

	private async _cycleScopedModel(
		direction: "forward" | "backward",
		options: ModelMutationOptions,
	): Promise<ModelCycleResult | undefined> {
		const availableIds = new Set(
			this._modelRuntime.getAvailableSnapshot().map((model) => `${model.provider}\0${model.id}`),
		);
		const scopedModels = this._scopedModels.filter((scoped) =>
			availableIds.has(`${scoped.model.provider}\0${scoped.model.id}`),
		);
		if (scopedModels.length <= 1) return undefined;

		const currentModel = this.model;
		let currentIndex = scopedModels.findIndex((sm) => modelsAreEqual(sm.model, currentModel));

		if (currentIndex === -1) currentIndex = 0;
		const len = scopedModels.length;
		const nextIndex = direction === "forward" ? (currentIndex + 1) % len : (currentIndex - 1 + len) % len;
		const next = scopedModels[nextIndex];
		const thinkingLevel = this._getThinkingLevelForModelSwitch(next.model, next.thinkingLevel);

		// Apply model
		this.agent.state.model = next.model;
		this.sessionManager.appendModelChange(next.model.provider, next.model.id);
		if (options.persist) {
			this.settingsManager.setDefaultModelAndProvider(next.model.provider, next.model.id);
			this._addPersistedDefaultToNonEmptyScope(next.model);
		}

		// Apply thinking level for the new model.
		// - Explicit scoped model thinking level overrides defaults
		// - Per-model thinking level overrides take priority over the global default
		// setThinkingLevel clamps to model capabilities.
		// Model persistence does not implicitly rewrite the global thinking default.
		this.setThinkingLevel(thinkingLevel);

		await this._emitModelSelect(next.model, currentModel, "cycle");

		return { model: next.model, thinkingLevel: this.thinkingLevel, isScoped: true };
	}

	private async _cycleAvailableModel(
		direction: "forward" | "backward",
		options: ModelMutationOptions,
	): Promise<ModelCycleResult | undefined> {
		const availableModels = this._modelRuntime.getAvailableSnapshot();
		if (availableModels.length <= 1) return undefined;

		const currentModel = this.model;
		let currentIndex = availableModels.findIndex((m) => modelsAreEqual(m, currentModel));

		if (currentIndex === -1) currentIndex = 0;
		const len = availableModels.length;
		const nextIndex = direction === "forward" ? (currentIndex + 1) % len : (currentIndex - 1 + len) % len;
		const nextModel = availableModels[nextIndex];

		const thinkingLevel = this._getThinkingLevelForModelSwitch(nextModel);
		this.agent.state.model = nextModel;
		this.sessionManager.appendModelChange(nextModel.provider, nextModel.id);
		if (options.persist) {
			this.settingsManager.setDefaultModelAndProvider(nextModel.provider, nextModel.id);
			this._addPersistedDefaultToNonEmptyScope(nextModel);
		}

		// Apply thinking level for the new model.
		// Model persistence does not implicitly rewrite the global thinking default.
		this.setThinkingLevel(thinkingLevel);

		await this._emitModelSelect(nextModel, currentModel, "cycle");

		return { model: nextModel, thinkingLevel: this.thinkingLevel, isScoped: false };
	}

	// =========================================================================
	// Thinking Level Management
	// =========================================================================

	/**
	 * Set thinking level.
	 * Clamps to model capabilities based on available thinking levels.
	 * Saves the clamped level to the session transcript only if the level actually changes.
	 * Persists the requested level to global defaults only when options.persist is true.
	 */
	setThinkingLevel(level: ThinkingLevel, options: ModelMutationOptions = {}): void {
		const availableLevels = this.getAvailableThinkingLevels();
		const effectiveLevel = availableLevels.includes(level) ? level : this._clampThinkingLevel(level, availableLevels);

		// Only persist if actually changing
		const previousLevel = this.agent.state.thinkingLevel;
		const isChanging = effectiveLevel !== previousLevel;

		this.agent.state.thinkingLevel = effectiveLevel;

		if (options.persist) {
			this.settingsManager.setDefaultThinkingLevel(level);
		}

		if (isChanging) {
			this.sessionManager.appendThinkingLevelChange(effectiveLevel);
			this._emit({ type: "thinking_level_changed", level: effectiveLevel });
			void this._extensionRunner.emit({
				type: "thinking_level_select",
				level: effectiveLevel,
				previousLevel,
			});
		}
	}

	/**
	 * Cycle to next thinking level.
	 * @returns New level, or undefined if model doesn't support thinking
	 */
	cycleThinkingLevel(options: ModelMutationOptions = {}): ThinkingLevel | undefined {
		if (!this.supportsThinking()) return undefined;

		const levels = this.getAvailableThinkingLevels();
		const currentIndex = levels.indexOf(this.thinkingLevel);
		const nextIndex = (currentIndex + 1) % levels.length;
		const nextLevel = levels[nextIndex];

		this.setThinkingLevel(nextLevel, options);
		return nextLevel;
	}

	/**
	 * Get available thinking levels for current model.
	 * The provider will clamp to what the specific model supports internally.
	 */
	getAvailableThinkingLevels(): ThinkingLevel[] {
		if (!this.model) return [...THINKING_LEVEL_OPTIONS];
		return getSupportedThinkingLevels(this.model) as ThinkingLevel[];
	}

	/**
	 * Check if current model supports thinking/reasoning.
	 */
	supportsThinking(): boolean {
		return !!this.model?.reasoning;
	}

	private _getThinkingLevelForModelSwitch(targetModel?: Model<any>, explicitLevel?: ThinkingLevel): ThinkingLevel {
		if (explicitLevel !== undefined) {
			return explicitLevel;
		}
		// Per-model default takes priority when switching to a model that has one
		if (targetModel) {
			const perModel = this.settingsManager.getModelThinkingLevel(targetModel.provider, targetModel.id);
			if (perModel !== undefined) {
				return perModel;
			}
		}
		return this.settingsManager.getDefaultThinkingLevel() ?? this.thinkingLevel ?? DEFAULT_THINKING_LEVEL;
	}

	private _clampThinkingLevel(level: ThinkingLevel, _availableLevels: ThinkingLevel[]): ThinkingLevel {
		return this.model ? (clampThinkingLevel(this.model, level) as ThinkingLevel) : "off";
	}

	// =========================================================================
	// Queue Mode Management
	// =========================================================================

	private syncQueueModesFromSettings(): void {
		this.agent.steeringMode = this.settingsManager.getSteeringMode();
		this.agent.followUpMode = this.settingsManager.getFollowUpMode();
	}

	/**
	 * Set steering message mode.
	 * Saves to settings.
	 */
	setSteeringMode(mode: "all" | "one-at-a-time"): void {
		this.agent.steeringMode = mode;
		this.settingsManager.setSteeringMode(mode);
	}

	/**
	 * Set follow-up message mode.
	 * Saves to settings.
	 */
	setFollowUpMode(mode: "all" | "one-at-a-time"): void {
		this.agent.followUpMode = mode;
		this.settingsManager.setFollowUpMode(mode);
	}

	// =========================================================================
	// Compaction
	// =========================================================================

	/** Generate Pi's built-in compaction summary for manual and automatic compaction. */
	private async _runDefaultCompaction(
		preparation: CompactionPreparation,
		requestModel: Model<any>,
		apiKey: string | undefined,
		headers: Record<string, string> | undefined,
		customInstructions: string | undefined,
		signal: AbortSignal,
		env: Record<string, string> | undefined,
		reason: "manual" | "threshold" | "overflow",
		thinkingLevelOverride?: ThinkingLevel,
	): Promise<CompactionResult> {
		if (this.isTaskStopped()) throw new Error("Task stopped before compaction.");
		// Replaying the conversation lets the summary read that cache instead of paying for the whole
		// history again. An overflow run has no reusable prefix: the provider just rejected it.
		const warmSummary = reason === "overflow" ? undefined : await this._warmSummaryRequest(requestModel, signal);
		// Reasoning shares the output cap with the summary body, so standalone/cold summaries
		// (and fallback after a rejected warm replay) cap the session level via
		// `compaction.thinkingLevel`. Warm prefix replay carries its own `thinkingLevel` from the
		// cached live request so the provider's prompt cache stays valid.
		const thinkingLevel =
			thinkingLevelOverride ??
			resolveCompactionThinkingLevel(
				requestModel,
				this.thinkingLevel,
				this.settingsManager.getCompactionThinkingLevel(),
			);
		return this._trace.withSummaryPurpose("compaction", () =>
			compact(
				preparation,
				requestModel,
				apiKey,
				headers,
				customInstructions,
				signal,
				thinkingLevel,
				this.agent.streamFunction,
				env,
				this.settingsManager.getRetrySettings(),
				this._summarizationRetryCallbacks({ source: "compaction", reason }),
				// Same routing as the conversation, so the provider resolves the cache it already wrote.
				this.sessionId,
				warmSummary,
			),
		);
	}

	/**
	 * Manually compact the session context.
	 *
	 * This is the manual entry point used by `/compact`, RPC, and extensions. It is
	 * separate from automatic threshold/overflow compaction, which enters through
	 * `_checkCompaction()` and `_runAutoCompaction()`. After preparation and the
	 * `session_before_compact` hook, both paths call the lower-level `compact()`
	 * function imported from `./compaction/index.ts`, unless the hook cancels or
	 * supplies a custom result.
	 *
	 * Aborts the current agent operation first. Manual compaction never retries or
	 * continues the interrupted agent turn.
	 *
	 * @param customInstructions Optional instructions for the compaction summary
	 */
	async compact(customInstructions?: string): Promise<CompactionResult> {
		await this.abort();
		this._compactionAbortController = new AbortController();
		this._emit({ type: "compaction_start", reason: "manual" });
		let fromExtension = false;
		let attemptModel: Model<any> | undefined;

		try {
			if (!this.model) {
				throw new Error(formatNoModelSelectedMessage());
			}
			attemptModel = this.model;

			const { model: requestModel, apiKey, headers, env } = await this._getSummarizationRequestAuth(this.model);
			attemptModel = requestModel;

			const pathEntries = this.sessionManager.getBranch();
			const settings = this.settingsManager.getCompactionSettings();

			let preparation = prepareCompaction(pathEntries, settings, {
				cwd: this._cwd,
				skills: this._resourceLoader.getSkills().skills,
			});
			const liveCompaction =
				preparation && this._getLiveContext()?.prepareCompaction(preparation, this.agent.state.messages);
			if (liveCompaction) preparation = liveCompaction.preparation;
			if (!preparation) {
				// Check why we can't compact
				const lastEntry = pathEntries[pathEntries.length - 1];
				if (lastEntry?.type === "compaction") {
					throw new Error("Already compacted");
				}
				throw new Error("Nothing to compact (session too small)");
			}

			let extensionCompaction: CompactionResult | undefined;

			if (this._extensionRunner.hasHandlers("session_before_compact")) {
				const result = (await this._extensionRunner.emit({
					type: "session_before_compact",
					preparation,
					branchEntries: pathEntries,
					customInstructions,
					reason: "manual",
					willRetry: false,
					signal: this._compactionAbortController.signal,
				})) as SessionBeforeCompactResult | undefined;

				if (result?.cancel) {
					throw new Error("Compaction cancelled");
				}

				if (result?.compaction) {
					extensionCompaction = result.compaction;
					fromExtension = true;
				}
			}

			let summary: string;
			let firstKeptEntryId: string | undefined;
			let tokensBefore: number;
			let usage: Usage | undefined;
			let details: unknown;

			if (extensionCompaction) {
				// Extension provided compaction content
				summary = extensionCompaction.summary;
				firstKeptEntryId = extensionCompaction.firstKeptEntryId;
				tokensBefore = extensionCompaction.tokensBefore;
				usage = extensionCompaction.usage;
				details = extensionCompaction.details;
			} else {
				// Shared default summary generator, also used by automatic compaction.
				const result = await this._runDefaultCompaction(
					preparation,
					requestModel,
					apiKey,
					headers,
					customInstructions,
					this._compactionAbortController.signal,
					env,
					"manual",
				);
				summary = result.summary;
				firstKeptEntryId = result.firstKeptEntryId;
				tokensBefore = result.tokensBefore;
				usage = result.usage;
				details = result.details;
			}

			if (this._compactionAbortController.signal.aborted) {
				throw new Error("Compaction cancelled");
			}

			// A compaction that keeps nothing has no retained span for the working context to describe.
			if (
				liveCompaction?.preparation.firstKeptEntryId !== undefined &&
				firstKeptEntryId === liveCompaction.preparation.firstKeptEntryId
			) {
				details = { ...(details && typeof details === "object" ? details : {}), liveContext: liveCompaction.tail };
			}
			this._liveContext?.invalidate();
			const toolSearchCompaction = this._buildCompactionToolSearchMetadata(firstKeptEntryId);
			const compactionEntryId = this.sessionManager.appendCompaction(
				summary,
				firstKeptEntryId,
				tokensBefore,
				details,
				fromExtension,
				usage,
				toolSearchCompaction,
			);
			this._trace.recordSummary("compaction", compactionEntryId);
			this._clearThresholdCompactionFailures();
			const newEntries = this.sessionManager.getEntries();
			const sessionContext = this.sessionManager.buildSessionContext();
			this.agent.state.messages = sessionContext.messages;
			this._appendCompactionToolSearchAnnouncement(new Set(toolSearchCompaction?.preCompactDiscoveredTools ?? []));
			const estimatedTokensAfter = estimateMessagesTokens(this.agent.state.messages);

			// Get the saved compaction entry for the extension event
			const savedCompactionEntry = newEntries.find((e) => e.type === "compaction" && e.summary === summary) as
				| CompactionEntry
				| undefined;

			if (this._extensionRunner && savedCompactionEntry) {
				await this._extensionRunner.emit({
					type: "session_compact",
					compactionEntry: savedCompactionEntry,
					fromExtension,
					reason: "manual",
					willRetry: false,
				});
			}

			const compactionResult: CompactionResult = {
				summary,
				firstKeptEntryId,
				tokensBefore,
				estimatedTokensAfter,
				usage,
				details,
			};
			// compaction_end listeners may submit queued prompts, so expose idle state before notifying them.
			this._compactionAbortController = undefined;
			this._emit({
				type: "compaction_end",
				reason: "manual",
				result: compactionResult,
				aborted: false,
				willRetry: false,
			});
			return compactionResult;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const aborted = message === "Compaction cancelled" || (error instanceof Error && error.name === "AbortError");
			const errorMessage = aborted
				? undefined
				: `Compaction failed: ${this._recordCompactionFailure(error, "manual", { model: attemptModel })}`;
			this._compactionAbortController = undefined;
			this._emit({
				type: "compaction_end",
				reason: "manual",
				result: undefined,
				aborted,
				willRetry: false,
				errorMessage,
			});
			await this._emitSessionCompactFailed({
				reason: "manual",
				errorMessage,
				aborted,
				willRetry: false,
				fromExtension,
			});
			if (!aborted && errorMessage) throw new Error(errorMessage, { cause: error });
			throw error;
		} finally {
			this._compactionAbortController = undefined;
		}
	}

	/**
	 * Cancel in-progress compaction (manual or auto).
	 */
	abortCompaction(): void {
		this._autoClmAbortController?.abort();
		this._compactionAbortController?.abort();
		this._autoCompactionAbortController?.abort();
	}

	/**
	 * Cancel in-progress branch summarization.
	 */
	abortBranchSummary(): void {
		this._branchSummaryAbortController?.abort();
	}

	/**
	 * Prompt size of the request that was just rejected, for classifying an unnamed
	 * provider rejection. Uses the same estimate as the threshold check, so a request
	 * that fit is never retried as an overflow by mistake.
	 */
	private _overflowSizeEvidence(): { inputTokens: number; maxTokens: number } | undefined {
		const model = this.model;
		if (!model || model.contextWindow <= 0) return undefined;
		try {
			return {
				inputTokens: this._workingContextTokens({
					systemPrompt: this.systemPrompt,
					messages: this.agent.state.messages,
					tools: this.agent.state.tools,
				}),
				maxTokens: model.maxTokens ?? 0,
			};
		} catch {
			return undefined;
		}
	}

	/**
	 * Classify a response as a context overflow or a recoverable truncated response.
	 */
	private _getOverflowKind(assistantMessage: AssistantMessage): "context" | "length" | undefined {
		const contextWindow = this.model?.contextWindow ?? 0;

		// Do not apply overflow recovery from a different model's response after a
		// model switch, or from a response older than the latest compaction.
		const sameModel =
			this.model && assistantMessage.provider === this.model.provider && assistantMessage.model === this.model.id;
		const compactionEntry = getLatestCompactionEntry(this.sessionManager.getBranch());
		if (compactionEntry !== null && assistantMessage.timestamp <= new Date(compactionEntry.timestamp).getTime()) {
			return undefined;
		}
		if (!sameModel) return undefined;
		const candidate = silentOverflowCandidate(assistantMessage);
		// The size measurement is deferred: ordinary errors never pay for it, and the
		// "stop after three measurement faults" contract still holds.
		if (
			isContextOverflow(candidate, contextWindow) ||
			isUnnamedOverflowRejection(candidate, contextWindow, () => this._overflowSizeEvidence())
		)
			return "context";
		// A length stop with nothing actionable is terminal. Its output is below
		// the model cap by definition, so isRecoverableLength would otherwise turn
		// it into a compact-and-retry for a turn that produced no work to replay.
		// Real context pressure is already classified above.
		if (isTruncatedWithoutOutput(assistantMessage)) return undefined;
		if (isRecoverableLength(assistantMessage, this.model?.maxTokens ?? 0)) return "length";
		return undefined;
	}

	/**
	 * Dispatch automatic compaction after `agent_end` or before prompt submission.
	 * Manual compaction does not call this method; it enters through `compact()`.
	 *
	 * Automatic cases:
	 * 1. Overflow with retry: a context-overflow error or recoverable length stop;
	 *    remove the failed assistant message, compact, and retry the turn once.
	 * 2. Overflow without retry: a successful response exceeded the configured
	 *    context window; compact but preserve the completed response.
	 * 3. Threshold without retry: valid or estimated context usage crossed the
	 *    configured threshold; compact without retrying the completed response.
	 *
	 * Each case calls `_runAutoCompaction()`. After preparation and the
	 * `session_before_compact` hook, that method calls the lower-level `compact()`
	 * function imported from `./compaction/index.ts`, unless the hook cancels or
	 * supplies a custom result.
	 *
	 * @param assistantMessage The assistant message to check
	 * @param skipAbortedCheck If false, include aborted messages (for pre-prompt check). Default: true
	 * @param deferThreshold Wait for incoming instructions before CLM threshold maintenance; overflow is checked immediately
	 * @returns Whether the post-run loop should call `agent.continue()` for overflow recovery or queued messages
	 */
	private async _checkCompaction(
		assistantMessage: AssistantMessage,
		skipAbortedCheck = true,
		deferThreshold = false,
	): Promise<boolean> {
		const settings = this.settingsManager.getCompactionSettings();
		if (!settings.enabled) return false;

		// Skip if message was aborted (user cancelled) - unless skipAbortedCheck is false
		if (skipAbortedCheck && assistantMessage.stopReason === "aborted") return false;

		const contextWindow = this.model?.contextWindow ?? 0;
		const compactionEntry = getLatestCompactionEntry(this.sessionManager.getBranch());
		// Skip compaction checks if this assistant message is older than the latest
		// compaction boundary. This prevents stale pre-compaction usage from
		// retriggering threshold or overflow compaction on the first prompt after one.
		if (compactionEntry !== null && assistantMessage.timestamp <= new Date(compactionEntry.timestamp).getTime()) {
			return false;
		}

		// Automatic cases 1 and 2: context overflow.
		// A length stop is recoverable when output ended below the model's original desired limit,
		// independent of the configured context size or any context-clamped provider request limit.
		const overflowKind = this._getOverflowKind(assistantMessage);
		if (overflowKind) {
			const contextOverflow = overflowKind === "context";
			// An empty turn is never replayed. Case 1 removes the assistant message and
			// calls `agent.continue()`, and a compaction that restores that message
			// leaves an assistant at the tail, which `continue()` rejects. The
			// incomplete-turn recovery sends its own prompt instead, so this path only
			// has to make room.
			const willRetry = assistantMessage.stopReason !== "stop" && !isIncompleteAssistantTurn(assistantMessage);

			// Case 2: the response completed successfully. Compact, but do not retry because
			// agent.continue() cannot continue from a completed assistant response.
			if (!willRetry) {
				const compacted = await this._runAutoCompaction("overflow", false);
				return !this.isTaskStopped() && compacted;
			}

			if (this._overflowRecoveryAttempted) {
				// The attempt that just failed is the one worth reporting; a detail left
				// from an earlier compaction would describe a different failure.
				this._lastAutoCompactionFailure = undefined;
				const errorMessage = contextOverflow
					? "Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model."
					: "Truncated response recovery failed after one compact-and-retry attempt.";
				this._emit({
					type: "compaction_end",
					reason: "overflow",
					result: undefined,
					aborted: false,
					willRetry: false,
					errorMessage,
				});
				await this._emitSessionCompactFailed({
					reason: "overflow",
					errorMessage,
					aborted: false,
					willRetry: false,
					fromExtension: false,
				});
				return false;
			}

			// Case 1: remove the failed or truncated message from agent state, compact, and
			// retry once. The message remains in session history but is excluded from retry context.
			this._overflowRecoveryAttempted = true;
			// The request sent after compaction repeats the one that overflowed.
			this._trace.onRetryScheduled();
			const messages = this.agent.state.messages;
			if (messages.length > 0 && messages[messages.length - 1].role === "assistant") {
				this.agent.state.messages = messages.slice(0, -1);
			}
			const compacted = await this._runAutoCompaction("overflow", willRetry);
			return !this.isTaskStopped() && compacted;
		}

		// A terminal truncated turn finished without actionable output. Threshold
		// maintenance cannot give it work to replay and must not turn it into a
		// continuation; the next real prompt will perform its own threshold check.
		if (isTruncatedWithoutOutput(assistantMessage)) return false;

		// Case 3: threshold compaction without retry.
		if (deferThreshold) return false;
		if (this._blocksNativeThreshold()) return false;
		// For error messages or all-zero usage messages, estimate from the last valid response.
		// This ensures sessions that hit persistent API errors (e.g. 529) or malformed zero-usage
		// responses can still compact and do not reset context accounting.
		let contextTokens: number;
		const directContextTokens = assistantMessage.usage ? calculateContextTokens(assistantMessage.usage) : 0;
		if (assistantMessage.stopReason === "error" || directContextTokens === 0) {
			const messages = this.agent.state.messages;
			const estimate = estimateContextTokens(messages);
			// Without provider usage, estimate.tokens is the pure message-size estimate.
			// Only usage-backed estimates need the stale pre-compaction check.
			if (estimate.lastUsageIndex !== null) {
				// Verify the usage source is post-compaction. Kept pre-compaction messages
				// have stale usage reflecting the old (larger) context and would falsely
				// trigger compaction right after one just finished.
				const usageMsg = messages[estimate.lastUsageIndex];
				if (
					compactionEntry &&
					usageMsg.role === "assistant" &&
					(usageMsg as AssistantMessage).timestamp <= new Date(compactionEntry.timestamp).getTime()
				) {
					return false;
				}
			}
			contextTokens = estimate.tokens;
		} else {
			contextTokens = directContextTokens;
		}
		if (this._getLiveContext())
			contextTokens = this._workingContextTokens({
				systemPrompt: this.systemPrompt,
				messages: this.agent.state.messages,
				tools: this.agent.state.tools,
			});
		if (shouldCompact(contextTokens, contextWindow, settings)) {
			const automatic = await this._runAutomaticClm(
				{ systemPrompt: this.systemPrompt, messages: this.agent.state.messages, tools: this.agent.state.tools },
				this._agentRunAbortController?.signal,
			);
			// Held work does not justify a maintenance turn: the decision is still
			// waiting, and a turn taken for it would deliver nothing.
			if (this.isTaskStopped()) return false;
			if (automatic?.attempted) return this.agent.hasDeliverableQueuedMessage(this._queueDeliveryAllowed);
			const compacted = await this._runAutoCompaction("threshold", false);
			return !this.isTaskStopped() && compacted;
		}
		return false;
	}

	/**
	 * Execute threshold or overflow compaction. Manual compaction uses
	 * `AgentSession.compact()` instead. Both paths call the lower-level `compact()`
	 * function imported from `./compaction/index.ts` after preparation and extension
	 * interception.
	 *
	 * @param reason Automatic trigger selected by `_checkCompaction()`
	 * @param willRetry Whether to continue the interrupted turn after overflow compaction
	 * @returns Whether the post-run loop should call `agent.continue()`
	 */
	private async _runAutoCompaction(reason: "overflow" | "threshold", willRetry: boolean): Promise<boolean> {
		this._lastAutoCompactionFailure = undefined;
		const runSignal = this._agentRunAbortController?.signal;
		if (this.isTaskStopped() || runSignal?.aborted) return false;
		if (reason === "threshold" && this._blocksNativeThreshold()) return false;
		if (reason === "threshold" && this._thresholdCompactionPaused()) return false;
		const settings = this.settingsManager.getCompactionSettings();
		let started = false;
		let committed = false;
		let fromExtension = false;
		let attemptModel: Model<any> | undefined;
		let attemptFingerprint: string | undefined;

		try {
			if (!this.model) {
				this._lastAutoCompactionFailure = "No model is selected.";
				return false;
			}

			// Snapshot the model and thinking settings before awaiting auth or streaming so
			// switching models/levels mid-compaction still attributes any failure to this attempt.
			const selectedModel = this.model;
			const attemptSessionThinkingLevel = this.thinkingLevel;
			const compactionThinkingSetting = this.settingsManager.getCompactionThinkingLevel();
			attemptModel = selectedModel;
			const selectedThinking = resolveCompactionThinkingLevel(
				selectedModel,
				attemptSessionThinkingLevel,
				compactionThinkingSetting,
			);
			attemptFingerprint = this._thresholdCompactionFingerprint(selectedModel, selectedThinking);

			const { model: requestModel, apiKey, headers, env } = await this._getSummarizationRequestAuth(selectedModel);
			attemptModel = requestModel;
			const requestThinking = resolveCompactionThinkingLevel(
				requestModel,
				attemptSessionThinkingLevel,
				compactionThinkingSetting,
			);
			attemptFingerprint = this._thresholdCompactionFingerprint(requestModel, requestThinking);

			if (this.isTaskStopped() || runSignal?.aborted) return false;

			const pathEntries = this.sessionManager.getBranch();

			let preparation = prepareCompaction(pathEntries, settings, {
				cwd: this._cwd,
				skills: this._resourceLoader.getSkills().skills,
			});
			const liveCompaction =
				preparation && this._getLiveContext()?.prepareCompaction(preparation, this.agent.state.messages);
			if (liveCompaction) preparation = liveCompaction.preparation;
			if (!preparation) {
				// Nothing old enough to summarize. The caller reports this as the reason
				// it could not make room, instead of a bare "did not complete".
				this._lastAutoCompactionFailure = "No older history could be summarized.";
				return false;
			}

			this._autoCompactionAbortController = new AbortController();
			this._emit({ type: "compaction_start", reason });
			started = true;

			let extensionCompaction: CompactionResult | undefined;

			if (this._extensionRunner.hasHandlers("session_before_compact")) {
				const extensionResult = (await this._extensionRunner.emit({
					type: "session_before_compact",
					preparation,
					branchEntries: pathEntries,
					customInstructions: undefined,
					reason,
					willRetry,
					signal: this._autoCompactionAbortController.signal,
				})) as SessionBeforeCompactResult | undefined;

				if (extensionResult?.cancel) {
					// Not an exception, but still the reason a caller could not make room.
					this._lastAutoCompactionFailure = "An extension cancelled compaction.";
					this._emit({
						type: "compaction_end",
						reason,
						result: undefined,
						aborted: true,
						willRetry: false,
					});
					await this._emitSessionCompactFailed({
						reason,
						aborted: true,
						willRetry: false,
						fromExtension: false,
					});
					return false;
				}

				if (extensionResult?.compaction) {
					extensionCompaction = extensionResult.compaction;
					fromExtension = true;
				}
			}

			// A cancelled extension hook must not fall back to another model request.
			if (this._autoCompactionAbortController.signal.aborted) throw new Error("Compaction cancelled");

			let summary: string;
			let firstKeptEntryId: string | undefined;
			let tokensBefore: number;
			let usage: Usage | undefined;
			let details: unknown;

			if (extensionCompaction) {
				// Extension provided compaction content
				summary = extensionCompaction.summary;
				firstKeptEntryId = extensionCompaction.firstKeptEntryId;
				tokensBefore = extensionCompaction.tokensBefore;
				usage = extensionCompaction.usage;
				details = extensionCompaction.details;
			} else {
				// Shared default summary generator, also used by manual compaction.
				const compactResult = await this._runDefaultCompaction(
					preparation,
					requestModel,
					apiKey,
					headers,
					undefined,
					this._autoCompactionAbortController.signal,
					env,
					reason,
					requestThinking,
				);
				summary = compactResult.summary;
				firstKeptEntryId = compactResult.firstKeptEntryId;
				tokensBefore = compactResult.tokensBefore;
				usage = compactResult.usage;
				details = compactResult.details;
			}

			if (this._autoCompactionAbortController.signal.aborted) {
				this._emit({
					type: "compaction_end",
					reason,
					result: undefined,
					aborted: true,
					willRetry: false,
				});
				await this._emitSessionCompactFailed({
					reason,
					aborted: true,
					willRetry: false,
					fromExtension,
				});
				return false;
			}

			// A compaction that keeps nothing has no retained span for the working context to describe.
			if (
				liveCompaction?.preparation.firstKeptEntryId !== undefined &&
				firstKeptEntryId === liveCompaction.preparation.firstKeptEntryId
			) {
				details = { ...(details && typeof details === "object" ? details : {}), liveContext: liveCompaction.tail };
			}
			this._liveContext?.invalidate();
			const toolSearchCompaction = this._buildCompactionToolSearchMetadata(firstKeptEntryId);
			const compactionEntryId = this.sessionManager.appendCompaction(
				summary,
				firstKeptEntryId,
				tokensBefore,
				details,
				fromExtension,
				usage,
				toolSearchCompaction,
			);
			this._trace.recordSummary("compaction", compactionEntryId);
			committed = true;
			this._clearThresholdCompactionFailures();
			const newEntries = this.sessionManager.getEntries();
			const sessionContext = this.sessionManager.buildSessionContext();
			this.agent.state.messages = sessionContext.messages;
			this._appendCompactionToolSearchAnnouncement(new Set(toolSearchCompaction?.preCompactDiscoveredTools ?? []));
			const estimatedTokensAfter = estimateMessagesTokens(this.agent.state.messages);

			// Get the saved compaction entry for the extension event
			const savedCompactionEntry = newEntries.find((e) => e.type === "compaction" && e.summary === summary) as
				| CompactionEntry
				| undefined;

			if (this._extensionRunner && savedCompactionEntry) {
				await this._extensionRunner.emit({
					type: "session_compact",
					compactionEntry: savedCompactionEntry,
					fromExtension,
					reason,
					willRetry,
				});
			}

			const result: CompactionResult = {
				summary,
				firstKeptEntryId,
				tokensBefore,
				estimatedTokensAfter,
				usage,
				details,
			};
			this._emit({ type: "compaction_end", reason, result, aborted: false, willRetry });

			if (willRetry) {
				const messages = this.agent.state.messages;
				const lastMsg = messages[messages.length - 1];
				// The overflow response was persisted on message_end before _checkCompaction() removed it
				// from agent state. Rebuilding state from the new compaction can restore that kept entry,
				// leaving an assistant as the final message. agent.continue() rejects that state, so remove
				// the retriable error or truncated-length response again before continuing the interrupted turn.
				if (lastMsg?.role === "assistant" && (lastMsg.stopReason === "error" || lastMsg.stopReason === "length")) {
					this.agent.state.messages = messages.slice(0, -1);
				}
				return true;
			}

			// Auto-compaction can complete while follow-up/steering/custom messages are waiting.
			// Continue once so queued messages are delivered — the ones the decision
			// allows; work it holds stays queued for the turn that answers it.
			return this.agent.hasDeliverableQueuedMessage(this._queueDeliveryAllowed);
		} catch (error) {
			if (started) {
				const aborted = this._autoCompactionAbortController?.signal.aborted ?? false;
				const failureDetails = aborted
					? undefined
					: this._recordCompactionFailure(error, reason, {
							model: attemptModel,
							fingerprint: attemptFingerprint,
						});
				if (aborted) this._lastAutoCompactionFailure = "Automatic compaction was cancelled.";
				let formattedErrorMessage = aborted
					? undefined
					: reason === "overflow"
						? `Context overflow recovery failed: ${failureDetails}`
						: `Auto-compaction failed: ${failureDetails}`;
				if (formattedErrorMessage) this._lastAutoCompactionFailure = formattedErrorMessage;
				// A throw after the compaction was persisted (for example from a session_compact
				// handler) is not a failed compaction, so it does not count toward the pause.
				if (!aborted && !committed && reason === "threshold" && attemptFingerprint) {
					// A summary the degradation ladder could not rescue is deterministic: the
					// same request, model and cap fail again, so pause immediately instead of
					// repeating it for the remaining transient-failure budget.
					const deterministic = error instanceof SummaryFailure && isTruncatedSummaryFailure(error);
					this._recordThresholdCompactionFailure(attemptFingerprint, deterministic);
					if (this._thresholdCompactionPaused(attemptFingerprint)) {
						const degradations = error instanceof SummaryFailure ? error.diagnostics.degradations : undefined;
						formattedErrorMessage += deterministic
							? formatDeterministicCompactionPauseMessage(degradations)
							: `\nAutomatic compaction is paused for this session after ${AUTO_COMPACTION_FAILURE_LIMIT} consecutive failures. Run /compact to retry; a successful compaction resumes it.`;
					}
				}
				this._emit({
					type: "compaction_end",
					reason,
					result: undefined,
					aborted,
					willRetry: false,
					errorMessage: formattedErrorMessage,
				});
				await this._emitSessionCompactFailed({
					reason,
					errorMessage: formattedErrorMessage,
					aborted,
					willRetry: false,
					fromExtension,
				});
			}
			return false;
		} finally {
			this._autoCompactionAbortController = undefined;
			if (reason === "threshold" && this._getLiveContext())
				this._nativeThresholdBoundary = this._nativeThresholdKey();
		}
	}

	/**
	 * Toggle auto-compaction setting.
	 */
	setAutoCompactionEnabled(enabled: boolean): void {
		this.settingsManager.setCompactionEnabled(enabled);
	}

	/** Whether auto-compaction is enabled */
	get autoCompactionEnabled(): boolean {
		return this.settingsManager.getCompactionEnabled();
	}

	async bindExtensions(bindings: ExtensionBindings): Promise<void> {
		if (bindings.uiContext !== undefined) {
			this._extensionUIContext = bindings.uiContext;
		}
		if (bindings.mode !== undefined) {
			this._extensionMode = bindings.mode;
		}
		if (bindings.planReviewSurface !== undefined) {
			this._extensionPlanReviewSurface = bindings.planReviewSurface;
		}
		if (bindings.commandContextActions !== undefined) {
			this._extensionCommandContextActions = bindings.commandContextActions;
		}
		if (bindings.abortHandler !== undefined) {
			this._extensionAbortHandler = bindings.abortHandler;
		}
		if (bindings.shutdownHandler !== undefined) {
			this._extensionShutdownHandler = bindings.shutdownHandler;
		}
		if (bindings.onError !== undefined) {
			this._extensionErrorListener = bindings.onError;
		}

		this._restoreTaskStopState();
		this._applyExtensionBindings(this._extensionRunner);
		await this._extensionRunner.emit(this._sessionStartEvent);
		await this.extendResourcesFromExtensions(this._sessionStartEvent.reason === "reload" ? "reload" : "startup");
	}

	private async extendResourcesFromExtensions(reason: "startup" | "reload"): Promise<void> {
		if (!this._extensionRunner.hasHandlers("resources_discover")) {
			return;
		}

		const { skillPaths, promptPaths, themePaths } = await this._extensionRunner.emitResourcesDiscover(
			this._cwd,
			reason,
		);

		if (skillPaths.length === 0 && promptPaths.length === 0 && themePaths.length === 0) {
			return;
		}

		const extensionPaths: ResourceExtensionPaths = {
			skillPaths: this.buildExtensionResourcePaths(skillPaths),
			promptPaths: this.buildExtensionResourcePaths(promptPaths),
			themePaths: this.buildExtensionResourcePaths(themePaths),
		};

		this._resourceLoader.extendResources(extensionPaths);
		this._baseSystemPrompt = this._rebuildSystemPrompt(this.getActiveToolNames());
		this.agent.state.systemPrompt = this._baseSystemPrompt;
	}

	private buildExtensionResourcePaths(entries: Array<{ path: string; extensionPath: string }>): Array<{
		path: string;
		metadata: { source: string; scope: "temporary"; origin: "top-level"; baseDir?: string };
	}> {
		return entries.map((entry) => {
			const source = this.getExtensionSourceLabel(entry.extensionPath);
			const baseDir = entry.extensionPath.startsWith("<") ? undefined : dirname(entry.extensionPath);
			return {
				path: entry.path,
				metadata: {
					source,
					scope: "temporary",
					origin: "top-level",
					baseDir,
				},
			};
		});
	}

	private getExtensionSourceLabel(extensionPath: string): string {
		if (extensionPath.startsWith("<")) {
			return `extension:${extensionPath.replace(/[<>]/g, "")}`;
		}
		const base = basename(extensionPath);
		const name = base.replace(/\.(ts|js)$/, "");
		return `extension:${name}`;
	}

	private _applyExtensionBindings(runner: ExtensionRunner): void {
		runner.setUIContext(this._extensionUIContext, this._extensionMode);
		runner.bindCommandContext(this._extensionCommandContextActions);

		this._extensionErrorUnsubscriber?.();
		this._extensionErrorUnsubscriber = this._extensionErrorListener
			? runner.onError(this._extensionErrorListener)
			: undefined;
	}

	private _refreshCurrentModelFromRegistry(): void {
		const currentModel = this.model;
		if (!currentModel) {
			return;
		}

		const refreshedModel = this._modelRuntime.getModel(currentModel.provider, currentModel.id);
		if (!refreshedModel || refreshedModel === currentModel) {
			return;
		}

		this.agent.state.model = refreshedModel;
		// A changed window moves the trigger; the failure fingerprint already covers it.
	}

	private _bindExtensionCore(runner: ExtensionRunner): void {
		const getCommands = (): SlashCommandInfo[] => {
			const extensionCommands: SlashCommandInfo[] = runner.getRegisteredCommands().map((command) => ({
				name: command.invocationName,
				description: command.description,
				source: "extension",
				sourceInfo: command.sourceInfo,
			}));

			const templates: SlashCommandInfo[] = this.promptTemplates.map((template) => ({
				name: template.name,
				description: template.description,
				source: "prompt",
				sourceInfo: template.sourceInfo,
			}));

			const skills: SlashCommandInfo[] = this._resourceLoader.getSkills().skills.map((skill) => ({
				name: `skill:${skill.name}`,
				description: skill.description,
				source: "skill",
				sourceInfo: skill.sourceInfo,
			}));

			return [...extensionCommands, ...templates, ...skills];
		};

		runner.bindCore(
			{
				sendMessage: (message, options) => {
					const turn = this.sendCustomMessage(message, options);
					this._trackDeferredCommandTurn(turn);
					turn.catch((err) => {
						runner.emitError({
							extensionPath: "<runtime>",
							event: "send_message",
							error: err instanceof Error ? err.message : String(err),
						});
					});
				},
				sendUserMessage: (content, options) => {
					const turn = this.sendUserMessage(content, options);
					this._trackDeferredCommandTurn(turn);
					turn.catch((err) => {
						runner.emitError({
							extensionPath: "<runtime>",
							event: "send_user_message",
							error: err instanceof Error ? err.message : String(err),
						});
					});
				},
				appendEntry: (customType, data) => {
					this._appendEntry(customType, data);
				},
				setSessionName: (name) => {
					this.setSessionName(name);
				},
				getSessionName: () => {
					return this.sessionManager.getSessionName();
				},
				setLabel: (entryId, label) => {
					this.sessionManager.appendLabelChange(entryId, label);
				},
				getActiveTools: () => this.getActiveToolNames(),
				getAllTools: () => this.getAllTools(),
				setActiveTools: (toolNames) => this.setActiveToolsByName(toolNames),
				refreshTools: () => this._refreshToolRegistry(),
				getCommands,
				setModel: async (model) => {
					if (!this._modelRuntime.hasConfiguredAuth(model.provider)) return false;
					await this.setModel(model);
					return true;
				},
				getThinkingLevel: () => this.thinkingLevel,
				setThinkingLevel: (level) => this.setThinkingLevel(level),
			},
			{
				getModel: () => this.model,
				getScopedModels: () => this._scopedModels,
				isIdle: () => this.isIdle,
				isProjectTrusted: () => this.settingsManager.isProjectTrusted(),
				hasPlanReviewSurface: () => this._extensionPlanReviewSurface,
				getSignal: () => this.agent.signal,
				abort: () => {
					this._abortCurrentRun();
					// Hosts may restore queued input after the session has been cancelled.
					this._extensionAbortHandler?.();
				},
				stopTask: (reason) => this.stopTask(reason),
				resumeTask: () => this.resumeTask(),
				isTaskStopped: () => this.isTaskStopped(),
				hasPendingMessages: () => this.pendingMessageCount > 0,
				hasPendingUserDecision: () => this.hasPendingUserDecision,
				registerAutomaticTurnGuard: (guard) => this.registerAutomaticTurnGuard(guard),
				shutdown: () => {
					this._extensionShutdownHandler?.();
				},
				getContextUsage: () => this.getContextUsage(),
				compact: (options) => {
					void (async () => {
						try {
							const result = await this.compact(options?.customInstructions);
							options?.onComplete?.(result);
						} catch (error) {
							const err = error instanceof Error ? error : new Error(String(error));
							options?.onError?.(err);
						}
					})();
				},
				getSystemPrompt: () => this.systemPrompt,
				getSystemPromptOptions: () => this._baseSystemPromptOptions,
				getAutoRetryEnabled: () => this.autoRetryEnabled,
				setAutoRetryEnabled: (enabled) => this.setAutoRetryEnabled(enabled),
			},
			{
				registerProvider: (name, config) => {
					this._modelRuntime.registerProvider(name, config);
					this._refreshCurrentModelFromRegistry();
				},
				registerNativeProvider: (provider) => {
					this._modelRuntime.registerNativeProvider(provider);
					this._refreshCurrentModelFromRegistry();
				},
				unregisterProvider: (name) => {
					this._modelRuntime.unregisterProvider(name);
					this._refreshCurrentModelFromRegistry();
				},
			},
		);
	}

	private _refreshToolRegistry(options?: { activeToolNames?: string[]; includeAllExtensionTools?: boolean }): void {
		const previousRegistryNames = new Set(this._toolRegistry.keys());
		const previousActiveToolNames = this._requestedActiveToolNames;
		const allowedToolNames = this._allowedToolNames;
		const excludedToolNames = this._excludedToolNames;
		const isAllowedTool = (name: string): boolean =>
			(!allowedToolNames || allowedToolNames.has(name)) && !excludedToolNames?.has(name);

		const registeredTools = this._extensionRunner.getAllRegisteredTools();
		const allCustomTools = [
			...registeredTools,
			...this._customTools.map((definition) => ({
				definition,
				sourceInfo: createSyntheticSourceInfo(`<sdk:${definition.name}>`, { source: "sdk" }),
			})),
		].filter((tool) => isAllowedTool(tool.definition.name));
		const definitionRegistry = new Map<string, ToolDefinitionEntry>(
			Array.from(this._baseToolDefinitions.entries())
				.filter(([name]) => isAllowedTool(name))
				.map(([name, definition]) => [
					name,
					{
						definition,
						sourceInfo: createSyntheticSourceInfo(`<builtin:${name}>`, { source: "builtin" }),
					},
				]),
		);
		for (const tool of allCustomTools) {
			definitionRegistry.set(tool.definition.name, {
				definition: tool.definition,
				sourceInfo: tool.sourceInfo,
			});
		}
		this._toolDefinitions = definitionRegistry;
		this._toolPromptSnippets = new Map(
			Array.from(definitionRegistry.values())
				.map(({ definition }) => {
					const snippet = this._normalizePromptSnippet(definition.promptSnippet);
					return snippet ? ([definition.name, snippet] as const) : undefined;
				})
				.filter((entry): entry is readonly [string, string] => entry !== undefined),
		);
		this._toolPromptGuidelines = new Map(
			Array.from(definitionRegistry.values())
				.map(({ definition }) => {
					const guidelines = this._normalizePromptGuidelines(definition.promptGuidelines);
					return guidelines.length > 0 ? ([definition.name, guidelines] as const) : undefined;
				})
				.filter((entry): entry is readonly [string, string[]] => entry !== undefined),
		);
		const runner = this._extensionRunner;
		const wrappedExtensionTools = wrapRegisteredTools(allCustomTools, runner);
		const wrappedBuiltInTools = wrapRegisteredTools(
			Array.from(this._baseToolDefinitions.values())
				.filter((definition) => isAllowedTool(definition.name))
				.map((definition) => ({
					definition,
					sourceInfo: createSyntheticSourceInfo(`<builtin:${definition.name}>`, { source: "builtin" }),
				})),
			runner,
		);

		const toolRegistry = new Map(wrappedBuiltInTools.map((tool) => [tool.name, tool]));
		for (const tool of wrappedExtensionTools as AgentTool[]) {
			toolRegistry.set(tool.name, tool);
		}
		this._toolRegistry = toolRegistry;

		const nextActiveToolNames = (
			options?.activeToolNames ? [...options.activeToolNames] : [...previousActiveToolNames]
		).filter((name) => isAllowedTool(name));

		if (allowedToolNames && options?.includeAllExtensionTools) {
			for (const toolName of this._toolRegistry.keys()) {
				if (allowedToolNames.has(toolName)) {
					nextActiveToolNames.push(toolName);
				}
			}
		} else if (options?.includeAllExtensionTools) {
			for (const tool of wrappedExtensionTools) {
				nextActiveToolNames.push(tool.name);
			}
		} else {
			// Preserve selections for known tools during refresh/reload; only genuinely
			// new registrations opt in automatically after initial runtime creation.
			for (const toolName of this._toolRegistry.keys()) {
				if (!previousRegistryNames.has(toolName)) {
					nextActiveToolNames.push(toolName);
				}
			}
		}

		this.setActiveToolsByName([...new Set(nextActiveToolNames)]);
	}

	private _buildRuntime(options: {
		activeToolNames?: string[];
		flagValues?: Map<string, boolean | string>;
		includeAllExtensionTools?: boolean;
	}): void {
		this._toolSearchMode = readRequestedToolSearchMode(this.settingsManager);
		const autoResizeImages = this.settingsManager.getImageAutoResize();
		const shellCommandPrefix = this.settingsManager.getShellCommandPrefix();
		const shellPath = this.settingsManager.getShellPath();
		const baseToolDefinitions = this._baseToolsOverride
			? Object.fromEntries(
					Object.entries(this._baseToolsOverride).map(([name, tool]) => [
						name,
						createToolDefinitionFromAgentTool(tool),
					]),
				)
			: createAllToolDefinitions(this._cwd, {
					agentDir: this._agentDir,
					read: { autoResizeImages },
					bash: { commandPrefix: shellCommandPrefix, shellPath },
				});

		this._baseToolDefinitions = new Map(
			Object.entries(baseToolDefinitions).map(([name, tool]) => [name, tool as ToolDefinition]),
		);
		if (this._toolSearchMode !== "off") {
			for (const definition of createToolSearchControlDefinitions(this._toolSearchControlHost())) {
				this._baseToolDefinitions.set(definition.name, definition);
			}
		}

		const extensionsResult = this._resourceLoader.getExtensions();
		if (options.flagValues) {
			for (const [name, value] of options.flagValues) {
				extensionsResult.runtime.flagValues.set(name, value);
			}
		}

		this._extensionRunner = new ExtensionRunner(
			extensionsResult.extensions,
			extensionsResult.runtime,
			this._cwd,
			this.sessionManager,
			new ModelRegistry(this._modelRuntime),
		);
		if (this._extensionRunnerRef) {
			this._extensionRunnerRef.current = this._extensionRunner;
		}
		this._bindExtensionCore(this._extensionRunner);
		this._applyExtensionBindings(this._extensionRunner);

		const defaultActiveToolNames = this._baseToolsOverride
			? Object.keys(this._baseToolsOverride)
			: ["read", "bash", "edit", "write"];
		const baseActiveToolNames = options.activeToolNames ?? defaultActiveToolNames;
		this._refreshToolRegistry({
			activeToolNames: baseActiveToolNames,
			includeAllExtensionTools: options.includeAllExtensionTools,
		});
	}

	async reload(options?: { beforeSessionStart?: () => void | Promise<void> }): Promise<void> {
		this._restoreTaskStopState();
		const oldRunner = this._extensionRunner;
		const previousFlagValues = oldRunner.getFlagValues();
		await emitSessionShutdownEvent(oldRunner, { type: "session_shutdown", reason: "reload" });
		oldRunner.invalidate();
		// Guards close over the runner's context, which is now stale: reading it
		// throws, and a failing guard blocks every automatic turn. Drop them with
		// the generation that registered them; the new one registers its own when
		// `session_start` fires below.
		this._automaticTurnGuards.clear();
		this._failingTurnGuards.clear();
		await this.settingsManager.reload();
		this.syncQueueModesFromSettings();
		resetApiProviders();
		await this._resourceLoader.reload();
		this._buildRuntime({
			activeToolNames: this._requestedActiveToolNames,
			flagValues: previousFlagValues,
			includeAllExtensionTools: false,
		});

		const hasBindings =
			this._extensionUIContext ||
			this._extensionCommandContextActions ||
			this._extensionShutdownHandler ||
			this._extensionErrorListener;
		if (hasBindings) {
			await options?.beforeSessionStart?.();
			await this._extensionRunner.emit({ type: "session_start", reason: "reload" });
			await this.extendResourcesFromExtensions("reload");
		}
	}

	// =========================================================================
	// Auto-Retry
	// =========================================================================

	/**
	 * Check if an error is retryable (overloaded, rate limit, server errors).
	 * Context overflow errors are NOT retryable (handled by compaction instead).
	 */
	private _isRetryableError(message: AssistantMessage): boolean {
		// Context overflow is handled by compaction, not retry.
		if (isContextOverflow(message, this.model?.contextWindow ?? 0)) return false;
		return isRetryableAssistantError(message);
	}

	/**
	 * Retry policy + callbacks shared by compaction and branch-summary summarization calls.
	 * Uses the same `settings.retry` budget/backoff as agent-turn retries so a single transient
	 * stream drop no longer fails the whole operation. `source` carries the context
	 * the TUI needs to render the retry and recreate the underlying indicator.
	 */
	private _summarizationRetryCallbacks(
		source: { source: "branchSummary" } | { source: "compaction"; reason: "manual" | "threshold" | "overflow" },
	): RetryCallbacks {
		return {
			onRetryScheduled: (attempt, maxAttempts, delayMs, errorMessage) => {
				if (this.isTaskStopped()) throw new Error("Task stopped before summarization retry.");
				this._emit({
					type: "summarization_retry_scheduled",
					attempt,
					maxAttempts,
					delayMs,
					errorMessage,
				});
			},
			onRetryAttemptStart: () => {
				if (this.isTaskStopped()) throw new Error("Task stopped before summarization retry.");
				this._emit({
					type: "summarization_retry_attempt_start",
					...source,
				});
			},
			onRetryFinished: () => {
				this._emit({ type: "summarization_retry_finished" });
			},
		};
	}

	/**
	 * Whether this failed message still earns another attempt, in the shape both
	 * the retry loop and the event's `willRetry` flag read.
	 *
	 * Two limits bound a run: the configured attempt counts, and the configured
	 * elapsed time since the run's first retryable failure (`retry.maxElapsedMs`,
	 * ten minutes by default). The second exists because three attempts end in ~14
	 * seconds, while the outage a long task actually hits is minutes long; it
	 * applies in every mode, because the outage does not care how the run started.
	 * The clock is per run and starts at the first failure, so a run that keeps
	 * working is never penalised for an earlier outage.
	 */
	private _retryPolicy(message: AssistantMessage): {
		retryable: boolean;
		rateLimited: boolean;
		attempt: number;
		maxAttempts: number;
		baseDelayMs: number;
	} {
		const settings = this.settingsManager.getRetrySettings();
		const rateLimited = isRateLimitError(message);
		const attempt =
			(rateLimited ? this._rateLimitRetryAttempt : this._retryAttempt - this._rateLimitRetryAttempt) + 1;
		const maxAttempts = rateLimited ? settings.rateLimitMaxRetries : settings.maxRetries;
		const budgeted = this._retryBudget() !== undefined;
		const withinBudget = this._retryBudgetRemains();
		// Under a budget the clock decides how long to keep going, for every failure kind: a throttled run that gives
		// up cannot finish its work either, and the backoff (below) keeps the rate low. An attempt limit of `0` still
		// means "do not retry this kind" — a person who turned retries off must not get ten minutes of them. Without
		// a budget the counts decide, as before.
		const withinAttempts = maxAttempts === 0 ? false : budgeted ? true : attempt <= maxAttempts;
		const retryable = settings.enabled && this._isRetryableError(message) && withinAttempts && withinBudget;
		return { retryable, rateLimited, attempt, maxAttempts, baseDelayMs: settings.baseDelayMs };
	}

	/** Whether the run's elapsed-time retry budget, when one is set, still has room. */
	private _retryBudgetRemains(): boolean {
		const budget = this._retryBudget();
		if (budget === undefined || budget <= 0) return true;
		if (this._retryWindowStartedAt === undefined) return true;
		return Date.now() - this._retryWindowStartedAt < budget;
	}

	/**
	 * The elapsed-time bound for this run, from `retry.maxElapsedMs`. `0`, or an
	 * unset value, means no bound: the attempt counts decide.
	 */
	private _retryBudget(): number | undefined {
		const budget = this.settingsManager.getRetrySettings().maxElapsedMs;
		return budget !== undefined && Number.isFinite(budget) && budget > 0 ? budget : undefined;
	}

	/**
	 * Prepare a retryable error for continuation with exponential backoff.
	 * @returns true if the caller should continue the agent, false otherwise
	 */
	private async _prepareRetry(message: AssistantMessage): Promise<boolean> {
		const policy = this._retryPolicy(message);
		if (!policy.retryable) {
			return false;
		}
		const { rateLimited, attempt, maxAttempts, baseDelayMs } = policy;
		this._retryWindowStartedAt ??= Date.now();
		this._retryAttempt++;
		if (rateLimited) this._rateLimitRetryAttempt++;

		// A budgeted run is waiting out an outage, not absorbing one blip, so the same configured base spreads over up
		// to a minute with jitter: about eight requests in ten minutes. Throttling waits at least that long as well. Its
		// own delay honours `Retry-After` but has a 30-second ceiling and nothing below a `Retry-After: 0`, so on its
		// own it would resend back to back for the whole budget; the larger of the two keeps the provider's hint and
		// the budget's pace.
		const budgeted = this._retryBudget() !== undefined;
		const budgetBackoff = Math.round(
			Math.min(60_000, baseDelayMs * 2 ** (attempt - 1)) * (0.75 + Math.random() * 0.5),
		);
		const delayMs = rateLimited
			? budgeted
				? Math.max(rateLimitDelay(attempt, message.retryAfterMs), budgetBackoff)
				: rateLimitDelay(attempt, message.retryAfterMs)
			: budgeted
				? budgetBackoff
				: baseDelayMs * 2 ** (attempt - 1);
		this._retryAbortController = new AbortController();
		// The next reply request repeats the one that just failed.
		this._trace.onRetryScheduled();

		this._emit({
			type: "auto_retry_start",
			attempt,
			// A budgeted series has no attempt cap; `0` tells the page to count the
			// attempts it saw rather than print "attempt of 3".
			maxAttempts: budgeted ? 0 : maxAttempts,
			...(rateLimited ? { reason: "rate_limit" as const } : {}),
			delayMs,
			errorMessage: message.errorMessage || "Unknown error",
		});

		// Remove error message from agent state (keep in session for history)
		const messages = this.agent.state.messages;
		if (messages.length > 0 && messages[messages.length - 1].role === "assistant") {
			this.agent.state.messages = messages.slice(0, -1);
		}

		// Wait with exponential backoff (abortable)
		try {
			await sleep(delayMs, this._retryAbortController.signal);
		} catch {
			// Aborted during sleep - emit end event so UI can clean up
			const attempt = this._retryAttempt;
			this._retryAttempt = 0;
			this._rateLimitRetryAttempt = 0;
			this._retryWindowStartedAt = undefined;
			this._trace.onRetryCancelled();
			this._emit({
				type: "auto_retry_end",
				success: false,
				attempt,
				finalError: "Retry cancelled",
			});
			return false;
		} finally {
			this._retryAbortController = undefined;
		}

		return !this.isTaskStopped();
	}

	/**
	 * Cancel in-progress retry.
	 */
	abortRetry(): void {
		this._retryAbortController?.abort();
	}

	/** Whether auto-retry is currently in progress */
	get isRetrying(): boolean {
		return this._retryAbortController !== undefined;
	}

	/** Whether auto-retry is enabled */
	get autoRetryEnabled(): boolean {
		return this.settingsManager.getRetryEnabled();
	}

	/**
	 * Toggle auto-retry setting.
	 */
	setAutoRetryEnabled(enabled: boolean): void {
		this.settingsManager.setRetryEnabled(enabled);
	}

	// =========================================================================
	// Bash Execution
	// =========================================================================

	/**
	 * Execute a bash command.
	 * Adds result to agent context and session.
	 * @param command The bash command to execute
	 * @param onChunk Optional streaming callback for output
	 * @param options.excludeFromContext If true, command output won't be sent to LLM (!! prefix)
	 * @param options.id Optional identifier included in bash execution update events
	 * @param options.operations Custom BashOperations for remote execution
	 */
	async executeBash(
		command: string,
		onChunk?: (chunk: string) => void,
		options?: { excludeFromContext?: boolean; id?: string; operations?: BashOperations },
	): Promise<BashResult> {
		const abortController = new AbortController();
		this._bashAbortControllers.add(abortController);

		// Apply command prefix if configured (e.g., "shopt -s expand_aliases" for alias support)
		const prefix = this.settingsManager.getShellCommandPrefix();
		const shellPath = this.settingsManager.getShellPath();
		const resolvedCommand = prefix ? `${prefix}\n${command}` : command;

		try {
			const result = await executeBashWithOperations(
				resolvedCommand,
				this.sessionManager.getCwd(),
				options?.operations ?? createLocalBashOperations({ shellPath, agentDir: this._agentDir }),
				{
					onChunk: (delta) => {
						onChunk?.(delta);
						this._emit({ type: "bash_execution_update", id: options?.id, delta });
					},
					signal: abortController.signal,
				},
			);

			this.recordBashResult(command, result, options);
			return result;
		} finally {
			this._bashAbortControllers.delete(abortController);
		}
	}

	/**
	 * Record a bash execution result in session history.
	 * Used by executeBash and by extensions that handle bash execution themselves.
	 */
	recordBashResult(command: string, result: BashResult, options?: { excludeFromContext?: boolean }): void {
		const bashMessage: BashExecutionMessage = {
			role: "bashExecution",
			command,
			output: result.output,
			exitCode: result.exitCode,
			cancelled: result.cancelled,
			truncated: result.truncated,
			fullOutputPath: result.fullOutputPath,
			execution: result.execution,
			timestamp: Date.now(),
			excludeFromContext: options?.excludeFromContext,
		};

		// If agent is streaming, defer adding to avoid breaking tool_use/tool_result ordering
		if (this.isStreaming) {
			// Queue for later - will be flushed on agent_end
			this._pendingBashMessages.push(bashMessage);
		} else {
			// Add to agent state immediately
			this.agent.state.messages.push(bashMessage);

			// Save to session
			this.sessionManager.appendMessage(bashMessage);
		}
	}

	/**
	 * Cancel running bash command.
	 */
	abortBash(): void {
		for (const abortController of [...this._bashAbortControllers]) {
			abortController.abort();
		}
	}

	/** Whether a bash command is currently running */
	get isBashRunning(): boolean {
		return this._bashAbortControllers.size > 0;
	}

	/** Whether there are pending bash messages waiting to be flushed */
	get hasPendingBashMessages(): boolean {
		return this._pendingBashMessages.length > 0;
	}

	/**
	 * Flush pending bash messages to agent state and session.
	 * Called after agent turn completes to maintain proper message ordering.
	 */
	private _flushPendingBashMessages(): void {
		if (this._pendingBashMessages.length === 0) return;

		for (const bashMessage of this._pendingBashMessages) {
			// Add to agent state
			this.agent.state.messages.push(bashMessage);

			// Save to session
			this.sessionManager.appendMessage(bashMessage);
		}

		this._pendingBashMessages = [];
	}

	// =========================================================================
	// Session Management
	// =========================================================================

	/**
	 * Set a display name for the current session.
	 */
	setSessionName(name: string): void {
		this.sessionManager.appendSessionInfo(name);
		const event = { type: "session_info_changed", name: this.sessionManager.getSessionName() } as const;
		this._emit(event);
		void this._extensionRunner.emit(event);
	}

	// =========================================================================
	// Tree Navigation
	// =========================================================================

	/**
	 * Navigate to a different node in the session tree.
	 * Unlike fork() which creates a new session file, this stays in the same file.
	 *
	 * @param targetId The entry ID to navigate to
	 * @param options.summarize Whether user wants to summarize abandoned branch
	 * @param options.customInstructions Custom instructions for summarizer
	 * @param options.replaceInstructions If true, customInstructions replaces the default prompt
	 * @param options.label Label to attach to the branch summary entry
	 * @returns Result with editorText (if user message) and cancelled status
	 */
	async navigateTree(
		targetId: string,
		options: {
			summarize?: boolean;
			customInstructions?: string;
			replaceInstructions?: boolean;
			label?: string;
			position?: "before" | "at";
			/** Set by a prompt rewrite or an undo; see `SessionTreeEvent.cause`. */
			cause?: "prompt-rewrite" | "prompt-undo";
			/**
			 * Runs immediately after the leaf moves and before anything may append a
			 * record. An undo writes its prepared journal here, so that record is the
			 * first physical entry after the cut.
			 */
			onLeafCut?: () => void | Promise<void>;
		} = {},
	): Promise<{ editorText?: string; cancelled: boolean; aborted?: boolean; summaryEntry?: BranchSummaryEntry }> {
		if (this.isStreaming) {
			throw new Error("Wait for the current response to finish before navigating the session tree.");
		}

		const oldLeafId = this.sessionManager.getLeafId();

		// No-op if already at target
		if (targetId === oldLeafId && options.position !== "before") {
			return { cancelled: false };
		}

		// Model required for summarization
		if (options.summarize && !this.model) {
			throw new Error("No model available for summarization");
		}

		const targetEntry = this.sessionManager.getEntry(targetId);
		if (!targetEntry) {
			throw new Error(`Entry ${targetId} not found`);
		}

		// Collect entries to summarize (from old leaf to common ancestor)
		const { entries: entriesToSummarize, commonAncestorId } = collectEntriesForBranchSummary(
			this.sessionManager,
			oldLeafId,
			targetId,
		);

		// Prepare event data - mutable so extensions can override
		let customInstructions = options.customInstructions;
		let replaceInstructions = options.replaceInstructions;
		let label = options.label;

		const preparation: TreePreparation = {
			targetId,
			oldLeafId,
			commonAncestorId,
			entriesToSummarize,
			userWantsSummary: options.summarize ?? false,
			customInstructions,
			replaceInstructions,
			label,
		};

		// Set up abort controller for summarization
		this._branchSummaryAbortController = new AbortController();

		try {
			let extensionSummary: { summary: string; details?: unknown; usage?: Usage } | undefined;
			let fromExtension = false;

			// Emit session_before_tree event
			if (this._extensionRunner.hasHandlers("session_before_tree")) {
				const result = (await this._extensionRunner.emit({
					type: "session_before_tree",
					preparation,
					signal: this._branchSummaryAbortController.signal,
				})) as SessionBeforeTreeResult | undefined;

				if (result?.cancel) {
					return { cancelled: true };
				}

				if (result?.summary && options.summarize) {
					extensionSummary = result.summary;
					fromExtension = true;
				}

				// Allow extensions to override instructions and label
				if (result?.customInstructions !== undefined) {
					customInstructions = result.customInstructions;
				}
				if (result?.replaceInstructions !== undefined) {
					replaceInstructions = result.replaceInstructions;
				}
				if (result?.label !== undefined) {
					label = result.label;
				}
			}

			// Run default summarizer if needed
			let summaryText: string | undefined;
			let summaryDetails: unknown;
			let summaryUsage: Usage | undefined;
			if (options.summarize && entriesToSummarize.length > 0 && !extensionSummary) {
				const model = this.model!;
				const { model: requestModel, apiKey, headers, env } = await this._getSummarizationRequestAuth(model);
				const branchSummarySettings = this.settingsManager.getBranchSummarySettings();
				const signal = this._branchSummaryAbortController.signal;
				const result = await this._trace.withSummaryPurpose("branch_summary", () =>
					generateBranchSummary(entriesToSummarize, {
						model: requestModel,
						apiKey,
						headers,
						env,
						signal,
						customInstructions,
						replaceInstructions,
						reserveTokens: branchSummarySettings.reserveTokens,
						streamFn: this.agent.streamFunction,
						retry: this.settingsManager.getRetrySettings(),
						callbacks: this._summarizationRetryCallbacks({ source: "branchSummary" }),
					}),
				);
				if (result.aborted || result.error) {
					// No summary entry will name these requests; keep them on record anyway.
					this._trace.recordSummary("branch_summary", undefined);
				}
				if (result.aborted) {
					return { cancelled: true, aborted: true };
				}
				if (result.error) {
					throw new Error(result.error);
				}
				summaryText = result.summary;
				summaryUsage = result.usage;
				summaryDetails = {
					readFiles: result.readFiles || [],
					modifiedFiles: result.modifiedFiles || [],
				};
			} else if (extensionSummary) {
				summaryText = extensionSummary.summary;
				summaryDetails = extensionSummary.details;
				summaryUsage = extensionSummary.usage;
			}

			// Determine the new leaf position based on target type
			let newLeafId: string | null;
			let editorText: string | undefined;

			if (options.position) {
				newLeafId = options.position === "before" ? targetEntry.parentId : targetEntry.id;
			} else if (targetEntry.type === "message" && targetEntry.message.role === "user") {
				// User message: leaf = parent (null if root), text goes to editor
				newLeafId = targetEntry.parentId;
				editorText = contentText(targetEntry.message.content, "");
			} else if (targetEntry.type === "custom_message") {
				// Custom message: leaf = parent (null if root), text goes to editor
				newLeafId = targetEntry.parentId;
				editorText = contentText(targetEntry.content, "");
			} else {
				// Non-user message: leaf = selected node
				newLeafId = targetId;
			}

			// Switch leaf (with or without summary)
			// Summary is attached at the navigation target position (newLeafId), not the old branch
			let summaryEntry: BranchSummaryEntry | undefined;
			if (summaryText) {
				// Create summary at target position (can be null for root)
				const summaryId = this.sessionManager.branchWithSummary(
					newLeafId,
					summaryText,
					summaryDetails,
					fromExtension,
					summaryUsage,
				);
				summaryEntry = this.sessionManager.getEntry(summaryId) as BranchSummaryEntry;
				this._trace.recordSummary("branch_summary", summaryId);

				// Attach label to the summary entry
				if (label) {
					this.sessionManager.appendLabelChange(summaryId, label);
				}
			} else if (newLeafId === null) {
				// No summary, navigating to root - reset leaf
				this.sessionManager.resetLeaf();
			} else {
				// No summary, navigating to non-root
				this.sessionManager.branch(newLeafId);
			}

			// Attach label to target entry when not summarizing (no summary entry to label)
			if (label && !summaryText) {
				this.sessionManager.appendLabelChange(targetId, label);
			}

			// The caller's record must be the first entry after the cut: task-stop
			// state and agent state below can append records of their own.
			await options.onLeafCut?.();

			this._restoreTaskStopState();

			// Update agent state
			this._liveContext?.invalidate();
			const sessionContext = this.sessionManager.buildSessionContext();
			this.agent.state.messages = sessionContext.messages;
			// The branch that follows is one the provider has most likely never seen, whatever the
			// clock says about the request this window recorded.
			this._lastRequest = undefined;

			// Emit session_tree event
			await this._extensionRunner.emit(
				{
					type: "session_tree",
					newLeafId: this.sessionManager.getLeafId(),
					oldLeafId,
					summaryEntry,
					fromExtension: summaryText ? fromExtension : undefined,
					...(options.cause ? { cause: options.cause } : {}),
				},
				{ failOnError: options.cause === "prompt-rewrite" || options.cause === "prompt-undo" },
			);

			// Emit to custom tools

			return { editorText, cancelled: false, summaryEntry };
		} finally {
			this._branchSummaryAbortController = undefined;
		}
	}

	/**
	 * Get all user messages from session for fork selector.
	 */
	getUserMessagesForForking(): Array<{ entryId: string; text: string }> {
		const entries = this.sessionManager.getEntries();
		const result: Array<{ entryId: string; text: string }> = [];

		for (const entry of entries) {
			if (entry.type !== "message") continue;
			if (entry.message.role !== "user") continue;

			const text = contentText(entry.message.content, "");
			if (text) {
				result.push({ entryId: entry.id, text });
			}
		}

		return result;
	}

	/**
	 * Get session statistics. Aggregates over ALL session entries (including
	 * history that was compacted away), so token/cost totals reflect what was
	 * actually billed across the session.
	 */
	getSessionStats(): SessionStats {
		const entries = this.sessionManager.getEntries();
		let userMessages = 0;
		let assistantMessages = 0;
		let toolResults = 0;
		let totalMessages = 0;
		let toolCalls = 0;
		const usageTotals = createUsageTotals();

		for (const entry of entries) {
			addUsageToTotals(usageTotals, entryUsage(entry).raw);
			if (entry.type !== "message") continue;
			totalMessages++;
			const message = entry.message;
			if (message.role === "user") {
				userMessages++;
			} else if (message.role === "toolResult") {
				toolResults++;
			} else if (message.role === "assistant") {
				assistantMessages++;
				const assistantMsg = message as AssistantMessage;
				if (Array.isArray(assistantMsg.content)) {
					toolCalls += assistantMsg.content.filter((c) => c.type === "toolCall").length;
				}
			}
		}

		return {
			sessionFile: this.sessionFile,
			sessionId: this.sessionId,
			userMessages,
			assistantMessages,
			toolCalls,
			toolResults,
			totalMessages,
			tokens: {
				input: usageTotals.input,
				output: usageTotals.output,
				cacheRead: usageTotals.cacheRead,
				cacheWrite: usageTotals.cacheWrite,
				total: usageTotals.input + usageTotals.output + usageTotals.cacheRead + usageTotals.cacheWrite,
			},
			cost: usageTotals.cost,
			contextUsage: this.getContextUsage(),
		};
	}

	getContextUsage(): ContextUsage | undefined {
		const model = this.model;
		if (!model) return undefined;

		const contextWindow = model.contextWindow ?? 0;
		if (contextWindow <= 0) return undefined;
		if (this._getLiveContext()) {
			const tokens = this._workingContextTokens({
				systemPrompt: this.systemPrompt,
				messages: this.agent.state.messages,
				tools: this.agent.state.tools,
			});
			return { tokens, contextWindow, percent: (tokens / contextWindow) * 100 };
		}

		// After compaction, the last assistant usage reflects pre-compaction context size.
		// We can only trust usage from an assistant that responded after the latest compaction.
		// If no such assistant exists, context token count is unknown until the next LLM response.
		const branchEntries = this.sessionManager.getBranch();
		const latestCompaction = getLatestCompactionEntry(branchEntries);

		if (latestCompaction) {
			// Check if there's a valid assistant usage after the compaction boundary
			const compactionIndex = branchEntries.lastIndexOf(latestCompaction);
			let hasPostCompactionUsage = false;
			for (let i = branchEntries.length - 1; i > compactionIndex; i--) {
				const entry = branchEntries[i];
				if (entry.type === "message" && entry.message.role === "assistant") {
					const assistant = entry.message;
					if (assistant.stopReason !== "aborted" && assistant.stopReason !== "error") {
						const contextTokens = calculateContextTokens(assistant.usage);
						if (contextTokens > 0) {
							hasPostCompactionUsage = true;
							break;
						}
					}
				}
			}

			if (!hasPostCompactionUsage) {
				return { tokens: null, contextWindow, percent: null };
			}
		}

		const estimate = estimateContextTokens(this.messages);
		const percent = (estimate.tokens / contextWindow) * 100;

		return {
			tokens: estimate.tokens,
			contextWindow,
			percent,
		};
	}

	private htmlExportOptions(options: { themeName?: string }): ExportOptions {
		const themeName = [options.themeName, this.settingsManager.getTheme()].find(
			(candidate) => candidate !== undefined && getThemeByName(candidate) !== undefined,
		);
		const toolRenderer: ToolHtmlRenderer = createToolHtmlRenderer({
			getToolDefinition: (name) => this.getToolDefinition(name),
			theme,
			cwd: this.sessionManager.getCwd(),
		});
		return { themeName, toolRenderer };
	}

	/** Render the current session to standalone HTML without writing a file. */
	async renderToHtml(options: { themeName?: string } = {}): Promise<string> {
		return await renderSessionToHtml(
			snapshotSessionForExport(this.sessionManager),
			this.state,
			this.htmlExportOptions(options),
		);
	}

	/** Serialize the current session branch to JSONL without writing a file. */
	serializeToJsonl(): string {
		return serializeSessionToJsonl(snapshotSessionForExport(this.sessionManager));
	}

	/**
	 * Export session to HTML.
	 * @param outputPath Optional output path (defaults to session directory)
	 * @param options Optional export presentation settings
	 * @returns Path to exported file
	 */
	async exportToHtml(outputPath?: string, options: { themeName?: string } = {}): Promise<string> {
		return await exportSessionToHtml(this.sessionManager, this.state, {
			...this.htmlExportOptions(options),
			outputPath,
		});
	}

	/**
	 * Export the current session branch to a JSONL file.
	 * Writes the session header followed by all entries on the current branch path.
	 * @param outputPath Target file path. If omitted, generates a timestamped file in cwd.
	 * @returns The resolved output file path.
	 */
	exportToJsonl(outputPath?: string): string {
		return exportSessionToJsonl(this.sessionManager, outputPath);
	}

	// =========================================================================
	// Utilities
	// =========================================================================

	/**
	 * Get text content of last assistant message.
	 * Useful for /copy command.
	 * @returns Text content, or undefined if no assistant message exists
	 */
	getLastAssistantText(): string | undefined {
		const lastAssistant = this.messages
			.slice()
			.reverse()
			.find((m) => {
				if (m.role !== "assistant") return false;
				const msg = m as AssistantMessage;
				// Skip aborted messages with no content
				if (msg.stopReason === "aborted" && msg.content.length === 0) return false;
				return true;
			});

		if (!lastAssistant) return undefined;

		let text = "";
		for (const content of (lastAssistant as AssistantMessage).content) {
			if (content.type === "text") {
				text += content.text;
			}
		}

		return text.trim() || undefined;
	}

	// =========================================================================
	// Extension System
	// =========================================================================

	createReplacedSessionContext(): ReplacedSessionContext {
		const context = Object.defineProperties(
			{},
			Object.getOwnPropertyDescriptors(this._extensionRunner.createCommandContext()),
		) as ReplacedSessionContext;
		context.sendMessage = (message, options) => this.sendCustomMessage(message, options);
		context.sendUserMessage = (content, options) => this.sendUserMessage(content, options);
		return context;
	}

	/**
	 * Check if extensions have handlers for a specific event type.
	 */
	hasExtensionHandlers(eventType: string): boolean {
		return this._extensionRunner.hasHandlers(eventType);
	}

	/**
	 * Get the extension runner (for setting UI context and error handlers).
	 */
	get extensionRunner(): ExtensionRunner {
		return this._extensionRunner;
	}
}
