import { describe, expect, it } from "vitest";
import { transformMessages, transformMessagesWithDiagnostics } from "../src/api/transform-messages.ts";
import type { ImageContent, Message, Model, ToolResultMessage } from "../src/types.ts";

function makeModel(input: Model<"openai-completions">["input"]): Model<"openai-completions"> {
	return {
		id: "fixture",
		name: "Fixture",
		api: "openai-completions",
		provider: "fixture",
		baseUrl: "https://example.invalid",
		reasoning: false,
		input,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 16000,
	};
}

const image: ImageContent = { type: "image", data: "Zml4dHVyZQ==", mimeType: "image/png" };

function history(): Message[] {
	return [
		{ role: "user", content: [{ type: "text", text: "look" }, image, image], timestamp: 1 },
		{
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "read",
			content: [{ type: "text", text: "Read image file [image/png]" }, image],
			isError: false,
			timestamp: 2,
		} satisfies ToolResultMessage,
	];
}

describe("transformMessages request diagnostics", () => {
	it("reports real omitted image counts while emitting one placeholder per run", () => {
		const messages = history();
		const before = structuredClone(messages);
		const result = transformMessagesWithDiagnostics(messages, makeModel(["text"]));

		expect(result.omissions).toEqual([
			{
				type: "media_omitted",
				mediaType: "image",
				reason: "unsupported_input",
				messageIndex: 0,
				messageRole: "user",
				count: 2,
			},
			{
				type: "media_omitted",
				mediaType: "image",
				reason: "unsupported_input",
				messageIndex: 1,
				messageRole: "toolResult",
				count: 1,
			},
		]);
		expect(result.messages[0]?.content).toEqual([
			{ type: "text", text: "look" },
			{ type: "text", text: "(image omitted: model does not support images)" },
		]);
		expect((result.messages[1] as ToolResultMessage).content).toEqual([
			{ type: "text", text: "Read image file [image/png]" },
			{ type: "text", text: "(tool image omitted: model does not support images)" },
		]);
		expect(messages).toEqual(before);
	});

	it("keeps images and reports no omissions for a vision model", () => {
		const messages = history();
		const result = transformMessagesWithDiagnostics(messages, makeModel(["text", "image"]));

		expect(result.omissions).toEqual([]);
		expect(result.messages).toEqual(messages);
	});

	it("keeps the existing array-returning API", () => {
		const messages = history();
		expect(transformMessages(messages, makeModel(["text"]))).toEqual(
			transformMessagesWithDiagnostics(messages, makeModel(["text"])).messages,
		);
	});
});
