import type { AgentMessage } from "@step-harness/agent-core";
import type { AssistantMessage, ToolCall, ToolResultMessage, UserMessage } from "@step-harness/providers";
import { describe, expect, it } from "vitest";
import { convertToLlm } from "../src/core/messages.ts";
import {
	agentMessagesToToolSearchEntries,
	buildToolExposure,
	buildToolSearchAnnouncement,
	compactToolSearchDelivery,
	createToolSearchControlDefinitions,
	DEFERRED_TOOL_CALL_NAME,
	LOCAL_TOOL_SEARCH_NAME,
	parseToolSearchAnnouncementDetails,
	parseToolSearchHiddenNames,
	resolveDeferredToolCall,
	resolveToolSearchMode,
	searchTools,
	TOOL_SEARCH_ANNOUNCEMENT_TYPE,
	TOOL_SEARCH_NAME,
	type ToolSearchCandidate,
	type ToolSearchDelivery,
	type ToolSearchEntry,
	type ToolSearchExecutionContext,
	type ToolSearchMode,
	type ToolSearchToolContract,
	toolSearchEntriesToMessages,
} from "../src/core/tool-search/index.ts";

function tool(name: string, overrides: Partial<ToolSearchToolContract> = {}): ToolSearchToolContract {
	return {
		name,
		description: `${name} tool`,
		inputSchema: { type: "object", properties: { value: { type: "number" } }, required: ["value"] },
		...overrides,
	};
}

const controls: ToolSearchToolContract[] = [
	tool(TOOL_SEARCH_NAME, { description: "native search", alwaysLoad: true }),
	tool(DEFERRED_TOOL_CALL_NAME, { description: "call deferred", alwaysLoad: true }),
];

const catalogTools: ToolSearchToolContract[] = [
	...controls,
	tool("read_file", { alwaysLoad: true }),
	tool("subagent", { shouldDefer: true, description: "Delegate a task to a subagent" }),
	tool("cron_create", { shouldDefer: true, searchHint: "schedule recurring or one-shot prompt" }),
	tool("github__search_repos", {
		mcpPresentation: { serverName: "github", toolName: "search_repos" },
		description: "Search repositories",
	}),
	tool("github__create_issue", {
		mcpPresentation: { serverName: "github", toolName: "create_issue" },
		description: "Create an issue",
	}),
];

const nativeCapability = { protocolSupported: true, defaultEnabled: true };

function resultEntry(
	toolName: string,
	toolReferences: string[],
	overrides: Partial<ToolResultMessage> = {},
): ToolSearchEntry {
	const message: ToolResultMessage = {
		role: "toolResult",
		toolCallId: toolName === TOOL_SEARCH_NAME ? "search" : "call",
		toolName,
		content: [],
		toolReferences,
		isError: false,
		timestamp: 1,
		...overrides,
	};
	return { kind: "message", message };
}

