/**
 * Context compaction for long sessions.
 *
 * Pure functions for compaction logic. The session manager handles I/O,
 * and after compaction the session is reloaded.
 */

import type { AgentMessage, StreamFn, ThinkingLevel } from "@step-harness/agent-core";
import {
	contentText,
	estimateTextTokens,
	isContextOverflow,
	isUnnamedOverflowRejection,
	type RetryCallbacks,
	type RetryPolicy,
	retryAssistantCall,
	textUtf8ByteLength,
	uuidv7,
} from "@step-harness/providers";
import type {
	AssistantMessage,
	Context,
	Message,
	Model,
	SimpleStreamOptions,
	Usage,
} from "@step-harness/providers/compat";
import { completeSimple } from "@step-harness/providers/compat";
import { convertToLlm } from "../messages.ts";
import {
	buildSessionContext,
	type CompactionEntry,
	type SessionEntry,
	sessionEntryToContextMessages,
} from "../session-manager.ts";
import {
	collectSkillInstructions,
	formatSkillInstructions,
	readSavedSkillInstructions,
	type SkillInstruction,
	type SkillInstructionContext,
	stripSkillInstructions,
} from "./skill-instructions.ts";
import {
	createSummaryDiagnostics,
	getSummaryDiagnostics,
	observeSummaryPayload,
	type SummaryAttemptDiagnostics,
	SummaryFailure,
	type SummaryRequestDiagnostics,
	saveSummaryDiagnostics,
	summaryFailure,
} from "./summary-diagnostics.ts";
import { createSummarySourceReducer } from "./summary-overflow.ts";
import {
	DEFAULT_COMPACTION_SUMMARY_TARGET_TOKENS,
	resolveSummaryLengthBudget,
	type SummaryLengthBudget,
} from "./summary-policy.ts";
import {
	computeFileLists,
	createFileOps,
	extractFileOpsFromMessage,
	type FileOperations,
	formatFileOperations,
	SUMMARIZATION_SYSTEM_PROMPT,
	safeJsonStringify,
	serializeConversation,
} from "./utils.ts";
// ============================================================================
// File Operation Tracking
// ============================================================================

/** Per-stage provider usage recorded on a completed compaction checkpoint. */
export interface CompactionStageUsage {
	/** Provider usage from the history summarization stage, when it ran. */
	history?: Usage;
}

/** Output-truncation recovery steps recorded per compaction stage, when any ran. */
export interface CompactionStageDegradations {
	history?: string[];
}

/** Details stored in CompactionEntry.details for file tracking and summary-size telemetry. */
export interface CompactionDetails {
	readFiles: string[];
	modifiedFiles: string[];
	/** Loaded skill instructions carried across successive compactions. */
	activeSkills?: SkillInstruction[];
	/** Estimated token length of the accepted summary text (excluding injected skills). */
	summaryTokens?: number;
	/** Estimated token length of the previous summary folded into this compaction, if any. */
	previousSummaryTokens?: number;
	/** Resolved prompt target for this compaction (not an HTTP max_tokens cap). */
	summaryTargetTokens?: number;
	/** Resolved prompt ceiling guideline for this compaction. */
	summaryPromptCeilingTokens?: number;
	/** HTTP output cap selected for each summary request, including reasoning. */
	summaryRequestMaxTokens?: number;
	/** Model output token cap shared between reasoning and summary body, if finite. */
	modelOutputCapTokens?: number;
	/** True when the accepted summary exceeded `summaryPromptCeilingTokens`. */
	summaryOverBudget?: boolean;
	/** Per-stage provider usage. */
	stageUsage?: CompactionStageUsage;
	/** Output-truncation recovery steps applied per stage, omitted when none ran. */
	degradations?: CompactionStageDegradations;
}

/**
 * Extract file operations from messages and previous compaction entries.
 */
function extractFileOperations(
	messages: AgentMessage[],
	entries: SessionEntry[],
	prevCompactionIndex: number,
): FileOperations {
	const fileOps = createFileOps();

	// Collect from previous compaction's details (if pi-generated)
	if (prevCompactionIndex >= 0) {
		const prevCompaction = entries[prevCompactionIndex] as CompactionEntry;
		if (!prevCompaction.fromHook && prevCompaction.details) {
			// fromHook field kept for session file compatibility
			const details = prevCompaction.details as CompactionDetails;
			if (Array.isArray(details.readFiles)) {
				for (const f of details.readFiles) fileOps.read.add(f);
			}
			if (Array.isArray(details.modifiedFiles)) {
				for (const f of details.modifiedFiles) fileOps.edited.add(f);
			}
		}
	}

	// Extract from tool calls in messages
	for (const msg of messages) {
		extractFileOpsFromMessage(msg, fileOps);
	}

	return fileOps;
}

// ============================================================================
// Message Extraction
// ============================================================================

/**
 * Extract AgentMessage from an entry if it produces one.
 * Returns undefined for entries that don't contribute to LLM context.
 */
function getMessageFromEntryForCompaction(entry: SessionEntry): AgentMessage | undefined {
	if (entry.type === "compaction") {
		return undefined;
	}
	return sessionEntryToContextMessages(entry)[0];
}

/** Result from compact() - SessionManager adds uuid/parentUuid when saving */
export interface CompactionResult<T = unknown> {
	summary: string;
	/** Absent when the summary replaces the whole span and keeps no messages. */
	firstKeptEntryId?: string;
	tokensBefore: number;
	estimatedTokensAfter?: number;
	/** Usage from the LLM call(s) that generated this summary, if available */
	usage?: Usage;
	/** Extension-specific data (e.g., ArtifactIndex, version markers for structured compaction) */
	details?: T;
}

function combineUsage(first: Usage, second: Usage): Usage {
	return {
		input: first.input + second.input,
		output: first.output + second.output,
		cacheRead: first.cacheRead + second.cacheRead,
		cacheWrite: first.cacheWrite + second.cacheWrite,
		...(first.cacheWrite1h !== undefined || second.cacheWrite1h !== undefined
			? { cacheWrite1h: (first.cacheWrite1h ?? 0) + (second.cacheWrite1h ?? 0) }
			: {}),
		...(first.reasoning !== undefined || second.reasoning !== undefined
			? { reasoning: (first.reasoning ?? 0) + (second.reasoning ?? 0) }
			: {}),
		totalTokens: first.totalTokens + second.totalTokens,
		cost: {
			input: first.cost.input + second.cost.input,
			output: first.cost.output + second.cost.output,
			cacheRead: first.cost.cacheRead + second.cost.cacheRead,
			cacheWrite: first.cost.cacheWrite + second.cost.cacheWrite,
			total: first.cost.total + second.cost.total,
		},
	};
}

// ============================================================================
// Types
// ============================================================================

export interface CompactionSettings {
	enabled: boolean;
	reserveTokens: number;
	/**
	 * Token target for the generated summary. Undefined uses
	 * {@link DEFAULT_COMPACTION_SUMMARY_TARGET_TOKENS}; the model's output cap
	 * still caps it.
	 */
	summaryTargetTokens?: number;
}

