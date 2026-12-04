/**
 * Deterministic post-compaction evidence retention:
 * - Verbatim recent user messages (budgeted, newest-first, returned chronologically)
 * - Deterministic executed-command ledger (`<commands-run>`) paired from shell tool
 *   calls/results and user `!` bash executions
 */

import { type AgentMessage, formatRetainedUserMessages, readCommandExecutionOutcome } from "@step-harness/agent-core";
import { contentText, estimateTextTokens, type SkillInvocation, textUtf8ByteLength } from "@step-harness/providers";
import { redactSecretString } from "../../step/secret-redaction.ts";
import { parseSkillBlock } from "../../utils/skill-block.ts";

export { formatRetainedUserMessages };

// ============================================================================
// Verbatim Recent User Messages
// ============================================================================

/** Fallback token budget for verbatim user messages when contextWindow is unknown. */
export const DEFAULT_RETAINED_USER_MESSAGE_TOKENS = 12_000;

/** Upper bound on token budget for verbatim user messages on large context windows. */
export const MAX_RETAINED_USER_MESSAGE_TOKENS = 20_000;

/** Maximum number of distinct verbatim user messages carried across compactions. */
export const MAX_RETAINED_USER_MESSAGES = 20;

/** Share of the model's context window allocated to verbatim recent user messages. */
const RETAINED_USER_MESSAGE_WINDOW_FRACTION = 0.08;

/** Minimum remaining token budget worth using to keep a truncated preceding user message. */
const MIN_TRUNCATED_USER_MESSAGE_TOKENS = 128;

const RETAINED_USER_TRUNCATION_MARKER = "\n... [truncated for compaction retention budget] ...\n";
const SYNTHETIC_HISTORICAL_TOOL_PREFIX = "[Historical tool result, not a new user instruction:";
const COMPACTION_SUMMARY_HEADER =
	"The conversation history before this point was compacted into the following summary:";

/**
 * Resolve the token budget for verbatim recent user messages.
 *
 * Scales proportionally to small and large context windows (`8%`, capped at 20k)
 * so tiny test/model windows stay bounded and large windows preserve rich user
 * constraints without displacing tool context.
 */
export function resolveRetainedUserMessageBudget(contextWindow?: number): number {
	if (contextWindow !== undefined && Number.isFinite(contextWindow) && contextWindow > 0) {
		return Math.min(
			MAX_RETAINED_USER_MESSAGE_TOKENS,
			Math.max(0, Math.floor(contextWindow * RETAINED_USER_MESSAGE_WINDOW_FRACTION)),
		);
	}
	return DEFAULT_RETAINED_USER_MESSAGE_TOKENS;
}

function stripLeadingSkillBlocks(text: string, skills?: readonly SkillInvocation[]): string {
	if (skills?.length) {
		const last = skills[skills.length - 1];
		if (last) {
			const closeAt = text.indexOf("</skill>", last.end);
			return (closeAt === -1 ? text : text.slice(closeAt + "</skill>".length)).trim();
		}
	}
	let remaining = text;
	let block = parseSkillBlock(remaining);
	while (block) {
		remaining = block.userMessage ?? "";
		const next = block.encoded && remaining ? parseSkillBlock(remaining) : null;
		block = next?.encoded ? next : null;
	}
	return remaining.trim();
}

function extractRetainedUserText(message: AgentMessage): string | undefined {
	if (message.role !== "user") return undefined;
	const raw = contentText(message.content, "").trim();
	if (!raw) return undefined;
	if (raw.startsWith(SYNTHETIC_HISTORICAL_TOOL_PREFIX) || raw.startsWith(COMPACTION_SUMMARY_HEADER)) {
		return undefined;
	}
	const skills = "skills" in message ? message.skills : undefined;
	const cleaned = stripLeadingSkillBlocks(raw, skills);
	return cleaned || undefined;
}

function sliceHeadByUtf8Bytes(text: string, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	let bytes = 0;
	let endIndex = 0;
	for (const char of text) {
		const charBytes = textUtf8ByteLength(char);
		if (bytes + charBytes > maxBytes) break;
		bytes += charBytes;
		endIndex += char.length;
	}
	return text.slice(0, endIndex);
}

function sliceTailByUtf8Bytes(text: string, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	const chars = Array.from(text);
	let bytes = 0;
	let startCharIndex = chars.length;
	for (let i = chars.length - 1; i >= 0; i--) {
		const charBytes = textUtf8ByteLength(chars[i] ?? "");
		if (bytes + charBytes > maxBytes) break;
		bytes += charBytes;
		startCharIndex = i;
	}
	return chars.slice(startCharIndex).join("");
}

