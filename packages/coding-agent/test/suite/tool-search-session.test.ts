import { type Context, fauxAssistantMessage, fauxToolCall } from "@step-harness/providers";
import { resetApiProviders } from "@step-harness/providers/compat";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import type { ToolDefinition } from "../../src/index.ts";
import { createHarness, type Harness } from "./harness.ts";

const harnesses: Harness[] = [];

afterEach(() => {
	while (harnesses.length > 0) harnesses.pop()?.cleanup();
	resetApiProviders();
});

const residentTool: ToolDefinition = {
	name: "read_file",
	label: "read_file",
	description: "Read a file",
	promptSnippet: "Read a file",
	parameters: Type.Object({ path: Type.String() }),
	execute: async () => ({ content: [{ type: "text", text: "file contents" }], details: {} }),
};

const deferredTool: ToolDefinition = {
	name: "subagent",
	label: "subagent",
	description: "Delegate a task to a subagent",
	promptSnippet: "Delegate a task to a subagent",
	shouldDefer: true,
	searchHint: "delegate work to a child agent",
	parameters: Type.Object({ task: Type.String() }),
	execute: async (_id, params) => ({
		content: [{ type: "text", text: `delegated: ${String((params as { task: string }).task)}` }],
		details: {},
	}),
};

const secondDeferred: ToolDefinition = {
	name: "cron_create",
	label: "cron_create",
	description: "Create a scheduled job",
	promptSnippet: "Create a scheduled job",
	shouldDefer: true,
	searchHint: "create a scheduled cron job",
	parameters: Type.Object({ prompt: Type.String() }),
	execute: async () => ({ content: [{ type: "text", text: "scheduled" }], details: {} }),
};

function getText(message: { content: unknown }): string {
	const content = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((block) => (block && typeof block === "object" && "text" in block ? String(block.text) : ""))
		.join("\n");
}

function toolNames(context: Context): string[] {
	return (context.tools ?? []).map((tool) => tool.name);
}

function messageTexts(context: Context): string[] {
	return context.messages.map((message) => {
		const content = message.content;
		if (typeof content === "string") return content;
		return content
			.map((block) => (block.type === "text" ? block.text : ""))
			.filter(Boolean)
			.join("\n");
	});
}