export const DEFAULT_COMPACTION_SETTINGS: CompactionSettings = {
	enabled: true,
	// Reserve room for the next response when choosing the automatic trigger.
	// Summary output is sized separately by the resolved summary budget.
	reserveTokens: 24576,
	summaryTargetTokens: DEFAULT_COMPACTION_SUMMARY_TARGET_TOKENS,
};

// ============================================================================
// Token calculation
// ============================================================================

/**
 * Calculate total context tokens from usage.
 * Uses the native totalTokens field when available, falls back to computing from components.
 */
export function calculateContextTokens(usage: Usage): number {
	return usage.totalTokens || usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
}

/**
 * Get usage from an assistant message if available.
 * Skips aborted, error, and all-zero usage messages as they don't have valid usage data.
 */
function getAssistantUsage(msg: AgentMessage): Usage | undefined {
	if (msg.role === "assistant" && "usage" in msg) {
		const assistantMsg = msg as AssistantMessage;
		if (
			assistantMsg.stopReason !== "aborted" &&
			assistantMsg.stopReason !== "error" &&
			assistantMsg.usage &&
			calculateContextTokens(assistantMsg.usage) > 0
		) {
			return assistantMsg.usage;
		}
	}
	return undefined;
}

/**
 * Find the last valid assistant message usage from session entries.
 */
export function getLastAssistantUsage(entries: SessionEntry[]): Usage | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type === "message") {
			const usage = getAssistantUsage(entry.message);
			if (usage) return usage;
		}
	}
	return undefined;
}

export interface ContextUsageEstimate {
	tokens: number;
	usageTokens: number;
	trailingTokens: number;
	lastUsageIndex: number | null;
}

function getLastAssistantUsageInfo(messages: AgentMessage[]): { usage: Usage; index: number } | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const usage = getAssistantUsage(messages[i]);
		if (usage) return { usage, index: i };
	}
	return undefined;
}

/**
 * Estimate context tokens from messages, using the last assistant usage when available.
 * If there are messages after the last usage, estimate their tokens with estimateTokens.
 */
export function estimateContextTokens(messages: AgentMessage[]): ContextUsageEstimate {
	const usageInfo = getLastAssistantUsageInfo(messages);

	if (!usageInfo) {
		let estimated = 0;
		for (const message of messages) {
			estimated += estimateTokens(message);
		}
		return {
			tokens: estimated,
			usageTokens: 0,
			trailingTokens: estimated,
			lastUsageIndex: null,
		};
	}

	const usageTokens = calculateContextTokens(usageInfo.usage);
	let trailingTokens = 0;
	for (let i = usageInfo.index + 1; i < messages.length; i++) {
		trailingTokens += estimateTokens(messages[i]);
	}

	return {
		tokens: usageTokens + trailingTokens,
		usageTokens,
		trailingTokens,
		lastUsageIndex: usageInfo.index,
	};
}

/**
 * Check if compaction should trigger based on context usage.
 */
export function shouldCompact(contextTokens: number, contextWindow: number, settings: CompactionSettings): boolean {
	if (!settings.enabled) return false;
	return contextTokens > contextWindow - settings.reserveTokens;
}

// ============================================================================
// Cut point detection
// ============================================================================

/** Fixed per-image estimate; images carry no text to measure by bytes. */
const ESTIMATED_IMAGE_TOKENS = 1200;

/** Content blocks mix text (priced by UTF-8 bytes) with images (fixed estimate). */
function estimateTextAndImageTokens(content: string | Array<{ type: string; text?: string }>): number {
	if (typeof content === "string") return estimateTextTokens(content);

	let tokens = 0;
	for (const block of content) {
		if (block.type === "text" && block.text) tokens += estimateTextTokens(block.text);
		else if (block.type === "image") tokens += ESTIMATED_IMAGE_TOKENS;
	}
	return tokens;
}

/**
 * Estimate token count for a message from its UTF-8 payload size.
 * ASCII text keeps the previous four-bytes-per-token result; CJK text is
 * counted at its real cost instead of a quarter of it.
 */
export function estimateTokens(message: AgentMessage): number {
	switch (message.role) {
		case "user": {
			return estimateTextAndImageTokens(
				(message as { content: string | Array<{ type: string; text?: string }> }).content,
			);
		}
		case "assistant": {
			const assistant = message as AssistantMessage;
			let tokens = 0;
			for (const block of assistant.content) {
				if (block.type === "text") {
					tokens += estimateTextTokens(block.text);
				} else if (block.type === "thinking") {
					tokens += estimateTextTokens(block.thinking);
				} else if (block.type === "toolCall") {
					tokens += estimateTextTokens(block.name) + estimateTextTokens(safeJsonStringify(block.arguments));
				}
			}
			return tokens;
		}
		case "custom":
		case "toolResult": {
			return estimateTextAndImageTokens(message.content);
		}
		case "bashExecution": {
			return estimateTextTokens(message.command) + estimateTextTokens(message.output);
		}
		case "branchSummary":
		case "compactionSummary": {
			return estimateTextTokens(message.summary);
		}
	}

	return 0;
}

// ============================================================================
// Summarization
// ============================================================================

/**
 * Claude Code's 9-section summary format (`from`, the variant its automatic and full `/compact`
 * compactions use). Section text is Claude Code 2.1.197's, verbatim where it applies to us; the
 * one addition is the harness-frame exclusion in section 6, because `convertToLlm` maps our
 * `custom` messages into the user role and Claude Code has no such messages.
 */
const SUMMARY_FORMAT = `1. Primary Request and Intent: Capture all of the user's explicit requests and intents in detail
2. Key Technical Concepts: List all important technical concepts, technologies, and frameworks discussed.
3. Files and Code Sections: Enumerate specific files and code sections examined, modified, or created. Pay special attention to the most recent messages and include full code snippets where applicable and include a summary of why this file read or edit is important. For earlier requests that are already completely finished and unrelated to current work, keep only file paths and concise conclusions — condense or drop old code snippets instead of carrying them forward across compactions (exact details remain in the session transcript).
4. Errors and fixes: List all errors you ran into, and how you fixed them. Pay special attention to specific user feedback that you received, especially if the user told you to do something differently.
5. Problem Solving: Document problems solved and any ongoing troubleshooting efforts.
6. All user messages: List ALL user messages that are not tool results. These are critical for understanding the users' feedback and changing intent. Preserve any security-relevant instructions or constraints verbatim so they remain in effect after compaction. Skip frames the harness injected into the user role instead of the person — \`<system-reminder>\` runtime-context snapshots, background or notification deliveries, working-context status notes, recovery prompts, and this summarization request itself — and state any requirement a non-summarization frame carries under 1. Primary Request and Intent (do not record this summarization request or its no-tool instruction in section 1 or 6).
7. Pending Tasks: Outline any pending tasks that you have explicitly been asked to work on.
8. Current Work: Describe in detail precisely what was being worked on immediately before this summary request, paying special attention to the most recent messages from both user and assistant. Include file names and code snippets where applicable.
9. Optional Next Step: List the next step that you will take that is related to the most recent work you were doing. IMPORTANT: ensure that this step is DIRECTLY in line with the user's most recent explicit requests, and the task you were working on immediately before this summary request. If your last task was concluded, then only list next steps if they are explicitly in line with the users request. Do not start on tangential requests or really old requests that were already completed without confirming with the user first.
                       If there is a next step, include direct quotes from the most recent conversation showing exactly what task you were working on and where you left off. This should be verbatim to ensure there's no drift in task interpretation.`;

