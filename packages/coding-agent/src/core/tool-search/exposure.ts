/**
 * Tool exposure: mode resolution, request tool filtering, deferred-tool
 * announcement generation. Ported from ZCode's `tool/search/exposure.ts`.
 */

import {
	DEFERRED_TOOL_CALL_NAME,
	LOCAL_TOOL_SEARCH_NAME,
	type ResolvedToolSearchMode,
	TOOL_SEARCH_NAME,
	type ToolSearchAnnouncementDetails,
	type ToolSearchCandidate,
	type ToolSearchCapability,
	type ToolSearchDelivery,
	type ToolSearchDeliveryRecord,
	type ToolSearchEntry,
	type ToolSearchExecutionContext,
	type ToolSearchMcpState,
	type ToolSearchMode,
	type ToolSearchRetractionCause,
	type ToolSearchToolContract,
	toolSearchNameForMode,
} from "./contracts.ts";
import { LOCAL_TOOL_SEARCH_DESCRIPTION, renderToolSearchAnnouncement } from "./description.ts";
import {
	collectToolSearchDelivery,
	collectToolSearchHistory,
	projectToolReferences,
	toolReferenceKey,
} from "./history.ts";
import { compareMcpServerNames } from "./mcp-diagnostics.ts";

export function resolveToolSearchMode(
	input: { readonly capability?: ToolSearchCapability; readonly supportsToolCall?: boolean } = {},
	mode: ToolSearchMode = "off",
): ResolvedToolSearchMode {
	const capability = input.capability;
	if (mode === "off") return "off";
	if (mode === "native") {
		if (!capability?.protocolSupported)
			throw new Error("--toolsearch-mode native requires an Anthropic Messages provider.");
		return "native";
	}
	if (mode === "auto" && capability?.protocolSupported && capability.defaultEnabled) return "native";
	if (input.supportsToolCall !== false) return "local";
	if (mode === "local") throw new Error("--toolsearch-mode local requires a provider that supports tool calls.");
	return "off";
}

export function isDeferredTool(tool: ToolSearchToolContract): boolean {
	return (
		tool.name !== TOOL_SEARCH_NAME &&
		tool.name !== DEFERRED_TOOL_CALL_NAME &&
		tool.providerNative !== true &&
		tool.alwaysLoad !== true &&
		(tool.shouldDefer === true || tool.mcpPresentation !== undefined)
	);
}

export interface ToolSearchExposureInput {
	readonly capability?: ToolSearchCapability;
	readonly supportsToolCall?: boolean;
	readonly mode?: ToolSearchMode;
	readonly tools: readonly ToolSearchToolContract[];
	readonly entries: readonly ToolSearchEntry[];
	readonly mcp?: ToolSearchMcpState;
	/** Whether a name is still known to the registry (classifies hidden vs removed announcements). */
	readonly isRegistered?: (name: string) => boolean;
	/** Scope facts used only to classify retracted MCP tools in announcements. */
	readonly mcpSources?: Readonly<Record<string, string>>;
	readonly deniedTools?: readonly string[];
}

export type ToolSearchExposureReason =
	| "provider_disabled"
	| "tool_unavailable"
	| "no_deferred_tools"
	| ResolvedToolSearchMode;

export interface ToolSearchExposure {
	readonly tools: ToolSearchToolContract[];
	readonly entries: ToolSearchEntry[];
	readonly loadedToolCallIds: ReadonlySet<string>;
	readonly enabled: boolean;
	readonly context: ToolSearchExecutionContext;
	readonly reason: ToolSearchExposureReason;
	readonly delivery?: ToolSearchDelivery;
}

