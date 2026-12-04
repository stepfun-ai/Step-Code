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
import type { AssistantMessage, Context, Model, SimpleStreamOptions, Usage } from "@step-harness/providers/compat";
import { completeSimple } from "@step-harness/providers/compat";
import { convertToLlm } from "../messages.ts";
import {
	buildSessionContext,
	type CompactionEntry,
	type SessionEntry,
	sessionEntryToContextMessages,
} from "../session-manager.ts";
import {
	collectRetainedUserMessages,
	type ExecutedCommandRecord,
	extractExecutedCommands,
	formatExecutedCommands,
	formatRetainedUserMessages,
	readSavedExecutedCommands,
	readSavedRetainedUserMessages,
	stripExecutedCommands,
} from "./retained-evidence.ts";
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
	computeReadFileRanges,
	createFileOps,
	extractFileOpsFromMessage,
	type FileOperations,
	formatFileOperations,
	readSavedReadFileRanges,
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
	/** Provider usage from the split-turn prefix summarization stage, when it ran. */
	turnPrefix?: Usage;
}

/** Output-truncation recovery steps recorded per compaction stage, when any ran. */
export interface CompactionStageDegradations {
	history?: string[];
	turnPrefix?: string[];
}

/** Details stored in CompactionEntry.details for file tracking, retained evidence, and summary-size telemetry. */
export interface CompactionDetails {
	readFiles: string[];
	modifiedFiles: string[];
	/** Partial read line ranges for read-only files (omitted when read in full). */
	readFileRanges?: Record<string, string[]>;
	/** Deterministic ledger of shell commands executed across compacted turns. */
	executedCommands?: ExecutedCommandRecord[];
	/** Verbatim recent user messages preserved from compacted history, oldest to newest. */
	retainedUserMessages?: string[];
	/** Loaded skill instructions carried across successive compactions. */
	activeSkills?: SkillInstruction[];
	/** Estimated token length of the accepted summary text (excluding injected skills and command ledger). */
	summaryTokens?: number;
	/** Estimated token length of the previous summary folded into this compaction, if any. */
	previousSummaryTokens?: number;
	/** Resolved prompt target for this compaction (not an HTTP max_tokens cap). */
	summaryTargetTokens?: number;
	/** Resolved prompt ceiling guideline for this compaction (not an HTTP max_tokens cap). */
	summaryPromptCeilingTokens?: number;
	/** Model output token cap shared between reasoning and summary body, if finite. */
	modelOutputCapTokens?: number;
	/** True when the accepted summary exceeded `summaryPromptCeilingTokens`. */
	summaryOverBudget?: boolean;
	/** Per-stage provider usage (distinguishes history and turn-prefix calls). */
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
			const savedRanges = readSavedReadFileRanges(details);
			if (Array.isArray(details.readFiles)) {
				for (const f of details.readFiles) {
					fileOps.read.add(f);
					const ranges = savedRanges[f];
					fileOps.readRanges?.set(f, new Set(ranges && ranges.length > 0 ? ranges : ["full"]));
				}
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
	firstKeptEntryId: string;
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
	keepRecentTokens: number;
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
	// Summary output is sized separately by the provider.
	reserveTokens: 24576,
	keepRecentTokens: 20000,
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
		case "branchSummary": {
			return estimateTextTokens(message.summary);
		}
		case "compactionSummary": {
			return (
				estimateTextTokens(message.summary) +
				estimateTextTokens(formatRetainedUserMessages(message.retainedUserMessages))
			);
		}
	}

	return 0;
}

function isCutPointMessage(message: AgentMessage): boolean {
	switch (message.role) {
		case "user":
		case "assistant":
		case "bashExecution":
		case "custom":
		case "branchSummary":
		case "compactionSummary":
			return true;
		case "toolResult":
			return false;
	}
	return false;
}

function isTurnStartMessage(message: AgentMessage): boolean {
	switch (message.role) {
		case "user":
		case "bashExecution":
		case "custom":
		case "branchSummary":
		case "compactionSummary":
			return true;
		case "assistant":
		case "toolResult":
			return false;
	}
	return false;
}

