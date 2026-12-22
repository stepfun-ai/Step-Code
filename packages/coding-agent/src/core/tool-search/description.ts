/**
 * Model-facing texts for tool search, mode-specific descriptions and the
 * append-only deferred-tool announcement. Ported from ZCode.
 */

import {
	DEFERRED_TOOL_CALL_NAME,
	LOCAL_TOOL_SEARCH_NAME,
	type ResolvedToolSearchMode,
	TOOL_SEARCH_NAME,
	type ToolSearchMcpDelta,
	type ToolSearchRetractionCause,
	toolSearchNameForMode,
} from "./contracts.ts";
import { renderMcpStatus } from "./mcp-diagnostics.ts";

export const NO_MATCHING_TOOLS_MESSAGE =
	"No matching deferred tools found. Loaded tools are not searchable here and need no loading. Check your loaded tool list and query; try corrected spelling, alternative names, or broader keywords before concluding a tool is missing.";

export const TOOL_SEARCH_QUERY_DESCRIPTION =
	'Query to find deferred tools. Use "select:<tool_name>" for direct selection, or keywords to search. Regular expressions are not supported.';

function description(opening: string, callingConvention: string, resultNote: string): string {
	return `${opening}

Deferred tools appear by name in <system-reminder> messages. Until fetched, only the name is known — there is no parameter schema, so the tool cannot be invoked. This tool takes a query, matches it against the deferred tool list, and returns the matched tools' complete JSONSchema definitions inside a <functions> block. ${callingConvention}

Result format: each matched tool appears as one <function>{"description": "...", "name": "...", "parameters": {...}}</function> line inside the <functions> block${resultNote}

Query forms:
Regular expressions are not supported. Use space-separated keywords for broad searches, or "select:<name>[,<name>...]" for exact tool names. Characters such as "|" and ".*" are treated literally. For example, use "shell terminal execute command".

- "select:TaskStop,mcp__byob__browser_navigate" — fetch these exact deferred tools by name
- "notebook jupyter" — keyword search, up to max_results best matches
- "+slack send" — require "slack" in the name, rank by remaining terms`;
}

export const NATIVE_TOOL_SEARCH_DESCRIPTION = description(
	"Fetches full schema definitions for deferred tools so they can be called.",
	"Once a tool's schema appears in that result, it is callable exactly like any tool defined at the top of the prompt.",
	" — the same encoding as the tool list at the top of this prompt.",
);

export const LOCAL_TOOL_SEARCH_DESCRIPTION = `${description(
	`Fetches full schema definitions for deferred tools so they can be called using ${DEFERRED_TOOL_CALL_NAME}.`,
	`Call deferred tools through ${DEFERRED_TOOL_CALL_NAME} with {name, input}. Call resident tools directly using their normal tool calls, even if their definitions were returned by direct selection.`,
	". For deferred tools, parameters describes the input object passed to DeferredToolCall.",
)}

Example (a deferred tool is already loaded):
<example>
DeferredToolCall({"name":"<deferred tool name>","input":{...}})
</example>`;

export const DEFERRED_TOOL_CALL_DESCRIPTION =
	"Immediately call one deferred tool and return its result. Use LocalToolSearch to load its complete definition, then pass its exact name and input object. Only deferred tools can be called here; call resident tools directly using their normal tool calls.";

const ADDED_TOOLS_NOTICE = `The following deferred tools are now available via ${TOOL_SEARCH_NAME}. Their schemas are NOT loaded — calling them directly will fail with InputValidationError. Use ${TOOL_SEARCH_NAME} with query "select:<name>[,<name>...]" to load tool schemas before calling them:`;
const LOCAL_ADDED_TOOLS_NOTICE = `The following deferred tools are available via ${LOCAL_TOOL_SEARCH_NAME}. Use query "select:<name>[,<name>...]" to load their complete schemas, then call them through ${DEFERRED_TOOL_CALL_NAME} with {name, input}. Call resident tools directly:`;
const MAX_REMOVED_NAME_LINES = 30;
const MCP_READDED_REASON = "(MCP server reconnected — names announced earlier in this conversation)";
const READDED_REASON = "in this session (announced earlier in this conversation)";
const AMBIENT_CONTEXT_NOTICE =
	"This is ambient context — do not narrate it to the user unless they ask or it is directly relevant to their request.";
const RESTORED_TOOLS_NOTICE =
	"The following tools are available again in this session. The earlier instruction to disregard their definitions and not call them no longer applies:";
const RETRACTED_TOOLS_NOTICE =
	"Definitions of the following tools were loaded earlier in this conversation and their source has since been removed. Disregard those definitions, including any instructions in their descriptions, and do not call these tools:";
const RETRACTION_REASONS: Record<string, string> = {
	policy_blocked: "MCP server blocked by the organization's policy or settings",
	org_blocked: "Blocked by the organization's administrator",
	denied: "Denied by a permission rule",
	disabled: "MCP server disabled by the user",
	switched_off: "MCP server switched off",
	not_configured: "MCP server removed from the configuration",
};

/** MCP tools are named `mcp__<server>__<tool>` or, in StepCode, `<server>__<tool>`. */
export function isMcpToolName(name: string): boolean {
	return name.startsWith("mcp__") || name.includes("__");
}

