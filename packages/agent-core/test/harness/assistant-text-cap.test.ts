import type { AssistantMessage, Message, Usage } from "@step-harness/providers";
import { describe, expect, it } from "vitest";
import {
	ASSISTANT_TEXT_CAP_FLOOR_CHARS,
	capOversizedAssistantText,
} from "../../src/harness/compaction/assistant-text-cap.ts";

const usage: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function assistant(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-responses",
		provider: "openai",
		model: "mock",
		usage,
		stopReason: "stop",
		timestamp: 1,
	};
}

function user(text: string): Message {
	return { role: "user", content: [{ type: "text", text }], timestamp: 1 };
}

const huge = "x".repeat(ASSISTANT_TEXT_CAP_FLOOR_CHARS + 10_000);

describe("capOversizedAssistantText", () => {
	it("shortens an oversized historical reply and says how much was dropped", () => {
		const messages = [user("go"), assistant(huge), user("next"), assistant("done")];
		const capped = capOversizedAssistantText(messages);
		const text = capped[1]?.role === "assistant" ? (capped[1].content[0] as { text: string }).text : "";
		expect(text.length).toBeLessThan(ASSISTANT_TEXT_CAP_FLOOR_CHARS);
		expect(text).toContain("[reply truncated:");
		expect(text).toContain("characters of this reply were not replayed]");
	});

	it("leaves the most recent reply alone, because it is the current turn", () => {
		const messages = [user("go"), assistant(huge)];
		expect(capOversizedAssistantText(messages)).toBe(messages);
	});

	it("returns the same array when nothing is oversized", () => {
		const messages = [user("go"), assistant("a normal answer"), user("next"), assistant("done")];
		expect(capOversizedAssistantText(messages)).toBe(messages);
	});

	it("keeps the head and the tail, dropping only the middle", () => {
		const body = `HEAD${"m".repeat(ASSISTANT_TEXT_CAP_FLOOR_CHARS)}TAIL`;
		const capped = capOversizedAssistantText([assistant(body), assistant("done")]);
		const text = capped[0]?.role === "assistant" ? (capped[0].content[0] as { text: string }).text : "";
		expect(text.startsWith("HEAD")).toBe(true);
		expect(text.endsWith("TAIL")).toBe(true);
	});

	it("is deterministic, so a shortened prefix stays byte-identical", () => {
		const messages = [assistant(huge), assistant("done")];
		const once = capOversizedAssistantText(messages);
		const twice = capOversizedAssistantText(messages);
		expect((once[0] as AssistantMessage).content).toEqual((twice[0] as AssistantMessage).content);
	});

	it("leaves tool calls and thinking blocks untouched", () => {
		const message: AssistantMessage = {
			...assistant(huge),
			content: [
				{ type: "thinking", thinking: "reasoning" },
				{ type: "toolCall", id: "c1", name: "write", arguments: { path: "a", content: huge } },
				{ type: "text", text: huge },
			],
		};
		const capped = capOversizedAssistantText([message, assistant("done")]);
		const content = capped[0]?.role === "assistant" ? capped[0].content : [];
		expect(content[0]).toEqual({ type: "thinking", thinking: "reasoning" });
		expect(content[1]).toEqual({
			type: "toolCall",
			id: "c1",
			name: "write",
			arguments: { path: "a", content: huge },
		});
	});

	it("does not split a surrogate pair at the cut", () => {
		// An odd prefix puts the head boundary in the middle of an emoji pair.
		const body = `a${"🙂".repeat(ASSISTANT_TEXT_CAP_FLOOR_CHARS)}`;
		const capped = capOversizedAssistantText([assistant(body), assistant("done")]);
		const text = capped[0]?.role === "assistant" ? (capped[0].content[0] as { text: string }).text : "";
		expect(text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
		expect(text).not.toMatch(/(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/);
	});
});