function isTurnStartEntry(entry: SessionEntry): boolean {
	if (entry.type === "compaction") {
		return false;
	}
	return sessionEntryToContextMessages(entry).some(isTurnStartMessage);
}

/**
 * Find valid cut points: indices of context-visible user-like or assistant messages.
 * Never cut at tool results (they must follow their tool call).
 * When we cut at an assistant message with tool calls, its tool results follow it
 * and will be kept.
 */
function findValidCutPoints(entries: SessionEntry[], startIndex: number, endIndex: number): number[] {
	const cutPoints: number[] = [];
	for (let i = startIndex; i < endIndex; i++) {
		const entry = entries[i];
		if (entry.type === "compaction") {
			continue;
		}
		if (sessionEntryToContextMessages(entry).some(isCutPointMessage)) {
			cutPoints.push(i);
		}
	}
	return cutPoints;
}

/**
 * Find the context-visible user-role message that starts the turn containing the given entry index.
 * Returns -1 if no turn start found before the index.
 */
export function findTurnStartIndex(entries: SessionEntry[], entryIndex: number, startIndex: number): number {
	for (let i = entryIndex; i >= startIndex; i--) {
		if (isTurnStartEntry(entries[i])) {
			return i;
		}
	}
	return -1;
}

export interface CutPointResult {
	/** Index of first entry to keep */
	firstKeptEntryIndex: number;
	/** Index of user message that starts the turn being split, or -1 if not splitting */
	turnStartIndex: number;
	/** Whether this cut splits a turn (cut point is not a user message) */
	isSplitTurn: boolean;
}

/**
 * Find the cut point in session entries that keeps approximately `keepRecentTokens`.
 *
 * Algorithm: Walk backwards from newest, accumulating estimated message sizes.
 * Stop when we've accumulated >= keepRecentTokens. Cut at that point.
 *
 * Can cut at user OR assistant messages (never tool results). When cutting at an
 * assistant message with tool calls, its tool results come after and will be kept.
 *
 * Returns CutPointResult with:
 * - firstKeptEntryIndex: the entry index to start keeping from
 * - turnStartIndex: if cutting mid-turn, the user message that started that turn
 * - isSplitTurn: whether we're cutting in the middle of a turn
 *
 * Only considers entries between `startIndex` and `endIndex` (exclusive).
 */
export function findCutPoint(
	entries: SessionEntry[],
	startIndex: number,
	endIndex: number,
	keepRecentTokens: number,
): CutPointResult {
	const cutPoints = findValidCutPoints(entries, startIndex, endIndex);

	if (cutPoints.length === 0) {
		return { firstKeptEntryIndex: startIndex, turnStartIndex: -1, isSplitTurn: false };
	}

	// Walk backwards from newest, accumulating estimated message sizes
	let accumulatedTokens = 0;
	let cutIndex = cutPoints[0]; // Default: keep from first message (not header)

	for (let i = endIndex - 1; i >= startIndex; i--) {
		const entry = entries[i];
		const messageTokens = sessionEntryToContextMessages(entry).reduce(
			(sum, message) => sum + estimateTokens(message),
			0,
		);
		if (messageTokens === 0) continue;
		accumulatedTokens += messageTokens;

		// Check if we've exceeded the budget
		if (accumulatedTokens >= keepRecentTokens) {
			// Closest valid cut point at or after this entry. When the newest message alone exceeds
			// the budget and is a tool result (never a cut point), nothing qualifies; keep from the
			// newest cut point instead of keeping everything, which left nothing to summarize.
			cutIndex = cutPoints.find((candidate) => candidate >= i) ?? cutPoints[cutPoints.length - 1];
			break;
		}
	}

	// Scan backwards from cutIndex to include adjacent metadata entries that do not affect context.
	while (cutIndex > startIndex) {
		const prevEntry = entries[cutIndex - 1];
		// Stop at compaction boundaries or context-visible entries.
		if (prevEntry.type === "compaction" || sessionEntryToContextMessages(prevEntry).length > 0) {
			break;
		}
		cutIndex--;
	}

	// Determine if this is a split turn. The metadata entries pulled in above
	// (trace records such as `step.turn` or `step.usage_provenance` written after a
	// reply) carry no message, so whether the cut starts a turn is decided by the
	// first kept entry that the model actually sees.
	let visibleIndex = cutIndex;
	while (visibleIndex < endIndex - 1 && sessionEntryToContextMessages(entries[visibleIndex]).length === 0) {
		visibleIndex++;
	}
	const cutEntry = entries[visibleIndex];
	const startsTurn = isTurnStartEntry(cutEntry);
	const turnStartIndex = startsTurn ? -1 : findTurnStartIndex(entries, cutIndex, startIndex);

	return {
		firstKeptEntryIndex: cutIndex,
		turnStartIndex,
		isSplitTurn: !startsTurn && turnStartIndex !== -1,
	};
}

