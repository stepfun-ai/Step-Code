/**
 * Map committed AgentSession events onto standard ACP `session/update` payloads.
 *
 * Only committed semantic blocks are projected: no live token deltas and no
 * transient tool progress snapshots. Ordering and delivery belong to the
 * per-session output chain in `session.ts`.
 */

import type {
	ContentBlock as AcpContentBlock,
	SessionConfigOption,
	SessionUpdate,
	ToolCallContent,
} from "@agentclientprotocol/sdk";
import type { AssistantMessage, Message } from "@step-harness/providers";
import type { ContextUsage } from "../../core/extensions/types.ts";
import { acpToolKind } from "./codec.ts";

export const MAX_TOOL_RESULT_CHARS = 16_000;
const TRUNCATION_MARKER = "\n… [tool output truncated]";

function truncateOutput(text: string): string {
	if (text.length <= MAX_TOOL_RESULT_CHARS) return text;
	return `${text.slice(0, MAX_TOOL_RESULT_CHARS - TRUNCATION_MARKER.length)}${TRUNCATION_MARKER}`;
}

/** Convert one committed assistant message into ordered thought / text / usage updates. */
export function assistantMessageUpdates(
	message: Extract<Message, { role: "assistant" }>,
	contextUsage: ContextUsage | undefined,
): SessionUpdate[] {
	const updates: SessionUpdate[] = [];
	const messageId = `assistant-${message.timestamp}`;
	for (const block of message.content) {
		if (block.type === "thinking") {
			if (block.thinking.length === 0) continue;
			updates.push({
				sessionUpdate: "agent_thought_chunk",
				messageId,
				content: { type: "text", text: block.thinking },
			});
			continue;
		}
		if (block.type === "text") {
			if (block.text.length === 0) continue;
			updates.push({
				sessionUpdate: "agent_message_chunk",
				messageId,
				content: { type: "text", text: block.text },
			});
		}
		// ToolCall blocks are reported through `tool_execution_start` instead.
	}
	if (
		contextUsage !== undefined &&
		contextUsage.tokens !== null &&
		Number.isFinite(contextUsage.tokens) &&
		contextUsage.contextWindow > 0
	) {
		updates.push({
			sessionUpdate: "usage_update",
			used: contextUsage.tokens,
			size: contextUsage.contextWindow,
		});
	}
	return updates;
}

/** Build the ACP `tool_call` update emitted when a tool call starts. */
export function toolCallUpdate(event: { toolCallId: string; toolName: string; args: unknown }): SessionUpdate {
	return {
		sessionUpdate: "tool_call",
		toolCallId: event.toolCallId,
		title: event.toolName,
		name: event.toolName,
		kind: acpToolKind(event.toolName),
		status: "in_progress",
		rawInput: event.args,
	};
}

function resultText(result: unknown): string {
	if (typeof result === "string") return result;
	if (result === null || typeof result !== "object") return "";
	const content = (result as { content?: unknown }).content;
	if (!Array.isArray(content)) return "";
	const texts: string[] = [];
	for (const part of content) {
		if (
			part !== null &&
			typeof part === "object" &&
			(part as { type?: unknown }).type === "text" &&
			typeof (part as { text?: unknown }).text === "string"
		) {
			texts.push((part as { text: string }).text);
		}
	}
	return texts.join("\n");
}

/** Build the ACP `tool_call_update` update emitted when a tool call finishes. */
export function toolResultUpdate(event: { toolCallId: string; isError: boolean; result: unknown }): SessionUpdate {
	const text = truncateOutput(resultText(event.result));
	const content: ToolCallContent[] = [];
	if (text.length > 0) {
		const block: AcpContentBlock = { type: "text", text };
		content.push({ type: "content", content: block });
	}
	return {
		sessionUpdate: "tool_call_update",
		toolCallId: event.toolCallId,
		status: event.isError ? "failed" : "completed",
		content,
	};
}

export function configOptionUpdate(configOptions: SessionConfigOption[]): SessionUpdate {
	return { sessionUpdate: "config_option_update", configOptions };
}

/** Extract plain text from one assistant message (used by tests and diagnostics). */
export function assistantMessageText(message: AssistantMessage): string {
	return message.content
		.filter((part): part is { type: "text"; text: string } => part.type === "text")
		.map((part) => part.text)
		.join("\n");
}