describe("searchTools", () => {
	const catalog: ToolSearchCandidate[] = [
		{ name: "Read", aliases: ["read_file"], deferred: false, description: "Read files" },
		{ name: "WebFetch", deferred: true, description: "Fetch content from a URL" },
		{ name: "mcp__slack__send_message", deferred: true, description: "Send messages" },
		{ name: "mcp__slack__search", deferred: true, description: "Search messages" },
		{ name: "mcp__comms__send", deferred: true, description: "Send to slack" },
	];

	it("selects canonical tools and aliases without truncating direct selection", () => {
		expect(searchTools("select:WebFetch,read_file,WebFetch,missing", catalog, 1)).toEqual(["WebFetch", "Read"]);
		expect(searchTools("select:read", catalog)).toEqual([]);
		expect(searchTools("read_file", catalog)).toEqual([]);
		expect(searchTools("read", catalog)).toEqual(["Read"]);
	});

	it("searches deferred tools by prefix and weighted name/description matches", () => {
		expect(searchTools("mcp__slack__", catalog, 1)).toEqual(["mcp__slack__send_message"]);
		expect(searchTools("slack send", catalog)[0]).toBe("mcp__slack__send_message");
		expect(searchTools("+slack send", catalog)).toContain("mcp__comms__send");
		expect(searchTools("files", catalog)).toEqual([]);
		expect(searchTools("nonexistent", catalog)).toEqual([]);
	});

	it("selects StepCode MCP tools by short name and server metadata", () => {
		const tools: ToolSearchCandidate[] = [
			{
				name: "OpaqueTool",
				deferred: true,
				mcp: { serverName: "Team.Slack", toolName: "send_message" },
			},
			{ name: "PlainTool", deferred: true },
		];
		expect(searchTools("+team +slack +send +message", tools)).toEqual(["OpaqueTool"]);
		expect(searchTools("select:send_message", tools)).toEqual(["OpaqueTool"]);
		expect(searchTools("opaque", tools)).toEqual([]);
		expect(searchTools("OpaqueTool", tools)).toEqual(["OpaqueTool"]);
	});

	it("requires every required term while allowing name, hint and description to satisfy them", () => {
		const tools: ToolSearchCandidate[] = [
			{ name: "SlackReports", deferred: true, description: "report" },
			{ name: "SendReports", deferred: true, description: "report" },
			{ name: "HintMatch", deferred: true, searchHint: "slack send", description: "report" },
			{ name: "SlackSend", deferred: true, description: "report" },
			{ name: "DescriptionMatch", deferred: true, description: "slack send report" },
			{ name: "MixedMatch", deferred: true, searchHint: "slack", description: "send report" },
		];
		expect(searchTools("+slack +send report", tools)).toEqual([
			"SlackSend",
			"HintMatch",
			"MixedMatch",
			"DescriptionMatch",
		]);
		expect(searchTools("+slack +send +absent report", tools)).toEqual([]);
	});

	it.each([
		["foo.bar", "fooXbar"],
		["a[b]c", "abc"],
		["a+b", "aaab"],
		["a(b)c", "abc"],
		["a|b", "a b"],
		["a\\b", "a b"],
	])("matches %s literally in search hints and descriptions", (query, lookalike) => {
		const tools: ToolSearchCandidate[] = [
			{ name: "LiteralDescription", deferred: true, description: `Supports ${query} syntax` },
			{ name: "PatternLookalike", deferred: true, description: `Supports ${lookalike} syntax` },
			{ name: "LiteralHint", deferred: true, searchHint: `Supports ${query} syntax` },
		];
		expect(searchTools(query, tools)).toEqual(["LiteralHint", "LiteralDescription"]);
		expect(searchTools(`+${query}`, tools)).toEqual(["LiteralHint", "LiteralDescription"]);
	});

	it("ranks MCP names, builtin names, partial names, hints and descriptions", () => {
		const tools: ToolSearchCandidate[] = [
			{ name: "DescriptionOnly", deferred: true, description: "lookup" },
			{ name: "HintOnly", deferred: true, searchHint: "lookup" },
			{ name: "HintAndDescription", deferred: true, searchHint: "lookup", description: "lookup" },
			{ name: "Lookupish", deferred: true },
			{ name: "LookupFiles", deferred: true },
			{ name: "mcp__lookup__files", deferred: true },
		];
		expect(searchTools("lookup", tools, 10)).toEqual([
			"mcp__lookup__files",
			"LookupFiles",
			"Lookupish",
			"HintAndDescription",
			"HintOnly",
			"DescriptionOnly",
		]);
		expect(searchTools("lookup", tools, 3)).toEqual(["mcp__lookup__files", "LookupFiles", "Lookupish"]);
	});
});

describe("mode resolution", () => {
	it("defaults off and selects native or local from capabilities", () => {
		expect(resolveToolSearchMode({ capability: nativeCapability })).toBe("off");
		expect(resolveToolSearchMode({ capability: nativeCapability }, "auto")).toBe("native");
		expect(resolveToolSearchMode({ capability: { protocolSupported: true, defaultEnabled: false } }, "auto")).toBe(
			"local",
		);
		expect(resolveToolSearchMode({ capability: nativeCapability }, "native")).toBe("native");
		expect(() => resolveToolSearchMode({}, "native")).toThrow(/Anthropic Messages/);
		expect(() => resolveToolSearchMode({ supportsToolCall: false }, "local")).toThrow(/supports tool calls/);
		expect(resolveToolSearchMode({ supportsToolCall: false }, "auto")).toBe("off");
	});
});

