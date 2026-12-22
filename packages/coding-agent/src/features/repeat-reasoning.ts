import { createHash } from "node:crypto";
import type { AssistantMessage, ImageContent, TextContent } from "@step-harness/providers";
import { outputIdentity } from "./repeat-tool-call.ts";

export const REPEAT_REASONING_MIN_CODE_POINTS = 256;
export const REPEAT_REASONING_NOTICE_AFTER = 3;
export const REPEAT_REASONING_DECIDE_AFTER = 4;
export const REPEAT_REASONING_NOTICE_PREFIX = "[Step runtime notice]";
export const REPEAT_REASONING_MAX_TRACKED_OUTPUTS = 512;

export type RepeatReasoningProgress = "no_progress" | "progress" | "unknown";

export interface RepeatReasoningDecision {
	times: number;
	progress: RepeatReasoningProgress;
}

export interface RepeatReasoningObservation {
	notice?: string;
	decision?: RepeatReasoningDecision;
}

interface ReasoningStreak {
	hash: string;
	times: number;
}

const READ_ONLY_TOOLS = new Set([
	"list_directory",
	"find_files",
	"search_files",
	"search_web",
	"read_file",
	"find_tools",
	"clarify_user",
	"ls",
	"find",
	"grep",
	"read",
]);

function mergeProgress(current: RepeatReasoningProgress, next: RepeatReasoningProgress): RepeatReasoningProgress {
	if (current === "progress" || next === "progress") return "progress";
	if (current === "unknown" || next === "unknown") return "unknown";
	return "no_progress";
}

function fingerprint(message: AssistantMessage): { hash: string; codePoints: number } | undefined {
	const blocks = message.content.filter((block) => block.type === "thinking");
	if (blocks.length === 0) return undefined;
	const hash = createHash("sha256");
	let codePoints = 0;
	for (const [index, block] of blocks.entries()) {
		if (block.type !== "thinking") continue;
		const redacted = block.redacted === true;
		const text = redacted ? "" : block.thinking;
		const bytes = Buffer.from(text, "utf8");
		const header = Buffer.alloc(11);
		header.writeUInt32BE(index, 0);
		header.writeUInt8(1, 4);
		header.writeUInt8(redacted ? 1 : 0, 5);
		header.writeUInt32BE(bytes.byteLength, 6);
		hash.update(header);
		hash.update(bytes);
		if (!redacted) {
			for (const _character of text) codePoints++;
		}
	}
	if (codePoints < REPEAT_REASONING_MIN_CODE_POINTS) return undefined;
	return { hash: hash.digest("hex"), codePoints };
}

function hasAppliedChange(details: unknown): boolean {
	if (details === null || typeof details !== "object") return false;
	return (details as { changed?: unknown }).changed === true;
}

/** Cross-turn exact reasoning guard. Only hashes, counts, and output identities are retained. */
export class RepeatReasoningGuard {
	private streak: ReasoningStreak | undefined;
	private pendingNotice: string | undefined;
	/** Evidence from the tool turn immediately before the current assistant message. */
	private turnProgress: RepeatReasoningProgress = "no_progress";
	private seenOutputs = new Set<string>();
	private outputsUnknown = false;

	reset(): void {
		this.streak = undefined;
		this.pendingNotice = undefined;
		this.turnProgress = "no_progress";
		this.seenOutputs.clear();
		this.outputsUnknown = false;
	}

	getNotice(): string | undefined {
		return this.pendingNotice;
	}

	observeToolResult(message: {
		toolName: string;
		content: readonly (TextContent | ImageContent)[];
		isError: boolean;
		details?: unknown;
	}): void {
		if (message.isError) return;
		const details = message.details;
		if (hasAppliedChange(details)) {
			this.turnProgress = "progress";
			return;
		}
		if (this.outputsUnknown) {
			this.turnProgress = mergeProgress(this.turnProgress, "unknown");
			return;
		}
		const output = outputIdentity(message.content, false, details);
		const key = `${message.toolName}\u0000${output}`;
		if (!this.seenOutputs.has(key)) {
			if (this.seenOutputs.size >= REPEAT_REASONING_MAX_TRACKED_OUTPUTS) {
				this.seenOutputs.clear();
				this.outputsUnknown = true;
				this.turnProgress = mergeProgress(this.turnProgress, "unknown");
				return;
			}
			this.seenOutputs.add(key);
			this.turnProgress = "progress";
			return;
		}
		if (!READ_ONLY_TOOLS.has(message.toolName)) this.turnProgress = mergeProgress(this.turnProgress, "unknown");
	}

	observeUnexecutedTool(): void {
		// Unknown/invalid tools and repeated errors are not evidence of progress.
	}

	finish(message: AssistantMessage): RepeatReasoningObservation {
		if (message.stopReason === "error" || message.stopReason === "aborted" || message.stopReason === "length") {
			return {};
		}
		this.pendingNotice = undefined;
		const current = fingerprint(message);
		if (!current) {
			this.streak = undefined;
			this.turnProgress = "no_progress";
			this.seenOutputs.clear();
			this.outputsUnknown = false;
			return {};
		}
		const progress = this.outputsUnknown ? mergeProgress(this.turnProgress, "unknown") : this.turnProgress;
		if (this.streak?.hash === current.hash) {
			this.streak.times++;
		} else {
			this.streak = { hash: current.hash, times: 1 };
			this.seenOutputs.clear();
			this.outputsUnknown = false;
		}
		this.turnProgress = "no_progress";
		if (this.streak.times === REPEAT_REASONING_NOTICE_AFTER) {
			this.pendingNotice =
				`${REPEAT_REASONING_NOTICE_PREFIX} The model has repeated the same exposed reasoning ` +
				`${this.streak.times} times in a row. Use the evidence already available, change the approach, or ` +
				"report what is blocking the task instead of repeating the same analysis.";
			return { notice: this.pendingNotice };
		}
		if (this.streak.times < REPEAT_REASONING_DECIDE_AFTER) return {};
		return { decision: { times: this.streak.times, progress } };
	}
}