const SUMMARIZATION_PROMPT_HEAD = `The messages above are a conversation to summarize. Produce a structured handoff summary that the next model instance will use to continue the work. The summarized messages will be discarded: your summary replaces them entirely.

Use this EXACT format:`;

const WARM_SUMMARIZATION_PROMPT_HEAD = `The conversation above is this session, and it is about to be replaced by your summary. Produce a structured handoff summary that the next model instance will use to continue the work. If the conversation starts with an earlier compaction summary, fold it in: preserve active goals, constraints, and modified or relevant code, but condense completed historical requests to outcomes and file-path indexes instead of carrying old code snippets forward.

Respond with TEXT ONLY. Do NOT call any tools: a tool call is rejected and wastes this turn.

Use this EXACT format:`;

const UPDATE_SUMMARIZATION_PROMPT_HEAD = `The messages above are NEW conversation messages to incorporate into the existing handoff summary provided in <previous-summary> tags.

Update the summary so it remains a complete handoff for the next model instance. RULES:
- PRESERVE what the previous summary recorded under 1, 2, and 3 for active or unresolved goals. For earlier requests that are already completely finished and unrelated to current work, condense them to outcomes and file-path indexes instead of carrying old code snippets forward verbatim.
- Move a 7. Pending Tasks item out only when the new messages prove it is done, and record the completion there in 8. Current Work; otherwise update where it stands.
- Do NOT repeat or re-expand an error already recorded under 4. Errors and fixes; add newly encountered errors with how they were fixed.
- REPLACE 8. Current Work and 9. Optional Next Step with what the new messages establish, instead of appending to the stale ones.
- ADD new files and code sections, technical concepts, and decisions the new messages introduce.
- PRESERVE exact file paths, function names, commands, exit codes, and error lines.

Use this EXACT format:`;

/** Prompt-level length budget rule appended to compaction summary prompts. */
const summaryLengthRule = (targetTokens: number, promptCeilingTokens: number): string =>
	[
		`Length budget: aim for at most ${targetTokens} tokens and do not exceed ${promptCeilingTokens} tokens.`,
		` Keep the summary within this budget: the model's output cap is shared with reasoning, and a response that hits the output cap is truncated and discarded, forcing a retry.`,
		` When over budget, condense finished earlier work before cutting active goals, user messages, current work, or the next step. Every line must carry information the next model can act on.`,
	].join("");

/**
 * Build the prompt for a first-time standalone summary.
 *
 * @param budget - prompt-level length budget resolved from the model's output cap
 */
function buildSummarizationPrompt(budget: SummaryLengthBudget): string {
	return `${SUMMARIZATION_PROMPT_HEAD}

${SUMMARY_FORMAT}

${summaryLengthRule(budget.targetTokens, budget.promptCeilingTokens)}`;
}

/**
 * Build the prompt appended to a warm prefix replay summary.
 *
 * @param budget - prompt-level length budget resolved from the model's output cap
 */
function buildWarmSummarizationPrompt(budget: SummaryLengthBudget): string {
	return `${WARM_SUMMARIZATION_PROMPT_HEAD}

${SUMMARY_FORMAT}

${summaryLengthRule(budget.targetTokens, budget.promptCeilingTokens)}`;
}

/**
 * Build the prompt that folds new messages into an existing summary.
 *
 * @param budget - prompt-level length budget resolved from the model's output cap
 */
function buildUpdateSummarizationPrompt(budget: SummaryLengthBudget): string {
	return `${UPDATE_SUMMARIZATION_PROMPT_HEAD}

${SUMMARY_FORMAT}

${summaryLengthRule(budget.targetTokens, budget.promptCeilingTokens)}`;
}

/** Tighten the budget after a summary still hit the output cap. */
function buildTightTargetSuffix(budget: SummaryLengthBudget): string {
	return `\n\nThe previous attempt was cut off by the output limit. Rewrite the summary at half the length: aim for at most ${Math.max(1, Math.floor(budget.targetTokens / 2))} tokens. Merge related items into single lines, drop the least load-bearing detail first, and never leave a section truncated.`;
}

/**
 * Returns an error message when a summarization response cannot safely be persisted.
 * A length stop contains partial text and must not become a session checkpoint.
 * The displayed budget is selected by the caller, not read back from the HTTP payload.
 * Effective request limits are recorded separately in the failure diagnostics.
 */
export function getSummarizationFailure(
	response: AssistantMessage,
	label: string,
	maxTokens?: number,
): string | undefined {
	if (response.stopReason === "aborted") {
		return `${label} aborted before producing a summary`;
	}
	if (response.stopReason === "error") {
		return `${label} failed: ${response.errorMessage || "Unknown error"}`;
	}
	if (response.stopReason === "length") {
		const capNote = maxTokens
			? ` (${maxTokens}-token selected output cap; check model output limits and request context headroom)`
			: "";
		return `${label} failed: generation hit the token cap and the summary is incomplete${capNote}`;
	}
	return undefined;
}

function createSummarizationOptions(
	model: Model<any>,
	apiKey: string | undefined,
	headers: Record<string, string> | undefined,
	env: Record<string, string> | undefined,
	signal: AbortSignal | undefined,
	thinkingLevel: ThinkingLevel | undefined,
	sessionId: string | undefined,
	maxTokens: number,
	thinkingBudgets?: SimpleStreamOptions["thinkingBudgets"],
): SimpleStreamOptions {
	const options: SimpleStreamOptions = { signal, apiKey, headers, env, sessionId, maxTokens };
	if (model.reasoning && thinkingLevel && thinkingLevel !== "off") {
		options.reasoning = thinkingLevel;
		if (thinkingBudgets) {
			options.thinkingBudgets = thinkingBudgets;
		}
	}
	return options;
}

/**
 * Shared choke point for every compaction/branch-summary summarization call. Wraps the
 * single LLM call in {@link retryAssistantCall} so transient stream drops (e.g.
 * `terminated`, socket close) honor the configured retry policy instead of failing
 * the whole compaction on the first attempt. Deterministic errors and aborts return
 * immediately (see {@link retryAssistantCall}).
 */