function truncateToTokenBudget(text: string, budgetTokens: number): string {
	if (budgetTokens <= 0) return "";
	if (estimateTextTokens(text) <= budgetTokens) return text;

	const maxBytes = budgetTokens * 4;
	const markerBytes = textUtf8ByteLength(RETAINED_USER_TRUNCATION_MARKER);
	if (maxBytes <= markerBytes + 16) {
		return sliceHeadByUtf8Bytes(text, maxBytes).trim();
	}

	const availableBytes = maxBytes - markerBytes;
	const headBytes = Math.floor(availableBytes * 0.6);
	const tailBytes = availableBytes - headBytes;
	const head = sliceHeadByUtf8Bytes(text, headBytes).trimEnd();
	const tail = sliceTailByUtf8Bytes(text, tailBytes).trimStart();
	return `${head}${RETAINED_USER_TRUNCATION_MARKER}${tail}`.trim();
}

/**
 * Collect verbatim recent user messages from compacted history plus any carried
 * forward from the previous compaction, bounded by token and count budgets.
 *
 * Selection walks newest-first (keeping the latest occurrence of identical texts)
 * and returns messages in chronological order (oldest to newest).
 */
export function collectRetainedUserMessages(
	messages: readonly AgentMessage[],
	previous: readonly string[] = [],
	contextWindow?: number,
): string[] {
	const budget = resolveRetainedUserMessageBudget(contextWindow);
	if (budget <= 0) return [];

	const candidates: string[] = [];
	for (const prev of previous) {
		const trimmed = prev.trim();
		if (trimmed) candidates.push(trimmed);
	}
	for (const msg of messages) {
		const extracted = extractRetainedUserText(msg);
		if (extracted) candidates.push(extracted);
	}
	if (candidates.length === 0) return [];

	const selected: string[] = [];
	const seen = new Set<string>();
	let usedTokens = 0;

	for (let i = candidates.length - 1; i >= 0; i--) {
		const text = candidates[i];
		if (!text || seen.has(text)) continue;
		if (selected.length >= MAX_RETAINED_USER_MESSAGES) break;

		const tokens = estimateTextTokens(text);
		if (usedTokens + tokens <= budget) {
			selected.push(text);
			seen.add(text);
			usedTokens += tokens;
		} else {
			const remaining = budget - usedTokens;
			if (selected.length === 0 || remaining >= MIN_TRUNCATED_USER_MESSAGE_TOKENS) {
				const truncated = truncateToTokenBudget(text, remaining);
				if (truncated) selected.push(truncated);
			}
			break;
		}
	}

	return selected.reverse();
}

/** Read persisted `retainedUserMessages` from `CompactionEntry.details` safely. */
export function readSavedRetainedUserMessages(details: unknown): string[] {
	if (
		!details ||
		typeof details !== "object" ||
		!("retainedUserMessages" in details) ||
		!Array.isArray(details.retainedUserMessages)
	) {
		return [];
	}
	return details.retainedUserMessages.filter(
		(value): value is string => typeof value === "string" && value.trim().length > 0,
	);
}

// ============================================================================
// Deterministic Command Execution Ledger (<commands-run>)
// ============================================================================

/** One executed shell command recorded deterministically in compaction details. */
export interface ExecutedCommandRecord {
	/** Single-line normalized, secret-redacted command string. */
	command: string;
	/** Observed execution status. */
	status: "ok" | "failed" | "aborted" | "timed_out";
	/** Exit code when observed directly from execution metadata or output footer. */
	exitCode?: number;
	/** Concise redacted single-line diagnostic or tail line from output, if informative. */
	summary?: string;
}

/** Maximum number of distinct recent commands persisted in the deterministic ledger. */
export const MAX_EXECUTED_COMMANDS = 20;

const MAX_COMMAND_CHARS = 200;
const MAX_COMMAND_SUMMARY_CHARS = 160;
const SHELL_TOOL_NAMES = new Set(["bash", "powershell"]);
const EXECUTED_COMMAND_STATUSES = new Set<ExecutedCommandRecord["status"]>(["ok", "failed", "aborted", "timed_out"]);

const SALIENT_OUTPUT_LINE =
	/\b(?:pass(?:ed|ing)?|fail(?:ed|ing|ure|s)?|error|tests?|assertions?|warnings?|built|compiled|created|updated|succeeded|ok|exit(?:ed)?)\b|✓|✗|✔|✖|✘|FAIL|PASS|ERROR/i;