describe("tool search session integration", () => {
	it("hides deferred tools in local mode and expands definitions after search", async () => {
		const requests: Array<{ tools: string[]; texts: string[] }> = [];
		const harness = await createHarness({
			tools: [],
			toolSearchMode: "local",
			extensionFactories: [
				(pi) => {
					pi.registerTool(residentTool);
					pi.registerTool(deferredTool);
					pi.registerTool(secondDeferred);
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			(context) => {
				requests.push({ tools: toolNames(context), texts: messageTexts(context) });
				return fauxAssistantMessage([fauxToolCall("LocalToolSearch", { query: "select:subagent" })], {
					stopReason: "toolUse",
				});
			},
			(context) => {
				requests.push({ tools: toolNames(context), texts: messageTexts(context) });
				return fauxAssistantMessage(
					[fauxToolCall("DeferredToolCall", { name: "subagent", input: { task: "do it" } })],
					{ stopReason: "toolUse" },
				);
			},
			(context) => {
				requests.push({ tools: toolNames(context), texts: messageTexts(context) });
				return fauxAssistantMessage("done");
			},
		]);

		await harness.session.prompt("please delegate");

		expect(requests[0]?.tools).toEqual(["read_file", "LocalToolSearch", "DeferredToolCall"]);
		expect(requests[0]?.texts.some((text) => text.includes("subagent") && text.includes("cron_create"))).toBe(true);
		expect(
			requests[1]?.texts.some((text) => text.includes("<functions>") && text.includes('"name":"subagent"')),
		).toBe(true);
		expect(requests[1]?.texts.some((text) => text.includes("Loaded: subagent"))).toBe(true);
		expect(harness.eventsOfType("tool_execution_start").map((event) => event.toolName)).toEqual([
			"LocalToolSearch",
			"subagent",
		]);
		const assistant = harness.session.messages.find(
			(message) =>
				message.role === "assistant" &&
				message.content.some((block) => block.type === "toolCall" && block.name === "subagent"),
		);
		expect(assistant?.role).toBe("assistant");
		if (assistant?.role === "assistant") {
			const call = assistant.content.find((block) => block.type === "toolCall");
			expect(call).toMatchObject({ name: "subagent", modelCallWrapper: "DeferredToolCall" });
		}
		const announcements = harness.session.messages.filter(
			(message) => message.role === "custom" && message.customType === "step-tool-search-announcement",
		);
		expect(announcements.length).toBeGreaterThan(0);
		expect(announcements.every((message) => message.role === "custom" && message.display === false)).toBe(true);
	});

	it("delivers native definitions through tool references and Tool loaded.", async () => {
		const requests: Array<{
			tools: Array<{ name: string; deferLoading?: boolean }>;
			texts: string[];
			messages: Context["messages"];
		}> = [];
		const harness = await createHarness({
			tools: [],
			toolSearchMode: "native",
			providerApi: "anthropic-messages",
			modelCompat: { supportsToolReferences: true },
			extensionFactories: [
				(pi) => {
					pi.registerTool(residentTool);
					pi.registerTool(deferredTool);
					pi.registerTool(secondDeferred);
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			(context) => {
				requests.push({
					tools: (context.tools ?? []).map((tool) => ({
						name: tool.name,
						...(tool.deferLoading === true ? { deferLoading: true } : {}),
					})),
					texts: messageTexts(context),
					messages: context.messages,
				});
				return fauxAssistantMessage([fauxToolCall("ToolSearch", { query: "select:subagent" })], {
					stopReason: "toolUse",
				});
			},
			(context) => {
				requests.push({
					tools: (context.tools ?? []).map((tool) => ({
						name: tool.name,
						...(tool.deferLoading === true ? { deferLoading: true } : {}),
					})),
					texts: messageTexts(context),
					messages: context.messages,
				});
				return fauxAssistantMessage([fauxToolCall("subagent", { task: "native" })], { stopReason: "toolUse" });
			},
			(context) => {
				requests.push({
					tools: (context.tools ?? []).map((tool) => ({
						name: tool.name,
						...(tool.deferLoading === true ? { deferLoading: true } : {}),
					})),
					texts: messageTexts(context),
					messages: context.messages,
				});
				return fauxAssistantMessage("done");
			},
		]);

		await harness.session.prompt("native please");

		expect(requests[0]?.tools).toEqual([{ name: "read_file" }, { name: "ToolSearch" }]);
		expect(requests[0]?.texts.some((text) => text.includes("subagent") && text.includes("cron_create"))).toBe(true);
		expect(requests[1]?.tools).toContainEqual({ name: "subagent", deferLoading: true });
		const searchResult = requests[1]?.messages.find((message) => message.role === "toolResult");
		expect(searchResult?.role === "toolResult" ? searchResult.toolReferences : undefined).toEqual(["subagent"]);
		expect(requests[1]?.texts).toContain("Tool loaded.");
		expect(requests[1]?.messages.at(-1)).toMatchObject({
			role: "user",
			content: [{ type: "text", text: "Tool loaded." }],
		});
		const assistantWithDelivery = harness.session.messages.find(
			(message) =>
				message.role === "assistant" &&
				(message as { toolSearchDelivery?: unknown }).toolSearchDelivery !== undefined,
		);
		expect(assistantWithDelivery).toBeDefined();
		const delivery = (
			assistantWithDelivery as { toolSearchDelivery?: { definitions: Array<{ tool: { name: string } }> } }
		).toolSearchDelivery;
		expect(delivery?.definitions.map((definition) => definition.tool.name)).toContain("subagent");
	});

	it("rejects deferred wrappers for resident tools through the wrapper stub", async () => {
		const harness = await createHarness({
			tools: [],
			toolSearchMode: "local",
			extensionFactories: [
				(pi) => {
					pi.registerTool(residentTool);
					pi.registerTool(deferredTool);
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			() =>
				fauxAssistantMessage([fauxToolCall("DeferredToolCall", { name: "read_file", input: { path: "x" } })], {
					stopReason: "toolUse",
				}),
			() => fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("call a resident tool through the wrapper");
		const starts = harness.eventsOfType("tool_execution_start").map((event) => event.toolName);
		expect(starts).toEqual(["DeferredToolCall"]);
		const result = harness.session.messages.find((message) => message.role === "toolResult");
		expect(result?.role === "toolResult" ? result.isError : false).toBe(true);
		expect(result?.role === "toolResult" ? getText(result) : "").toContain(
			"Call read_file directly using its normal tool call; DeferredToolCall only accepts deferred tools.",
		);
	});

	it("promotes discovered deferred tools after local compaction", async () => {
		const requests: Array<{ tools: string[]; texts: string[] }> = [];
		const harness = await createHarness({
			tools: [],
			toolSearchMode: "local",
			extensionFactories: [
				(pi) => {
					pi.registerTool(residentTool);
					pi.registerTool(deferredTool);
					pi.registerTool(secondDeferred);
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			(context) => {
				requests.push({ tools: toolNames(context), texts: messageTexts(context) });
				return fauxAssistantMessage([fauxToolCall("LocalToolSearch", { query: "select:subagent" })], {
					stopReason: "toolUse",
				});
			},
			(context) => {
				requests.push({ tools: toolNames(context), texts: messageTexts(context) });
				return fauxAssistantMessage("loaded, now summarizing");
			},
			(context) => {
				requests.push({ tools: toolNames(context), texts: messageTexts(context) });
				return fauxAssistantMessage("after compaction");
			},
		]);
		await harness.session.prompt("load a latent tool");
		expect(requests[1]?.tools).not.toContain("subagent");
		expect(requests[1]?.texts.some((text) => text.includes('"name":"subagent"'))).toBe(true);

		await harness.session.compact();
		const compactEntry = harness.sessionManager.getBranch().find((entry) => entry.type === "compaction") as
			| { toolSearch?: { preCompactDiscoveredTools?: string[] } }
			| undefined;
		expect(compactEntry?.toolSearch?.preCompactDiscoveredTools).toContain("subagent");

		harness.setResponses([
			(context) => {
				requests.push({ tools: toolNames(context), texts: messageTexts(context) });
				return fauxAssistantMessage("after compaction");
			},
		]);
		await harness.session.prompt("continue");
		const after = requests.at(-1)!;
		expect(after.tools).toContain("subagent");
		expect(after.tools).toContain("LocalToolSearch");
		expect(after.tools).not.toContain("cron_create");
		expect(after.texts.some((text) => text.includes("cron_create"))).toBe(true);
	});

	it("auto picks local on non-Anthropic providers and native on a tool-reference Anthropic model", async () => {
		const localSeen: string[][] = [];
		const local = await createHarness({
			tools: [],
			toolSearchMode: "auto",
			extensionFactories: [
				(pi) => {
					pi.registerTool(residentTool);
					pi.registerTool(deferredTool);
				},
			],
		});
		harnesses.push(local);
		local.setResponses([
			(context) => {
				localSeen.push(toolNames(context));
				return fauxAssistantMessage("done");
			},
		]);
		await local.session.prompt("auto local");
		expect(localSeen[0]).toEqual(["read_file", "LocalToolSearch", "DeferredToolCall"]);

		const nativeSeen: string[][] = [];
		const native = await createHarness({
			tools: [],
			toolSearchMode: "auto",
			providerApi: "anthropic-messages",
			modelCompat: { supportsToolReferences: true },
			extensionFactories: [
				(pi) => {
					pi.registerTool(residentTool);
					pi.registerTool(deferredTool);
				},
			],
		});
		harnesses.push(native);
		native.setResponses([
			(context) => {
				nativeSeen.push(toolNames(context));
				return fauxAssistantMessage("done");
			},
		]);
		await native.session.prompt("auto native");
		expect(nativeSeen[0]).toEqual(["read_file", "ToolSearch"]);
	});

	it("native mode refuses a provider without tool-reference support before sending a request", async () => {
		let sent = 0;
		const harness = await createHarness({
			tools: [],
			toolSearchMode: "native",
			extensionFactories: [
				(pi) => {
					pi.registerTool(residentTool);
					pi.registerTool(deferredTool);
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			() => {
				sent += 1;
				return fauxAssistantMessage("never");
			},
		]);
		await harness.session.prompt("native unsupported");
		expect(sent).toBe(0);
		const assistant = harness.session.messages.find((message) => message.role === "assistant");
		expect(assistant?.role === "assistant" ? assistant.stopReason : undefined).toBe("error");
		expect(assistant?.role === "assistant" ? assistant.errorMessage : undefined).toContain(
			"--toolsearch-mode native requires an Anthropic Messages provider.",
		);
	});

	it("executes a resolved DeferredToolCall under the target identity for hooks and validation", async () => {
		const hookNames: string[] = [];
		const executed: unknown[] = [];
		const hookedDeferred: ToolDefinition = {
			...deferredTool,
			execute: async (_id, params) => {
				executed.push(params);
				return { content: [{ type: "text", text: "target ran" }], details: {} };
			},
		};
		const harness = await createHarness({
			tools: [],
			toolSearchMode: "local",
			extensionFactories: [
				(pi) => {
					pi.registerTool(residentTool);
					pi.registerTool(hookedDeferred);
					pi.on("tool_call", (event) => {
						hookNames.push(event.toolName);
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			() =>
				fauxAssistantMessage([fauxToolCall("DeferredToolCall", { name: "subagent", input: { task: "hooked" } })], {
					stopReason: "toolUse",
				}),
			() =>
				fauxAssistantMessage([fauxToolCall("DeferredToolCall", { name: "subagent", input: {} })], {
					stopReason: "toolUse",
				}),
			() => fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("run through the wrapper");

		// Validation fails before the tool_call hook; the successful call reaches it as the target.
		expect(hookNames).toEqual(["subagent"]);
		expect(executed).toEqual([{ task: "hooked" }]);
		const results = harness.session.messages.filter((message) => message.role === "toolResult");
		expect(results).toHaveLength(2);
		expect(results[0]?.role === "toolResult" ? results[0].isError : true).toBe(false);
		expect(results[1]?.role === "toolResult" ? results[1].isError : true).toBe(true);
		expect(results[1]?.role === "toolResult" ? getText(results[1]) : "").toContain(
			'Validation failed for tool "subagent"',
		);
		expect(harness.eventsOfType("tool_execution_start").map((event) => event.toolName)).toEqual([
			"subagent",
			"subagent",
		]);
	});

	it("keeps tools and the message prefix stable across local turns while shrinking resident schemas", async () => {
		const bigDescription = "This deferred tool owns a fairly large schema for the cache measurement.";
		const buildSchema = () =>
			Type.Object({
				first: Type.String({ description: "A reasonably long first field description used for sizing." }),
				second: Type.Optional(
					Type.String({ description: "A reasonably long second field description used for sizing." }),
				),
				third: Type.Optional(Type.Number({ description: "A numeric third field description used for sizing." })),
			});
		const bulk = Array.from(
			{ length: 24 },
			(_, index): ToolDefinition => ({
				name: `bulk_${index}`,
				label: `bulk_${index}`,
				description: `${bigDescription} (#${index})`,
				shouldDefer: true,
				parameters: buildSchema(),
				execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
			}),
		);
		const register = (pi: { registerTool: (tool: ToolDefinition) => void }) => {
			pi.registerTool(residentTool);
			for (const tool of bulk) pi.registerTool(tool);
		};

		type Captured = { toolsJson: string; systemPrompt: string; messages: Context["messages"] };
		const capture = (context: Context): Captured => ({
			toolsJson: JSON.stringify(context.tools ?? []),
			systemPrompt: context.systemPrompt ?? "",
			messages: context.messages,
		});

		const offRequests: Captured[] = [];
		const off = await createHarness({
			tools: [],
			extensionFactories: [register],
		});
		harnesses.push(off);
		off.setResponses([
			(context) => {
				offRequests.push(capture(context));
				return fauxAssistantMessage("done");
			},
		]);
		await off.session.prompt("off baseline");

		const requests: Captured[] = [];
		const local = await createHarness({
			tools: [],
			toolSearchMode: "local",
			extensionFactories: [register],
		});
		harnesses.push(local);
		local.setResponses([
			(context) => {
				requests.push(capture(context));
				return fauxAssistantMessage([fauxToolCall("LocalToolSearch", { query: "select:bulk_0" })], {
					stopReason: "toolUse",
				});
			},
			(context) => {
				requests.push(capture(context));
				return fauxAssistantMessage([fauxToolCall("DeferredToolCall", { name: "bulk_0", input: { first: "a" } })], {
					stopReason: "toolUse",
				});
			},
			(context) => {
				requests.push(capture(context));
				return fauxAssistantMessage([fauxToolCall("LocalToolSearch", { query: "bulk_1" })], {
					stopReason: "toolUse",
				});
			},
			(context) => {
				requests.push(capture(context));
				return fauxAssistantMessage("done");
			},
		]);
		await local.session.prompt("measure local");

		expect(requests).toHaveLength(4);
		// Cache prefix: tools and system prompt stay byte-identical, messages grow only by appending.
		for (let index = 1; index < requests.length; index += 1) {
			expect(requests[index]?.toolsJson).toBe(requests[0]?.toolsJson);
			expect(requests[index]?.systemPrompt).toBe(requests[0]?.systemPrompt);
			const previous = requests[index - 1]!.messages;
			expect(requests[index]?.messages.slice(0, previous.length)).toEqual(previous);
		}
		// One announcement only; later requests do not re-announce the unchanged catalog.
		const announcementCount = requests[3]!.messages.filter((message) => {
			const content = message.content;
			if (typeof content === "string") return content.includes("deferred tools are available via LocalToolSearch");
			return content.some(
				(block) => block.type === "text" && block.text.includes("deferred tools are available via LocalToolSearch"),
			);
		}).length;
		expect(announcementCount).toBe(1);
		// Local tool schemas carry only the resident tool and the two control tools.
		const localToolNames = (JSON.parse(requests[0]!.toolsJson) as Array<{ name: string }>).map((tool) => tool.name);
		expect(localToolNames).toEqual(["read_file", "LocalToolSearch", "DeferredToolCall"]);
		const offBytes = offRequests[0]!.toolsJson.length;
		const localBytes = requests[0]!.toolsJson.length;
		expect(localBytes).toBeLessThan(offBytes * 0.4);
	});

	it("keeps alwaysLoad tools resident in local mode", async () => {
		const alwaysResident: ToolDefinition = {
			...deferredTool,
			name: "always_resident",
			label: "always_resident",
			alwaysLoad: true,
		};
		const seen: string[][] = [];
		const harness = await createHarness({
			tools: [],
			toolSearchMode: "local",
			extensionFactories: [
				(pi) => {
					pi.registerTool(residentTool);
					pi.registerTool(alwaysResident);
					pi.registerTool(deferredTool);
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			(context) => {
				seen.push(toolNames(context));
				return fauxAssistantMessage("done");
			},
		]);
		await harness.session.prompt("always load");
		expect(seen[0]).toEqual(["read_file", "always_resident", "LocalToolSearch", "DeferredToolCall"]);
	});

	it("records native discovered definitions on compaction and keeps them available after it", async () => {
		const requests: Array<{ tools: Array<{ name: string; deferLoading?: boolean }>; texts: string[] }> = [];
		const harness = await createHarness({
			tools: [],
			toolSearchMode: "native",
			providerApi: "anthropic-messages",
			modelCompat: { supportsToolReferences: true },
			extensionFactories: [
				(pi) => {
					pi.registerTool(residentTool);
					pi.registerTool(deferredTool);
					pi.registerTool(secondDeferred);
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			(context) => {
				requests.push({
					tools: (context.tools ?? []).map((tool) => ({
						name: tool.name,
						...(tool.deferLoading === true ? { deferLoading: true } : {}),
					})),
					texts: messageTexts(context),
				});
				return fauxAssistantMessage([fauxToolCall("ToolSearch", { query: "select:subagent" })], {
					stopReason: "toolUse",
				});
			},
			(context) => {
				requests.push({
					tools: (context.tools ?? []).map((tool) => ({
						name: tool.name,
						...(tool.deferLoading === true ? { deferLoading: true } : {}),
					})),
					texts: messageTexts(context),
				});
				return fauxAssistantMessage("loaded, now summarizing");
			},
			() => fauxAssistantMessage("compaction summary"),
		]);
		await harness.session.prompt("load a native tool");
		await harness.session.compact();
		const compactEntry = harness.sessionManager.getBranch().find((entry) => entry.type === "compaction") as
			| {
					toolSearch?: {
						preCompactDiscoveredTools?: string[];
						toolSearchDelivery?: { definitions: Array<{ tool: { name: string } }> };
					};
			  }
			| undefined;
		expect(compactEntry?.toolSearch?.preCompactDiscoveredTools).toContain("subagent");

		harness.setResponses([
			(context) => {
				requests.push({
					tools: (context.tools ?? []).map((tool) => ({
						name: tool.name,
						...(tool.deferLoading === true ? { deferLoading: true } : {}),
					})),
					texts: messageTexts(context),
				});
				return fauxAssistantMessage("after compaction");
			},
		]);
		await harness.session.prompt("continue");
		const after = requests.at(-1)!;
		expect(after.tools).toContainEqual({ name: "subagent", deferLoading: true });
		expect(after.tools).not.toContainEqual({ name: "cron_create", deferLoading: true });
	});

	it("keeps off mode byte-identical: every active tool and no control tools", async () => {
		const seen: string[][] = [];
		const harness = await createHarness({
			tools: [],
			extensionFactories: [
				(pi) => {
					pi.registerTool(residentTool);
					pi.registerTool(deferredTool);
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			(context) => {
				seen.push(toolNames(context));
				return fauxAssistantMessage("done");
			},
		]);
		await harness.session.prompt("hello");
		expect(seen[0]).toEqual(["read_file", "subagent"]);
		expect(
			harness.session.messages.some(
				(message) => message.role === "custom" && message.customType === "step-tool-search-announcement",
			),
		).toBe(false);
	});
});