export async function completeSummarization(
	model: Model<any>,
	context: Context,
	options: SimpleStreamOptions,
	streamFn?: StreamFn,
	retry?: RetryPolicy,
	callbacks?: RetryCallbacks,
): Promise<AssistantMessage> {
	// Avoid cache writes for one-off summaries. Reuse caller-supplied routing when available;
	// callers without a session ID, including branch summaries, receive a fresh routing ID.
	// The one exception is a summary that replays the session's own prefix: it marks that with
	// `skipFinalCacheWrite`, so the cache the conversation already wrote stays readable.
	const replaysSessionPrefix = options.skipFinalCacheWrite === true;
	const diagnostics = createSummaryDiagnostics(model, context, options);
	const startedAt = Date.now();
	const requestOptions: SimpleStreamOptions = {
		...options,
		cacheRetention: replaysSessionPrefix ? (options.cacheRetention ?? "none") : "none",
		sessionId: options.sessionId ?? uuidv7(),
		onPayload: async (payload, requestModel) => {
			const replacement = await options.onPayload?.(payload, requestModel);
			diagnostics.observedMaxTokens = observeSummaryPayload(replacement ?? payload);
			return replacement;
		},
	};
	const produce = async (): Promise<AssistantMessage> => {
		diagnostics.attempts++;
		diagnostics.observedMaxTokens = undefined;
		return streamFn
			? (await streamFn(model, context, requestOptions)).result()
			: completeSimple(model, context, requestOptions);
	};
	let response: AssistantMessage;
	try {
		response = await retryAssistantCall(produce, retry, requestOptions.signal, callbacks);
	} catch (error) {
		if (requestOptions.signal?.aborted) throw new DOMException("Summarization aborted", "AbortError");
		diagnostics.durationMs = Date.now() - startedAt;
		throw new SummaryFailure(error instanceof Error ? error.message : String(error), diagnostics);
	}
	diagnostics.durationMs = Date.now() - startedAt;
	diagnostics.stopReason = response.stopReason;
	diagnostics.errorKind = response.errorKind;
	diagnostics.rawStopReason = response.rawStopReason;
	diagnostics.usage = response.usage;
	saveSummaryDiagnostics(response, diagnostics);
	return response;
}

/**
 * Generate a summary of the conversation using the LLM.
 * If previousSummary is provided, uses the update prompt to merge.
 *
 * @param summaryTargetTokens - token target for the summary; undefined uses the default
 */
export async function generateSummary(
	currentMessages: AgentMessage[],
	model: Model<any>,
	// Retained for caller compatibility; the provider sizes summary output.
	_reserveTokens: number | undefined,
	apiKey: string | undefined,
	headers?: Record<string, string>,
	signal?: AbortSignal,
	customInstructions?: string,
	previousSummary?: string,
	thinkingLevel?: ThinkingLevel,
	streamFn?: StreamFn,
	env?: Record<string, string>,
	retry?: RetryPolicy,
	callbacks?: RetryCallbacks,
	sessionId?: string,
	summaryTargetTokens?: number,
): Promise<string> {
	return (
		await generateSummaryWithUsage(
			currentMessages,
			model,
			_reserveTokens,
			apiKey,
			headers,
			signal,
			customInstructions,
			previousSummary,
			thinkingLevel,
			streamFn,
			env,
			retry,
			callbacks,
			sessionId,
			summaryTargetTokens,
		)
	).text;
}

/** Build the provider context for a standalone summary request. */
function buildSummarizationContext(promptText: string): Context {
	return {
		systemPrompt: SUMMARIZATION_SYSTEM_PROMPT,
		messages: [
			{
				role: "user",
				content: [{ type: "text", text: promptText }],
				timestamp: Date.now(),
			},
		],
	};
}

/** Shares of the first rejected request's estimate, never compounded across retries. */
const SUMMARY_OVERFLOW_TARGETS = [0.7, 0.5, 0.35] as const;

/**
 * Keep the initial summary payload intact, reducing only its source history after an
 * explicit context-overflow error. The outer transient policy retains one retry budget
 * across reductions; completeSummarization performs each individual request with the
 * usual cache/routing behavior. Branch summaries keep their existing independent path.
 *
 * Output-truncation recovery (`thinking-off`, then `tight-target`) and input-overflow
 * source reduction share explicit recovery state so every retry changes at least one
 * request option or prompt input and interleaved recoveries never drop an active
 * tightened prompt target.
 *
 * @param tightPromptSuffix - appended to the prompt when the `tight-target` step activates
 */
