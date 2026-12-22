import { describe, expect, it } from "vitest";
import { convertMessages } from "../src/api/google-shared.ts";
import type { Context, Model, RequestDiagnostic } from "../src/types.ts";
import { UnresolvedImageError } from "../src/utils/image-attachments.ts";

function makeModel(
	provider: Model<"google-generative-ai">["provider"],
	id: string,
	input: ("text" | "image")[] = ["text", "image"],
): Model<"google-generative-ai"> {
	return {
		id,
		name: id,
		api: "google-generative-ai",
		provider,
		baseUrl: "https://example.com",
		reasoning: true,
		input,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 8192,
	};
}

function makeContext(model: { api: string; provider: string; id: string }): Context {
	const now = Date.now();
	return {
		messages: [
			{ role: "user", content: "read the files", timestamp: now },
			{
				role: "assistant",
				content: [
					{ type: "toolCall", id: "call_a", name: "read", arguments: { path: "a.txt" } },
					{ type: "toolCall", id: "call_img", name: "read", arguments: { path: "image.png" } },
					{ type: "toolCall", id: "call_b", name: "read", arguments: { path: "b.txt" } },
				],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: now,
			},
			{
				role: "toolResult",
				toolCallId: "call_a",
				toolName: "read",
				content: [{ type: "text", text: "alpha text" }],
				isError: false,
				timestamp: now,
			},
			{
				role: "toolResult",
				toolCallId: "call_img",
				toolName: "read",
				content: [{ type: "image", data: "abc", mimeType: "image/png" }],
				isError: false,
				timestamp: now,
			},
			{
				role: "toolResult",
				toolCallId: "call_b",
				toolName: "read",
				content: [{ type: "text", text: "beta text" }],
				isError: false,
				timestamp: now,
			},
		],
	};
}

describe("google-shared image tool result routing", () => {
	it("keeps separate synthetic image turn for Gemini 2.x Google API models", () => {
		const model = makeModel("google", "gemini-2.5-flash");
		const contents = convertMessages(model, makeContext(model));

		expect(contents).toHaveLength(5);
		expect(contents[2].parts?.every((part) => part.functionResponse)).toBe(true);
		expect(contents[3].parts?.[0]?.text).toBe("Tool result image:");
		expect(contents[3].parts?.[1]?.inlineData).toBeTruthy();
		expect(contents[4].parts?.[0]?.functionResponse).toBeTruthy();
	});

	it("nests image tool results for Gemini 3 Google API models", () => {
		const model = makeModel("google", "gemini-3-pro-preview");
		const contents = convertMessages(model, makeContext(model));

		expect(contents).toHaveLength(3);
		const toolResultTurn = contents[2];
		expect(toolResultTurn.parts).toHaveLength(3);
		const imageResponse = toolResultTurn.parts?.[1]?.functionResponse;
		expect(imageResponse).toBeTruthy();
		expect(imageResponse?.parts).toHaveLength(1);
		expect(imageResponse?.parts?.[0]?.inlineData).toBeTruthy();
	});

	it("treats whitespace-only tool result text as no text", () => {
		const model = makeModel("google", "gemini-3-pro-preview");
		const context = makeContext(model);
		for (const message of context.messages) {
			if (message.role !== "toolResult") continue;
			if (message.toolCallId === "call_a") message.content = [{ type: "text", text: "\r\n" }];
			if (message.toolCallId === "call_img") message.content.unshift({ type: "text", text: " \n" });
		}
		const contents = convertMessages(model, context);

		const responses = contents[2].parts?.map((part) => part.functionResponse?.response);
		expect(responses?.[0]).toEqual({ output: "" });
		expect(responses?.[1]).toEqual({ output: "(see attached image)" });
		expect(responses?.[2]).toEqual({ output: "beta text" });
	});

	it("replaces unsupported images with placeholders and emits diagnostics for text-only models", () => {
		const model = makeModel("google", "gemini-3-pro-preview", ["text"]);
		const seen: RequestDiagnostic[][] = [];
		const contents = convertMessages(model, makeContext(model), {
			onRequestDiagnostics: (diagnostics) => {
				seen.push([...diagnostics]);
			},
		});

		expect(seen).toEqual([
			[
				{
					type: "media_omitted",
					mediaType: "image",
					reason: "unsupported_input",
					messageIndex: 3,
					messageRole: "toolResult",
					count: 1,
				},
			],
		]);
		const imageResponse = contents[2]?.parts?.[1]?.functionResponse;
		expect(imageResponse?.parts).toBeUndefined();
		expect(imageResponse?.response).toEqual({ output: "(tool image omitted: model does not support images)" });
	});

	it("throws UnresolvedImageError when an attachment image reaches serialization without data", () => {
		const model = makeModel("google", "gemini-3-pro-preview", ["text", "image"]);
		const context: Context = {
			messages: [
				{
					role: "user",
					content: [
						{
							type: "image",
							mimeType: "image/png",
							attachment: { id: "sha256:abc", bytes: 4, occurrence: "occ-1" },
						},
					],
					timestamp: Date.now(),
				},
			],
		};

		expect(() => convertMessages(model, context)).toThrow(UnresolvedImageError);
	});
});
