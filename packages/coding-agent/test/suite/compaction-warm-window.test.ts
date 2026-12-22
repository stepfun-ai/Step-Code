/**
 * How long a compaction summary keeps replaying the conversation as its own prefix, so the provider
 * serves it from the prompt cache. The window follows the cache lifetime of the model's own API
 * instead of one constant: Step-5 and the other OpenAI-compatible providers keep a server-managed
 * cache, Anthropic keeps a five-minute or one-hour entry. No real provider is contacted.
 */
import type { Context, SimpleStreamOptions } from "@step-harness/providers";
import { fauxAssistantMessage } from "@step-harness/providers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SUMMARIZATION_SYSTEM_PROMPT } from "../../src/core/compaction/utils.ts";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

const MINUTE = 60_000;
const SUMMARY = "## User Goal\nFix the CSV parser.";

const harnesses: Harness[] = [];
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	for (const h of harnesses.splice(0)) h.cleanup();
});

function isSummaryRequest(context: Context): boolean {
	if (context.systemPrompt === SUMMARIZATION_SYSTEM_PROMPT) return true;
	// A replay carries the session's own system prompt, so the appended instruction is the only
	// marker it shares with the serialized form.
	const last = context.messages.at(-1);
	return last !== undefined && getMessageText(last).includes("Respond with TEXT ONLY");
}

interface Scenario {
	h: Harness;
	requests: Context[];
}

/** Two answered prompts, then a manual compaction the caller can time-shift first. */
async function scenario(): Promise<Scenario> {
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
	await h.session.prompt("first question");
	await h.session.prompt("second question");
	return { h, requests };
}

describe("warm summary replay window", () => {
	it("replays a server-managed cache twenty minutes later", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const { h, requests } = await scenario();

		vi.setSystemTime(new Date(Date.now() + 20 * MINUTE));
		await h.session.compact();

		const summaries = requests.filter(isSummaryRequest);
		expect(summaries).toHaveLength(1);
		// Not the serialized form: the replay still reads the prefix from the cache.
		expect(summaries[0]!.systemPrompt).not.toBe(SUMMARIZATION_SYSTEM_PROMPT);
		expect(summaries[0]!.tools?.length).toBe(h.session.agent.state.tools.length);
	});

	it("stops replaying once the cache lifetime has passed", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const { h, requests } = await scenario();

		// Half an hour assumed for this API, with the same 90% margin Claude Code applies.
		vi.setSystemTime(new Date(Date.now() + 30 * MINUTE));
		await h.session.compact();

		const summaries = requests.filter(isSummaryRequest);
		expect(summaries).toHaveLength(1);
		expect(summaries[0]!.systemPrompt).toBe(SUMMARIZATION_SYSTEM_PROMPT);
	});

	it("stops replaying after the branch moves, however recently the last request was sent", async () => {
		const { h, requests } = await scenario();
		const firstEntry = h.sessionManager.getBranch().find((entry) => entry.type === "message");
		expect(firstEntry).toBeDefined();

		await h.session.navigateTree(firstEntry!.id, { position: "at", summarize: false });
		await h.session.compact();

		const summaries = requests.filter(isSummaryRequest);
		expect(summaries.length).toBeGreaterThanOrEqual(1);
		// The conversation that follows the navigation is one the provider has not seen.
		expect(summaries.at(-1)!.systemPrompt).toBe(SUMMARIZATION_SYSTEM_PROMPT);
	});
});

describe("warm summary thinking level cache preservation", () => {
	interface CapturedCall {
		context: Context;
		options: SimpleStreamOptions | undefined;
	}

	async function reasoningScenario(): Promise<{ h: Harness; calls: CapturedCall[] }> {
		const h = await createHarness({
			models: [{ id: "reasoning-model", reasoning: true, maxTokens: 65536 }],
			settings: { compaction: { contextProjection: "off" }, retry: { enabled: false } },
		});
		harnesses.push(h);
		const model = h.session.model;
		if (!model) throw new Error("Expected reasoning model");
		model.thinkingLevelMap = { off: "off", low: "low", medium: "medium", high: "high", max: "max" };
		h.session.setThinkingLevel("max");
		expect(h.session.thinkingLevel).toBe("max");
		expect(h.settingsManager.getCompactionThinkingLevel()).toBe("low");

		const calls: CapturedCall[] = [];
		const baseStream = h.session.agent.streamFunction;
		h.session.agent.streamFunction = (requestModel, context, options) => {
			calls.push({ context, options });
			return baseStream(requestModel, context, options);
		};
		h.setResponses(
			Array.from(
				{ length: 20 },
				() => (context: Context) => fauxAssistantMessage(isSummaryRequest(context) ? SUMMARY : "Answered."),
			),
		);
		await h.session.prompt("first question");
		await h.session.prompt("second question");
		return { h, calls };
	}

	it("keeps the live request's thinking level on warm replay despite default compaction.thinkingLevel=low", async () => {
		const { h, calls } = await reasoningScenario();
		expect(calls.filter((c) => !isSummaryRequest(c.context)).every((c) => c.options?.reasoning === "max")).toBe(true);

		await h.session.compact();

		const summaryCalls = calls.filter((c) => isSummaryRequest(c.context));
		expect(summaryCalls).toHaveLength(1);
		expect(summaryCalls[0]!.context.systemPrompt).not.toBe(SUMMARIZATION_SYSTEM_PROMPT);
		expect(summaryCalls[0]!.options?.reasoning).toBe("max");
	});

	it("replays the cached prefix's thinking level even if session thinkingLevel changed before /compact", async () => {
		const { h, calls } = await reasoningScenario();
		h.session.setThinkingLevel("off");

		await h.session.compact();

		const summaryCalls = calls.filter((c) => isSummaryRequest(c.context));
		expect(summaryCalls).toHaveLength(1);
		expect(summaryCalls[0]!.context.systemPrompt).not.toBe(SUMMARIZATION_SYSTEM_PROMPT);
		expect(summaryCalls[0]!.options?.reasoning).toBe("max");
	});

	it("still caps cold compaction at compaction.thinkingLevel=low once the cache window expires", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const { h, calls } = await reasoningScenario();

		vi.setSystemTime(new Date(Date.now() + 30 * MINUTE));
		await h.session.compact();

		const summaryCalls = calls.filter((c) => isSummaryRequest(c.context));
		expect(summaryCalls).toHaveLength(1);
		expect(summaryCalls[0]!.context.systemPrompt).toBe(SUMMARIZATION_SYSTEM_PROMPT);
		expect(summaryCalls[0]!.options?.reasoning).toBe("low");
	});

	it("still caps overflow compaction at compaction.thinkingLevel=low", async () => {
		const { h, calls } = await reasoningScenario();
		h.setResponses([
			() => ({
				...fauxAssistantMessage(""),
				stopReason: "error",
				errorMessage: "prompt is too long: 250000 tokens > 200000 maximum",
			}),
			() => fauxAssistantMessage(SUMMARY),
			() => fauxAssistantMessage("Recovered answer."),
		]);

		await h.session.prompt("trigger overflow");

		const summaryCalls = calls.filter((c) => isSummaryRequest(c.context));
		expect(summaryCalls).toHaveLength(1);
		expect(summaryCalls[0]!.context.systemPrompt).toBe(SUMMARIZATION_SYSTEM_PROMPT);
		expect(summaryCalls[0]!.options?.reasoning).toBe("low");
	});
});
