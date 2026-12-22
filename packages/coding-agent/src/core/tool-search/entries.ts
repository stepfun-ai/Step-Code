/**
 * Conversion between the coding-agent's `AgentMessage[]` history and the
 * tool-search entry model, and from projected entries to provider messages.
 */

import type { AgentMessage } from "@step-harness/agent-core";
import type { Message } from "@step-harness/providers";
import {
	type CompactionToolSearchMetadata,
	TOOL_SEARCH_ANNOUNCEMENT_TYPE,
	type ToolSearchAnnouncementDetails,
	type ToolSearchDelivery,
	type ToolSearchDeliveryRecord,
	type ToolSearchEntry,
	type ToolSearchEntryMetadata,
	type ToolSearchMcpDelta,
	type ToolSearchMcpFailure,
	type ToolSearchMcpState,
	type ToolSearchRetractionCause,
} from "./contracts.ts";
import { wrapSystemReminder } from "./description.ts";
import { parseToolSearchHiddenNames } from "./history.ts";

export const TOOL_SEARCH_LOADED_MESSAGE = "Tool loaded.";

type MessageCarrier = {
	readonly toolSearchDelivery?: ToolSearchDelivery;
	readonly toolSearch?: CompactionToolSearchMetadata;
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function parseDeliveryRecord(value: unknown): ToolSearchDeliveryRecord | undefined {
	if (!isRecord(value) || !isRecord(value.tool)) return undefined;
	const tool = value.tool;
	if (typeof tool.name !== "string") return undefined;
	if (tool.description !== undefined && typeof tool.description !== "string") return undefined;
	if (tool.strict !== undefined && typeof tool.strict !== "boolean") return undefined;
	let mcp: ToolSearchDeliveryRecord["mcp"];
	if (value.mcp !== undefined) {
		if (!isRecord(value.mcp)) return undefined;
		if (typeof value.mcp.serverName !== "string" || typeof value.mcp.toolName !== "string") return undefined;
		mcp = { serverName: value.mcp.serverName, toolName: value.mcp.toolName };
	}
	return {
		tool: {
			name: tool.name,
			...(tool.description === undefined ? {} : { description: tool.description }),
			inputSchema: tool.inputSchema,
			...(tool.strict === undefined ? {} : { strict: tool.strict }),
		},
		...(mcp ? { mcp } : {}),
	};
}

export function parseToolSearchDelivery(value: unknown): ToolSearchDelivery | undefined {
	if (!isRecord(value)) return undefined;
	if (!Array.isArray(value.definitions) || !Array.isArray(value.strippedReferences)) return undefined;
	const definitions: ToolSearchDeliveryRecord[] = [];
	for (const item of value.definitions) {
		const parsed = parseDeliveryRecord(item);
		if (!parsed) return undefined;
		definitions.push(parsed);
	}
	const strippedReferences: { toolCallId: string; toolName: string }[] = [];
	for (const item of value.strippedReferences) {
		if (!isRecord(item) || typeof item.toolCallId !== "string" || typeof item.toolName !== "string") {
			return undefined;
		}
		strippedReferences.push({ toolCallId: item.toolCallId, toolName: item.toolName });
	}
	return { definitions, strippedReferences };
}

export function parseToolSearchMcpDelta(value: unknown): ToolSearchMcpDelta | undefined {
	if (!isRecord(value)) return undefined;
	let mcp: ToolSearchMcpState | undefined;
	if (value.mcp !== undefined) {
		if (!isRecord(value.mcp) || !isStringArray(value.mcp.pending)) return undefined;
		const needsAuth = value.mcp.needsAuth;
		if (needsAuth !== undefined && !isStringArray(needsAuth)) return undefined;
		if (!Array.isArray(value.mcp.failed)) return undefined;
		const failed: ToolSearchMcpFailure[] = [];
		for (const item of value.mcp.failed) {
			if (!isRecord(item) || typeof item.name !== "string") return undefined;
			if (item.errorCode !== undefined && typeof item.errorCode !== "string") return undefined;
			if (item.error !== undefined && typeof item.error !== "string") return undefined;
			failed.push({
				name: item.name,
				...(item.errorCode === undefined ? {} : { errorCode: item.errorCode }),
				...(item.error === undefined ? {} : { error: item.error }),
			});
		}
		mcp = {
			pending: value.mcp.pending,
			...(needsAuth?.length ? { needsAuth } : {}),
			failed,
		};
	}
	const retractedTools: ToolSearchRetractionCause[] = [];
	if (value.retractedTools !== undefined) {
		if (!Array.isArray(value.retractedTools)) return undefined;
		for (const item of value.retractedTools) {
			if (!isRecord(item) || typeof item.name !== "string" || typeof item.cause !== "string") return undefined;
			retractedTools.push({ name: item.name, cause: item.cause });
		}
	}
	const restoredNames = value.restoredNames;
	if (restoredNames !== undefined && !isStringArray(restoredNames)) return undefined;
	return {
		...(mcp ? { mcp } : {}),
		...(retractedTools.length ? { retractedTools } : {}),
		...(restoredNames?.length ? { restoredNames } : {}),
	};
}

export function parseToolSearchAnnouncementDetails(value: unknown): ToolSearchAnnouncementDetails | undefined {
	if (!isRecord(value) || value.version !== 1) return undefined;
	let announcement: ToolSearchAnnouncementDetails["toolSearchAnnouncement"];
	if (value.toolSearchAnnouncement !== undefined) {
		if (!isRecord(value.toolSearchAnnouncement)) return undefined;
		const delta = value.toolSearchAnnouncement;
		if (
			!isStringArray(delta.addedNames) ||
			!isStringArray(delta.removedNames) ||
			!isStringArray(delta.readdedNames)
		) {
			return undefined;
		}
		announcement = {
			addedNames: delta.addedNames,
			removedNames: delta.removedNames,
			readdedNames: delta.readdedNames,
		};
	}
	let mcpDelta: ToolSearchMcpDelta | undefined;
	if (value.toolSearchMcpDelta !== undefined) {
		mcpDelta = parseToolSearchMcpDelta(value.toolSearchMcpDelta);
		if (!mcpDelta) return undefined;
	}
	if (!announcement && !mcpDelta) return undefined;
	const hiddenNames = parseToolSearchHiddenNames(value.toolSearchHiddenNames, {
		removedNames: announcement?.removedNames ?? [],
	});
	return {
		version: 1,
		...(announcement ? { toolSearchAnnouncement: announcement } : {}),
		...(hiddenNames ? { toolSearchHiddenNames: hiddenNames } : {}),
		...(mcpDelta ? { toolSearchMcpDelta: mcpDelta } : {}),
	};
}

export function parseCompactionToolSearchMetadata(value: unknown): CompactionToolSearchMetadata | undefined {
	if (!isRecord(value)) return undefined;
	const preCompact = value.preCompactDiscoveredTools;
	if (preCompact !== undefined && !isStringArray(preCompact)) return undefined;
	if (value.boundaryId !== undefined && typeof value.boundaryId !== "string") return undefined;
	const delivery =
		value.toolSearchDelivery === undefined ? undefined : parseToolSearchDelivery(value.toolSearchDelivery);
	if (value.toolSearchDelivery !== undefined && !delivery) return undefined;
	return {
		...(value.boundaryId === undefined ? {} : { boundaryId: value.boundaryId }),
		...(preCompact === undefined ? {} : { preCompactDiscoveredTools: preCompact }),
		...(delivery ? { toolSearchDelivery: delivery } : {}),
	};
}

export function getMessageToolSearchDelivery(message: unknown): ToolSearchDelivery | undefined {
	if (!message || typeof message !== "object") return undefined;
	const value = (message as MessageCarrier).toolSearchDelivery;
	return value === undefined ? undefined : parseToolSearchDelivery(value);
}

export function getMessageCompactionToolSearch(message: unknown): CompactionToolSearchMetadata | undefined {
	if (!message || typeof message !== "object") return undefined;
	const value = (message as MessageCarrier).toolSearch;
	return value === undefined ? undefined : parseCompactionToolSearchMetadata(value);
}

function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter(
			(block): block is { type: string; text: string } =>
				isRecord(block) && block.type === "text" && typeof block.text === "string",
		)
		.map((block) => block.text)
		.join("\n");
}

