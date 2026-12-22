/**
 * Custom message types and transformers for the coding agent.
 *
 * Extends the base AgentMessage type with coding-agent specific message types,
 * and provides a transformer to convert them to LLM-compatible messages.
 */

import { type AgentMessage, bashExecutionToText } from "@step-harness/agent-core";
import type { ImageContent, Message, TextContent } from "@step-harness/providers";
import type { CompactionToolSearchMetadata } from "./tool-search/contracts.ts";

// The optional tool-search carrier lives on the runtime object; the shared
// agent-core message interface stays product-neutral.

export { type BashExecutionMessage, bashExecutionToText } from "@step-harness/agent-core";

export const COMPACTION_SUMMARY_PREFIX = `The conversation history before this point was compacted into the following summary:

<summary>
`;

const COMPACTION_SUMMARY_RESUME_INSTRUCTION = `Resume the work from where it stopped: do not acknowledge this summary, do not recap what happened, and do not ask the user to re-confirm it. Section 8 is where the work stands; take up section 9's step only while it still follows from the user's most recent request. A command the summary records as already run does not need running again, and a file whose content the summary quotes does not need rereading.`;

export const COMPACTION_SUMMARY_SUFFIX = `
</summary>

${COMPACTION_SUMMARY_RESUME_INSTRUCTION}`;

export const BRANCH_SUMMARY_PREFIX = `The following is a summary of a branch that this conversation came back from:

<summary>
`;

export const BRANCH_SUMMARY_SUFFIX = `</summary>`;

/**
 * Message type for extension-injected messages via sendMessage().
 * These are custom messages that extensions can inject into the conversation.
 */
export interface CustomMessage<T = unknown> {
	role: "custom";
	customType: string;
	content: string | (TextContent | ImageContent)[];
	display: boolean;
	details?: T;
	timestamp: number;
	/**
	 * The session entry this message was written as.
	 *
	 * A custom message has no provider identity: two of them can say the same
	 * thing and be written in the same millisecond. The entry is the identity the
	 * transcript and every request built from it share, so code that has to tell
	 * two apart uses this rather than what they say.
	 */
	entryId?: string;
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
	/** Persisted session JSONL path, injected dynamically when the session is backed by a file. */
	transcriptPath?: string;
}

// Extend CustomAgentMessages via declaration merging
declare module "@step-harness/agent-core" {
	interface CustomAgentMessages {
		custom: CustomMessage;
		branchSummary: BranchSummaryMessage;
		compactionSummary: CompactionSummaryMessage;
	}
}

export function createBranchSummaryMessage(summary: string, fromId: string, timestamp: string): BranchSummaryMessage {
	return {
		role: "branchSummary",
		summary,
		fromId,
		timestamp: new Date(timestamp).getTime(),
	};
}

export function createCompactionSummaryMessage(
	summary: string,
	tokensBefore: number,
	timestamp: string,
	transcriptPath?: string,
	toolSearch?: CompactionToolSearchMetadata,
): CompactionSummaryMessage {
	return {
		role: "compactionSummary",
		summary: summary,
		tokensBefore,
		timestamp: new Date(timestamp).getTime(),
		...(transcriptPath ? { transcriptPath } : {}),
		...(toolSearch ? { toolSearch } : {}),
	} as CompactionSummaryMessage;
}

/** Convert CustomMessageEntry to AgentMessage format */
export function createCustomMessage(
	customType: string,
	content: string | (TextContent | ImageContent)[],
	display: boolean,
	details: unknown | undefined,
	timestamp: string,
	entryId: string,
): CustomMessage {
	return {
		role: "custom",
		customType,
		content,
		display,
		details,
		timestamp: new Date(timestamp).getTime(),
		entryId,
	};
}

/**
 * Transform AgentMessages (including custom types) to LLM-compatible Messages.
 *
 * This is used by:
 * - Agent's transormToLlm option (for prompt calls and queued messages)
 * - Compaction's generateSummary (for summarization)
 * - Custom extensions and tools
 */
/** True when the message is user-authored input (not steering or system traffic). */
export function isUserMessage(message: AgentMessage): boolean {
	return message.role === "user";
}

export function convertToLlm(messages: AgentMessage[]): Message[] {
	return messages
		.map((m): Message | undefined => {
			switch (m.role) {
				case "bashExecution":
					// Skip messages excluded from context (!! prefix)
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
				case "compactionSummary": {
					const suffix = m.transcriptPath
						? `\n</summary>\n\nIf you need specific details from before compaction (like exact code snippets, error messages, or content you generated), read the full transcript at: ${m.transcriptPath}\n\n${COMPACTION_SUMMARY_RESUME_INSTRUCTION}`
						: COMPACTION_SUMMARY_SUFFIX;
					return {
						role: "user",
						content: [{ type: "text" as const, text: COMPACTION_SUMMARY_PREFIX + m.summary + suffix }],
						timestamp: m.timestamp,
					};
				}
				case "user":
				case "assistant":
				case "toolResult":
					// Returned as the same object: the request is projected, never rewritten.
					// A user message keeps its skill spans, which compaction reads to preserve
					// instructions the text already carries. Provider adapters build request
					// parameters from `role` and `content` only, so spans are never sent.
					return m;
				default:
					// biome-ignore lint/correctness/noSwitchDeclarations: fine
					const _exhaustiveCheck: never = m;
					return undefined;
			}
		})
		.filter((m) => m !== undefined);
}
