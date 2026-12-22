/**
 * The warm summary replays the conversation so the provider serves it from the prompt cache. That
 * only works while the replayed bytes are the bytes the outgoing request sent, which means the
 * request-time context hooks have to run here too.
 */
import type { AgentMessage } from "@step-harness/agent-core";
import type { Context } from "@step-harness/providers";
import { fauxAssistantMessage } from "@step-harness/providers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SUMMARIZATION_SYSTEM_PROMPT } from "../../src/core/compaction/utils.ts";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

const SUMMARY = "## User Goal\nFix the CSV parser.";
const INJECTED = "HOOK-INJECTED";

const harnesses: Harness[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const h of harnesses.splice(0)) h.cleanup();
});

function isSummaryRequest(context: Context): boolean {
	if (context.systemPrompt === SUMMARIZATION_SYSTEM_PROMPT) return true;
	const last = context.messages.at(-1);
	return last !== undefined && getMessageText(last).includes("Respond with TEXT ONLY");
}

async function scenario(): Promise<{ h: Harness; requests: Context[] }> {
	const h = await createHarness({
		settings: { compaction: { contextProjection: "off" }, retry: { enabled: false } },
	});
	harnesses.push(h);
	const requests: Context[] = [];
	h.setResponses(
		Array.from({ length: 40 }, () => (context: Context) => {
			requests.push(context);
			return fauxAssistantMessage(isSummaryRequest(context) ? SUMMARY : "Answered.");
		}),
	);
	return { h, requests };
}

describe("warm summary replay and context hooks", () => {
	it("replays the bytes the outgoing request sent after the hooks ran", async () => {
		const { h, requests } = await scenario();
		// An extension `context` hook: it rewrites the messages of every request, not just the first.
		h.session.agent.transformContext = async (messages: AgentMessage[]): Promise<AgentMessage[]> => [
			{ role: "user", content: [{ type: "text", text: INJECTED }], timestamp: Date.now() },
			...messages,
		];

		await h.session.prompt("first question");
		await h.session.prompt("second question");
		await h.session.compact();

		const warm = requests.filter(isSummaryRequest).at(-1);
		expect(warm).toBeDefined();
		// Still a replay: the session's own system prompt, not the summarizer's.
		expect(warm!.systemPrompt).not.toBe(SUMMARIZATION_SYSTEM_PROMPT);
		expect(JSON.stringify(warm!.messages.slice(0, 1))).toContain(INJECTED);
		// Everything the last outgoing request sent is the start of the replay, including the hook's
		// own turn; only the appended instruction is new. Deep equality would trip on the hook's
		// `Date.now()`, and the wire carries role and content only.
		const shape = (messages: Context["messages"]) =>
			messages.map((message) => [message.role, getMessageText(message)]);
		const lastTask = requests.filter((context) => !isSummaryRequest(context)).at(-1)!;
		expect(shape(warm!.messages.slice(0, lastTask.messages.length))).toEqual(shape(lastTask.messages));
	});

	it("keeps replaying the plain conversation when no hook rewrites it", async () => {
		const { h, requests } = await scenario();

		await h.session.prompt("first question");
		await h.session.prompt("second question");
		await h.session.compact();

		const warm = requests.filter(isSummaryRequest).at(-1);
		expect(warm).toBeDefined();
		expect(warm!.systemPrompt).not.toBe(SUMMARIZATION_SYSTEM_PROMPT);
		expect(JSON.stringify(warm!.messages)).not.toContain(INJECTED);
	});
});