describe("buildToolExposure", () => {
	it("keeps off identical to the full tool catalog", () => {
		const exposure = buildToolExposure({ mode: "off", tools: catalogTools, entries: [] });
		expect(exposure.enabled).toBe(false);
		expect(exposure.reason).toBe("provider_disabled");
		expect(exposure.tools.map((item) => item.name)).toEqual(
			catalogTools
				.filter((item) => item.name !== TOOL_SEARCH_NAME && item.name !== DEFERRED_TOOL_CALL_NAME)
				.map((item) => item.name),
		);
	});

	it("local exposes resident tools plus the two control tools", () => {
		const exposure = buildToolExposure({ mode: "local", tools: catalogTools, entries: [] });
		expect(exposure.enabled).toBe(true);
		expect(exposure.reason).toBe("local");
		expect(exposure.tools.map((item) => item.name)).toEqual([
			LOCAL_TOOL_SEARCH_NAME,
			DEFERRED_TOOL_CALL_NAME,
			"read_file",
		]);
		expect(exposure.tools.find((item) => item.name === LOCAL_TOOL_SEARCH_NAME)?.description).toContain(
			"DeferredToolCall",
		);
		expect(exposure.context.catalog.find((item) => item.name === "subagent")?.deferred).toBe(true);
	});

	it("native keeps resident tools and marks discovered deferred tools", () => {
		const entries = [resultEntry(TOOL_SEARCH_NAME, ["subagent"])];
		const exposure = buildToolExposure({
			mode: "native",
			capability: nativeCapability,
			tools: catalogTools,
			entries,
		});
		expect(exposure.enabled).toBe(true);
		expect(exposure.reason).toBe("native");
		expect(exposure.tools.map((item) => item.name)).toEqual([TOOL_SEARCH_NAME, "read_file", "subagent"]);
		expect(exposure.tools.find((item) => item.name === "subagent")?.deferLoading).toBe(true);
		expect(exposure.tools.find((item) => item.name === "read_file")?.deferLoading).toBeUndefined();
	});

	it("auto resolves native only when the provider enables it", () => {
		expect(
			buildToolExposure({ mode: "auto", capability: nativeCapability, tools: catalogTools, entries: [] }).reason,
		).toBe("native");
		expect(
			buildToolExposure({
				mode: "auto",
				capability: { protocolSupported: true, defaultEnabled: false },
				tools: catalogTools,
				entries: [],
			}).reason,
		).toBe("local");
	});

	it("disables search when the control tools are missing or no tool is deferred", () => {
		const withoutSearch = catalogTools.filter((item) => item.name !== TOOL_SEARCH_NAME);
		expect(buildToolExposure({ mode: "local", tools: withoutSearch, entries: [] }).reason).toBe("tool_unavailable");
		const noDeferred = [tool(TOOL_SEARCH_NAME), tool(DEFERRED_TOOL_CALL_NAME), tool("read_file")];
		expect(buildToolExposure({ mode: "local", tools: noDeferred, entries: [] }).reason).toBe("no_deferred_tools");
	});

	it("local expands selected references into functions text and keeps raw history", () => {
		const entries = [resultEntry(TOOL_SEARCH_NAME, ["subagent", "cron_create"])];
		const original = structuredClone(entries);
		const exposure = buildToolExposure({ mode: "local", tools: catalogTools, entries });
		const projected = exposure.entries[0];
		expect(projected?.kind).toBe("message");
		if (projected?.kind !== "message" || projected.message.role !== "toolResult") throw new Error();
		const text = JSON.stringify(projected.message.content);
		expect(text.match(/<functions>/g)).toHaveLength(1);
		expect(text.match(/<function>/g)).toHaveLength(2);
		expect(text).toContain("Loaded: subagent, cron_create. Call them now with DeferredToolCall");
		expect(projected.message.toolReferences).toBeUndefined();
		expect(entries).toEqual(original);
		expect([...exposure.context.discovered]).toEqual(["subagent", "cron_create"]);
		expect(exposure.tools.some((item) => item.deferLoading)).toBe(false);
	});

	it("local repeats a search with already-loaded reminders and avoids same-batch duplicates", () => {
		const assistant: ToolSearchEntry = {
			kind: "message",
			message: {
				role: "assistant",
				content: [],
				api: "openai-completions",
				provider: "test",
				model: "m",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: 2,
			},
		};
		const first = resultEntry(TOOL_SEARCH_NAME, ["subagent"], { toolCallId: "a" });
		const sibling = resultEntry(TOOL_SEARCH_NAME, ["subagent"], { toolCallId: "b" });
		const repeat = resultEntry(TOOL_SEARCH_NAME, ["subagent"], { toolCallId: "c" });
		const exposure = buildToolExposure({
			mode: "local",
			tools: catalogTools,
			entries: [assistant, first, sibling, assistant, repeat],
		});
		const firstContent = JSON.stringify((exposure.entries[1] as { message: ToolResultMessage }).message.content);
		const siblingContent = JSON.stringify((exposure.entries[2] as { message: ToolResultMessage }).message.content);
		const repeatContent = JSON.stringify((exposure.entries[4] as { message: ToolResultMessage }).message.content);
		expect(firstContent).toContain("<functions>");
		expect(siblingContent).toContain("<functions>");
		expect(siblingContent).not.toContain("already available");
		expect(repeatContent).toContain("already available");
		expect(repeatContent).not.toContain("<functions>");
	});

	it("local promotes checkpoint discoveries to ordinary tools", () => {
		const entries: ToolSearchEntry[] = [
			{
				kind: "message",
				message: { role: "user", content: "summary", timestamp: 1 },
				metadata: {
					compactBoundary: { boundaryId: "b", preCompactDiscoveredTools: ["subagent"] },
				},
			},
		];
		const exposure = buildToolExposure({ mode: "local", tools: catalogTools, entries });
		expect(exposure.tools.map((item) => item.name)).toContain("subagent");
		expect(exposure.tools.find((item) => item.name === "subagent")?.deferLoading).toBeUndefined();
		expect([...exposure.context.discovered]).toEqual(["subagent"]);
	});

	it("native filters references to unavailable tools with a placeholder", () => {
		const entries = [resultEntry(TOOL_SEARCH_NAME, ["subagent", "missing"])];
		const exposure = buildToolExposure({
			mode: "native",
			capability: nativeCapability,
			tools: catalogTools,
			entries,
		});
		const message = (exposure.entries[0] as { message: ToolResultMessage }).message;
		expect(message.toolReferences).toEqual(["subagent"]);
		expect(message.content).toEqual([]);
		const gone = buildToolExposure({
			mode: "native",
			capability: nativeCapability,
			tools: catalogTools.filter((item) => item.name !== "subagent"),
			entries,
		});
		const goneMessage = (gone.entries[0] as { message: ToolResultMessage }).message;
		expect(goneMessage.content).toEqual([
			{ type: "text", text: "[Tool references removed - tools no longer available]" },
		]);
	});

	it("off removes references and hides announcements without touching stored entries", () => {
		const entries = [
			resultEntry(TOOL_SEARCH_NAME, ["subagent"]),
			{
				kind: "attachment",
				content: "announcement body",
				metadata: { toolSearchAnnouncement: { addedNames: ["subagent"], removedNames: [], readdedNames: [] } },
			} as ToolSearchEntry,
		];
		const exposure = buildToolExposure({ mode: "off", tools: catalogTools, entries });
		expect(exposure.entries).toHaveLength(1);
		const message = (exposure.entries[0] as { message: ToolResultMessage }).message;
		expect(message.content).toEqual([{ type: "text", text: "[Tool references removed - tool search not enabled]" }]);
	});

	it("rewraps resolved deferred calls for the provider across modes", () => {
		const assistant: AssistantMessage = {
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: "call-1",
					name: "subagent",
					arguments: { task: "x" },
					modelCallWrapper: DEFERRED_TOOL_CALL_NAME,
				},
			],
			api: "openai-completions",
			provider: "test",
			model: "m",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: 1,
		};
		const result: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "subagent",
			content: [{ type: "text", text: "done" }],
			modelCallWrapper: DEFERRED_TOOL_CALL_NAME,
			isError: false,
			timestamp: 2,
		};
		const entries: ToolSearchEntry[] = [
			{ kind: "message", message: assistant },
			{ kind: "message", message: result },
		];
		for (const mode of ["local", "native", "off"] as const) {
			const exposure = buildToolExposure({
				mode,
				capability: nativeCapability,
				tools: catalogTools,
				entries,
			});
			const assistantMessage = (exposure.entries[0] as { message: AssistantMessage }).message;
			const call = assistantMessage.content[0];
			if (call?.type !== "toolCall") throw new Error("expected tool call");
			expect(call.name).toBe(DEFERRED_TOOL_CALL_NAME);
			expect(call.arguments).toEqual({ name: "subagent", input: { task: "x" } });
			expect(call.modelCallWrapper).toBeUndefined();
			const resultMessage = (exposure.entries[1] as { message: ToolResultMessage }).message;
			expect(resultMessage.toolName).toBe(DEFERRED_TOOL_CALL_NAME);
			expect(resultMessage.modelCallWrapper).toBeUndefined();
		}
	});

	it("renames search calls and results between local and native modes only in the projection", () => {
		const assistant: AssistantMessage = {
			role: "assistant",
			content: [{ type: "toolCall", id: "s", name: LOCAL_TOOL_SEARCH_NAME, arguments: { query: "x" } }],
			api: "openai-completions",
			provider: "test",
			model: "m",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: 1,
		};
		const result: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "s",
			toolName: LOCAL_TOOL_SEARCH_NAME,
			content: [{ type: "text", text: "none" }],
			isError: false,
			timestamp: 2,
		};
		const entries: ToolSearchEntry[] = [
			{ kind: "message", message: assistant },
			{ kind: "message", message: result },
		];
		const native = buildToolExposure({ mode: "native", capability: nativeCapability, tools: catalogTools, entries });
		const nativeCall = (native.entries[0] as { message: AssistantMessage }).message.content[0] as { name: string };
		expect(nativeCall.name).toBe(TOOL_SEARCH_NAME);
		expect((native.entries[1] as { message: ToolResultMessage }).message.toolName).toBe(TOOL_SEARCH_NAME);
		const off = buildToolExposure({ mode: "off", tools: catalogTools, entries });
		expect(((off.entries[0] as { message: AssistantMessage }).message.content[0] as { name: string }).name).toBe(
			LOCAL_TOOL_SEARCH_NAME,
		);
	});
});