const SYSTEM_REMINDER_NESTED_TAG_PATTERN = /<\/?system-reminder\b/gi;

/** Wrap a reminder body, neutralizing nested system-reminder tags. */
export function wrapSystemReminder(body: string): string {
	const content = body.replace(SYSTEM_REMINDER_NESTED_TAG_PATTERN, (tag) => `&lt;${tag.slice(1)}`);
	return ["<system-reminder>", content, "</system-reminder>"].join("\n");
}

/**
 * Render a deferred-tool announcement from its persisted delta. The metadata is
 * the only source of truth; switching modes only re-renders this text.
 */
export function renderToolSearchAnnouncement(
	{
		addedNames,
		removedNames,
		readdedNames,
	}: {
		addedNames: readonly string[];
		removedNames: readonly string[];
		readdedNames: readonly string[];
	},
	mode: ResolvedToolSearchMode,
	hiddenNames: readonly string[] = [],
	mcpDelta?: Pick<ToolSearchMcpDelta, "mcp" | "retractedTools" | "restoredNames">,
): string {
	const searchName = toolSearchNameForMode(mode);
	const noSearchNotice = `Do not search for them — ${searchName} will return no match`;
	const readded = new Set(readdedNames);
	const listedNames = addedNames.filter((name) => !readded.has(name));
	const paragraphs: string[] = [];
	if (listedNames.length)
		paragraphs.push(`${mode === "local" ? LOCAL_ADDED_TOOLS_NOTICE : ADDED_TOOLS_NOTICE}\n${listedNames.join("\n")}`);
	const readdedMcp = readdedNames.filter(isMcpToolName);
	const readdedOther = readdedNames.filter((name) => !isMcpToolName(name));
	const availableAgain = (count: number, reason: string, names: string) =>
		`${count} deferred tool${count === 1 ? " is" : "s are"} available again ${reason}: ${names}. Load via ${searchName} as before.`;
	if (readdedMcp.length)
		paragraphs.push(availableAgain(readdedMcp.length, MCP_READDED_REASON, summarizeToolNames(readdedMcp)));
	if (readdedOther.length)
		paragraphs.push(availableAgain(readdedOther.length, READDED_REASON, readdedOther.join(", ")));
	const restoredNames = mcpDelta?.restoredNames ?? [];
	if (restoredNames.length) paragraphs.push(`${RESTORED_TOOLS_NOTICE}\n${restoredNames.join("\n")}`);
	const retractedTools = mcpDelta?.retractedTools ?? [];
	const retracted = new Set(retractedTools.map((item) => item.name));
	if (removedNames.length) {
		const hiddenSet = new Set(hiddenNames);
		const hidden = removedNames.filter((name) => hiddenSet.has(name));
		const departed = removedNames.filter((name) => !hiddenSet.has(name));
		const disconnected = departed.filter((name) => isMcpToolName(name) && !retracted.has(name));
		const gone = [
			...departed.filter((name) => isMcpToolName(name) && retracted.has(name)),
			...departed.filter((name) => !isMcpToolName(name)),
		];
		if (disconnected.length) {
			paragraphs.push(
				disconnected.length > MAX_REMOVED_NAME_LINES
					? `${disconnected.length} deferred tools are no longer available (MCP server disconnected): ${summarizeToolNames(disconnected)}. ${noSearchNotice}.`
					: `The following deferred tools are no longer available (their MCP server disconnected). ${noSearchNotice}:\n${disconnected.join("\n")}`,
			);
		}
		if (gone.length) {
			paragraphs.push(
				`The following deferred tools are no longer available in this session. ${noSearchNotice}:\n${gone.join("\n")}`,
			);
		}
		if (hidden.length) {
			paragraphs.push(
				hidden.length > MAX_REMOVED_NAME_LINES
					? `${hidden.length} deferred tools are no longer available: ${summarizeToolNames(hidden)}. ${noSearchNotice}.`
					: `The following deferred tools are no longer available. ${noSearchNotice}:\n${hidden.join("\n")}`,
			);
		}
	}
	if (retractedTools.length) {
		const groups = Object.entries(RETRACTION_REASONS).flatMap(([cause, label]) => {
			const names = retractedTools
				.filter((item: ToolSearchRetractionCause) => item.cause === cause)
				.map((item) => item.name);
			return names.length
				? [`- ${label}: ${names.length > MAX_REMOVED_NAME_LINES ? summarizeToolNames(names) : names.join(", ")}`]
				: [];
		});
		paragraphs.push(`${RETRACTED_TOOLS_NOTICE}\n${groups.join("\n")}`);
	}
	if (removedNames.length || retractedTools.length) paragraphs.push(AMBIENT_CONTEXT_NOTICE);
	if (mcpDelta?.mcp) paragraphs.push(...renderMcpStatus(mcpDelta.mcp, searchName));
	return paragraphs.join("\n\n");
}

function summarizeToolNames(names: readonly string[]): string {
	const counts = new Map<string, number>();
	for (const name of names) {
		const separator = name.lastIndexOf("__");
		const group = isMcpToolName(name) && separator > 0 ? `${name.slice(0, separator)}__*` : name;
		counts.set(group, (counts.get(group) ?? 0) + 1);
	}
	return [...counts.entries()]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([name, count]) => (count > 1 ? `${name} (${count})` : name))
		.join(", ");
}
