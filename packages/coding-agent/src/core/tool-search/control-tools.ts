/**
 * Built-in control tools for tool search: `ToolSearch` (exposed as
 * `LocalToolSearch` in local mode by the request projection) and the
 * `DeferredToolCall` wrapper.
 */

import { Type } from "typebox";
import type { ToolDefinition } from "../extensions/types.ts";
import {
	DEFERRED_TOOL_CALL_NAME,
	LOCAL_TOOL_SEARCH_NAME,
	TOOL_SEARCH_DEFAULT_RESULTS,
	TOOL_SEARCH_NAME,
	type ToolSearchExecutionContext,
	type ToolSearchLiveView,
} from "./contracts.ts";
import {
	DEFERRED_TOOL_CALL_DESCRIPTION,
	LOCAL_TOOL_SEARCH_DESCRIPTION,
	NATIVE_TOOL_SEARCH_DESCRIPTION,
	NO_MATCHING_TOOLS_MESSAGE,
	TOOL_SEARCH_QUERY_DESCRIPTION,
} from "./description.ts";
import { renderMcpSearchMiss } from "./mcp-diagnostics.ts";
import { searchTools, toModelVisibleMcpNamePart } from "./search.ts";

const MCP_SEARCH_WAIT_MS = 5_000;

const toolSearchParameters = Type.Object({
	query: Type.String({ description: TOOL_SEARCH_QUERY_DESCRIPTION }),
	max_results: Type.Optional(Type.Number({ description: "Maximum number of results to return (default: 5)" })),
});

const deferredToolCallParameters = Type.Object(
	{
		name: Type.String({ minLength: 1, description: "Exact deferred tool name." }),
		input: Type.Record(Type.String(), Type.Unknown(), {
			description: "Input object for the deferred tool, matching its loaded schema.",
		}),
	},
	{ additionalProperties: false },
);

export interface ToolSearchControlHost {
	/** Current execution context (mode, catalog, discovered, live view hooks). */
	context(): ToolSearchExecutionContext;
	/** Live view for search: current catalog, pending and failed MCP servers. */
	readLatest(): ToolSearchLiveView;
	waitForPending?(servers: readonly string[], timeoutMs: number, signal?: AbortSignal): Promise<void>;
	/** Rejection text recorded when this DeferredToolCall could not be resolved. */
	takeDeferredRejection?(toolCallId: string): string | undefined;
}

interface ToolSearchOutput {
	query: string;
	matches: string[];
	total_deferred_tools: number;
	pending_mcp_servers?: string[];
	failed_mcp_servers?: readonly { name: string; errorCode?: string; error?: string }[];
}

export function createToolSearchControlDefinitions(host: ToolSearchControlHost): ToolDefinition[] {
	const toolSearch: ToolDefinition = {
		name: TOOL_SEARCH_NAME,
		label: "ToolSearch",
		description: NATIVE_TOOL_SEARCH_DESCRIPTION,
		promptSnippet: "Search deferred tools and load their full definitions on demand",
		parameters: toolSearchParameters,
		aliases: [LOCAL_TOOL_SEARCH_NAME],
		execute: async (_toolCallId, params, signal) => {
			const { query, max_results } = params as { query: string; max_results?: number };
			const limit = max_results ?? TOOL_SEARCH_DEFAULT_RESULTS;
			const context = host.context();
			if (!context.enabled) throw new Error("ToolSearch is not enabled for this request.");
			const read = (): ToolSearchLiveView =>
				context.readLatest?.() ?? host.readLatest() ?? { catalog: context.catalog, pending: [], failed: [] };
			let view = read();
			let matches = searchTools(query, view.catalog, limit);
			const selected = /^select:/i.test(query)
				? query
						.slice(7)
						.split(",")
						.map((name) => name.trim())
						.filter(Boolean)
				: [];
			const missing = selected.filter((name) => searchTools(`select:${name}`, view.catalog).length === 0);
			if (matches.length === 0 || missing.length > 0) {
				view = read();
				const target = missing.length ? missing.join(" ") : query;
				const explicit = [...target.matchAll(/mcp__([a-zA-Z0-9._-]+?)(?:__|(?=[^a-zA-Z0-9._-]|$))/g)].map(
					(match) => match[1]!,
				);
				for (const match of target.matchAll(/(?:^|[\s,:"'`(])([a-zA-Z0-9][a-zA-Z0-9._-]*?)__/g)) {
					explicit.push(match[1]!);
				}
				const known = [
					...view.pending,
					...view.failed.map((server) => server.name),
					...view.catalog.flatMap((tool) => (tool.mcp ? [tool.mcp.serverName] : [])),
				];
				for (const name of known) {
					const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
					if (new RegExp(`(?:^|[^a-zA-Z0-9_.-])${escaped}(?=$|[^a-zA-Z0-9_.-]|__)`, "i").test(target)) {
						explicit.push(name);
					}
				}
				const pending = view.pending.filter(
					(name) =>
						explicit.length === 0 ||
						explicit.includes(name) ||
						explicit.includes(toModelVisibleMcpNamePart(name)),
				);
				const unresolved = selected.length
					? selected.some((name) => searchTools(`select:${name}`, view.catalog).length === 0)
					: searchTools(query, view.catalog, limit).length === 0;
				if (unresolved && pending.length) {
					await host.waitForPending?.(pending, MCP_SEARCH_WAIT_MS, signal);
					signal?.throwIfAborted();
					view = read();
				}
				matches = searchTools(query, view.catalog, limit);
			}
			const output: ToolSearchOutput = {
				query,
				matches,
				total_deferred_tools: view.catalog.filter((tool) => tool.deferred).length,
				...(matches.length === 0 && view.pending.length ? { pending_mcp_servers: [...view.pending] } : {}),
				...(matches.length === 0 && view.failed.length ? { failed_mcp_servers: view.failed } : {}),
			};
			const text = matches.length
				? `Loaded definitions: ${matches.join(", ")}`
				: output.pending_mcp_servers || output.failed_mcp_servers
					? renderMcpSearchMiss({
							pending: output.pending_mcp_servers ?? [],
							failed: output.failed_mcp_servers ?? [],
						})
					: NO_MATCHING_TOOLS_MESSAGE;
			return {
				content: matches.length ? [] : [{ type: "text", text }],
				details: output,
				...(matches.length ? { toolReferences: matches } : {}),
			};
		},
	};

	const deferredToolCall: ToolDefinition = {
		name: DEFERRED_TOOL_CALL_NAME,
		label: "DeferredToolCall",
		description: DEFERRED_TOOL_CALL_DESCRIPTION,
		promptSnippet: "Call a deferred tool after loading its definition",
		parameters: deferredToolCallParameters,
		execute: async (toolCallId) => {
			const rejection = host.takeDeferredRejection?.(toolCallId);
			if (rejection !== undefined) {
				return {
					content: [{ type: "text", text: rejection }],
					details: { result: false, errorCode: 1 },
					isError: true,
				};
			}
			throw new Error("DeferredToolCall must be resolved before tool execution.");
		},
	};

	return [toolSearch, deferredToolCall];
}

export { LOCAL_TOOL_SEARCH_DESCRIPTION };