describe("buildToolSearchAnnouncement", () => {
	const input = (
		entries: ToolSearchEntry[] = [],
		extra: Partial<Parameters<typeof buildToolSearchAnnouncement>[0]> = {},
	) => ({
		mode: "native" as ToolSearchMode,
		capability: nativeCapability,
		tools: catalogTools,
		entries,
		...extra,
	});

	it("announces deferred names once and stays silent when unchanged", () => {
		const first = buildToolSearchAnnouncement(input())!;
		expect(first.content).toContain("The following deferred tools are now available via ToolSearch.");
		expect(first.content).toContain("cron_create\ngithub__create_issue\ngithub__search_repos\nsubagent");
		expect(first.details.toolSearchAnnouncement).toEqual({
			addedNames: ["cron_create", "github__create_issue", "github__search_repos", "subagent"],
			removedNames: [],
			readdedNames: [],
		});
		const entry: ToolSearchEntry = { kind: "attachment", content: first.content, metadata: first.details };
		expect(buildToolSearchAnnouncement(input([entry]))).toBeUndefined();
	});

	it("lists removals, re-additions and hidden tools from persisted deltas", () => {
		const first = buildToolSearchAnnouncement(input())!;
		const firstEntry: ToolSearchEntry = { kind: "attachment", content: first.content, metadata: first.details };
		const reducedTools = catalogTools.filter((item) => item.name !== "subagent");
		const removed = buildToolSearchAnnouncement(
			input([firstEntry], {
				tools: reducedTools,
				isRegistered: () => false,
			}),
		)!;
		expect(removed.details.toolSearchAnnouncement).toEqual({
			addedNames: [],
			removedNames: ["subagent"],
			readdedNames: [],
		});
		expect(removed.content).toContain("The following deferred tools are no longer available in this session.");
		const removedEntry: ToolSearchEntry = { kind: "attachment", content: removed.content, metadata: removed.details };
		const readded = buildToolSearchAnnouncement(input([firstEntry, removedEntry], { tools: catalogTools }))!;
		expect(readded.details.toolSearchAnnouncement).toEqual({
			addedNames: ["subagent"],
			removedNames: [],
			readdedNames: ["subagent"],
		});
		expect(readded.content).toBe(
			"1 deferred tool is available again in this session (announced earlier in this conversation): subagent. Load via ToolSearch as before.",
		);
	});

	it("marks tools hidden for this turn without claiming they left the session", () => {
		const first = buildToolSearchAnnouncement(input())!;
		const firstEntry: ToolSearchEntry = { kind: "attachment", content: first.content, metadata: first.details };
		const hidden = buildToolSearchAnnouncement(
			input([firstEntry], {
				tools: catalogTools.filter((item) => item.name !== "subagent"),
				isRegistered: (name) => name === "subagent",
			}),
		)!;
		expect(hidden.details.toolSearchHiddenNames).toEqual(["subagent"]);
		expect(hidden.content).toContain("The following deferred tools are no longer available. Do not search for them");
		expect(
			parseToolSearchHiddenNames(hidden.details.toolSearchHiddenNames, hidden.details.toolSearchAnnouncement!),
		).toEqual(["subagent"]);
	});

	it("renders MCP status diagnostics and deltas", () => {
		const first = buildToolSearchAnnouncement(
			input([], {
				mcp: { pending: ["slow"], failed: [{ name: "broken", error: "offline" }] },
			}),
		)!;
		expect(first.content).toContain("The following MCP servers are configured but failed to connect");
		expect(first.content).toContain('broken: "offline"');
		expect(first.content).toContain("The following MCP servers are still connecting");
		expect(first.details.toolSearchMcpDelta?.mcp).toEqual({
			pending: ["slow"],
			failed: [{ name: "broken", error: "offline" }],
		});
		const entry: ToolSearchEntry = { kind: "attachment", content: first.content, metadata: first.details };
		const cleared = buildToolSearchAnnouncement(input([entry], { mcp: { pending: [], failed: [] } }))!;
		expect(cleared.content).toBe("");
		expect(cleared.details.toolSearchAnnouncement).toBeUndefined();
		const clearedEntry: ToolSearchEntry = { kind: "attachment", content: cleared.content, metadata: cleared.details };
		expect(
			buildToolSearchAnnouncement(input([entry, clearedEntry], { mcp: { pending: [], failed: [] } })),
		).toBeUndefined();
	});

	it("skips MCP status and retraction changes while compacting", () => {
		const compact = buildToolSearchAnnouncement(
			input([], {
				mcp: { pending: ["slow"], failed: [] },
			}),
			new Set(["subagent"]),
		)!;
		expect(compact.details.toolSearchMcpDelta?.mcp).toBeUndefined();
		// Native still announces every deferred name; promotion is local-only.
		expect(compact.details.toolSearchAnnouncement?.addedNames).toContain("subagent");
		const localCompact = buildToolSearchAnnouncement(input([], { mode: "local" }), new Set(["subagent"]))!;
		expect(localCompact.details.toolSearchAnnouncement?.addedNames).not.toContain("subagent");
	});
});

