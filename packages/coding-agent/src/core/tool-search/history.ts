/**
 * History facts and request projection for tool search, ported from ZCode's
 * `tool/search/history.ts`.
 *
 * The transcript is the only durable source: loaded tools are discovered from
 * tool results carrying `toolReferences`, announcement deltas live on the
 * hidden announcement entries themselves, and native delivery facts live on
 * the assistant entry committed with a request. Nothing is kept in a second
 * catalog.
 */

import type { AssistantMessage, Message, ToolCall, ToolResultMessage } from "@step-harness/providers";
import {
	isToolSearchName,
	LOCAL_TOOL_SEARCH_NAME,
	type ResolvedToolSearchMode,
	TOOL_SEARCH_NAME,
	type ToolSearchDelivery,
	type ToolSearchDeliveryRecord,
	type ToolSearchEntry,
	type ToolSearchEntryMetadata,
	type ToolSearchMcpState,
	type ToolSearchToolContract,
	toolSearchNameForMode,
} from "./contracts.ts";
import { renderToolSearchAnnouncement } from "./description.ts";
import {
	createLocalToolDefinitionRenderer,
	localToolsAlreadyLoadedReminder,
	localToolsLoadedReminder,
} from "./local-projection.ts";

const NO_NAME_CHANGES = { addedNames: [], removedNames: [], readdedNames: [] } as const;

/** Whether entry metadata carries a tool-search announcement (name delta or MCP status). */
export function isToolSearchAnnouncementMetadata(
	metadata: Pick<ToolSearchEntryMetadata, "toolSearchAnnouncement" | "toolSearchMcpDelta"> | undefined,
): boolean {
	return Boolean(metadata?.toolSearchAnnouncement || metadata?.toolSearchMcpDelta);
}

export interface CompactBoundaryPayload {
	readonly boundaryId?: string;
	readonly preCompactDiscoveredTools?: readonly string[];
}

/** Canonical copy of a compaction boundary's tool-search facts. */
export function compactDiscoveryMetadata(boundary: CompactBoundaryPayload): {
	boundaryId?: string;
	preCompactDiscoveredTools: string[];
} {
	return {
		...(boundary.boundaryId === undefined ? {} : { boundaryId: boundary.boundaryId }),
		preCompactDiscoveredTools: [...(boundary.preCompactDiscoveredTools ?? [])],
	};
}

export function collectToolSearchHistory(entries: readonly ToolSearchEntry[]): {
	discovered: Set<string>;
	preCompactDiscoveredTools: Set<string>;
} {
	const discovered = new Set<string>();
	const preCompactDiscoveredTools = new Set<string>();
	for (const entry of entries) {
		for (const name of entry.metadata?.compactBoundary?.preCompactDiscoveredTools ?? []) {
			discovered.add(name);
			preCompactDiscoveredTools.add(name);
		}
		if (entry.kind === "attachment" || entry.message.role !== "toolResult" || entry.message.isError) continue;
		for (const name of entry.message.toolReferences ?? []) discovered.add(name);
	}
	return { discovered, preCompactDiscoveredTools };
}

export function collectDiscoveredTools(entries: readonly ToolSearchEntry[]): Set<string> {
	return collectToolSearchHistory(entries).discovered;
}

export function toolReferenceKey(toolCallId: string, toolName: string): string {
	return JSON.stringify([toolCallId, toolName]);
}

/**
 * History-derived delivery facts. Native mode records the definitions it sent
 * with the assistant entry committed for the request; the index only aids the
 * current projection and keeps no second catalog.
 */
export function collectToolSearchDelivery(entries: readonly ToolSearchEntry[]): {
	definitions: Map<string, ToolSearchDeliveryRecord>;
	stripped: Map<string, { toolCallId: string; toolName: string }>;
	references: { toolCallId: string; toolName: string }[];
	retained: Map<string, ToolSearchDeliveryRecord>;
} {
	const definitions = new Map<string, ToolSearchDeliveryRecord>();
	const stripped = new Map<string, { toolCallId: string; toolName: string }>();
	for (const entry of entries) {
		if (entry.kind === "attachment") continue;
		const delivery = entry.toolSearchDelivery ?? entry.metadata?.toolSearchDelivery;
		for (const definition of delivery?.definitions ?? []) definitions.set(definition.tool.name, definition);
		for (const reference of delivery?.strippedReferences ?? []) {
			stripped.set(toolReferenceKey(reference.toolCallId, reference.toolName), reference);
		}
	}
	const references = entries.flatMap((entry) => {
		if (entry.kind === "attachment") return [];
		const message = entry.message;
		if (message.role !== "toolResult" || message.isError) return [];
		return (message.toolReferences ?? []).map((toolName) => ({
			toolCallId: message.toolCallId ?? "",
			toolName,
		}));
	});
	const retained = new Map<string, ToolSearchDeliveryRecord>();
	for (const reference of references) {
		const definition = definitions.get(reference.toolName);
		if (definition && !stripped.has(toolReferenceKey(reference.toolCallId, reference.toolName))) {
			retained.set(reference.toolName, definition);
		}
	}
	return { definitions, stripped, references, retained };
}

