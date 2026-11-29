import type { AgentMessage } from "@step-harness/agent-core";
import type { AssistantMessage, Context, Model } from "@step-harness/providers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	type CompactionDetails,
	type CompactionPreparation,
	compact,
	completeSummarization,
	DEFAULT_COMPACTION_SETTINGS,
	generateSummary,
	generateSummaryWithUsage,
} from "../src/core/compaction/index.ts";
import { SummaryFailure } from "../src/core/compaction/summary-diagnostics.ts";

const { completeSimpleMock } = vi.hoisted(() => ({
	completeSimpleMock: vi.fn(),
}));

vi.mock("@step-harness/providers/compat", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@step-harness/providers/compat")>();
	return {
		...actual,
		completeSimple: completeSimpleMock,
	};
});

function createModel(
	reasoning: boolean,
	maxTokens = 8192,
	compat?: Model<"anthropic-messages">["compat"],
): Model<"anthropic-messages"> {
	return {
		id: reasoning ? "reasoning-model" : "non-reasoning-model",
		name: reasoning ? "Reasoning Model" : "Non-reasoning Model",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		reasoning,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200000,
		maxTokens,
		...(compat ? { compat } : {}),
	};
}

const mockSummaryResponse: AssistantMessage = {
	role: "assistant",
	content: [{ type: "text", text: "## Goal\nTest summary" }],
	api: "anthropic-messages",
	provider: "anthropic",
	model: "claude-sonnet-4-5",
	usage: {
		input: 10,
		output: 10,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 20,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "stop",
	timestamp: Date.now(),
};

const mockToolCallResponse: AssistantMessage = {
	...mockSummaryResponse,
	content: [{ type: "toolCall", id: "tool-call-1", name: "read", arguments: { path: "README.md" } }],
	stopReason: "toolUse",
};

const messages: AgentMessage[] = [{ role: "user", content: "Summarize this.", timestamp: Date.now() }];

describe("generateSummary reasoning options", () => {
	beforeEach(() => {
		completeSimpleMock.mockReset();
		completeSimpleMock.mockResolvedValue(mockSummaryResponse);
	});

	it("uses the provided thinking level for reasoning-capable models", async () => {
		const result = await generateSummaryWithUsage(
			messages,
			createModel(true),
			2000,
			"test-key",
			undefined,
			undefined,
			undefined,
			undefined,
			"medium",
		);

		expect(result.text).toBe("## Goal\nTest summary");
		expect(result.usage).toEqual(mockSummaryResponse.usage);

		expect(completeSimpleMock).toHaveBeenCalledTimes(1);
		expect(completeSimpleMock.mock.calls[0][2]).toMatchObject({
			reasoning: "medium",
			apiKey: "test-key",
		});
	});

	it.each([
		{ modelMax: 8192, reserve: 2000 },
		{ modelMax: 65536, reserve: 2000 },
		{ modelMax: 65536, reserve: 851968 },
	])("does not impose an output cap for model=$modelMax and reserve=$reserve", async ({ modelMax, reserve }) => {
		await generateSummaryWithUsage(messages, createModel(true, modelMax), reserve, "test-key");

		expect(completeSimpleMock).toHaveBeenCalledTimes(1);
		expect(completeSimpleMock.mock.calls[0][2]).not.toHaveProperty("maxTokens");
	});

	it("preserves the string result from generateSummary", async () => {
		await expect(generateSummary(messages, createModel(false), 2000, "test-key")).resolves.toBe(
			"## Goal\nTest summary",
		);
	});

	it("uses fresh routing sessions without prompt caching", async () => {
		await generateSummary(messages, createModel(false), 2000, "test-key");
		await generateSummary(messages, createModel(false), 2000, "test-key");

		const requestOptions = completeSimpleMock.mock.calls.map((call) => call[2]);
		expect(requestOptions).toHaveLength(2);
		expect(requestOptions.every((options) => options?.cacheRetention === "none")).toBe(true);

		const sessionIds = requestOptions.map((options) => options?.sessionId);
		expect(sessionIds[0]).not.toBe(sessionIds[1]);
	});

	it("honors caller-supplied routing session and tool choice without prompt caching", async () => {
		await completeSummarization(
			createModel(false),
			{ systemPrompt: "Summarize", messages: [] },
			{ sessionId: "current-routing-session", cacheRetention: "long", toolChoice: "auto" },
		);

		expect(completeSimpleMock.mock.calls[0][2]).toMatchObject({
			sessionId: "current-routing-session",
			cacheRetention: "none",
			toolChoice: "auto",
		});
	});

	it("preserves the standalone split-turn summary prompt", async () => {
		const preparation: CompactionPreparation = {
			firstKeptEntryId: "entry-keep",
			messagesToSummarize: [],
			turnPrefixMessages: messages,
			isSplitTurn: true,
			tokensBefore: 100,
			fileOps: { read: new Set(), written: new Set(), edited: new Set() },
			settings: { enabled: true, reserveTokens: 2000, keepRecentTokens: 20 },
		};

		await compact(preparation, createModel(false), "test-key");

		const requestContext = completeSimpleMock.mock.calls[0][1] as Context;
		const prompt = JSON.stringify(requestContext.messages);
		expect(prompt).toContain("the PREFIX of a single turn that was too large to keep in context");
		expect(prompt).toContain("<conversation>");
	});

	it("rejects tool calls from conversation summaries", async () => {
		completeSimpleMock.mockResolvedValueOnce(mockToolCallResponse);

		await expect(generateSummaryWithUsage(messages, createModel(false), 2000, "test-key")).rejects.toThrow(
			"Summarization attempted to call a tool",
		);
	});

	it("rejects tool calls from split-turn summaries", async () => {
		completeSimpleMock.mockResolvedValueOnce(mockToolCallResponse);
		const preparation: CompactionPreparation = {
			firstKeptEntryId: "entry-keep",
			messagesToSummarize: [],
			turnPrefixMessages: messages,
			isSplitTurn: true,
			tokensBefore: 100,
			fileOps: { read: new Set(), written: new Set(), edited: new Set() },
			settings: { enabled: true, reserveTokens: 2000, keepRecentTokens: 20 },
		};

		await expect(compact(preparation, createModel(false), "test-key")).rejects.toThrow(
			"Turn prefix summarization attempted to call a tool",
		);
	});

	it("skips no-op thinking-off and only retries with tightened target when reasoning is not enabled", async () => {
		completeSimpleMock.mockImplementation(async () => ({
			...mockSummaryResponse,
			stopReason: "length",
			content: [{ type: "text", text: "partial" }],
		}));

		let caught: unknown;
		try {
			await generateSummaryWithUsage(messages, createModel(false), 2000, "test-key");
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(SummaryFailure);
		expect((caught as Error).message).toContain("generation hit the token cap");
		// Reasoning was not enabled, so thinking-off is skipped: initial attempt + tight-target only.
		expect(completeSimpleMock).toHaveBeenCalledTimes(2);
		const firstPrompt = JSON.stringify(completeSimpleMock.mock.calls[0]![1]);
		const secondPrompt = JSON.stringify(completeSimpleMock.mock.calls[1]![1]);
		expect(secondPrompt).not.toBe(firstPrompt);
		expect(secondPrompt).toContain("Rewrite the summary at half the length");
		expect((caught as SummaryFailure).diagnostics).toMatchObject({
			attempts: 2,
			degradations: ["tight-target"],
			stopReason: "length",
		});
		expect((caught as SummaryFailure).diagnostics.attemptDetails).toHaveLength(2);
	});

	it("runs thinking-off then tight-target for reasoning models, mutating every retry and recording per-attempt usage", async () => {
		const usages = [
			{ ...mockSummaryResponse.usage, output: 64000, reasoning: 42000, totalTokens: 64100 },
			{ ...mockSummaryResponse.usage, output: 64000, reasoning: 0, totalTokens: 64100 },
			{ ...mockSummaryResponse.usage, output: 64000, reasoning: 0, totalTokens: 64100 },
		];
		let call = 0;
		completeSimpleMock.mockImplementation(async () => ({
			...mockSummaryResponse,
			stopReason: "length",
			content: [{ type: "text", text: "partial" }],
			usage: usages[call++] ?? mockSummaryResponse.usage,
		}));

		let caught: unknown;
		try {
			await generateSummaryWithUsage(
				messages,
				createModel(true, 64000),
				2000,
				"test-key",
				undefined,
				undefined,
				undefined,
				undefined,
				"medium",
			);
		} catch (error) {
			caught = error;
		}

		expect(caught).toBeInstanceOf(SummaryFailure);
		expect(completeSimpleMock).toHaveBeenCalledTimes(3);
		const calls = completeSimpleMock.mock.calls;
		// Every retry changes either options or prompt:
		// 0 -> 1 drops reasoning; 1 -> 2 tightens prompt.
		expect(calls[0]![2]).toMatchObject({ reasoning: "medium" });
		expect(calls[1]![2]).not.toHaveProperty("reasoning");
		expect(calls[2]![2]).not.toHaveProperty("reasoning");
		expect(JSON.stringify(calls[1]![1])).toBe(JSON.stringify(calls[0]![1]));
		expect(JSON.stringify(calls[2]![1])).not.toBe(JSON.stringify(calls[1]![1]));
		expect(JSON.stringify(calls[2]![1])).toContain("Rewrite the summary at half the length");

		const diagnostics = (caught as SummaryFailure).diagnostics;
		expect(diagnostics.attempts).toBe(3);
		expect(diagnostics.degradations).toEqual(["thinking-off", "tight-target"]);
		expect(diagnostics.attemptDetails).toHaveLength(3);
		expect(diagnostics.attemptDetails?.[0]).toMatchObject({
			attempt: 1,
			reasoning: "medium",
			stopReason: "length",
			usage: { output: 64000, reasoning: 42000 },
		});
		expect(diagnostics.attemptDetails?.[0]?.degradation).toBeUndefined();
		expect(diagnostics.attemptDetails?.[1]).toMatchObject({
			attempt: 2,
			reasoning: "off",
			degradation: "thinking-off",
			stopReason: "length",
			usage: { output: 64000, reasoning: 0 },
		});
		expect(diagnostics.attemptDetails?.[2]).toMatchObject({
			attempt: 3,
			reasoning: "off",
			degradation: "tight-target",
			stopReason: "length",
			usage: { output: 64000, reasoning: 0 },
		});
	});

	it("recovers a length-limited history summary by dropping reasoning", async () => {
		completeSimpleMock.mockImplementationOnce(async () => ({
			...mockSummaryResponse,
			stopReason: "length",
			content: [{ type: "text", text: "partial" }],
			usage: { ...mockSummaryResponse.usage, reasoning: 40000 },
		}));

		const result = await generateSummaryWithUsage(
			messages,
			createModel(true),
			2000,
			"test-key",
			undefined,
			undefined,
			undefined,
			undefined,
			"medium",
		);

		expect(result.text).toBe("## Goal\nTest summary");
		expect(completeSimpleMock).toHaveBeenCalledTimes(2);
		// The retry must not send reasoning, or it hits the same cap.
		expect(completeSimpleMock.mock.calls[0]![2]).toMatchObject({ reasoning: "medium" });
		expect(completeSimpleMock.mock.calls[1]![2]).not.toHaveProperty("reasoning");
		expect(result.diagnostics?.degradations).toEqual(["thinking-off"]);
		expect(result.diagnostics?.attemptDetails).toHaveLength(2);
	});

	it("rejects a length-limited split-turn summary after applicable truncation steps are spent", async () => {
		completeSimpleMock.mockImplementation(async () => ({
			...mockSummaryResponse,
			stopReason: "length",
			content: [{ type: "text", text: "partial" }],
		}));
		const preparation: CompactionPreparation = {
			firstKeptEntryId: "entry-keep",
			messagesToSummarize: [],
			turnPrefixMessages: messages,
			isSplitTurn: true,
			tokensBefore: 100,
			fileOps: { read: new Set(), written: new Set(), edited: new Set() },
			settings: { enabled: true, reserveTokens: 2000, keepRecentTokens: 20 },
		};

		await expect(compact(preparation, createModel(false), "test-key")).rejects.toThrow(
			"generation hit the token cap",
		);
		expect(completeSimpleMock).toHaveBeenCalledTimes(2);

		completeSimpleMock.mockClear();
		await expect(
			compact(preparation, createModel(true), "test-key", undefined, undefined, undefined, "low"),
		).rejects.toThrow("generation hit the token cap");
		expect(completeSimpleMock).toHaveBeenCalledTimes(3);
	});

	it("records summary size, previous summary size, stage usage, degradations, and summaryOverBudget on completed compactions", async () => {
		const historyUsage = {
			...mockSummaryResponse.usage,
			input: 1000,
			output: 300,
			reasoning: 100,
			totalTokens: 1300,
		};
		const prefixUsage = { ...mockSummaryResponse.usage, input: 400, output: 150, reasoning: 0, totalTokens: 550 };
		completeSimpleMock
			.mockResolvedValueOnce({
				...mockSummaryResponse,
				stopReason: "length",
				content: [{ type: "text", text: "partial" }],
				usage: { ...mockSummaryResponse.usage, input: 1000, output: 8192, reasoning: 6000, totalTokens: 9192 },
			})
			.mockResolvedValueOnce({
				...mockSummaryResponse,
				content: [{ type: "text", text: `## Goal\n${"Detailed summary line. ".repeat(40)}` }],
				usage: historyUsage,
			})
			.mockResolvedValueOnce({
				...mockSummaryResponse,
				content: [{ type: "text", text: `## Turn Prefix\n${"Prefix detail. ".repeat(20)}` }],
				usage: prefixUsage,
			});

		const preparation: CompactionPreparation = {
			firstKeptEntryId: "entry-keep",
			messagesToSummarize: messages,
			turnPrefixMessages: messages,
			isSplitTurn: true,
			tokensBefore: 5000,
			previousSummary: "## Goal\nPrior checkpoint summary text",
			fileOps: { read: new Set(["a.ts"]), written: new Set(), edited: new Set(["b.ts"]) },
			settings: { enabled: true, reserveTokens: 2000, keepRecentTokens: 20, summaryTargetTokens: 60 },
		};

		const result = await compact(
			preparation,
			createModel(true, 8192),
			"test-key",
			undefined,
			undefined,
			undefined,
			"low",
		);
		const details = result.details as CompactionDetails;

		// Complete summary exceeding the prompt ceiling is accepted (never locally truncated) and flagged.
		expect(details.summaryTargetTokens).toBe(60);
		expect(details.summaryPromptCeilingTokens).toBe(120);
		expect(details.modelOutputCapTokens).toBe(8192);
		expect(details.summaryTokens).toBeGreaterThan(120);
		expect(details.previousSummaryTokens).toBeGreaterThan(0);
		expect(details.summaryOverBudget).toBe(true);
		expect(details.stageUsage?.history?.output).toBe(8192 + 300);
		expect(details.stageUsage?.turnPrefix).toEqual(prefixUsage);
		expect(details.degradations).toEqual({ history: ["thinking-off"] });
	});

	it("does not set reasoning when thinking is off", async () => {
		await generateSummary(
			messages,
			createModel(true),
			2000,
			"test-key",
			undefined,
			undefined,
			undefined,
			undefined,
			"off",
		);

		expect(completeSimpleMock).toHaveBeenCalledTimes(1);
		expect(completeSimpleMock.mock.calls[0][2]).toMatchObject({
			apiKey: "test-key",
		});
		expect(completeSimpleMock.mock.calls[0][2]).not.toHaveProperty("reasoning");
	});

	it("does not set reasoning for non-reasoning models", async () => {
		await generateSummary(
			messages,
			createModel(false),
			2000,
			"test-key",
			undefined,
			undefined,
			undefined,
			undefined,
			"medium",
		);

		expect(completeSimpleMock).toHaveBeenCalledTimes(1);
		expect(completeSimpleMock.mock.calls[0][2]).toMatchObject({
			apiKey: "test-key",
		});
		expect(completeSimpleMock.mock.calls[0][2]).not.toHaveProperty("reasoning");
	});

	it("leaves Anthropic refusal fallback handling to pi-ai model metadata", async () => {
		await generateSummary(
			messages,
			createModel(true, 8192, {
				allowedFallbackModels: [
					{
						provider: "anthropic",
						model: "claude-opus-4-8",
						cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
					},
				],
			}),
			2000,
			"test-key",
		);

		expect(completeSimpleMock).toHaveBeenCalledTimes(1);
		expect(completeSimpleMock.mock.calls[0][2]).not.toHaveProperty("refusalFallbacks");
	});

	it("does not set Anthropic refusal fallback for models without allowed fallback targets", async () => {
		await generateSummary(messages, createModel(true), 2000, "test-key");

		expect(completeSimpleMock).toHaveBeenCalledTimes(1);
		expect(completeSimpleMock.mock.calls[0][2]).not.toHaveProperty("refusalFallbacks");
	});

	it("leaves both split-turn summary output budgets to the provider", async () => {
		const preparation: CompactionPreparation = {
			firstKeptEntryId: "entry-keep",
			messagesToSummarize: messages,
			turnPrefixMessages: messages,
			isSplitTurn: true,
			tokensBefore: 600000,
			fileOps: { read: new Set(), written: new Set(), edited: new Set() },
			settings: DEFAULT_COMPACTION_SETTINGS,
		};

		const result = await compact(preparation, createModel(false, 128000), "test-key");

		expect(result.usage).toEqual({
			...mockSummaryResponse.usage,
			input: 20,
			output: 20,
			totalTokens: 40,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		});
		expect(completeSimpleMock.mock.calls).toHaveLength(2);
		for (const call of completeSimpleMock.mock.calls) {
			expect(call[2]).not.toHaveProperty("maxTokens");
		}
	});
});