describe("native history delivery", () => {
	const definitionsRecord = (name: string): ToolSearchDelivery => ({
		definitions: [
			{
				tool: { name, description: `${name} tool`, inputSchema: { type: "object" } },
			},
		],
		strippedReferences: [],
	});

	it("records referenced deferred definitions and keeps them when their tool disappears", () => {
		const searchResult = resultEntry(TOOL_SEARCH_NAME, ["subagent"]);
		const assistant: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "loaded" }],
			api: "openai-completions",
			provider: "test",
			model: "m",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 0,
		};
		const first = buildToolExposure({
			mode: "native",
			capability: nativeCapability,
			tools: catalogTools,
			entries: [searchResult],
		});
		const delivery = first.delivery!;
		expect(delivery.definitions.map((item) => item.tool.name)).toEqual(["subagent"]);
		const assistantEntry: ToolSearchEntry = {
			kind: "message",
			message: assistant,
			toolSearchDelivery: delivery,
		};
		// Next request keeps the referenced definition even if the tool left the catalog.
		const withoutSubagent = catalogTools.filter((item) => item.name !== "subagent");
		const later = buildToolExposure({
			mode: "native",
			capability: nativeCapability,
			tools: withoutSubagent,
			entries: [searchResult, assistantEntry],
		});
		const kept = later.tools.find((item) => item.name === "subagent");
		expect(kept).toMatchObject({ name: "subagent", deferLoading: true });
		expect(later.enabled).toBe(true);
		expect(later.delivery).toBeUndefined();
	});

	it("compactToolSearchDelivery keeps referenced tail definitions and drops others", () => {
		const searchResult = resultEntry(TOOL_SEARCH_NAME, ["subagent"]);
		const assistantEntry: ToolSearchEntry = {
			kind: "message",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "x" }],
				api: "openai-completions",
				provider: "test",
				model: "m",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 0,
			},
			toolSearchDelivery: definitionsRecord("subagent"),
		};
		const compacted = compactToolSearchDelivery([searchResult, assistantEntry], [searchResult]);
		expect(compacted?.definitions.map((item) => item.tool.name)).toEqual(["subagent"]);
		expect(compactToolSearchDelivery([searchResult, assistantEntry], [])).toBeUndefined();
	});
});

