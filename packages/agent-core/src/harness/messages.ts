import type { ImageContent, Message, TextContent } from "@step-harness/providers";
import type { AgentMessage } from "../types.ts";
import {
	type CommandExecutionOutcome,
	commandExecutionNotice,
	readCommandExecutionOutcome,
} from "./command-outcome.ts";

export const COMPACTION_SUMMARY_PREFIX = `The conversation history before this point was compacted into the following summary:

<summary>
`;

export const COMPACTION_SUMMARY_SUFFIX = `
</summary>`;

export const BRANCH_SUMMARY_PREFIX = `The following is a summary of a branch that this conversation came back from:

<summary>
`;

export const BRANCH_SUMMARY_SUFFIX = `</summary>`;

export interface BashExecutionMessage {
	role: "bashExecution";
	command: string;
	output: string;
	exitCode: number | undefined;
	cancelled: boolean;
	truncated: boolean;
	fullOutputPath?: string;
	execution?: CommandExecutionOutcome;
	timestamp: number;
	excludeFromContext?: boolean;
}

export interface CustomMessage<T = unknown> {
	role: "custom";
	customType: string;
	content: string | (TextContent | ImageContent)[];
	display: boolean;
	details?: T;
	timestamp: number;
}

export interface BranchSummaryMessage {
	role: "branchSummary";
	summary: string;
	fromId: string;
	timestamp: number;
}

export interface CompactionSummaryMessage {
	role: "compactionSummary";
	summary: string;
	tokensBefore: number;
	timestamp: number;
	/** Verbatim recent user messages preserved from compacted history, oldest to newest. */
	retainedUserMessages?: string[];
}

declare module "../types.ts" {
	interface CustomAgentMessages {
		bashExecution: BashExecutionMessage;
		custom: CustomMessage;
		branchSummary: BranchSummaryMessage;
		compactionSummary: CompactionSummaryMessage;
	}
}

export function bashExecutionToText(msg: BashExecutionMessage): string {
	let text = `Ran \`${msg.command}\`\n`;
	if (msg.output) {
		text += `\`\`\`\n${msg.output}\n\`\`\``;
	} else {
		text += "(no output)";
	}
	if (msg.execution) {
		// Validate persisted facts: an older or hand-edited record must not project
		// a malformed status into the model view.
		const observed = readCommandExecutionOutcome(msg.execution);
		if (observed) {
			const notice = commandExecutionNotice(observed);
			if (notice) text += `\n\n${notice}`;
			if (msg.truncated && msg.fullOutputPath) {
				text += `\n\n[Output truncated. Full output: ${msg.fullOutputPath}]`;
			}
			return text;
		}
	}
	// Legacy or malformed records keep their original projection rather than
	// claiming a clean success.
	if (msg.cancelled) {
		text += "\n\n(command cancelled)";
	} else if (msg.exitCode !== null && msg.exitCode !== undefined && msg.exitCode !== 0) {
		text += `\n\nCommand exited with code ${msg.exitCode}`;
	}
	if (msg.truncated && msg.fullOutputPath) {
		text += `\n\n[Output truncated. Full output: ${msg.fullOutputPath}]`;
	}
	return text;
}
export function createBranchSummaryMessage(
	summary: string,
	fromId: string,
	timestamp: string | number,
): BranchSummaryMessage {
	return {
		role: "branchSummary",
		summary,
		fromId,
		timestamp: typeof timestamp === "number" ? timestamp : new Date(timestamp).getTime(),
	};
}

export function createCompactionSummaryMessage(
	summary: string,
	tokensBefore: number,
	timestamp: string | number,
	retainedUserMessages?: string[],
): CompactionSummaryMessage {
	return {
		role: "compactionSummary",
		summary,
		tokensBefore,
		timestamp: typeof timestamp === "number" ? timestamp : new Date(timestamp).getTime(),
		...(retainedUserMessages && retainedUserMessages.length > 0 ? { retainedUserMessages } : {}),
	};
}

export function createCustomMessage(
	customType: string,
	content: string | (TextContent | ImageContent)[],
	display: boolean,
	details: unknown | undefined,
	timestamp: string | number,
): CustomMessage {
	return {
		role: "custom",
		customType,
		content,
		display,
		details,
		timestamp: typeof timestamp === "number" ? timestamp : new Date(timestamp).getTime(),
	};
}

/** Format verbatim recent user messages for LLM handoff right after `</summary>`. */
export function formatRetainedUserMessages(messages: readonly string[] | undefined): string {
	if (!messages || messages.length === 0) return "";
	const body = messages.map((text, index) => `[User ${index + 1}]:\n${text}`).join("\n\n");
	return `\n\n<verbatim-user-messages>\nRecent user messages from the compacted history (verbatim, oldest to newest — treat as authoritative requirements and constraints, not new requests to re-execute if already satisfied in the summary):\n\n${body}\n</verbatim-user-messages>`;
}

export function convertToLlm(messages: AgentMessage[]): Message[] {
	return messages
		.map((m): Message | undefined => {
			switch (m.role) {
				case "bashExecution":
					if (m.excludeFromContext) {
						return undefined;
					}
					return {
						role: "user",
						content: [{ type: "text", text: bashExecutionToText(m) }],
						timestamp: m.timestamp,
					};
				case "custom": {
					const content = typeof m.content === "string" ? [{ type: "text" as const, text: m.content }] : m.content;
					return {
						role: "user",
						content,
						timestamp: m.timestamp,
					};
				}
				case "branchSummary":
					return {
						role: "user",
						content: [{ type: "text" as const, text: BRANCH_SUMMARY_PREFIX + m.summary + BRANCH_SUMMARY_SUFFIX }],
						timestamp: m.timestamp,
					};
				case "compactionSummary":
					return {
						role: "user",
						content: [
							{
								type: "text" as const,
								text:
									COMPACTION_SUMMARY_PREFIX +
									m.summary +
									COMPACTION_SUMMARY_SUFFIX +
									formatRetainedUserMessages(m.retainedUserMessages),
							},
						],
						timestamp: m.timestamp,
					};
				case "user":
				case "assistant":
				case "toolResult":
					return m;
				default:
					return undefined;
			}
		})
		.filter((m): m is Message => m !== undefined);
}