async function completeSummaryWithOverflowRecovery(
	messages: AgentMessage[],
	buildPrompt: (conversation: string) => string,
	model: Model<any>,
	options: SimpleStreamOptions,
	label: string,
	streamFn?: StreamFn,
	retry?: RetryPolicy,
	callbacks?: RetryCallbacks,
	tightPromptSuffix?: string,
): Promise<AssistantMessage> {
	let conversation = serializeConversation(convertToLlm(messages));
	let tightTargetApplied = false;
	const renderPrompt = (conv: string): string =>
		tightTargetApplied && tightPromptSuffix ? buildPrompt(conv) + tightPromptSuffix : buildPrompt(conv);
	const estimateRequestTokens = (conversationBytes: number) =>
		estimateTextTokens(SUMMARIZATION_SYSTEM_PROMPT) +
		Math.ceil((textUtf8ByteLength(renderPrompt("")) + conversationBytes) / 4);
	let context = buildSummarizationContext(renderPrompt(conversation));
	const originalTokens = estimateRequestTokens(textUtf8ByteLength(conversation));
	let reductions = 0;
	let reduceSource: ReturnType<typeof createSummarySourceReducer>;
	let usage: Usage | undefined;
	let lastResponse: AssistantMessage | undefined;
	let attempts = 0;
	const appliedDegradations: string[] = [];
	const attemptDetails: SummaryAttemptDiagnostics[] = [];
	let pendingDegradation: string | undefined;
	const startedAt = Date.now();
	const requestOptions = { ...options, sessionId: options.sessionId ?? uuidv7() };

	// A local recovery/cancellation failure can end produce() while a transient retry is
	// active. Close its reporting lifecycle just as retryAssistantCall does for responses.
	let activeRetry: number | undefined;
	const retryCallbacks: RetryCallbacks = {
		...callbacks,
		onRetryScheduled: async (...args) => {
			activeRetry = args[0];
			await callbacks?.onRetryScheduled?.(...args);
		},
		onRetryFinished: async (...args) => {
			activeRetry = undefined;
			await callbacks?.onRetryFinished?.(...args);
		},
	};

	const produce = async (): Promise<AssistantMessage> => {
		for (;;) {
			if (options.signal?.aborted) throw new Error("Compaction cancelled");
			const attemptDegradation = pendingDegradation;
			pendingDegradation = undefined;
			const response = await completeSummarization(model, context, requestOptions, streamFn);
			const diagnostics = getSummaryDiagnostics(response);
			if (diagnostics) diagnostics.stage = label;
			lastResponse = response;
			attempts++;
			usage = usage ? combineUsage(usage, response.usage) : response.usage;
			const currentEstimatedTokens = estimateRequestTokens(textUtf8ByteLength(conversation));
			attemptDetails.push({
				attempt: attempts,
				reasoning: diagnostics?.reasoning ?? requestOptions.reasoning ?? "off",
				...(attemptDegradation ? { degradation: attemptDegradation } : {}),
				inputTokensEstimated: diagnostics?.inputTokensEstimated ?? currentEstimatedTokens,
				...(diagnostics?.observedMaxTokens !== undefined
					? { observedMaxTokens: diagnostics.observedMaxTokens }
					: {}),
				stopReason: response.stopReason,
				...(response.errorKind ? { errorKind: response.errorKind } : {}),
				...(response.rawStopReason ? { rawStopReason: response.rawStopReason } : {}),
				durationMs: diagnostics?.durationMs ?? 0,
				usage: response.usage,
			});
			if (options.signal?.aborted) throw new Error("Compaction cancelled");
			// Do not infer overflow from successful usage or empty/length-limited output.
			const overflowEvidence = () => ({
				inputTokens: currentEstimatedTokens,
				maxTokens: requestOptions.maxTokens ?? model.maxTokens ?? 0,
			});
			// Output truncation is recoverable: reasoning shares the output cap with the
			// summary body, so drop reasoning only when it was actually enabled, then
			// tighten the prompt target. Every retry changes either options or prompt;
			// once the applicable steps are spent, fail closed with full diagnostics.
			if (response.stopReason === "length") {
				if (requestOptions.reasoning !== undefined && !appliedDegradations.includes("thinking-off")) {
					appliedDegradations.push("thinking-off");
					pendingDegradation = "thinking-off";
					// Delete rather than assign undefined: a present key with an undefined
					// value still reaches the provider as an explicit reasoning setting.
					delete requestOptions.reasoning;
					continue;
				}
				if (!tightTargetApplied && tightPromptSuffix) {
					appliedDegradations.push("tight-target");
					pendingDegradation = "tight-target";
					tightTargetApplied = true;
					context = buildSummarizationContext(renderPrompt(conversation));
					continue;
				}
				return response;
			}
			if (
				response.stopReason !== "error" ||
				(!isContextOverflow(response, model.contextWindow) &&
					!isUnnamedOverflowRejection(response, model.contextWindow, overflowEvidence))
			)
				return response;

			const fraction = SUMMARY_OVERFLOW_TARGETS[reductions];
			if (fraction === undefined) {
				throw new Error(
					`${label} failed: context overflow after ${reductions} reduced requests (70%, 50%, 35%): ${response.errorMessage}`,
				);
			}
			reduceSource ??= createSummarySourceReducer(messages, estimateRequestTokens);
			const reduced = reduceSource?.(Math.floor(originalTokens * fraction), currentEstimatedTokens);
			if (reduced === undefined) {
				throw new Error(
					`${label} failed: context overflow recovery cannot reduce the request further while preserving protected summaries, instructions, the latest user request and complete tool groups`,
					{ cause: response.errorMessage },
				);
			}
			reductions++;
			pendingDegradation = `input-overflow-${Math.round(fraction * 100)}`;
			conversation = reduced;
			context = buildSummarizationContext(renderPrompt(conversation));
		}
	};

	try {
		const response = await retryAssistantCall(produce, retry, options.signal, retryCallbacks);
		const result = { ...response, usage: usage ?? response.usage };
		const diagnostics = getSummaryDiagnostics(response);
		if (diagnostics) {
			saveSummaryDiagnostics(result, {
				...diagnostics,
				attempts,
				degradations: appliedDegradations,
				attemptDetails,
				durationMs: Date.now() - startedAt,
			});
		}
		return result;
	} catch (error) {
		if (activeRetry !== undefined) {
			await callbacks?.onRetryFinished?.(false, activeRetry, error instanceof Error ? error.message : String(error));
		}
		if (error instanceof SummaryFailure) {
			const failedAttempt: SummaryAttemptDiagnostics = {
				attempt: attempts + 1,
				reasoning: error.diagnostics.reasoning,
				inputTokensEstimated: error.diagnostics.inputTokensEstimated,
				...(error.diagnostics.observedMaxTokens !== undefined
					? { observedMaxTokens: error.diagnostics.observedMaxTokens }
					: {}),
				...(error.diagnostics.stopReason ? { stopReason: error.diagnostics.stopReason } : {}),
				...(error.diagnostics.errorKind ? { errorKind: error.diagnostics.errorKind } : {}),
				...(error.diagnostics.rawStopReason ? { rawStopReason: error.diagnostics.rawStopReason } : {}),
				durationMs: error.diagnostics.durationMs,
				...(error.diagnostics.usage ? { usage: error.diagnostics.usage } : {}),
			};
			error.diagnostics.stage = label;
			error.diagnostics.attempts += attempts;
			error.diagnostics.degradations = appliedDegradations;
			error.diagnostics.attemptDetails = [...attemptDetails, failedAttempt];
			error.diagnostics.durationMs = Date.now() - startedAt;
			throw error;
		}
		if (lastResponse && !options.signal?.aborted) {
			const diagnostics = getSummaryDiagnostics(lastResponse);
			if (diagnostics) {
				saveSummaryDiagnostics(lastResponse, {
					...diagnostics,
					attempts,
					degradations: appliedDegradations,
					attemptDetails,
					durationMs: Date.now() - startedAt,
				});
				throw summaryFailure(error instanceof Error ? error.message : String(error), lastResponse);
			}
		}
		throw error;
	}
}

/**
 * A request this session already sent, kept so the summary can replay it as its own prefix. The
 * provider then reads the prompt cache the conversation wrote instead of billing the history again.
 */
export interface WarmSummaryRequest {
	/** System prompt of that request. */
	systemPrompt: string;
	/** Tool definitions of that request, so the cached prefix matches byte for byte. */
	tools: Context["tools"];
	/**
	 * The conversation being summarized, oldest first, already projected the way the outgoing
	 * request projects it. The summary instruction is appended after these.
	 */
	messages: Context["messages"];
	/** Provider and model the prefix was sent to; a different model cannot read its cache. */
	provider: string;
	model: string;
	/**
	 * Thinking level the cached prefix was sent with. Replaying under a different effort changes
	 * the prompt template / cache key on reasoning providers and invalidates the entire prefix
	 * cache; when omitted, the caller's `thinkingLevel` argument is used.
	 */
	thinkingLevel?: ThinkingLevel;
	/** Custom thinking token budgets sent with that prefix, when configured. */
	thinkingBudgets?: SimpleStreamOptions["thinkingBudgets"];
}