/** compact 后仍保留的撤销：只有 not_configured 的工具继续原位声明。 */
const COMPACT_KEPT_RETRACTION_CAUSE = "not_configured";

export function compactToolSearchDelivery(
	entries: readonly ToolSearchEntry[],
	preserved: readonly ToolSearchEntry[],
	isAvailable: (name: string) => boolean = () => true,
): ToolSearchDelivery | undefined {
	const history = collectToolSearchDelivery(entries);
	const tail = collectToolSearchDelivery(preserved);
	const names = new Set(tail.references.map((reference) => reference.toolName));
	const keys = new Set(tail.references.map((reference) => toolReferenceKey(reference.toolCallId, reference.toolName)));
	const retracted = new Map<string, string>();
	for (const entry of entries) {
		const delta = entry.metadata?.toolSearchMcpDelta;
		for (const item of delta?.retractedTools ?? []) retracted.set(item.name, item.cause);
		for (const name of delta?.restoredNames ?? []) retracted.delete(name);
	}
	// 已离开的常驻记录跨 compact 继续原位声明，已撤销的除外（not_configured 照样携带）；
	// 仍在目录中的常驻记录不携带，compact 后首个请求按 live 定义重新记录。
	const departedResident = ({ tool, mcp }: ToolSearchDeliveryRecord) =>
		mcp !== undefined &&
		!history.retained.has(tool.name) &&
		!isAvailable(tool.name) &&
		(retracted.get(tool.name) ?? COMPACT_KEPT_RETRACTION_CAUSE) === COMPACT_KEPT_RETRACTION_CAUSE;
	const definitions = [...history.definitions.values()].filter(
		(definition) => names.has(definition.tool.name) || departedResident(definition),
	);
	const strippedReferences = [...history.stripped].filter(([key]) => keys.has(key)).map(([, reference]) => reference);
	return definitions.length || strippedReferences.length ? { definitions, strippedReferences } : undefined;
}

/** Apply the provider-history identity of a single message (wrapper replay, search rename). */
function projectMessageIdentity(message: Message, mode: ResolvedToolSearchMode, searchName: string): Message {
	if (message.role === "assistant") {
		let changed = false;
		const content = message.content.map((block) => {
			if (block.type !== "toolCall") return block;
			let call: ToolCall = block;
			if (mode !== "off" && isToolSearchName(call.name) && call.name !== searchName) {
				call = { ...call, name: searchName };
				changed = true;
			}
			if (call.modelCallWrapper) {
				const { modelCallWrapper: wrapper, ...rest } = call;
				call = {
					...rest,
					name: wrapper,
					arguments: { name: call.name, input: call.arguments },
				};
				changed = true;
			}
			return call;
		});
		return changed ? ({ ...message, content } as AssistantMessage) : message;
	}
	if (message.role === "toolResult") {
		let changed = false;
		let toolName = message.toolName;
		if (mode !== "off" && isToolSearchName(toolName) && toolName !== searchName) {
			toolName = searchName;
			changed = true;
		}
		if (message.modelCallWrapper) {
			const { modelCallWrapper: wrapper, ...rest } = message;
			return { ...rest, toolName: wrapper } as ToolResultMessage;
		}
		return changed ? ({ ...message, toolName } as ToolResultMessage) : message;
	}
	return message;
}

function localDefinitionsBlock(definitions: readonly string[]): { type: "text"; text: string } {
	return { type: "text", text: `<functions>\n${definitions.join("\n")}\n</functions>` };
}

/**
 * Project tool references, announcements and wrapper identities for a request.
 * Only the projected copy is changed; the transcript keeps its recorded data.
 */