// ============================================================================
// Summarization
// ============================================================================

/** Shared 8-section handoff format used by every compaction summary prompt. */
const SUMMARY_FORMAT = `## User Goal
[The user's active objective(s) and acceptance criteria, preserving the user's own wording where it matters. List multiple goals as separate items. Do not present completed or abandoned goals as active.]

## Current State
### Done
- [Completed item — with its concrete result: what changed, where, and the evidence]

### In Progress
- [Started but unfinished item — with exactly where it stands and what remains]

### Blocked
- [Blocked item — with the precise blocker; or "(none)"]

## Files & Artifacts
- [\`path/to/file\` — read (with key findings/line ranges) or created/modified/deleted/reverted; key functions/classes touched and why this file matters to the goal]

## Verification
- [Command or test that was run → PASS/FAIL/BLOCKED, exit code, and the most diagnostic output or error lines verbatim (plus whether code changed after the run); or "(none run)"]

## Decisions & Constraints
- [User preference / technical decision / environment constraint — with brief rationale. Mark user-stated requirements vs your own inference (e.g. "(inferred)").]

## Failed Approaches
- [Approach that failed or was ruled out → why it failed (with the exact error where available) and what would have to change before retrying; or "(none)"]

## Next Actions
1. [Concrete next step: the action, the target file/command, and how to tell it is done]

## References
- [Issue/PR links, log or artifact paths, or other pointers that help resume the work; or "(none)"]`;

/** Fidelity rules appended to every compaction summary prompt. */
const SUMMARY_DETAIL_RULES = `Detail requirements:
1. Preserve high-value strings EXACTLY: file paths, function/class names, commands, flags, exit codes, and error message lines must appear verbatim, never paraphrased.
2. Prefer results over process: record outcomes and current state ("test X fails with Y"), not a play-by-play of the steps taken.
3. Keep negative information: failures, dead ends, and disproven hypotheses are as important as successes — they stop the next model from repeating them.
4. Separate facts from inference: if something was not directly observed in the conversation, label it as inferred or unverified.
5. No empty statements: "fixed the bug" or "made progress" is useless — every item must say what changed, where, and what evidence supports it.
6. If you must shorten, first cut repetition, rhetoric, and background that is closed or superseded; cut the active User Goal, Verification results, and Next Actions last.
7. State completed reads and command runs as concrete, verifiable evidence (file path + key findings/lines read, exact command + exit code + diagnostic output). Avoid bare negative warnings such as "Do not rerun ..." or "Do not re-read ..."; instead record the observed state so the next model has what it needs without guessing.`;

const SUMMARIZATION_PROMPT_HEAD = `The messages above are a conversation to summarize. Produce a structured handoff summary that the next model instance will use to continue the work. The summarized messages will be discarded: your summary replaces them entirely.

Use this EXACT format:`;