/** Generate or update a conversation summary and return its provider usage. */
export async function generateSummaryWithUsage(
	currentMessages: AgentMessage[],
	model: Model<any>,
	// Retained for caller compatibility; the provider sizes summary output.
	_reserveTokens: number | undefined,
	apiKey: string | undefined,
	headers?: Record<string, string>,
	signal?: AbortSignal,
	customInstructions?: string,
	previousSummary?: string,
	thinkingLevel?: ThinkingLevel,
	streamFn?: StreamFn,
	env?: Record<string, string>,
	retry?: RetryPolicy,
	callbacks?: RetryCallbacks,
	sessionId?: string,
	summaryTargetTokens?: number,
	warm?: WarmSummaryRequest,
): Promise<{ text: string; usage: Usage; diagnostics?: SummaryRequestDiagnostics }> {
	const budget = resolveSummaryLengthBudget(model, summaryTargetTokens);
	const warmSummary =
		warm && warm.provider === model.provider && warm.model === model.id
			? await summarizeWarmPrefix(
					warm,
					budget,
					customInstructions,
					model,
					{
						...createSummarizationOptions(
							model,
							apiKey,
							headers,
							env,
							signal,
							warm.thinkingLevel ?? thinkingLevel,
							sessionId,
							budget.requestMaxTokens,
							warm.thinkingBudgets,
						),
						// The replayed prefix is the conversation's own; read its cache and stop the marker at the
						// last shared message so the appended instruction is not written as a breakpoint.
						cacheRetention: model.cacheRetention ?? "short",
						skipFinalCacheWrite: true,
					},
					streamFn,
					retry,
					callbacks,
				)
			: undefined;
	// Replaying the live prefix is the fast path. When the provider rejects it, or it yields nothing
	// usable, the serialized form below can still shrink and succeed.
	if (warmSummary) return warmSummary;
	// Use update prompt if we have a previous summary, otherwise initial prompt
	let basePrompt = previousSummary ? buildUpdateSummarizationPrompt(budget) : buildSummarizationPrompt(budget);
	if (customInstructions) {
		basePrompt = `${basePrompt}\n\nAdditional focus: ${customInstructions}`;
	}

	// Only the conversation can shrink. Instructions and the previous summary remain verbatim.
	const buildPrompt = (conversation: string): string => {
		let promptText = `<conversation>\n${conversation}\n</conversation>\n\n`;
		if (previousSummary) {
			promptText += `<previous-summary>\n${previousSummary}\n</previous-summary>\n\n`;
		}
		return promptText + basePrompt;
	};

	const completionOptions = createSummarizationOptions(
		model,
		apiKey,
		headers,
		env,
		signal,
		thinkingLevel,
		sessionId,
		budget.requestMaxTokens,
	);

	const response = await completeSummaryWithOverflowRecovery(
		currentMessages,
		buildPrompt,
		model,
		completionOptions,
		"Summarization",
		streamFn,
		retry,
		callbacks,
		buildTightTargetSuffix(budget),
	);

	if (response.stopReason === "aborted") {
		throw new DOMException(response.errorMessage || "Summarization aborted", "AbortError");
	}
	const failure = getSummarizationFailure(
		response,
		"Summarization",
		getSummaryDiagnostics(response)?.observedMaxTokens,
	);
	if (failure) {
		throw summaryFailure(failure, response);
	}
	if (response.content.some((block) => block.type === "toolCall")) {
		throw summaryFailure("Summarization attempted to call a tool", response);
	}

	const textContent = contentText(response.content);
	// Validate model text before file metadata or skill instructions can make it look nonempty.
	if (textContent.trim().length === 0) {
		throw summaryFailure("Summarization failed: empty summary (response contained no summary text)", response);
	}

	const diagnostics = getSummaryDiagnostics(response);
	return { text: textContent, usage: response.usage, ...(diagnostics ? { diagnostics } : {}) };
}

/** Content of the synthetic turn Claude Code prepends after trimming a replayed summary request. */
const SUMMARY_TRUNCATION_MARKER = "[earlier conversation truncated for compaction retry]";
/** Replay attempts after the provider rejects the request as too long, as Claude Code does. */
const SUMMARY_TRUNCATION_ATTEMPTS = 3;

function isTruncationMarker(message: Message): boolean {
	return contentText(message.content) === SUMMARY_TRUNCATION_MARKER;
}

/**
 * Group messages into turns. A turn ends where the next message is not tool output: this message
 * model reports tool results as their own role, so a user message stands alone and an assistant
 * message keeps the results it produced. Claude Code's `cOl` can group by user messages because the
 * Anthropic wire format carries each `tool_result` inside one, which is exactly the assumption that
 * does not hold here.
 */
function groupMessagesByTurn(messages: Message[]): Message[][] {
	const groups: Message[][] = [];
	for (const message of messages) {
		if (groups.length === 0 || message.role !== "toolResult") groups.push([message]);
		else groups[groups.length - 1]!.push(message);
	}
	return groups;
}

function truncationMarker(): Message {
	return { role: "user", content: [{ type: "text", text: SUMMARY_TRUNCATION_MARKER }], timestamp: Date.now() };
}

/**
 * Shrink a replayed summary request that the provider rejected as too long: drop the oldest turns (a
 * fifth of them, never all of them) and keep the opening user turn. Claude Code's `cOl` lets that
 * turn drop because it trims to a token budget parsed out of the error, which usually costs one
 * message; a fixed fifth would delete the task statement, or the previous summary, on the first
 * retry. Returns undefined when nothing can be dropped.
 */
function truncateReplayForRetry(messages: Message[]): Message[] | undefined {
	const stripped = messages.filter((message) => !isTruncationMarker(message));
	const groups = groupMessagesByTurn(stripped);
	const pinned = groups.length > 1 && groups[0]![0]!.role === "user" ? 1 : 0;
	const trimmable = groups.length - pinned;
	if (trimmable < 2) return undefined;
	const drop = Math.min(Math.max(1, Math.floor(trimmable * 0.2)), trimmable - 1);
	const kept = [...groups.slice(0, pinned), ...groups.slice(pinned + drop)].flat();
	// The survivor names the gap: either it opens with the pinned turn and the turns after it are
	// missing, or it opens mid-turn and needs a leading user message for the wire format.
	if (pinned > 0) return [kept[0]!, truncationMarker(), ...kept.slice(1)];
	if (kept[0]?.role === "user") return kept;
	return [truncationMarker(), ...kept];
}

/**
 * Summarize by replaying the conversation being summarized with the instruction appended, so the
 * provider reads the prefix from its prompt cache. Output truncation runs the same `thinking-off`
 * then `tight-target` degradation ladder as the cold path. Returns undefined when the summary has
 * to fall back to the serialized history: a replay the provider rejects as too long after every
 * retry, a reply that calls a tool, or one with no text. Real failures (and exhausted truncation
 * ladders) throw, so nothing is billed twice.
 */