function resolveToolSearchCatalog(
	input: ToolSearchExposureInput,
	preCompactDiscoveredTools: ReadonlySet<string>,
	hasRetainedDefinitions = false,
) {
	const requestedMode = resolveToolSearchMode(
		{ capability: input.capability, supportsToolCall: input.supportsToolCall },
		input.mode,
	);
	let hasConfiguredDeferred = false;
	const catalog: ToolSearchCandidate[] = input.tools
		.filter((tool) => requestedMode === "local" || tool.name !== DEFERRED_TOOL_CALL_NAME)
		.map((tool) => {
			const configuredDeferred = isDeferredTool(tool);
			hasConfiguredDeferred ||= configuredDeferred;
			return {
				name: tool.name,
				aliases: tool.aliases,
				description: tool.description,
				searchHint: tool.searchHint,
				mcp: tool.mcpPresentation,
				deferred: configuredDeferred && !(requestedMode === "local" && preCompactDiscoveredTools.has(tool.name)),
			} satisfies ToolSearchCandidate;
		});
	const deferred = new Set(catalog.filter((tool) => tool.deferred).map((tool) => tool.name));
	const controlsAvailable =
		catalog.some((tool) => tool.name === TOOL_SEARCH_NAME) &&
		(requestedMode !== "local" || catalog.some((tool) => tool.name === DEFERRED_TOOL_CALL_NAME));
	// 全部提升后仍需要控制入口处理后续目录变化，不能用剩余 deferred 数量关闭 Local。
	const enabled =
		requestedMode !== "off" &&
		(hasConfiguredDeferred ||
			Boolean(input.mcp?.pending.length) ||
			(requestedMode === "native" && hasRetainedDefinitions)) &&
		controlsAvailable;
	const mode: ResolvedToolSearchMode = enabled ? requestedMode : "off";
	return {
		catalog,
		controlsAvailable,
		deferred,
		enabled,
		requestedMode,
		mode,
		reason: (enabled
			? mode
			: requestedMode === "off"
				? "provider_disabled"
				: !controlsAvailable
					? "tool_unavailable"
					: "no_deferred_tools") as ToolSearchExposureReason,
	};
}

function sameDeliveryRecord(left: ToolSearchDeliveryRecord | undefined, right: ToolSearchDeliveryRecord): boolean {
	if (!left) return false;
	if (left.tool.name !== right.tool.name) return false;
	if (left.tool.description !== right.tool.description) return false;
	if (left.tool.strict !== right.tool.strict) return false;
	if (JSON.stringify(left.tool.inputSchema) !== JSON.stringify(right.tool.inputSchema)) return false;
	if ((left.mcp === undefined) !== (right.mcp === undefined)) return false;
	if (left.mcp && right.mcp) {
		return left.mcp.serverName === right.mcp.serverName && left.mcp.toolName === right.mcp.toolName;
	}
	return true;
}