function entryMetadataFromMessage(message: unknown): ToolSearchEntryMetadata | undefined {
	const compaction = getMessageCompactionToolSearch(message);
	if (!compaction) return undefined;
	const compactBoundary =
		compaction.boundaryId !== undefined || compaction.preCompactDiscoveredTools !== undefined
			? {
					...(compaction.boundaryId === undefined ? {} : { boundaryId: compaction.boundaryId }),
					...(compaction.preCompactDiscoveredTools === undefined
						? {}
						: { preCompactDiscoveredTools: compaction.preCompactDiscoveredTools }),
				}
			: undefined;
	return {
		...(compactBoundary ? { compactBoundary } : {}),
		...(compaction.toolSearchDelivery ? { toolSearchDelivery: compaction.toolSearchDelivery } : {}),
	};
}

/**
 * Convert coding-agent messages into tool-search entries. `convertOne` applies
 * the base AgentMessage -> provider Message conversion for one message.
 */
export function agentMessagesToToolSearchEntries(
	messages: readonly AgentMessage[],
	convertOne: (message: AgentMessage) => Message[],
): ToolSearchEntry[] {
	const entries: ToolSearchEntry[] = [];
	for (const message of messages) {
		if (message.role === "custom") {
			if (message.customType === TOOL_SEARCH_ANNOUNCEMENT_TYPE) {
				const details = parseToolSearchAnnouncementDetails(message.details);
				if (details) {
					entries.push({
						kind: "attachment",
						content: contentText(message.content),
						...(message.timestamp === undefined ? {} : { timestamp: message.timestamp }),
						metadata: details,
					});
					continue;
				}
			}
			for (const converted of convertOne(message)) {
				entries.push({ kind: "message", message: converted });
			}
			continue;
		}
		const metadata = entryMetadataFromMessage(message);
		const delivery = getMessageToolSearchDelivery(message);
		for (const converted of convertOne(message)) {
			entries.push({
				kind: "message",
				message: converted,
				...(metadata ? { metadata } : {}),
				...(delivery ? { toolSearchDelivery: delivery } : {}),
			});
		}
	}
	return entries;
}