describe("resolveDeferredToolCall", () => {
	const context: ToolSearchExecutionContext = {
		mode: "local",
		enabled: true,
		discovered: new Set(),
		catalog: [
			{ name: TOOL_SEARCH_NAME, deferred: false },
			{ name: DEFERRED_TOOL_CALL_NAME, deferred: false },
			{ name: "subagent", deferred: true },
			{ name: "read_file", deferred: false },
		],
	};
	const registry = {
		get: (name: string) => (name === "subagent" || name === "read_file" ? {} : undefined),
	};

	it("resolves a deferred call to its target with the wrapper marker", () => {
		const resolved = resolveDeferredToolCall(
			{
				type: "toolCall",
				id: "c1",
				name: DEFERRED_TOOL_CALL_NAME,
				arguments: { name: "subagent", input: { task: "x" } },
			},
			context,
			registry,
		);
		expect(resolved.error).toBeUndefined();
		expect(resolved.call).toEqual({
			type: "toolCall",
			id: "c1",
			name: "subagent",
			arguments: { task: "x" },
			modelCallWrapper: DEFERRED_TOOL_CALL_NAME,
		});
	});

	it("rejects unavailable and non-deferred wrappers", () => {
		const call = (argumentsValue: unknown) =>
			({
				type: "toolCall" as const,
				id: "c",
				name: DEFERRED_TOOL_CALL_NAME,
				arguments: argumentsValue as Record<string, unknown>,
			}) as ToolCall;
		expect(
			resolveDeferredToolCall(
				call({ name: "subagent", input: { task: "x" } }),
				{ ...context, enabled: false },
				registry,
			).error?.message,
		).toBe("DeferredToolCall is not available for this request.");
		expect(resolveDeferredToolCall(call({ name: "missing", input: {} }), context, registry).error?.message).toBe(
			"Tool not available in this request: missing",
		);
		expect(resolveDeferredToolCall(call({ name: "read_file", input: {} }), context, registry).error?.message).toBe(
			"Call read_file directly using its normal tool call; DeferredToolCall only accepts deferred tools.",
		);
	});

	it("leaves unparsable wrapper input to normal validation", () => {
		const call: ToolCall = {
			type: "toolCall",
			id: "c",
			name: DEFERRED_TOOL_CALL_NAME,
			arguments: { name: "subagent" },
		};
		expect(resolveDeferredToolCall(call, context, registry)).toEqual({ call });
	});
});