async function summarizeWarmPrefix(
	warm: WarmSummaryRequest,
	budget: SummaryLengthBudget,
	customInstructions: string | undefined,
	model: Model<any>,
	options: SimpleStreamOptions,
	streamFn: StreamFn | undefined,
	retry: RetryPolicy | undefined,
	callbacks: RetryCallbacks | undefined,
): Promise<{ text: string; usage: Usage; diagnostics?: SummaryRequestDiagnostics } | undefined> {
	let basePrompt = buildWarmSummarizationPrompt(budget);
	if (customInstructions) basePrompt = `${basePrompt}\n\nAdditional focus: ${customInstructions}`;
	const tightPromptSuffix = buildTightTargetSuffix(budget);
	let tightTargetApplied = false;
	const renderInstruction = (): Context["messages"][number] => ({
		role: "user",
		content: [{ type: "text", text: tightTargetApplied ? basePrompt + tightPromptSuffix : basePrompt }],
		timestamp: Date.now(),
	});

	const requestOptions: SimpleStreamOptions = { ...options };
	// Claude Code replays `[...forkContextMessages, ...promptMessages]`: the conversation plus one
	// instruction. A request that no longer fits is trimmed turn by turn and retried, not abandoned —
	// abandoning it would send the whole span through the serialized form with no cache at all.
	let messages = warm.messages;
	let overflowTrimAttempts = 0;
	let attempts = 0;
	let usage: Usage | undefined;
	const appliedDegradations: string[] = [];
	const attemptDetails: SummaryAttemptDiagnostics[] = [];
	let pendingDegradation: string | undefined;
	const startedAt = Date.now();

	const enrichDiagnostics = (
		source: AssistantMessage,
		target: AssistantMessage,
	): SummaryRequestDiagnostics | undefined => {
		const diagnostics = getSummaryDiagnostics(source);
		if (!diagnostics) return undefined;
		const enriched: SummaryRequestDiagnostics = {
			...diagnostics,
			stage: "Summarization",
			attempts,
			degradations: appliedDegradations,
			attemptDetails,
			durationMs: Date.now() - startedAt,
		};
		saveSummaryDiagnostics(target, enriched);
		return enriched;
	};

	for (;;) {
		if (requestOptions.signal?.aborted) {
			throw new DOMException("Summarization aborted", "AbortError");
		}
		const attemptDegradation = pendingDegradation;
		pendingDegradation = undefined;
		const context: Context = {
			systemPrompt: warm.systemPrompt,
			tools: warm.tools,
			messages: [...messages, renderInstruction()],
		};
		let response: AssistantMessage;
		try {
			response = await completeSummarization(model, context, requestOptions, streamFn, retry, callbacks);
		} catch (error) {
			if (error instanceof SummaryFailure) {
				const failedAttempt: SummaryAttemptDiagnostics = {
					attempt: attempts + 1,
					reasoning: error.diagnostics.reasoning,
					...(attemptDegradation ? { degradation: attemptDegradation } : {}),
					inputTokensEstimated: error.diagnostics.inputTokensEstimated,
					...(error.diagnostics.observedMaxTokens !== undefined
						? { observedMaxTokens: error.diagnostics.observedMaxTokens }
						: {}),
					...(error.diagnostics.stopReason ? { stopReason: error.diagnostics.stopReason } : {}),
					...(error.diagnostics.errorKind ? { errorKind: error.diagnostics.errorKind } : {}),
					...(error.diagnostics.rawStopReason ? { rawStopReason: error.diagnostics.rawStopReason } : {}),
					durationMs: error.diagnostics.durationMs,
					...(error.diagnostics.usage ? { usage: error.diagnostics.usage } : {}),
				};
				error.diagnostics.stage = "Summarization";
				error.diagnostics.attempts += attempts;
				error.diagnostics.degradations = appliedDegradations;
				error.diagnostics.attemptDetails = [...attemptDetails, failedAttempt];
				error.diagnostics.durationMs = Date.now() - startedAt;
			}
			throw error;
		}
		const diagnostics = getSummaryDiagnostics(response);
		attempts++;
		usage = usage ? combineUsage(usage, response.usage) : response.usage;
		attemptDetails.push({
			attempt: attempts,
			reasoning: diagnostics?.reasoning ?? requestOptions.reasoning ?? "off",
			...(attemptDegradation ? { degradation: attemptDegradation } : {}),
			inputTokensEstimated: diagnostics?.inputTokensEstimated ?? estimateTextTokens(JSON.stringify(context)),
			...(diagnostics?.observedMaxTokens !== undefined ? { observedMaxTokens: diagnostics.observedMaxTokens } : {}),
			stopReason: response.stopReason,
			...(response.errorKind ? { errorKind: response.errorKind } : {}),
			...(response.rawStopReason ? { rawStopReason: response.rawStopReason } : {}),
			durationMs: diagnostics?.durationMs ?? 0,
			usage: response.usage,
		});
		if (response.stopReason === "aborted") {
			throw new DOMException(response.errorMessage || "Summarization aborted", "AbortError");
		}
		if (response.stopReason === "length") {
			if (requestOptions.reasoning !== undefined && !appliedDegradations.includes("thinking-off")) {
				appliedDegradations.push("thinking-off");
				pendingDegradation = "thinking-off";
				// Delete rather than assign undefined: a present key with an undefined
				// value still reaches the provider as an explicit reasoning setting.
				delete requestOptions.reasoning;
				delete requestOptions.thinkingBudgets;
				continue;
			}
			if (!tightTargetApplied) {
				appliedDegradations.push("tight-target");
				pendingDegradation = "tight-target";
				tightTargetApplied = true;
				continue;
			}
			const result = { ...response, usage };
			const enriched = enrichDiagnostics(response, result);
			const failure = getSummarizationFailure(result, "Summarization", enriched?.observedMaxTokens);
			throw summaryFailure(failure ?? "Summarization failed: generation hit the token cap", result);
		}
		if (response.stopReason === "error") {
			const overflow =
				isContextOverflow(response, model.contextWindow) ||
				isUnnamedOverflowRejection(response, model.contextWindow, () => ({
					inputTokens: estimateTextTokens(JSON.stringify(context)),
					maxTokens: requestOptions.maxTokens ?? model.maxTokens ?? 0,
				}));
			// The serialized form below can still shrink and succeed when nothing is left to drop.
			if (!overflow) {
				const result = { ...response, usage };
				enrichDiagnostics(response, result);
				throw summaryFailure(`Summarization failed: ${response.errorMessage || "Unknown error"}`, result);
			}
			const truncated =
				overflowTrimAttempts < SUMMARY_TRUNCATION_ATTEMPTS ? truncateReplayForRetry(messages) : undefined;
			if (!truncated) return undefined;
			overflowTrimAttempts++;
			pendingDegradation = `warm-replay-trim-${overflowTrimAttempts}`;
			messages = truncated;
			continue;
		}
		const result = { ...response, usage };
		const enriched = enrichDiagnostics(response, result);
		const failure = getSummarizationFailure(result, "Summarization", enriched?.observedMaxTokens);
		if (failure) throw summaryFailure(failure, result);
		if (response.content.some((block) => block.type === "toolCall")) return undefined;
		const text = contentText(response.content);
		if (text.trim().length === 0) return undefined;
		return { text, usage, ...(enriched ? { diagnostics: enriched } : {}) };
	}
}

