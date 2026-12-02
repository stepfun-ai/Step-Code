import { Type } from "typebox";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { streamSimple } from "../src/compat.ts";
import type { Model, Tool } from "../src/types.ts";
import { parseFinalToolArguments } from "../src/utils/json-parse.ts";
import { validateToolArguments } from "../src/utils/validation.ts";
import { stepModel } from "./helpers/step-fixtures.ts";

const mockState = vi.hoisted(() => ({
	chunks: undefined as
		| Array<null | {
				id?: string;
				choices?: Array<{ delta: Record<string, unknown>; finish_reason: string | null }>;
		  }>
		| undefined,
}));

vi.mock("openai", () => {
	class FakeOpenAI {
		chat = {
			completions: {
				create: () => {
					const stream = {
						async *[Symbol.asyncIterator]() {
							for (const chunk of mockState.chunks ?? []) yield chunk;
						},
					};
					const promise = Promise.resolve(stream) as Promise<typeof stream> & {
						withResponse: () => Promise<{
							data: typeof stream;
							response: { status: number; headers: Headers };
						}>;
					};
					promise.withResponse = async () => ({
						data: stream,
						response: { status: 200, headers: new Headers() },
					});
					return promise;
				},
			},
		};
	}

	return { default: FakeOpenAI };
});

describe("parseFinalToolArguments", () => {
	it("reads complete arguments", () => {
		const parsed = parseFinalToolArguments('{"path":"a.ts","content":"x"}');
		expect(parsed.error).toBeUndefined();
		expect(parsed.arguments).toEqual({ path: "a.ts", content: "x" });
	});

	it("reads an absent argument list as an empty object", () => {
		expect(parseFinalToolArguments(undefined)).toEqual({ arguments: {} });
		expect(parseFinalToolArguments("")).toEqual({ arguments: {} });
		expect(parseFinalToolArguments("   ")).toEqual({ arguments: {} });
	});

	it("rejects arguments the stream ended in the middle of", () => {
		const raw = `{"path":"report.md","content":"${"x".repeat(4000)}`;
		const parsed = parseFinalToolArguments(raw);
		expect(parsed.error).toBeDefined();
		expect(parsed.error).toContain(String(raw.length));
		expect(parsed.arguments).toEqual({});
	});

	it("rejects a truncated tail that ends inside an escape", () => {
		expect(parseFinalToolArguments('{"a":"value\\').error).toBeDefined();
	});

	it("still repairs an invalid escape, which restores the encoding the model meant", () => {
		const parsed = parseFinalToolArguments('{"a":"v\\qalue"}');
		expect(parsed.error).toBeUndefined();
		expect(parsed.arguments).toEqual({ a: "v\\qalue" });
	});

	it("rejects a top-level value that is not an object", () => {
		expect(parseFinalToolArguments("[1,2]").error).toBeDefined();
		expect(parseFinalToolArguments('"text"').error).toBeDefined();
		expect(parseFinalToolArguments("42").error).toBeDefined();
	});

	it("rejects malformed JSON that is nonetheless complete", () => {
		const parsed = parseFinalToolArguments('{"a" 1}');
		expect(parsed.error).toBeDefined();
		expect(parsed.arguments).toEqual({});
	});
});

describe("validateToolArguments with unfinished arguments", () => {
	const tool: Tool = {
		name: "write_file",
		description: "Write a file",
		parameters: Type.Object({ path: Type.String(), content: Type.String() }),
	};

	it("refuses a call whose arguments never arrived whole, even though the types match", () => {
		expect(() =>
			validateToolArguments(tool, {
				type: "toolCall",
				id: "call_1",
				name: "write_file",
				arguments: { path: "a.md", content: "half of a file" },
				argumentsError: "could not be read as JSON (114082 characters)",
			}),
		).toThrow(/did not arrive whole/);
	});

	it("names the tool and says the call did not run", () => {
		let message = "";
		try {
			validateToolArguments(tool, {
				type: "toolCall",
				id: "call_1",
				name: "write_file",
				arguments: {},
				argumentsError: "could not be read as JSON (10 characters)",
			});
		} catch (error) {
			message = error instanceof Error ? error.message : String(error);
		}
		expect(message).toContain('"write_file"');
		expect(message).toContain("did not arrive whole");
		expect(message).toContain("was not executed");
	});

	it("still validates complete arguments as before", () => {
		const args = validateToolArguments(tool, {
			type: "toolCall",
			id: "call_1",
			name: "write_file",
			arguments: { path: "a.md", content: "whole" },
		});
		expect(args).toEqual({ path: "a.md", content: "whole" });
	});
});

describe("openai-completions unfinished tool arguments", () => {
	beforeEach(() => {
		mockState.chunks = undefined;
	});

	it("marks a tool call whose arguments were cut off instead of salvaging them", async () => {
		const truncatedContent = `{"path":"report.md","content":"${"x".repeat(4000)}`;
		mockState.chunks = [
			{
				id: "chatcmpl-cut",
				choices: [
					{
						delta: {
							tool_calls: [
								{
									index: 0,
									id: "call_cut",
									type: "function",
									function: { name: "write_file", arguments: truncatedContent },
								},
							],
						},
						finish_reason: null,
					},
				],
			},
			{ id: "chatcmpl-cut", choices: [{ delta: {}, finish_reason: "tool_calls" }] },
		];

		const { compat: _compat, ...baseModel } = stepModel();
		const model = { ...baseModel, api: "openai-completions" } as Model<"openai-completions">;
		const response = await streamSimple(
			model,
			{
				messages: [{ role: "user", content: "Write the report", timestamp: Date.now() }],
				tools: [{ name: "write_file", description: "Write a file", parameters: Type.Object({}) }],
			},
			{ apiKey: "test" },
		).result();

		const call = response.content.find((block) => block.type === "toolCall");
		expect(call).toBeDefined();
		if (call?.type !== "toolCall") throw new Error("expected a tool call");
		expect(call.argumentsError).toBeDefined();
		expect(call.arguments).toEqual({});
	});

	it("keeps a complete tool call unchanged", async () => {
		mockState.chunks = [
			{
				id: "chatcmpl-ok",
				choices: [
					{
						delta: {
							tool_calls: [
								{
									index: 0,
									id: "call_ok",
									type: "function",
									function: { name: "read_file", arguments: '{"path":"README.md"}' },
								},
							],
						},
						finish_reason: "tool_calls",
					},
				],
			},
		];

		const { compat: _compat, ...baseModel } = stepModel();
		const model = { ...baseModel, api: "openai-completions" } as Model<"openai-completions">;
		const response = await streamSimple(
			model,
			{
				messages: [{ role: "user", content: "Read", timestamp: Date.now() }],
				tools: [{ name: "read_file", description: "Read a file", parameters: Type.Object({}) }],
			},
			{ apiKey: "test" },
		).result();

		const call = response.content.find((block) => block.type === "toolCall");
		if (call?.type !== "toolCall") throw new Error("expected a tool call");
		expect(call.argumentsError).toBeUndefined();
		expect(call.arguments).toEqual({ path: "README.md" });
	});
});