export function projectToolReferences(
	entries: readonly ToolSearchEntry[],
	mode: ResolvedToolSearchMode,
	tools: readonly ToolSearchToolContract[],
	deferred: ReadonlySet<string> = new Set(),
	hideAnnouncements = mode === "off",
	strippedReferences: ReadonlySet<string> = new Set(),
): { entries: ToolSearchEntry[]; loadedToolCallIds: ReadonlySet<string> } {
	const catalog =
		mode === "off" ? undefined : new Map<string, ToolSearchToolContract>(tools.map((tool) => [tool.name, tool]));
	const searchName = toolSearchNameForMode(mode);
	const searchTool = catalog?.get(searchName);
	if (searchTool) {
		catalog!.set(TOOL_SEARCH_NAME, searchTool);
		catalog!.set(LOCAL_TOOL_SEARCH_NAME, searchTool);
	}
	const renderDefinition = mode === "local" ? createLocalToolDefinitionRenderer() : undefined;
	// Results in the same batch are not yet seen by the model: merge into the
	// visible set only at the next assistant message, so parallel searches do not dedupe each other.
	const visible = mode === "local" ? new Set<string>() : undefined;
	const pending = mode === "local" ? new Set<string>() : undefined;
	const projected: ToolSearchEntry[] = [];
	const loadedToolCallIds = new Set<string>();
	for (const originalEntry of entries) {
		let entry = originalEntry;
		if (pending && entry.kind === "message" && entry.message.role === "assistant") {
			for (const name of pending) visible!.add(name);
			pending.clear();
		}
		// Announcements are hidden only when the requested mode is off; a cleared
		// catalog or temporarily missing control tool must not rewrite sent bytes.
		if (hideAnnouncements && isToolSearchAnnouncementMetadata(entry.metadata)) continue;
		if (entry.kind === "attachment") {
			if (mode !== "off" && isToolSearchAnnouncementMetadata(entry.metadata)) {
				const content = renderToolSearchAnnouncement(
					entry.metadata?.toolSearchAnnouncement ?? NO_NAME_CHANGES,
					mode,
					entry.metadata?.toolSearchHiddenNames,
					entry.metadata?.toolSearchMcpDelta,
				);
				if (content !== entry.content) entry = { ...entry, content };
			}
		} else {
			const message = projectMessageIdentity(entry.message, mode, searchName);
			if (message !== entry.message) entry = { ...entry, message };
		}
		if (entry.kind === "attachment" || entry.message.role !== "toolResult") {
			projected.push(entry);
			continue;
		}
		const original = entry.message;
		const references = original.toolReferences ?? [];
		if (references.length === 0) {
			projected.push(entry);
			continue;
		}
		const successfulSearch = isToolSearchName(original.toolName) && !original.isError;
		const definitions: string[] = [];
		const alreadyLoaded = new Set<string>();
		const newlyLoaded = new Set<string>();
		const keptReferences: string[] = [];
		for (const reference of references) {
			const tool = strippedReferences.has(toolReferenceKey(original.toolCallId ?? "", reference))
				? undefined
				: catalog?.get(reference);
			if (tool && !renderDefinition) {
				// Native: keep the reference (canonical name when the catalog renames it).
				if (successfulSearch && original.toolCallId) loadedToolCallIds.add(original.toolCallId);
				keptReferences.push(tool.name);
				continue;
			}
			if (tool && renderDefinition) {
				if (successfulSearch && deferred.has(tool.name) && visible!.has(tool.name)) {
					alreadyLoaded.add(tool.name);
				} else {
					definitions.push(renderDefinition(tool));
					if (successfulSearch && deferred.has(tool.name)) newlyLoaded.add(tool.name);
				}
				if (successfulSearch) pending!.add(tool.name);
			}
			// References whose tool is gone (or mode off) are removed.
		}
		const fallbackText = (): string =>
			mode === "off"
				? "[Tool references removed - tool search not enabled]"
				: "[Tool references removed - tools no longer available]";
		const { toolReferences: _references, modelCallWrapper: _wrapper, ...rest } = original;
		let projectedMessage: ToolResultMessage;
		if (renderDefinition) {
			// Keep original (hook) text after the expanded definitions, in its recorded order.
			const content: ToolResultMessage["content"] = [];
			if (definitions.length) content.push(localDefinitionsBlock(definitions));
			if (Array.isArray(original.content)) content.push(...original.content);
			else if (original.content) content.push(original.content as never);
			if (newlyLoaded.size) content.push({ type: "text", text: localToolsLoadedReminder([...newlyLoaded]) });
			if (alreadyLoaded.size) {
				content.push({ type: "text", text: localToolsAlreadyLoadedReminder([...alreadyLoaded]) });
			}
			if (content.length === 0) content.push({ type: "text", text: fallbackText() });
			projectedMessage = { ...rest, content };
		} else if (mode === "native") {
			if (keptReferences.length > 0) {
				projectedMessage = { ...rest, toolReferences: keptReferences };
			} else {
				const content: ToolResultMessage["content"] = Array.isArray(original.content)
					? [...original.content]
					: original.content
						? [original.content as never]
						: [];
				if (content.length === 0) content.push({ type: "text", text: fallbackText() });
				projectedMessage = { ...rest, content };
			}
		} else {
			const content: ToolResultMessage["content"] = Array.isArray(original.content)
				? [...original.content]
				: original.content
					? [original.content as never]
					: [];
			if (content.length === 0) content.push({ type: "text", text: fallbackText() });
			projectedMessage = { ...rest, content };
		}
		projected.push({ ...entry, message: projectedMessage });
	}
	return { entries: projected, loadedToolCallIds };
}

/** Hidden names are a loose field: only strings present in the announcement's removedNames survive. */
export function parseToolSearchHiddenNames(
	value: unknown,
	announcement: { removedNames: readonly string[] },
): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const removed = new Set(announcement.removedNames);
	const names = value.filter((name): name is string => typeof name === "string" && removed.has(name));
	return names.length ? names : undefined;
}

export function compareMcpState(left: ToolSearchMcpState | undefined, right: ToolSearchMcpState | undefined): boolean {
	const leftNeedsAuth = left?.needsAuth ?? [];
	const rightNeedsAuth = right?.needsAuth ?? [];
	if (JSON.stringify(left?.pending ?? []) !== JSON.stringify(right?.pending ?? [])) return false;
	if (JSON.stringify(leftNeedsAuth) !== JSON.stringify(rightNeedsAuth)) return false;
	return JSON.stringify(left?.failed ?? []) === JSON.stringify(right?.failed ?? []);
}