// ============================================================================
// Compaction Preparation (for extensions)
// ============================================================================

export interface CompactionPreparation {
	/**
	 * UUID of the first entry to keep after the summary. Absent when nothing is kept:
	 * the rebuilt context is the summary followed by whatever is appended afterwards.
	 */
	firstKeptEntryId?: string;
	/** Messages that will be summarized and discarded */
	messagesToSummarize: AgentMessage[];
	tokensBefore: number;
	/** Summary from previous compaction, for iterative update */
	previousSummary?: string;
	/** File operations extracted from messagesToSummarize */
	fileOps: FileOperations;
	/** Loaded instructions that must survive model-generated summaries. */
	activeSkills?: SkillInstruction[];
	/** Compaction settings from settings.jsonl. */
	settings: CompactionSettings;
}

/**
 * Collect the messages a compaction will summarize: everything after the previous
 * checkpoint on this branch, with nothing retained. Claude Code's full compaction has the
 * same shape — the summary plus regenerated material is the whole context afterwards — so
 * there is no cut point to choose and no segment to keep verbatim.
 */
export function prepareCompaction(
	pathEntries: SessionEntry[],
	settings: CompactionSettings,
	skillContext?: SkillInstructionContext,
): CompactionPreparation | undefined {
	if (pathEntries.length > 0 && pathEntries[pathEntries.length - 1].type === "compaction") {
		return undefined;
	}

	let prevCompactionIndex = -1;
	for (let i = pathEntries.length - 1; i >= 0; i--) {
		if (pathEntries[i].type === "compaction") {
			prevCompactionIndex = i;
			break;
		}
	}

	let previousSummary: string | undefined;
	let previousSkills: SkillInstruction[] = [];
	let boundaryStart = 0;
	if (prevCompactionIndex >= 0) {
		const prevCompaction = pathEntries[prevCompactionIndex] as CompactionEntry;
		previousSkills = prevCompaction.fromHook ? [] : readSavedSkillInstructions(prevCompaction.details);
		previousSummary = stripSkillInstructions(prevCompaction.summary, previousSkills);
		// A checkpoint written before this change records the entry it kept, and those
		// messages are still in context, so they have to be summarized again. A checkpoint
		// without one kept nothing, and only what follows it is left.
		const firstKeptEntryIndex = prevCompaction.firstKeptEntryId
			? pathEntries.findIndex((entry) => entry.id === prevCompaction.firstKeptEntryId)
			: -1;
		boundaryStart = firstKeptEntryIndex >= 0 ? firstKeptEntryIndex : prevCompactionIndex + 1;
	}

	// Messages to summarize (will be discarded after summary)
	const messagesToSummarize: AgentMessage[] = [];
	for (let i = boundaryStart; i < pathEntries.length; i++) {
		const msg = getMessageFromEntryForCompaction(pathEntries[i]);
		if (msg) messagesToSummarize.push(msg);
	}

	if (messagesToSummarize.length === 0) {
		return undefined;
	}

	const tokensBefore = estimateContextTokens(buildSessionContext(pathEntries).messages).tokens;

	// Extract file operations from messages and previous compaction
	const fileOps = extractFileOperations(messagesToSummarize, pathEntries, prevCompactionIndex);

	const activeSkills = collectSkillInstructions(convertToLlm(messagesToSummarize), previousSkills, skillContext);

	return {
		messagesToSummarize,
		tokensBefore,
		previousSummary,
		fileOps,
		...(activeSkills.length > 0 ? { activeSkills } : {}),
		settings,
	};
}

// ============================================================================
// Main compaction function
// ============================================================================

/**
 * Generate summaries for compaction using prepared data.
 * Returns CompactionResult - SessionManager adds uuid/parentUuid when saving.
 *
 * @param preparation - Pre-calculated preparation from prepareCompaction()
 * @param customInstructions - Optional custom focus for the summary
 * @param sessionId - Optional routing session ID forwarded without enabling prompt caching
 */
export async function compact(
	preparation: CompactionPreparation,
	model: Model<any>,
	apiKey: string | undefined,
	headers?: Record<string, string>,
	customInstructions?: string,
	signal?: AbortSignal,
	thinkingLevel?: ThinkingLevel,
	streamFn?: StreamFn,
	env?: Record<string, string>,
	retry?: RetryPolicy,
	callbacks?: RetryCallbacks,
	sessionId?: string,
	warm?: WarmSummaryRequest,
): Promise<CompactionResult> {
	const { messagesToSummarize, tokensBefore, previousSummary, fileOps, activeSkills = [], settings } = preparation;
	const summaryTargetTokens = settings.summaryTargetTokens;
	const budget = resolveSummaryLengthBudget(model, summaryTargetTokens);

	const result = await generateSummaryWithUsage(
		messagesToSummarize,
		model,
		undefined,
		apiKey,
		headers,
		signal,
		customInstructions,
		previousSummary,
		thinkingLevel,
		streamFn,
		env,
		retry,
		callbacks,
		sessionId,
		summaryTargetTokens,
		warm,
	);

	const stageUsage: CompactionStageUsage = { history: result.usage };
	const stageDegradations: CompactionStageDegradations = {};
	if (result.diagnostics?.degradations?.length) {
		stageDegradations.history = [...result.diagnostics.degradations];
	}

	// Compute file lists; keep both in details, and only append modified files to summary text.
	// Section 3 already covers relevant read files, so listing every read path bloats the summary.
	let summary = result.text;
	const { readFiles, modifiedFiles } = computeFileLists(fileOps);
	summary += formatFileOperations([], modifiedFiles);
	// Measure the persisted checkpoint body before deterministic skill appendices so
	// successive compactions compare apples-to-apples against `previousSummary`.
	const summaryTokens = estimateTextTokens(summary);
	const previousSummaryTokens = previousSummary !== undefined ? estimateTextTokens(previousSummary) : undefined;
	const summaryOverBudget = summaryTokens > budget.promptCeilingTokens;
	const hasDegradations = Boolean(stageDegradations.history?.length);
	summary += formatSkillInstructions(activeSkills);

	return {
		summary,
		tokensBefore,
		usage: result.usage,
		details: {
			readFiles,
			modifiedFiles,
			...(activeSkills.length > 0 ? { activeSkills } : {}),
			summaryTokens,
			...(previousSummaryTokens !== undefined ? { previousSummaryTokens } : {}),
			summaryTargetTokens: budget.targetTokens,
			summaryPromptCeilingTokens: budget.promptCeilingTokens,
			summaryRequestMaxTokens: budget.requestMaxTokens,
			...(budget.modelOutputCapTokens !== undefined ? { modelOutputCapTokens: budget.modelOutputCapTokens } : {}),
			...(summaryOverBudget ? { summaryOverBudget: true } : {}),
			stageUsage,
			...(hasDegradations ? { degradations: stageDegradations } : {}),
		} as CompactionDetails,
	};
}
