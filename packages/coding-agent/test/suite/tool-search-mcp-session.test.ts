import { type Context, fauxAssistantMessage, fauxToolCall } from "@step-harness/providers";
import { resetApiProviders } from "@step-harness/providers/compat";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ToolDefinition } from "../../src/index.ts";
import { createHarness, type Harness } from "./harness.ts";

const mcp = vi.hoisted(() => ({
	statuses: [] as Array<{
		name: string;
		status: "connecting" | "connected" | "failed" | "disabled";
		toolCount: number;
		authRequired?: boolean;
		error?: string;
	}>,
}));

vi.mock("../../src/step/mcp.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../src/step/mcp.ts")>();
	return { ...actual, getStepMcpStatuses: () => mcp.statuses };
});

const harnesses: Harness[] = [];

afterEach(() => {
	while (harnesses.length > 0) harnesses.pop()?.cleanup();
	mcp.statuses = [];
	resetApiProviders();
});

const residentTool: ToolDefinition = {
	name: "read_file",
	label: "read_file",
	description: "Read a file",
	parameters: Type.Object({ path: Type.String() }),
	execute: async () => ({ content: [{ type: "text", text: "file contents" }], details: {} }),
};

const mcpLookupTool: ToolDefinition = {
	name: "mcp__catalog__lookup",
	label: "lookup",
	description: "Look up a catalog record",
	shouldDefer: true,
	searchHint: "look up records",
	mcpPresentation: { serverName: "catalog", toolName: "lookup" },
	parameters: Type.Object({ query: Type.String() }),
	execute: async () => ({ content: [{ type: "text", text: "record" }], details: {} }),
};

function messageTexts(context: Context): string {
	return context.messages
		.map((message) => {
			const content = message.content;
			if (typeof content === "string") return content;
			return content
				.map((block) => (block.type === "text" ? block.text : ""))
				.filter(Boolean)
				.join("\n");
		})
		.join("\n");
}

describe("tool search MCP state", () => {
	it("announces connecting, failed and needs-auth MCP servers as state deltas", async () => {
		mcp.statuses = [
			{ name: "slow", status: "connecting", toolCount: 0 },
			{ name: "broken", status: "failed", toolCount: 0, error: "connection refused" },
			{ name: "authy", status: "failed", toolCount: 0, authRequired: true },
			{ name: "off", status: "disabled", toolCount: 0 },
		];
		const texts: string[] = [];
		const harness = await createHarness({
			tools: [],
			toolSearchMode: "local",
			extensionFactories: [
				(pi) => {
					pi.registerTool(residentTool);
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			(context) => {
				texts.push(messageTexts(context));
				return fauxAssistantMessage("done");
			},
		]);
		await harness.session.prompt("what servers exist");
		const announcement = texts[0] ?? "";
		expect(announcement).toContain("The following MCP servers are still connecting");
		expect(announcement).toContain("slow");
		expect(announcement).toContain("The following MCP servers are configured but failed to connect");
		expect(announcement).toContain('broken: "connection refused"');
		expect(announcement).toContain("The following MCP servers require authentication");
		expect(announcement).toContain("authy");
		expect(announcement).not.toContain("off");
	});

	it("waits for a pending MCP server to connect and then searches its tools", async () => {
		mcp.statuses = [{ name: "catalog", status: "connecting", toolCount: 0 }];
		let registerTool: ((tool: ToolDefinition) => void) | undefined;
		const requests: Array<{ tools: string[]; texts: string }> = [];
		const harness = await createHarness({
			tools: [],
			toolSearchMode: "local",
			extensionFactories: [
				(pi) => {
					pi.registerTool(residentTool);
					registerTool = (tool) => pi.registerTool(tool);
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			(context) => {
				requests.push({
					tools: (context.tools ?? []).map((tool) => tool.name),
					texts: messageTexts(context),
				});
				// The server finishes connecting while LocalToolSearch waits for it.
				setTimeout(() => {
					mcp.statuses = [{ name: "catalog", status: "connected", toolCount: 1 }];
					registerTool?.(mcpLookupTool);
				}, 25);
				return fauxAssistantMessage([fauxToolCall("LocalToolSearch", { query: "select:mcp__catalog__lookup" })], {
					stopReason: "toolUse",
				});
			},
			(context) => {
				requests.push({
					tools: (context.tools ?? []).map((tool) => tool.name),
					texts: messageTexts(context),
				});
				return fauxAssistantMessage("found it");
			},
		]);
		await harness.session.prompt("find the catalog lookup tool");

		expect(requests[0]?.tools).toEqual(["read_file", "LocalToolSearch", "DeferredToolCall"]);
		const second = requests[1] ?? { tools: [], texts: "" };
		expect(second.tools).toEqual(["read_file", "LocalToolSearch", "DeferredToolCall"]);
		expect(second.texts).toContain("<functions>");
		expect(second.texts).toContain('"name":"mcp__catalog__lookup"');
		expect(second.texts).toContain("Loaded: mcp__catalog__lookup");
		expect(harness.eventsOfType("tool_execution_start").map((event) => event.toolName)).toEqual(["LocalToolSearch"]);
	});
});