const UPDATE_SUMMARIZATION_PROMPT_HEAD = `The messages above are NEW conversation messages to incorporate into the existing handoff summary provided in <previous-summary> tags.

Update the summary so it remains a complete handoff for the next model instance. RULES:
- PRESERVE the User Goal, Verification results and Next Actions that are still active.
- Move items from "In Progress" to "Done" ONLY when the new messages provide concrete evidence of completion; otherwise update where they stand.
- CONSOLIDATE the previous summary instead of copying it forward: a Done item whose result is no longer referenced by any active goal or Next Action collapses to one line (path or identifier plus outcome), duplicates merge, and still-active file findings and verification outcomes stay intact.
- Drop facts, references and failed approaches that newer messages have superseded.
- Do NOT repeat or re-expand Failed Approaches already recorded; keep each recorded once and add newly failed approaches.
- ADD new files, verification results, decisions, and constraints from the new messages.
- PRESERVE exact file paths, function names, commands, exit codes, and error lines.

Use this EXACT format:`;

const TURN_PREFIX_SUMMARIZATION_PROMPT_HEAD = `The messages above are the PREFIX of a single turn that was too large to keep in context. The most recent part of the turn (the suffix) is retained verbatim; your summary replaces only this prefix and is read together with the retained suffix.

Produce a structured handoff summary of the prefix so the next model instance can understand the retained suffix and finish the turn. Scope every section to this turn's prefix; use "(none)" where the prefix has nothing to report.

Use this EXACT format:`;

/** Prompt-level length budget rule appended to {@link SUMMARY_DETAIL_RULES}. */
const summaryLengthRule = (targetTokens: number, promptCeilingTokens: number): string =>
	[
		`Length budget: aim for at most ${targetTokens} tokens and do not exceed ${promptCeilingTokens} tokens.`,
		` Keep the summary within this budget: the model's output cap is shared with reasoning, and a response that hits the output cap is truncated and discarded, forcing a retry.`,
		` When you are over budget, cut in the order of rule 6. Every line must carry information the next model can act on.`,
	].join("");
/**
 * Build the prompt for a first-time summary.
 *
 * @param budget - prompt-level length budget resolved from the model's output cap
 */
function buildSummarizationPrompt(budget: SummaryLengthBudget): string {
	return `${SUMMARIZATION_PROMPT_HEAD}

${SUMMARY_FORMAT}

${SUMMARY_DETAIL_RULES}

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

${SUMMARY_DETAIL_RULES}

${summaryLengthRule(budget.targetTokens, budget.promptCeilingTokens)}`;
}

/**
 * Build the prompt for the prefix of a split turn.
 *
 * @param budget - prompt-level length budget resolved from the model's output cap
 */