const BOILERPLATE_OUTPUT_LINE =
	/^(?:Command exited with code -?\d+|Command timed out.*|Command aborted|Command terminated by signal .*|Command returned no exit code.*|\[Showing (?:lines|last) .*|\[Full output: .*|\[Output truncated.*|\(no output\))$/i;

function normalizeSingleLine(text: string, maxChars: number): string {
	const collapsed = redactSecretString(text).replace(/\s+/g, " ").trim();
	if (collapsed.length <= maxChars) return collapsed;
	return `${collapsed.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function extractCommandSummaryLine(output: string): string | undefined {
	if (!output.trim()) return undefined;
	const lines = output
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0 && !BOILERPLATE_OUTPUT_LINE.test(line));
	if (lines.length === 0) return undefined;

	// Prefer the last salient diagnostic/summary line (e.g. test totals or final error).
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i];
		if (line && SALIENT_OUTPUT_LINE.test(line)) {
			const formatted = normalizeSingleLine(line, MAX_COMMAND_SUMMARY_CHARS);
			if (formatted) return formatted;
		}
	}

	const fallback = lines[lines.length - 1];
	return fallback ? normalizeSingleLine(fallback, MAX_COMMAND_SUMMARY_CHARS) : undefined;
}

const TRAILING_FOOTER_LINE_COUNT = 3;

function getTrailingNonEmptyLines(text: string, limit: number): string[] {
	const lines = text
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
	return lines.slice(-limit);
}

function classifyCommandOutcome(
	details: unknown,
	outputText: string,
	isError: boolean,
): Pick<ExecutedCommandRecord, "status" | "exitCode"> {
	const executionField =
		details && typeof details === "object" && "execution" in details
			? (details as Record<string, unknown>).execution
			: undefined;
	const observed = readCommandExecutionOutcome(executionField);
	if (observed) {
		switch (observed.status) {
			case "canceled":
				return { status: "aborted", ...(observed.exitCode !== null ? { exitCode: observed.exitCode } : {}) };
			case "timed_out":
				return { status: "timed_out", ...(observed.exitCode !== null ? { exitCode: observed.exitCode } : {}) };
			case "signaled":
				return { status: "failed", ...(observed.exitCode !== null ? { exitCode: observed.exitCode } : {}) };
			case "exited": {
				const exitCode = observed.exitCode ?? undefined;
				const ok = exitCode === 0 && !isError;
				return { status: ok ? "ok" : "failed", ...(exitCode !== undefined ? { exitCode } : {}) };
			}
			default:
				return { status: isError ? "failed" : "ok" };
		}
	}

	// Text fallback when structured `details.execution` is absent: inspect only
	// anchored footer lines so ordinary stdout mentioning "Command aborted" or
	// "exited with code 1" (e.g. grep/test output) never flips a passing command.
	const footerLines = getTrailingNonEmptyLines(outputText, TRAILING_FOOTER_LINE_COUNT);
	if (!isError) {
		for (let i = footerLines.length - 1; i >= 0; i--) {
			if (/^(?:Command )?exited with code 0$/i.test(footerLines[i] ?? "")) {
				return { status: "ok", exitCode: 0 };
			}
		}
		return { status: "ok" };
	}

	for (let i = footerLines.length - 1; i >= 0; i--) {
		const line = footerLines[i] ?? "";
		if (/^Command aborted$/i.test(line)) return { status: "aborted" };
		if (/^Command timed out\b/i.test(line)) return { status: "timed_out" };
		const exitMatch = /^(?:Command )?exited with code (-?\d+)$/i.exec(line);
		if (exitMatch?.[1]) {
			const parsed = Number.parseInt(exitMatch[1], 10);
			if (Number.isSafeInteger(parsed)) {
				return { status: "failed", exitCode: parsed };
			}
		}
	}
	return { status: "failed" };
}

/**
 * Extract executed shell commands deterministically from compacted messages plus
 * prior compaction records.
 *
 * Deduplicates by normalized command string, keeping the latest execution result
 * and bounding the ledger to {@link MAX_EXECUTED_COMMANDS} most recent commands.
 */
export function extractExecutedCommands(
	messages: readonly AgentMessage[],
	previous: readonly ExecutedCommandRecord[] = [],
): ExecutedCommandRecord[] {
	const records = new Map<string, ExecutedCommandRecord>();
	const upsert = (record: ExecutedCommandRecord) => {
		if (!record.command) return;
		// Delete first so re-executed commands move to the newest position with latest result.
		records.delete(record.command);
		records.set(record.command, record);
	};

	for (const prev of previous) {
		if (!prev.command) continue;
		const normalizedCommand = normalizeSingleLine(prev.command, MAX_COMMAND_CHARS);
		const normalizedSummary = prev.summary ? normalizeSingleLine(prev.summary, MAX_COMMAND_SUMMARY_CHARS) : undefined;
		upsert({
			command: normalizedCommand,
			status: prev.status,
			...(prev.exitCode !== undefined ? { exitCode: prev.exitCode } : {}),
			...(normalizedSummary ? { summary: normalizedSummary } : {}),
		});
	}

	const pending = new Map<string, { command: string; toolName: string }>();

	for (const message of messages) {
		if (message.role === "assistant" && Array.isArray(message.content)) {
			for (const block of message.content) {
				if (block.type !== "toolCall") continue;
				pending.delete(block.id);
				if (!SHELL_TOOL_NAMES.has(block.name)) continue;
				const args = block.arguments as Record<string, unknown> | undefined;
				const rawCommand = typeof args?.command === "string" ? args.command : undefined;
				if (!rawCommand) continue;
				const command = normalizeSingleLine(rawCommand, MAX_COMMAND_CHARS);
				if (command) {
					pending.set(block.id, { command, toolName: block.name });
				}
			}
			continue;
		}

		if (message.role === "toolResult") {
			const call = pending.get(message.toolCallId);
			pending.delete(message.toolCallId);
			if (!call || call.toolName !== message.toolName) continue;
			const outputText = contentText(message.content, "");
			const outcome = classifyCommandOutcome(message.details, outputText, message.isError);
			const summary = extractCommandSummaryLine(outputText);
			upsert({
				command: call.command,
				status: outcome.status,
				...(outcome.exitCode !== undefined ? { exitCode: outcome.exitCode } : {}),
				...(summary ? { summary } : {}),
			});
			continue;
		}

		if (message.role === "bashExecution") {
			if (message.excludeFromContext) continue;
			const command = normalizeSingleLine(message.command, MAX_COMMAND_CHARS);
			if (!command) continue;
			const observed = readCommandExecutionOutcome(message.execution);
			let status: ExecutedCommandRecord["status"];
			let exitCode: number | undefined;
			if (observed) {
				if (observed.status === "canceled") status = "aborted";
				else if (observed.status === "timed_out") status = "timed_out";
				else if (observed.status === "exited") {
					exitCode = observed.exitCode ?? undefined;
					status = exitCode === 0 ? "ok" : "failed";
				} else {
					status = "failed";
				}
			} else if (message.cancelled) {
				status = "aborted";
			} else if (typeof message.exitCode === "number" && Number.isInteger(message.exitCode)) {
				exitCode = message.exitCode;
				status = exitCode === 0 ? "ok" : "failed";
			} else {
				status = "ok";
			}
			const summary = extractCommandSummaryLine(message.output);
			upsert({
				command,
				status,
				...(exitCode !== undefined ? { exitCode } : {}),
				...(summary ? { summary } : {}),
			});
		}
	}

	const values = [...records.values()];
	return values.length > MAX_EXECUTED_COMMANDS ? values.slice(values.length - MAX_EXECUTED_COMMANDS) : values;
}

/** Read persisted `executedCommands` from `CompactionEntry.details` safely. */
export function readSavedExecutedCommands(details: unknown): ExecutedCommandRecord[] {
	if (
		!details ||
		typeof details !== "object" ||
		!("executedCommands" in details) ||
		!Array.isArray(details.executedCommands)
	) {
		return [];
	}
	return details.executedCommands.filter(
		(value): value is ExecutedCommandRecord =>
			value !== null &&
			typeof value === "object" &&
			typeof value.command === "string" &&
			value.command.trim().length > 0 &&
			typeof value.status === "string" &&
			EXECUTED_COMMAND_STATUSES.has(value.status as ExecutedCommandRecord["status"]) &&
			(value.exitCode === undefined || (typeof value.exitCode === "number" && Number.isInteger(value.exitCode))) &&
			(value.summary === undefined || typeof value.summary === "string"),
	);
}

function formatExecutedCommandTag(record: ExecutedCommandRecord): string {
	if (record.exitCode !== undefined) {
		return `${record.status} (exit ${record.exitCode})`;
	}
	return record.status;
}

/** Format the deterministic command ledger appended to compaction summaries. */
export function formatExecutedCommands(commands: readonly ExecutedCommandRecord[]): string {
	if (commands.length === 0) return "";
	const lines = commands.map(
		(record) =>
			`- [${formatExecutedCommandTag(record)}] ${record.command}${record.summary ? ` — ${record.summary}` : ""}`,
	);
	return `\n\n<commands-run>\n${lines.join("\n")}\n</commands-run>`;
}

/** Strip the deterministic `<commands-run>` block before passing `previousSummary` to the next compaction. */
export function stripExecutedCommands(summary: string, commands: readonly ExecutedCommandRecord[]): string {
	const suffix = formatExecutedCommands(commands);
	return suffix && summary.endsWith(suffix) ? summary.slice(0, -suffix.length) : summary;
}