describe("entries conversion", () => {
	const user: UserMessage = { role: "user", content: "hello", timestamp: 1 };
	const announcement: AgentMessage = {
		role: "custom",
		customType: TOOL_SEARCH_ANNOUNCEMENT_TYPE,
		content: "deferred body",
		display: false,
		details: {
			version: 1,
			toolSearchAnnouncement: { addedNames: ["subagent"], removedNames: [], readdedNames: [] },
		},
		timestamp: 5,
	};

	const convertOne = (message: AgentMessage) => convertToLlm([message]);

	it("converts announcements to attachments and wraps them as system reminders", () => {
		const entries = agentMessagesToToolSearchEntries([user, announcement], convertOne);
		expect(entries).toHaveLength(2);
		expect(entries[1]).toMatchObject({ kind: "attachment", content: "deferred body", timestamp: 5 });
		const messages = toolSearchEntriesToMessages(entries);
		expect(messages[1]).toMatchObject({
			role: "user",
			content: [{ type: "text", text: "<system-reminder>\ndeferred body\n</system-reminder>" }],
		});
	});

	it("drops invalid announcement details and empty announcements", () => {
		expect(parseToolSearchAnnouncementDetails({ version: 1 })).toBeUndefined();
		expect(
			parseToolSearchAnnouncementDetails({
				version: 2,
				toolSearchAnnouncement: { addedNames: [], removedNames: [], readdedNames: [] },
			}),
		).toBeUndefined();
		const messages = toolSearchEntriesToMessages([
			{ kind: "attachment", content: "", metadata: { toolSearchMcpDelta: { mcp: { pending: [], failed: [] } } } },
		]);
		expect(messages).toEqual([]);
	});

	it("inserts Tool loaded. after a native search batch", () => {
		const searchResult: ToolSearchEntry = resultEntry(TOOL_SEARCH_NAME, ["subagent"], {
			content: [{ type: "text", text: "diag" }],
		});
		const messages = toolSearchEntriesToMessages([searchResult], new Set(["search"]));
		expect(messages).toHaveLength(2);
		expect(messages[1]).toMatchObject({ role: "user", content: [{ type: "text", text: "Tool loaded." }] });
	});

	it("carries compaction boundary and delivery metadata from messages", () => {
		const message = {
			role: "compactionSummary",
			summary: "s",
			tokensBefore: 1,
			timestamp: 1,
			toolSearch: { boundaryId: "b", preCompactDiscoveredTools: ["subagent"] },
		} as unknown as AgentMessage;
		const entries = agentMessagesToToolSearchEntries([message], convertOne);
		expect(entries[0]?.metadata?.compactBoundary).toEqual({
			boundaryId: "b",
			preCompactDiscoveredTools: ["subagent"],
		});
	});
});