function buildTurnPrefixPrompt(budget: SummaryLengthBudget): string {
	return `${TURN_PREFIX_SUMMARIZATION_PROMPT_HEAD}

${SUMMARY_FORMAT}

${SUMMARY_DETAIL_RULES}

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
): SimpleStreamOptions {
	const options: SimpleStreamOptions = { signal, apiKey, headers, env, sessionId };
	if (model.reasoning && thinkingLevel && thinkingLevel !== "off") {
		options.reasoning = thinkingLevel;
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
	const diagnostics = createSummaryDiagnostics(model, context, options);
	const startedAt = Date.now();
	const requestOptions: SimpleStreamOptions = {
		...options,
		cacheRetention: "none",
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
): Promise<{ text: string; usage: Usage; diagnostics?: SummaryRequestDiagnostics }> {
	const budget = resolveSummaryLengthBudget(model, summaryTargetTokens);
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

	const completionOptions = createSummarizationOptions(model, apiKey, headers, env, signal, thinkingLevel, sessionId);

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
	// Validate model text before split-turn scaffolding or file metadata can make it look nonempty.
	if (textContent.trim().length === 0) {
		throw summaryFailure("Summarization failed: empty summary (response contained no summary text)", response);
	}

	const diagnostics = getSummaryDiagnostics(response);
	return { text: textContent, usage: response.usage, ...(diagnostics ? { diagnostics } : {}) };
}

// ============================================================================
// Compaction Preparation (for extensions)
// ============================================================================

export interface CompactionPreparation {
	/** UUID of first entry to keep */
	firstKeptEntryId: string;
	/** Messages that will be summarized and discarded */
	messagesToSummarize: AgentMessage[];
	/** Messages that will be turned into turn prefix summary (if splitting) */
	turnPrefixMessages: AgentMessage[];
	/** Whether this is a split turn (cut point in middle of turn) */
	isSplitTurn: boolean;
	tokensBefore: number;
	/** Summary from previous compaction, for iterative update */
	previousSummary?: string;
	/** File operations extracted from messagesToSummarize */
	fileOps: FileOperations;
	/** Deterministic ledger of shell commands executed across compacted turns. */
	executedCommands?: ExecutedCommandRecord[];
	/** Verbatim recent user messages preserved from compacted history, oldest to newest. */
	retainedUserMessages?: string[];
	/** Loaded instructions that must survive model-generated summaries. */
	activeSkills?: SkillInstruction[];
	/** Compaction settings from settings.jsonl. */
	settings: CompactionSettings;
}

/** Optional runtime sizing context passed to {@link prepareCompaction}. */
export interface PrepareCompactionOptions {
	/** Active model context window used to budget verbatim user-message retention. */
	contextWindow?: number;
}

export function prepareCompaction(
	pathEntries: SessionEntry[],
	settings: CompactionSettings,
	skillContext?: SkillInstructionContext,
	options?: PrepareCompactionOptions,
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
	let previousCommands: ExecutedCommandRecord[] = [];
	let previousRetainedUserMessages: string[] = [];
	let boundaryStart = 0;
	if (prevCompactionIndex >= 0) {
		const prevCompaction = pathEntries[prevCompactionIndex] as CompactionEntry;
		previousSkills = prevCompaction.fromHook ? [] : readSavedSkillInstructions(prevCompaction.details);
		previousCommands = prevCompaction.fromHook ? [] : readSavedExecutedCommands(prevCompaction.details);
		previousRetainedUserMessages = prevCompaction.fromHook
			? []
			: readSavedRetainedUserMessages(prevCompaction.details);
		previousSummary = stripExecutedCommands(
			stripSkillInstructions(prevCompaction.summary, previousSkills),
			previousCommands,
		);
		const firstKeptEntryIndex = pathEntries.findIndex((entry) => entry.id === prevCompaction.firstKeptEntryId);
		boundaryStart = firstKeptEntryIndex >= 0 ? firstKeptEntryIndex : prevCompactionIndex + 1;
	}
	const boundaryEnd = pathEntries.length;

	const tokensBefore = estimateContextTokens(buildSessionContext(pathEntries).messages).tokens;

	const cutPoint = findCutPoint(pathEntries, boundaryStart, boundaryEnd, settings.keepRecentTokens);

	// Get UUID of first kept entry
	const firstKeptEntry = pathEntries[cutPoint.firstKeptEntryIndex];
	if (!firstKeptEntry?.id) {
		return undefined; // Session needs migration
	}
	const firstKeptEntryId = firstKeptEntry.id;

	const historyEnd = cutPoint.isSplitTurn ? cutPoint.turnStartIndex : cutPoint.firstKeptEntryIndex;

	// Messages to summarize (will be discarded after summary)
	const messagesToSummarize: AgentMessage[] = [];
	for (let i = boundaryStart; i < historyEnd; i++) {
		const msg = getMessageFromEntryForCompaction(pathEntries[i]);
		if (msg) messagesToSummarize.push(msg);
	}

	// Messages for turn prefix summary (if splitting a turn)
	const turnPrefixMessages: AgentMessage[] = [];
	if (cutPoint.isSplitTurn) {
		for (let i = cutPoint.turnStartIndex; i < cutPoint.firstKeptEntryIndex; i++) {
			const msg = getMessageFromEntryForCompaction(pathEntries[i]);
			if (msg) turnPrefixMessages.push(msg);
		}
	}

	if (messagesToSummarize.length === 0 && turnPrefixMessages.length === 0) {
		return undefined;
	}

	// Extract file operations from messages and previous compaction
	const fileOps = extractFileOperations(messagesToSummarize, pathEntries, prevCompactionIndex);

	// Also extract file ops from turn prefix if splitting
	if (cutPoint.isSplitTurn) {
		for (const msg of turnPrefixMessages) {
			extractFileOpsFromMessage(msg, fileOps);
		}
	}

	const compactedMessages = [...messagesToSummarize, ...turnPrefixMessages];
	const executedCommands = extractExecutedCommands(compactedMessages, previousCommands);
	const retainedUserMessages = collectRetainedUserMessages(
		compactedMessages,
		previousRetainedUserMessages,
		options?.contextWindow,
	);
	const activeSkills = collectSkillInstructions(convertToLlm(compactedMessages), previousSkills, skillContext);

	return {
		firstKeptEntryId,
		messagesToSummarize,
		turnPrefixMessages,
		isSplitTurn: cutPoint.isSplitTurn,
		tokensBefore,
		previousSummary,
		fileOps,
		...(executedCommands.length > 0 ? { executedCommands } : {}),
		...(retainedUserMessages.length > 0 ? { retainedUserMessages } : {}),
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
): Promise<CompactionResult> {
	const {
		firstKeptEntryId,
		messagesToSummarize,
		turnPrefixMessages,
		isSplitTurn,
		tokensBefore,
		previousSummary,
		fileOps,
		executedCommands = [],
		retainedUserMessages = [],
		activeSkills = [],
		settings,
	} = preparation;
	const summaryTargetTokens = settings.summaryTargetTokens;
	const budget = resolveSummaryLengthBudget(model, summaryTargetTokens);

	// Generate summaries and merge into one
	let summary: string;
	let summaryUsage: Usage;
	const stageUsage: CompactionStageUsage = {};
	const stageDegradations: CompactionStageDegradations = {};

	if (isSplitTurn && turnPrefixMessages.length > 0) {
		// With no new history to summarize, the previous checkpoint still carries the earlier context.
		let historyText = previousSummary ?? "No prior history.";
		let historyUsage: Usage | undefined;
		if (messagesToSummarize.length > 0) {
			const historyResult = await generateSummaryWithUsage(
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
			);
			historyText = historyResult.text;
			historyUsage = historyResult.usage;
			stageUsage.history = historyResult.usage;
			if (historyResult.diagnostics?.degradations?.length) {
				stageDegradations.history = [...historyResult.diagnostics.degradations];
			}
		}
		const turnPrefixResult = await generateTurnPrefixSummary(
			turnPrefixMessages,
			model,
			apiKey,
			headers,
			env,
			signal,
			thinkingLevel,
			streamFn,
			retry,
			callbacks,
			sessionId,
			summaryTargetTokens,
		);
		stageUsage.turnPrefix = turnPrefixResult.usage;
		if (turnPrefixResult.diagnostics?.degradations?.length) {
			stageDegradations.turnPrefix = [...turnPrefixResult.diagnostics.degradations];
		}
		// Merge into single summary
		summary = `${historyText}\n\n---\n\n**Turn Context (split turn):**\n\n${turnPrefixResult.text}`;
		summaryUsage = historyUsage ? combineUsage(historyUsage, turnPrefixResult.usage) : turnPrefixResult.usage;
	} else {
		// Just generate history summary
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
		);
		summary = result.text;
		summaryUsage = result.usage;
		stageUsage.history = result.usage;
		if (result.diagnostics?.degradations?.length) {
			stageDegradations.history = [...result.diagnostics.degradations];
		}
	}

	// Compute file lists and append to summary
	const { readFiles, modifiedFiles } = computeFileLists(fileOps);
	const readFileRanges = computeReadFileRanges(fileOps, readFiles);
	const hasReadFileRanges = Object.keys(readFileRanges).length > 0;
	summary += formatFileOperations(readFiles, modifiedFiles, hasReadFileRanges ? readFileRanges : undefined);
	// Measure the persisted checkpoint body before deterministic command and skill
	// appendices so successive compactions compare apples-to-apples against `previousSummary`.
	const summaryTokens = estimateTextTokens(summary);
	const previousSummaryTokens = previousSummary !== undefined ? estimateTextTokens(previousSummary) : undefined;
	const summaryOverBudget = summaryTokens > budget.promptCeilingTokens;
	const hasDegradations = Boolean(stageDegradations.history?.length || stageDegradations.turnPrefix?.length);
	summary += formatExecutedCommands(executedCommands);
	summary += formatSkillInstructions(activeSkills);

	if (!firstKeptEntryId) {
		throw new Error("First kept entry has no UUID - session may need migration");
	}

	return {
		summary,
		firstKeptEntryId,
		tokensBefore,
		usage: summaryUsage,
		details: {
			readFiles,
			modifiedFiles,
			...(hasReadFileRanges ? { readFileRanges } : {}),
			...(executedCommands.length > 0 ? { executedCommands } : {}),
			...(retainedUserMessages.length > 0 ? { retainedUserMessages } : {}),
			...(activeSkills.length > 0 ? { activeSkills } : {}),
			summaryTokens,
			...(previousSummaryTokens !== undefined ? { previousSummaryTokens } : {}),
			summaryTargetTokens: budget.targetTokens,
			summaryPromptCeilingTokens: budget.promptCeilingTokens,
			...(budget.modelOutputCapTokens !== undefined ? { modelOutputCapTokens: budget.modelOutputCapTokens } : {}),
			...(summaryOverBudget ? { summaryOverBudget: true } : {}),
			stageUsage,
			...(hasDegradations ? { degradations: stageDegradations } : {}),
		} as CompactionDetails,
	};
}

/**
 * Generate a summary for a turn prefix (when splitting a turn).
 */
async function generateTurnPrefixSummary(
	messages: AgentMessage[],
	model: Model<any>,
	apiKey: string | undefined,
	headers?: Record<string, string>,
	env?: Record<string, string>,
	signal?: AbortSignal,
	thinkingLevel?: ThinkingLevel,
	streamFn?: StreamFn,
	retry?: RetryPolicy,
	callbacks?: RetryCallbacks,
	sessionId?: string,
	summaryTargetTokens?: number,
): Promise<{ text: string; usage: Usage; diagnostics?: SummaryRequestDiagnostics }> {
	const budget = resolveSummaryLengthBudget(model, summaryTargetTokens);
	// The suffix of the turn is retained verbatim, so the summary only needs
	// to describe the prefix.
	const response = await completeSummaryWithOverflowRecovery(
		messages,
		(conversation) => `<conversation>\n${conversation}\n</conversation>\n\n${buildTurnPrefixPrompt(budget)}`,
		model,
		createSummarizationOptions(model, apiKey, headers, env, signal, thinkingLevel, sessionId),
		"Turn prefix summarization",
		streamFn,
		retry,
		callbacks,
		buildTightTargetSuffix(budget),
	);

	if (response.stopReason === "aborted") {
		throw new DOMException(response.errorMessage || "Turn prefix summarization aborted", "AbortError");
	}
	const failure = getSummarizationFailure(
		response,
		"Turn prefix summarization",
		getSummaryDiagnostics(response)?.observedMaxTokens,
	);
	if (failure) {
		throw summaryFailure(failure, response);
	}
	if (response.content.some((block) => block.type === "toolCall")) {
		throw summaryFailure("Turn prefix summarization attempted to call a tool", response);
	}
	const textContent = contentText(response.content);
	// A valid history summary cannot substitute for a missing turn-prefix summary.
	if (textContent.trim().length === 0) {
		throw summaryFailure(
			"Turn prefix summarization failed: empty summary (response contained no summary text)",
			response,
		);
	}

	const diagnostics = getSummaryDiagnostics(response);
	return {
		text: textContent,
		usage: response.usage,
		...(diagnostics ? { diagnostics } : {}),
	};
}
