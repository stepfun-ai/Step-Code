/**
 * Tool search / deferred tool loading contracts.
 *
 * Ported from ZCode's ToolSearch design: deferred tools stay registered with
 * full definitions but are kept out of the provider tool list; a search tool
 * returns tool references, local request projection expands those references
 * into `<functions>` text, and the model invokes deferred tools through the
 * `DeferredToolCall` wrapper, which the session resolves into the real target
 * tool before hooks, permissions and execution run.
 */

import type { Message } from "@step-harness/providers";

export const TOOL_SEARCH_NAME = "ToolSearch";
export const LOCAL_TOOL_SEARCH_NAME = "LocalToolSearch";
export const DEFERRED_TOOL_CALL_NAME = "DeferredToolCall";
export const TOOL_SEARCH_DEFAULT_RESULTS = 5;
/** ZCode-compatible custom message type for persisted tool-search announcements. */
export const TOOL_SEARCH_ANNOUNCEMENT_TYPE = "step-tool-search-announcement";

export const ToolSearchModeSchema = ["off", "auto", "local", "native"] as const;
export type ToolSearchMode = (typeof ToolSearchModeSchema)[number];
export type ResolvedToolSearchMode = Exclude<ToolSearchMode, "auto">;

export function isToolSearchName(name: string | undefined): boolean {
	return name === TOOL_SEARCH_NAME || name === LOCAL_TOOL_SEARCH_NAME;
}

export function toolSearchNameForMode(mode: ResolvedToolSearchMode): string {
	return mode === "local" ? LOCAL_TOOL_SEARCH_NAME : TOOL_SEARCH_NAME;
}

/** Provider capability for native deferred loading. */
export interface ToolSearchCapability {
	/** Whether the provider protocol accepts native deferred tool definitions / references. */
	readonly protocolSupported: boolean;
	/** Whether `auto` should prefer native mode when the protocol supports it. */
	readonly defaultEnabled: boolean;
}

/** MCP server identity of a deferred MCP tool. */
export interface ToolSearchMcpPresentation {
	readonly serverName: string;
	readonly toolName: string;
	readonly pluginId?: string;
}

/** Tool metadata that participates in exposure and search. */
export interface ToolSearchMetadata {
	readonly aliases?: readonly string[];
	readonly searchHint?: string;
	readonly mcpPresentation?: ToolSearchMcpPresentation;
	readonly shouldDefer?: boolean;
	readonly alwaysLoad?: boolean;
}

export interface ToolSearchMcpFailure {
	readonly name: string;
	readonly errorCode?: string;
	readonly error?: string;
}

export interface ToolSearchMcpState {
	readonly pending: readonly string[];
	readonly needsAuth?: readonly string[];
	readonly failed: readonly ToolSearchMcpFailure[];
}

export interface ToolSearchRetractionCause {
	readonly name: string;
	readonly cause: string;
}

/** One searchable tool in the session catalog. */
export interface ToolSearchCandidate {
	readonly name: string;
	readonly aliases?: readonly string[];
	readonly description?: string;
	readonly searchHint?: string;
	readonly mcp?: ToolSearchMcpPresentation;
	readonly deferred: boolean;
}

/** A tool definition as seen by exposure and request projection. */
export interface ToolSearchToolContract extends ToolSearchMetadata {
	readonly name: string;
	readonly description?: string;
	/** JSON-Schema-compatible parameter schema. */
	readonly inputSchema: unknown;
	readonly providerNative?: boolean;
	readonly strict?: boolean;
	readonly deferLoading?: boolean;
}

/** Persistent delta recorded on a tool-search announcement message. */
export interface ToolSearchAnnouncementDelta {
	readonly addedNames: readonly string[];
	readonly removedNames: readonly string[];
	readonly readdedNames: readonly string[];
}

export interface ToolSearchMcpDelta {
	readonly mcp?: ToolSearchMcpState;
	readonly retractedTools?: readonly ToolSearchRetractionCause[];
	readonly restoredNames?: readonly string[];
}

export interface ToolSearchEntryMetadata {
	readonly toolSearchAnnouncement?: ToolSearchAnnouncementDelta;
	readonly toolSearchHiddenNames?: readonly string[];
	readonly toolSearchMcpDelta?: ToolSearchMcpDelta;
	readonly compactBoundary?: {
		readonly boundaryId?: string;
		readonly preCompactDiscoveredTools?: readonly string[];
	};
	/** Delivery facts carried by a compaction boundary for native mode. */
	readonly toolSearchDelivery?: ToolSearchDelivery;
}

export interface ToolSearchAnnouncementDetails extends ToolSearchEntryMetadata {
	readonly version: 1;
}

/** Tool-search facts carried by a compaction boundary message. */
export interface CompactionToolSearchMetadata {
	readonly boundaryId?: string;
	readonly preCompactDiscoveredTools?: readonly string[];
	readonly toolSearchDelivery?: ToolSearchDelivery;
}

/** Attachment-like entry: a hidden announcement rendered as a system reminder. */
export interface ToolSearchAttachmentEntry {
	readonly kind: "attachment";
	/** Raw body, without the `<system-reminder>` wrapper. */
	readonly content: string;
	readonly timestamp?: number;
	readonly metadata?: ToolSearchEntryMetadata;
}

/** One deferred-tool definition recorded when a native request delivers it. */
export interface ToolSearchDeliveryRecord {
	readonly tool: {
		readonly name: string;
		readonly description?: string;
		readonly inputSchema: unknown;
		readonly strict?: boolean;
	};
	readonly mcp?: { readonly serverName: string; readonly toolName: string };
}

/** Definitions and stripped references committed with a native-mode request. */
export interface ToolSearchDelivery {
	readonly definitions: readonly ToolSearchDeliveryRecord[];
	readonly strippedReferences: readonly { readonly toolCallId: string; readonly toolName: string }[];
}

export interface ToolSearchMessageEntry {
	readonly kind: "message";
	readonly message: Message;
	readonly metadata?: ToolSearchEntryMetadata;
	/** Native-mode delivery facts recorded on an assistant entry of the request. */
	readonly toolSearchDelivery?: ToolSearchDelivery;
}

export type ToolSearchEntry = ToolSearchMessageEntry | ToolSearchAttachmentEntry;

export interface ToolSearchLiveView {
	readonly catalog: readonly ToolSearchCandidate[];
	readonly pending: readonly string[];
	readonly failed: readonly ToolSearchMcpFailure[];
}

export interface ToolSearchExecutionContext {
	readonly mode: ResolvedToolSearchMode;
	readonly enabled: boolean;
	readonly catalog: readonly ToolSearchCandidate[];
	readonly discovered: ReadonlySet<string>;
	readonly readLatest?: () => ToolSearchLiveView;
	readonly waitForPending?: (servers: readonly string[], timeoutMs: number, signal?: AbortSignal) => Promise<void>;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