export function buildToolExposure(input: ToolSearchExposureInput): ToolSearchExposure {
	const { discovered, preCompactDiscoveredTools } = collectToolSearchHistory(input.entries);
	const history = collectToolSearchDelivery(input.entries);
	const { catalog, deferred, enabled, mode, reason, requestedMode } = resolveToolSearchCatalog(
		input,
		preCompactDiscoveredTools,
		history.retained.size > 0,
	);
	const native =
		resolveToolSearchMode({ capability: input.capability, supportsToolCall: input.supportsToolCall }, input.mode) ===
		"native";
	const stripped = new Set(history.stripped.keys());
	const deliveryDefinitions: ToolSearchDeliveryRecord[] = [];
	const strippedReferences: { toolCallId: string; toolName: string }[] = [];
	if (native) {
		discovered.clear();
		for (const name of preCompactDiscoveredTools) discovered.add(name);
		for (const reference of history.references) {
			const key = toolReferenceKey(reference.toolCallId, reference.toolName);
			if (stripped.has(key)) continue;
			const tool = input.tools.find((tool) => tool.name === reference.toolName);
			if (!tool && !history.retained.has(reference.toolName)) {
				stripped.add(key);
				strippedReferences.push(reference);
				continue;
			}
			discovered.add(reference.toolName);
		}
	}
	// 没有引用的 MCP 记录即常驻记录；Map 保持首次记录的顺序。
	const resident = [...history.definitions.values()].filter(
		({ tool, mcp }) => mcp !== undefined && !history.retained.has(tool.name),
	);
	const residentByName = new Map(resident.map((record) => [record.tool.name, record.tool]));
	const tools: ToolSearchToolContract[] = input.tools
		.filter((tool) => {
			if (tool.name === TOOL_SEARCH_NAME) return enabled;
			if (tool.name === DEFERRED_TOOL_CALL_NAME) return mode === "local";
			return mode === "off" || !deferred.has(tool.name) || (mode === "native" && discovered.has(tool.name));
		})
		.map((tool) => {
			const { deferLoading: _previous, ...contract } = tool;
			if (mode === "local" && tool.name === TOOL_SEARCH_NAME) {
				return {
					...contract,
					name: LOCAL_TOOL_SEARCH_NAME,
					description: LOCAL_TOOL_SEARCH_DESCRIPTION,
				};
			}
			if (mode === "native" && deferred.has(tool.name)) {
				return { ...contract, ...history.retained.get(tool.name)?.tool, deferLoading: true };
			}
			// 常驻 MCP 定义在首次交付时冻结。
			const frozen = native ? residentByName.get(tool.name) : undefined;
			if (!frozen) return contract;
			const { description: _description, inputSchema: _inputSchema, strict: _strict, ...rest } = contract;
			return { ...rest, ...frozen };
		});
	if (native) {
		// 离开的常驻工具按记录顺序放回前一个仍在请求中的常驻工具之后。
		const isMcp = (name: string) =>
			history.definitions.get(name)?.mcp !== undefined ||
			input.tools.find((tool) => tool.name === name)?.mcpPresentation !== undefined;
		resident.forEach(({ tool }, index) => {
			if (tools.some((current) => current.name === tool.name) || input.isRegistered?.(tool.name)) return;
			let at = -1;
			for (let previous = index - 1; previous >= 0 && at === -1; previous--) {
				at = tools.findIndex((current) => current.name === resident[previous]!.tool.name);
			}
			if (at === -1) {
				const first = tools.findIndex((current) => isMcp(current.name));
				at = (first === -1 ? tools.length : first) - 1;
			}
			tools.splice(at + 1, 0, { ...tool });
		});
	}
	if (mode === "native") {
		const insertionIndex = Math.max(tools.length - 1, 0);
		const departed: ToolSearchToolContract[] = [];
		for (const { tool } of history.retained.values()) {
			if (!tools.some((current) => current.name === tool.name)) {
				departed.push({ ...tool, deferLoading: true });
			}
		}
		tools.splice(insertionIndex, 0, ...departed);
	}
	if (native) {
		const referenced = new Set(
			history.references
				.filter((reference) => !stripped.has(toolReferenceKey(reference.toolCallId, reference.toolName)))
				.map((reference) => reference.toolName),
		);
		for (const tool of tools) {
			const previous = history.definitions.get(tool.name);
			const mcp = tool.mcpPresentation;
			// deferred 工具只记录被引用的定义；compact 携带的名称没有引用，不算已交付。
			// 常驻 MCP 只在首次出现时记录，之后发送冻结的定义。
			if (deferred.has(tool.name) ? !referenced.has(tool.name) : !mcp || previous) continue;
			const definition: ToolSearchDeliveryRecord = {
				tool: {
					name: tool.name,
					...(tool.description === undefined ? {} : { description: tool.description }),
					inputSchema: tool.inputSchema,
					...(tool.strict === undefined ? {} : { strict: tool.strict }),
				},
				...(mcp ? { mcp: { serverName: mcp.serverName, toolName: mcp.toolName } } : {}),
			};
			if (!sameDeliveryRecord(previous, definition)) deliveryDefinitions.push(definition);
		}
	}
	const projection = projectToolReferences(
		input.entries,
		mode,
		mode === "local" ? [...input.tools, ...tools] : tools,
		deferred,
		requestedMode === "off",
		native ? stripped : undefined,
	);
	const context: ToolSearchExecutionContext = { enabled, mode, catalog, discovered };
	const hasDelivery = deliveryDefinitions.length > 0 || strippedReferences.length > 0;
	return {
		tools,
		entries: projection.entries,
		loadedToolCallIds: projection.loadedToolCallIds,
		enabled,
		context,
		reason,
		...(hasDelivery ? { delivery: { definitions: deliveryDefinitions, strippedReferences } } : {}),
	};
}

/** Announcement produced for persistence as a hidden custom message. */
export interface ToolSearchAnnouncementMessage {
	readonly content: string;
	readonly details: ToolSearchAnnouncementDetails;
}

function sameMcpStatus(left: ToolSearchMcpState | undefined, right: ToolSearchMcpState | undefined): boolean {
	if (JSON.stringify(left?.pending ?? []) !== JSON.stringify(right?.pending ?? [])) return false;
	if (JSON.stringify(left?.needsAuth ?? []) !== JSON.stringify(right?.needsAuth ?? [])) return false;
	return JSON.stringify(left?.failed ?? []) === JSON.stringify(right?.failed ?? []);
}

/**
 * Build the append-only deferred-tool announcement from persisted history.
 * Returns undefined when nothing changed.
 */
