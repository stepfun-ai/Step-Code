/**
 * Local-mode projection helpers: definition rendering and inline reminders
 * (ported from ZCode's `tool/search/local-projection.ts`).
 */

import { DEFERRED_TOOL_CALL_NAME, type ToolSearchToolContract } from "./contracts.ts";
import { wrapSystemReminder } from "./description.ts";

// Encoding is reused within one request only; the next request reads the
// current definitions, never a stale schema.
export function createLocalToolDefinitionRenderer(): (tool: ToolSearchToolContract) => string {
	const definitions = new Map<ToolSearchToolContract, string>();
	return (tool) => {
		let definition = definitions.get(tool);
		if (definition === undefined) {
			definition = `<function>${JSON.stringify({
				description: tool.description ?? "",
				name: tool.name,
				parameters: tool.inputSchema,
			})}</function>`;
			definitions.set(tool, definition);
		}
		return definition;
	};
}

export function localToolsAlreadyLoadedReminder(names: readonly string[]): string {
	return wrapSystemReminder(
		`Tool definitions already available in this conversation: ${names.join(", ")}. Use ${DEFERRED_TOOL_CALL_NAME} with {name, input} to execute these tools. Searching again does not execute them.`,
	);
}

export function localToolsLoadedReminder(names: readonly string[]): string {
	const action = names.length === 1 ? "Call it now" : "Call them now";
	return wrapSystemReminder(
		`Loaded: ${names.join(", ")}. ${action} with ${DEFERRED_TOOL_CALL_NAME} {"name":"<tool name>","input":{...}}, using the exact tool name and filling input according to its schema above. No additional LocalToolSearch is needed before calling these tools.`,
	);
}