describe("control tools", () => {
	it("returns references for matches and lets DeferredToolCall return recorded rejections", async () => {
		const catalog = [
			{ name: "subagent", deferred: true, description: "delegate" },
			{ name: "cron_create", deferred: true, description: "schedule" },
		];
		const context: ToolSearchExecutionContext = {
			mode: "local",
			enabled: true,
			discovered: new Set(),
			catalog,
			readLatest: () => ({ catalog, pending: [], failed: [] }),
		};
		const rejections = new Map([["bad", "Tool not available in this request: x"]]);
		const [search, deferred] = createToolSearchControlDefinitions({
			context: () => context,
			readLatest: () => ({ catalog, pending: [], failed: [] }),
			waitForPending: async () => {},
			takeDeferredRejection: (id) => rejections.get(id),
		});
		const result = await search.execute("s", { query: "select:subagent" }, undefined, undefined, undefined as never);
		expect(result.toolReferences).toEqual(["subagent"]);
		expect(result.content).toEqual([]);
		expect(result.details).toMatchObject({ matches: ["subagent"], total_deferred_tools: 2 });
		const miss = await search.execute("s2", { query: "nothing-here" }, undefined, undefined, undefined as never);
		expect(miss.toolReferences).toBeUndefined();
		expect(JSON.stringify(miss.content)).toContain("No matching deferred tools found.");
		const rejected = await deferred.execute(
			"bad",
			{ name: "x", input: {} },
			undefined,
			undefined,
			undefined as never,
		);
		expect(rejected).toMatchObject({ isError: true, details: { result: false, errorCode: 1 } });
		await expect(
			deferred.execute("other", { name: "x", input: {} }, undefined, undefined, undefined as never),
		).rejects.toThrow("DeferredToolCall must be resolved before tool execution.");
	});
});