export function buildToolSearchAnnouncement(
	input: ToolSearchExposureInput,
	compactDiscoveredTools?: ReadonlySet<string>,
): ToolSearchAnnouncementMessage | undefined {
	// Off needs no announcement and promotion facts: keep the off path from scanning.
	if (
		resolveToolSearchMode({ capability: input.capability, supportsToolCall: input.supportsToolCall }, input.mode) ===
		"off"
	)
		return undefined;
	const announced = new Set<string>();
	const listed = new Set<string>();
	const retracted = new Set<string>();
	let previousMcp: ToolSearchMcpState | undefined;
	const preCompactDiscoveredTools = new Set(compactDiscoveredTools);
	for (const entry of input.entries) {
		for (const name of entry.metadata?.compactBoundary?.preCompactDiscoveredTools ?? []) {
			preCompactDiscoveredTools.add(name);
		}
		const delta = entry.metadata?.toolSearchAnnouncement;
		if (delta) {
			const readded = new Set(delta.readdedNames);
			for (const name of delta.addedNames) {
				announced.add(name);
				retracted.delete(name);
				if (!readded.has(name)) listed.add(name);
			}
			for (const name of delta.removedNames) announced.delete(name);
		}
		const mcpDelta = entry.metadata?.toolSearchMcpDelta;
		for (const item of mcpDelta?.retractedTools ?? []) retracted.add(item.name);
		for (const name of mcpDelta?.restoredNames ?? []) retracted.delete(name);
		if (mcpDelta?.mcp) previousMcp = mcpDelta.mcp;
	}
	const history = collectToolSearchDelivery(input.entries);
	const { deferred, mode, enabled, controlsAvailable } = resolveToolSearchCatalog(
		input,
		preCompactDiscoveredTools,
		history.retained.size > 0,
	);
	if (!controlsAvailable) return undefined;
	const names = enabled ? [...deferred].sort() : [];
	const addedNames = names.filter((name) => !announced.has(name) || !listed.has(name));
	const readdedNames = names.filter((name) => !announced.has(name) && listed.has(name));
	// deferred 转 alwaysLoad 后工具仍然可用，删除必须对照完整的当前作用域目录。
	const available = new Set(input.tools.map((tool) => tool.name));
	const removedNames = [...announced].filter((name) => !available.has(name)).sort();
	// 只能在生成时判断哪些删除只是本轮隐藏：之后 registry 会变，请求投影按记下的名称渲染。
	const hiddenNames = removedNames.filter((name) => input.isRegistered?.(name) === true);
	const compacting = compactDiscoveredTools !== undefined;
	const mcp: ToolSearchMcpState | undefined =
		input.mcp && !compacting
			? {
					pending: [...input.mcp.pending].sort(),
					...(input.mcp.needsAuth?.length ? { needsAuth: [...input.mcp.needsAuth].sort() } : {}),
					failed: [...input.mcp.failed].sort((left, right) => compareMcpServerNames(left.name, right.name)),
				}
			: undefined;
	const retractedTools: ToolSearchRetractionCause[] = [];
	if (!compacting) {
		for (const [name, definition] of history.definitions) {
			if (available.has(name) || retracted.has(name)) continue;
			const source = definition.mcp?.serverName;
			const serverClass = source && input.mcpSources ? (input.mcpSources[source] ?? "not_configured") : undefined;
			const cause = input.deniedTools?.includes(name)
				? "denied"
				: serverClass === "not_configured" || serverClass === "disabled"
					? serverClass
					: undefined;
			if (cause) retractedTools.push({ name, cause });
		}
	}
	retractedTools.sort((left, right) => left.name.localeCompare(right.name));
	const restoredNames = compacting
		? []
		: [...retracted].filter((name) => available.has(name) && !deferred.has(name)).sort();
	const statusChanged = mcp !== undefined && !sameMcpStatus(previousMcp, mcp);
	if (!addedNames.length && !removedNames.length && !statusChanged && !retractedTools.length && !restoredNames.length)
		return undefined;
	const delta = { addedNames, removedNames, readdedNames };
	const hasNameChanges = addedNames.length > 0 || removedNames.length > 0;
	const mcpDelta = {
		...(mcp ? { mcp } : {}),
		...(retractedTools.length ? { retractedTools } : {}),
		...(restoredNames.length ? { restoredNames } : {}),
	};
	return {
		content: renderToolSearchAnnouncement(delta, mode, hiddenNames, mcpDelta),
		details: {
			version: 1,
			...(hasNameChanges ? { toolSearchAnnouncement: delta } : {}),
			...(hiddenNames.length ? { toolSearchHiddenNames: hiddenNames } : {}),
			toolSearchMcpDelta: mcpDelta,
		},
	};
}

/** Name of the search tool a request in `mode` exposes to the model. */
export function exposedSearchToolName(mode: ResolvedToolSearchMode): string {
	return toolSearchNameForMode(mode);
}