function loadedMessage(timestamp: number): Message {
	return {
		role: "user",
		content: [{ type: "text", text: TOOL_SEARCH_LOADED_MESSAGE }],
		timestamp,
	};
}

/**
 * Render projected entries back to provider messages. Hidden announcements wrap
 * their body in `<system-reminder>`; empty announcements are dropped. Native
 * successful searches emit a `Tool loaded.` user reminder after their batch.
 */
export function toolSearchEntriesToMessages(
	entries: readonly ToolSearchEntry[],
	loadedToolCallIds?: ReadonlySet<string>,
): Message[] {
	const messages: Message[] = [];
	for (const entry of entries) {
		if (entry.kind === "attachment") {
			if (!entry.content) continue;
			messages.push({
				role: "user",
				content: [{ type: "text", text: wrapSystemReminder(entry.content) }],
				timestamp: entry.timestamp ?? Date.now(),
			});
			continue;
		}
		messages.push(entry.message);
	}
	if (!loadedToolCallIds?.size) return messages;
	const result: Message[] = [];
	let pendingLoaded = 0;
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index]!;
		result.push(message);
		if (message.role === "toolResult" && loadedToolCallIds.has(message.toolCallId)) pendingLoaded++;
		// The success notice stays outside the tool-result batch and never splits it.
		if (messages[index + 1]?.role !== "toolResult") {
			const timestamp = message.timestamp ?? Date.now();
			while (pendingLoaded > 0) {
				result.push(loadedMessage(timestamp));
				pendingLoaded--;
			}
		}
	}
	return result;
}
