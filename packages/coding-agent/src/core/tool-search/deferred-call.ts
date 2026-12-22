/**
 * DeferredToolCall admission, ported from ZCode's `tool/deferred-call.ts`.
 *
 * Scheduling, streaming admission and execution share one resolution boundary:
 * a failing wrapper keeps its wrapper identity and never starts the target's
 * lifecycle (hooks, permissions, timeout).
 */

import type { ToolCall } from "@step-harness/providers";
import { DEFERRED_TOOL_CALL_NAME, isRecord, TOOL_SEARCH_NAME, type ToolSearchExecutionContext } from "./contracts.ts";

export interface DeferredToolCallInput {
	readonly name: string;
	readonly input: Record<string, unknown>;
}

export interface DeferredToolCallRejection {
	readonly message: string;
	readonly errorCode: number;
	readonly result: false;
}

export function parseDeferredToolCallInput(value: unknown): DeferredToolCallInput | undefined {
	if (!isRecord(value)) return undefined;
	for (const key of Object.keys(value)) {
		if (key !== "name" && key !== "input") return undefined;
	}
	if (typeof value.name !== "string" || value.name.length === 0) return undefined;
	if (!isRecord(value.input)) return undefined;
	return { name: value.name, input: value.input };
}

export interface DeferredToolCallRegistryLookup {
	readonly providerNative?: boolean;
}

export interface DeferredToolCallRegistry {
	get(name: string): DeferredToolCallRegistryLookup | undefined;
}

export function resolveDeferredToolCall<T extends ToolCall>(
	call: T,
	search: ToolSearchExecutionContext | undefined,
	registry: DeferredToolCallRegistry,
): { call: T; error?: DeferredToolCallRejection } {
	const original = call;
	if (original.name !== DEFERRED_TOOL_CALL_NAME) return { call };
	const reject = (message: string): { call: T; error: DeferredToolCallRejection } => ({
		call: original,
		error: { message, errorCode: 1, result: false },
	});
	if (
		!search?.enabled ||
		search.mode !== "local" ||
		!search.catalog.some((tool) => tool.name === DEFERRED_TOOL_CALL_NAME)
	)
		return reject("DeferredToolCall is not available for this request.");
	// Unparseable arguments stay with the loop's argument validation (as in ZCode,
	// where unparsed tool input is refused before admission).
	const parsed = parseDeferredToolCallInput(original.arguments);
	if (!parsed) return { call: original };
	const candidate = search.catalog.find((tool) => tool.name === parsed.name);
	const entry = registry.get(parsed.name);
	if (!candidate || !entry) return reject(`Tool not available in this request: ${parsed.name}`);
	if (
		parsed.name === TOOL_SEARCH_NAME ||
		parsed.name === DEFERRED_TOOL_CALL_NAME ||
		entry.providerNative === true ||
		!candidate.deferred
	) {
		return reject(
			`Call ${parsed.name} directly using its normal tool call; DeferredToolCall only accepts deferred tools.`,
		);
	}
	return {
		call: {
			...original,
			name: parsed.name,
			arguments: parsed.input,
			modelCallWrapper: DEFERRED_TOOL_CALL_NAME,
		},
	};
}
