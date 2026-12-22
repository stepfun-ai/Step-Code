import type { AgentMessage, AgentTool } from "@step-harness/agent-core";
import { type Context, fauxAssistantMessage, fauxToolCall } from "@step-harness/providers";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SummaryFailure } from "../../src/core/compaction/summary-diagnostics.ts";
import { SUMMARIZATION_SYSTEM_PROMPT } from "../../src/core/compaction/utils.ts";
import { createHarness, type Harness, type HarnessOptions } from "./harness.ts";

const SUMMARY = "## Goal\nTask in progress. Preserve the bulk evidence result.";

const harnesses: Harness[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const h of harnesses.splice(0)) h.cleanup();
});

async function setup(
	options: {
		tools?: AgentTool[];
		triggerRatio?: number;
		contextWindow?: number;
		contextProjection?: "off" | "clm-v1";
		models?: HarnessOptions["models"];
		extensions?: HarnessOptions["extensionFactories"];
	} = {},
): Promise<Harness> {
	const h = await createHarness({
		models: options.models ?? [
			{ id: "trigger-model", contextWindow: options.contextWindow ?? 16_000, maxTokens: 2_048 },
		],
		settings: {
			compaction: {
				contextProjection: options.contextProjection ?? "off",
				...(options.triggerRatio === undefined ? {} : { triggerRatio: options.triggerRatio }),
			},
			retry: { enabled: false },
		},
		tools: options.tools ?? [],
		extensionFactories: options.extensions,
	});
	harnesses.push(h);
	return h;
}

function thresholdFailureCount(h: Harness, modelId?: string): number {
	const session = h.session as unknown as {
		_thresholdCompactionFailures: Map<string, number>;
		_thresholdCompactionFingerprint: (model: NonNullable<typeof h.session.model>) => string;
	};
	const model = modelId ? h.getModel(modelId) : h.session.model;
	if (!model) return 0;
	return session._thresholdCompactionFailures.get(session._thresholdCompactionFingerprint(model)) ?? 0;
}

function seed(h: Harness, text: string): void {
	const messages: AgentMessage[] = [
		{ role: "user", content: "Investigate the parser", timestamp: 1 },
		fauxAssistantMessage(text, { timestamp: 2 }),
		{ role: "user", content: "Investigation complete", timestamp: 3 },
		fauxAssistantMessage("Ready for the next step", { timestamp: 4 }),
	];
	for (const message of messages)
		h.sessionManager.appendMessage(message as Parameters<typeof h.sessionManager.appendMessage>[0]);
	h.session.agent.state.messages = h.sessionManager.buildSessionContext().messages;
}

describe("compaction trigger policy v2", () => {
	it("compacts before the follow-up request once tool results cross the threshold", async () => {
		const bulk: AgentTool = {
			name: "bulk",
			label: "Bulk",
			description: "Collect evidence",
			parameters: Type.Object({}),
			execute: async () => ({
				content: [{ type: "text", text: `${"bulk evidence ".repeat(7)}\n`.repeat(100) }],
				details: {},
			}),
		};
		// Threshold 10K: the ~8K seed plus prompt stays below it until the ~2.5K tool result arrives.
		const h = await setup({ tools: [bulk], contextWindow: 20_000, triggerRatio: 0.5 });
		seed(h, "prior observation ".repeat(1_800));
		let finalContext: Context | undefined;
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("bulk", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage(SUMMARY),
			(context) => {
				finalContext = context;
				return fauxAssistantMessage("final answer");
			},
		]);

		await h.session.prompt("run the bulk check");

		expect(h.eventsOfType("compaction_start")).toEqual([{ type: "compaction_start", reason: "threshold" }]);
		expect(h.getPendingResponseCount()).toBe(0);
		expect(JSON.stringify(finalContext?.messages)).toContain("Preserve the bulk evidence result");
		expect(h.session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
	});

	it("does not compact after a final answer, even above the threshold", async () => {
		const h = await setup();
		seed(h, "short prior answer");
		h.setResponses([fauxAssistantMessage("large final answer ".repeat(4_000))]);

		await h.session.prompt("write a long answer");

		expect(h.eventsOfType("compaction_start")).toHaveLength(0);
		expect(h.getPendingResponseCount()).toBe(0);
	});

	it("checks compaction on the first request after a real user prompt resumes a stopped task", async () => {
		const h = await setup();
		seed(h, "prior observation ".repeat(3_300));
		h.session.stopTask("single_turn_loop");
		h.setResponses([fauxAssistantMessage(SUMMARY), fauxAssistantMessage("answer")]);

		await h.session.prompt("continue");

		expect(h.session.isTaskStopped()).toBe(false);
		expect(h.eventsOfType("compaction_start")).toEqual([{ type: "compaction_start", reason: "threshold" }]);
		expect(h.faux.state.callCount).toBe(2);
		expect(h.session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
	});

	it("rechecks compaction when stop and resume interrupt pre-run maintenance", async () => {
		let maintenanceChecks = 0;
		const h = await setup({
			extensions: [
				(pi) => {
					pi.on("session_before_compact", (_event, ctx) => {
						maintenanceChecks++;
						ctx.stopTask("single_turn_loop");
						ctx.resumeTask();
						return { cancel: true };
					});
				},
			],
		});
		seed(h, "prior observation ".repeat(3_300));
		h.setResponses([fauxAssistantMessage("answer")]);

		await h.session.prompt("continue");

		expect(maintenanceChecks).toBe(2);
		expect(h.faux.state.callCount).toBe(1);
		expect(h.session.isTaskStopped()).toBe(false);
	});

	it("does not enter summary degradation recovery after task stop", async () => {
		const h = await setup();
		seed(h, "prior observation ".repeat(3_300));
		h.setResponses([
			() => {
				h.session.stopTask("single_turn_loop");
				return fauxAssistantMessage("", { stopReason: "length" });
			},
		]);

		await h.session.prompt("continue");

		expect(h.faux.state.callCount).toBe(1);
		expect(h.session.isTaskStopped()).toBe(true);
		expect(h.eventsOfType("compaction_end").at(-1)).toMatchObject({ aborted: true, willRetry: false });
		expect(h.eventsOfType("agent_settled").at(-1)?.failure).toMatchObject({
			kind: "guard_stop",
			reason: "single_turn_loop",
		});
	});

	it("honors a configured trigger ratio", async () => {
		const h = await setup({ triggerRatio: 0.5 });
		// About 9.5K estimated tokens: below the 90% default (14.4K) but above 50% (8K).
		seed(h, "prior observation ".repeat(2_100));
		h.setResponses([fauxAssistantMessage(SUMMARY), fauxAssistantMessage("answer")]);

		await h.session.prompt("continue");

		expect(h.eventsOfType("compaction_start")).toEqual([{ type: "compaction_start", reason: "threshold" }]);
		expect(h.getPendingResponseCount()).toBe(0);
	});

	it("pauses automatic compaction after three consecutive failures", async () => {
		const h = await setup();
		// About 14.9K estimated tokens: above the 14.4K threshold, below the 16K window.
		seed(h, "prior observation ".repeat(3_300));
		const failing = vi
			.spyOn(h.session as unknown as { _runDefaultCompaction: () => Promise<never> }, "_runDefaultCompaction")
			.mockRejectedValue(new Error("summary model unavailable"));

		for (let attempt = 0; attempt < 4; attempt++) {
			h.setResponses([fauxAssistantMessage(`answer ${attempt}`)]);
			await h.session.prompt(`prompt ${attempt}`);
		}

		const ends = h.eventsOfType("compaction_end");
		expect(failing).toHaveBeenCalledTimes(3);
		expect(ends).toHaveLength(3);
		expect(ends.map((event) => event.errorMessage?.includes("paused"))).toEqual([false, false, true]);
	});

	it("keeps counting failures when the user switches away and back to the same model", async () => {
		const h = await setup({
			models: [
				{ id: "trigger-model", contextWindow: 16_000, maxTokens: 2_048 },
				{ id: "other-model", contextWindow: 16_000, maxTokens: 2_048 },
			],
		});
		seed(h, "prior observation ".repeat(3_300));
		const internals = h.session as unknown as { _runDefaultCompaction: () => Promise<never> };
		const failing = vi
			.spyOn(internals, "_runDefaultCompaction")
			.mockRejectedValue(new Error("summary model unavailable"));

		h.setResponses([fauxAssistantMessage("answer 0")]);
		await h.session.prompt("prompt 0");
		expect(thresholdFailureCount(h)).toBe(1);

		// Switching models used to clear the count, so the breaker never tripped.
		await h.session.setModel(h.getModel("other-model")!);
		await h.session.setModel(h.getModel("trigger-model")!);

		h.setResponses([fauxAssistantMessage("answer 1")]);
		await h.session.prompt("prompt 1");
		expect(thresholdFailureCount(h)).toBe(2);

		h.setResponses([fauxAssistantMessage("answer 2")]);
		await h.session.prompt("prompt 2");
		expect(thresholdFailureCount(h)).toBe(3);
		expect(failing).toHaveBeenCalledTimes(3);
		expect(h.eventsOfType("compaction_end").at(-1)?.errorMessage).toContain("paused");
	});

	it("pauses immediately when the truncation ladder is exhausted", async () => {
		const h = await setup();
		seed(h, "prior observation ".repeat(3_300));
		const truncated = new SummaryFailure("Summarization failed: generation hit the token cap", {
			provider: "faux",
			model: "trigger-model",
			api: "faux",
			contextWindow: 16_000,
			modelMaxTokens: 2_048,
			inputTokensEstimated: 100,
			reasoning: "off",
			attempts: 3,
			durationMs: 1,
			stopReason: "length",
			degradations: ["thinking-off", "tight-target"],
		});
		const internals = h.session as unknown as { _runDefaultCompaction: () => Promise<never> };
		const failing = vi.spyOn(internals, "_runDefaultCompaction").mockRejectedValue(truncated);

		h.setResponses([fauxAssistantMessage("answer 0")]);
		await h.session.prompt("prompt 0");

		// A summary that survives the whole ladder fails deterministically: retrying the
		// identical request costs another full round trip, so the first failure pauses.
		expect(failing).toHaveBeenCalledTimes(1);
		// Saturated at the limit (AUTO_COMPACTION_FAILURE_LIMIT), not counted one by one.
		expect(thresholdFailureCount(h)).toBe(3);
		expect(h.eventsOfType("compaction_end").at(-1)?.errorMessage).toContain("paused");

		h.setResponses([fauxAssistantMessage("answer 1")]);
		await h.session.prompt("prompt 1");
		expect(failing).toHaveBeenCalledTimes(1);
	});

	it("gives a different summarizer a fresh failure count", async () => {
		const h = await setup({
			models: [
				{ id: "trigger-model", contextWindow: 16_000, maxTokens: 2_048 },
				{ id: "bigger-model", contextWindow: 16_000, maxTokens: 4_096 },
			],
		});
		seed(h, "prior observation ".repeat(3_300));
		const internals = h.session as unknown as { _runDefaultCompaction: () => Promise<never> };
		vi.spyOn(internals, "_runDefaultCompaction").mockRejectedValue(new Error("summary model unavailable"));

		h.setResponses([fauxAssistantMessage("answer 0")]);
		await h.session.prompt("prompt 0");
		h.setResponses([fauxAssistantMessage("answer 1")]);
		await h.session.prompt("prompt 1");
		expect(thresholdFailureCount(h)).toBe(2);

		// A different output cap is a different attempt: the pause does not follow it,
		// and its own failures start from zero while the original model keeps its count.
		await h.session.setModel(h.getModel("bigger-model")!);
		expect(thresholdFailureCount(h, "trigger-model")).toBe(2);
		expect(thresholdFailureCount(h, "bigger-model")).toBe(0);
		expect((h.session as unknown as { _thresholdCompactionPaused: () => boolean })._thresholdCompactionPaused()).toBe(
			false,
		);

		h.setResponses([fauxAssistantMessage("answer 2")]);
		await h.session.prompt("prompt 2");
		expect(thresholdFailureCount(h, "bigger-model")).toBe(1);
		expect(thresholdFailureCount(h, "trigger-model")).toBe(2);
		expect(h.eventsOfType("compaction_end").at(-1)?.errorMessage).not.toContain("paused");
	});

	it("preserves model A's pause even after model B fails on its own", async () => {
		const h = await setup({
			models: [
				{ id: "model-a", contextWindow: 16_000, maxTokens: 2_048 },
				{ id: "model-b", contextWindow: 16_000, maxTokens: 4_096 },
			],
		});
		seed(h, "prior observation ".repeat(3_300));
		const truncated = new SummaryFailure("Summarization failed: generation hit the token cap", {
			provider: "faux",
			model: "model-a",
			api: "faux",
			contextWindow: 16_000,
			modelMaxTokens: 2_048,
			inputTokensEstimated: 100,
			reasoning: "off",
			attempts: 2,
			durationMs: 1,
			stopReason: "length",
			degradations: ["tight-target"],
		});
		const internals = h.session as unknown as {
			_runDefaultCompaction: () => Promise<never>;
			_thresholdCompactionPaused: () => boolean;
		};
		const failing = vi.spyOn(internals, "_runDefaultCompaction");

		// Model A hits deterministic truncation -> paused immediately.
		failing.mockRejectedValueOnce(truncated);
		h.setResponses([fauxAssistantMessage("answer a0")]);
		await h.session.prompt("prompt a0");
		expect(internals._thresholdCompactionPaused()).toBe(true);
		expect(thresholdFailureCount(h, "model-a")).toBe(3);

		// Switch to model B: not paused; one transient failure increments B without overwriting A.
		await h.session.setModel(h.getModel("model-b")!);
		expect(internals._thresholdCompactionPaused()).toBe(false);
		failing.mockRejectedValueOnce(new Error("model B transient failure"));
		h.setResponses([fauxAssistantMessage("answer b0")]);
		await h.session.prompt("prompt b0");
		expect(thresholdFailureCount(h, "model-b")).toBe(1);
		expect(thresholdFailureCount(h, "model-a")).toBe(3);
		expect(internals._thresholdCompactionPaused()).toBe(false);

		// Switch back to model A: still paused (not attempted again).
		await h.session.setModel(h.getModel("model-a")!);
		expect(internals._thresholdCompactionPaused()).toBe(true);
		h.setResponses([fauxAssistantMessage("answer a1")]);
		await h.session.prompt("prompt a1");
		expect(failing).toHaveBeenCalledTimes(2);
	});

	it("attributes a failure to the model active when compaction started, even if switched mid-flight", async () => {
		const h = await setup({
			models: [
				{ id: "model-a", contextWindow: 16_000, maxTokens: 2_048 },
				{ id: "model-b", contextWindow: 16_000, maxTokens: 4_096 },
			],
		});
		seed(h, "prior observation ".repeat(3_300));
		const truncated = new SummaryFailure("Summarization failed: generation hit the token cap", {
			provider: "faux",
			model: "model-a",
			api: "faux",
			contextWindow: 16_000,
			modelMaxTokens: 2_048,
			inputTokensEstimated: 100,
			reasoning: "off",
			attempts: 2,
			durationMs: 1,
			stopReason: "length",
			degradations: ["tight-target"],
		});
		const internals = h.session as unknown as {
			_runDefaultCompaction: () => Promise<never>;
			_thresholdCompactionPaused: () => boolean;
		};
		let countsBeforeModelBAttempt: { modelA: number; modelB: number; pausedOnB: boolean } | undefined;
		const spy = vi
			.spyOn(internals, "_runDefaultCompaction")
			.mockImplementationOnce(async () => {
				// Simulate the user switching to model B while model A's compaction is in flight.
				await h.session.setModel(h.getModel("model-b")!);
				throw truncated;
			})
			.mockImplementationOnce(async () => {
				// Because the failure was attributed to model A (not B), model B is unpaused and gets its own attempt.
				countsBeforeModelBAttempt = {
					modelA: thresholdFailureCount(h, "model-a"),
					modelB: thresholdFailureCount(h, "model-b"),
					pausedOnB: internals._thresholdCompactionPaused(),
				};
				throw new Error("model B transient failure");
			});

		h.setResponses([fauxAssistantMessage("answer while switched")]);
		await h.session.prompt("trigger compaction then switch");

		expect(spy).toHaveBeenCalledTimes(2);
		// Failure from the in-flight compaction was attributed to model A, leaving model B at 0 and unpaused.
		expect(countsBeforeModelBAttempt).toEqual({ modelA: 3, modelB: 0, pausedOnB: false });
		// After model B's own single transient failure, model A remains paused and model B is at 1 (unpaused).
		expect(thresholdFailureCount(h, "model-a")).toBe(3);
		expect(thresholdFailureCount(h, "model-b")).toBe(1);
		expect(h.session.model?.id).toBe("model-b");
		expect(internals._thresholdCompactionPaused()).toBe(false);

		// Persisted failure diagnostics attribute the first attempt to model A's fingerprint.
		const failureEntries = h.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "custom" && entry.customType === "step-compaction-failure");
		expect(failureEntries[0]).toMatchObject({
			data: {
				fingerprint: expect.stringContaining("faux/model-a|maxTokens=2048|window=16000|"),
			},
		});

		// Switching back to model A shows model A is still paused.
		await h.session.setModel(h.getModel("model-a")!);
		expect(internals._thresholdCompactionPaused()).toBe(true);
	});

	it("bounds the number of tracked failure fingerprints", async () => {
		const h = await setup();
		const internals = h.session as unknown as {
			_thresholdCompactionFailures: Map<string, number>;
			_recordThresholdCompactionFailure: (fingerprint: string, deterministic?: boolean) => void;
		};
		for (let i = 0; i < 25; i++) {
			internals._recordThresholdCompactionFailure(`provider/model-${i}|maxTokens=2048|window=16000|thinking=low`);
		}
		expect(internals._thresholdCompactionFailures.size).toBe(16);
		expect(
			internals._thresholdCompactionFailures.has("provider/model-0|maxTokens=2048|window=16000|thinking=low"),
		).toBe(false);
		expect(
			internals._thresholdCompactionFailures.has("provider/model-24|maxTokens=2048|window=16000|thinking=low"),
		).toBe(true);
	});

	it("resumes automatic compaction after a successful manual compaction", async () => {
		const h = await setup();
		seed(h, "prior observation ".repeat(3_300));
		const internals = h.session as unknown as { _runDefaultCompaction: (...args: unknown[]) => Promise<unknown> };
		const original = internals._runDefaultCompaction.bind(h.session);
		const failing = vi
			.spyOn(internals, "_runDefaultCompaction")
			.mockRejectedValue(new Error("summary model unavailable"));
		for (let attempt = 0; attempt < 3; attempt++) {
			h.setResponses([fauxAssistantMessage(`answer ${attempt}`)]);
			await h.session.prompt(`prompt ${attempt}`);
		}
		expect(h.eventsOfType("compaction_end").at(-1)?.errorMessage).toContain("paused");

		failing.mockImplementation(original);
		// History summary plus split-turn prefix summary.
		h.setResponses([fauxAssistantMessage(SUMMARY), fauxAssistantMessage(SUMMARY)]);
		await h.session.compact();
		seed(h, "prior observation ".repeat(3_300));
		h.setResponses([fauxAssistantMessage(SUMMARY), fauxAssistantMessage("answer after resume")]);
		await h.session.prompt("prompt after manual compaction");

		expect(h.eventsOfType("compaction_start").map((event) => event.reason)).toEqual([
			"threshold",
			"threshold",
			"threshold",
			"manual",
			"threshold",
		]);
		expect(h.getPendingResponseCount()).toBe(0);
	});

	it("does not count a failure raised after the compaction was saved", async () => {
		const h = await setup();
		const appendCompaction = h.sessionManager.appendCompaction.bind(h.sessionManager);
		let failNextRebuild = false;
		vi.spyOn(h.sessionManager, "appendCompaction").mockImplementation((...args) => {
			const id = appendCompaction(...args);
			failNextRebuild = true;
			return id;
		});
		const buildSessionContext = h.sessionManager.buildSessionContext.bind(h.sessionManager);
		vi.spyOn(h.sessionManager, "buildSessionContext").mockImplementation(() => {
			if (failNextRebuild) {
				failNextRebuild = false;
				// Simulate a failure after the compaction entry is persisted.
				throw new Error("post-commit failure");
			}
			return buildSessionContext();
		});
		for (let attempt = 0; attempt < 4; attempt++) {
			seed(h, "prior observation ".repeat(3_300));
			// Two summaries (history + split-turn prefix) per compaction, then the answer.
			h.setResponses([
				fauxAssistantMessage(SUMMARY),
				fauxAssistantMessage(SUMMARY),
				fauxAssistantMessage(`answer ${attempt}`),
			]);
			await h.session.prompt(`prompt ${attempt}`);
		}
		const ends = h.eventsOfType("compaction_end");
		expect(ends.map((event) => event.errorMessage === undefined)).toEqual([false, false, false, false]);
		expect(ends.some((event) => event.errorMessage?.includes("paused"))).toBe(false);
		// Each attempt persisted a compaction, so none of them may count as a failure.
		expect(thresholdFailureCount(h)).toBe(0);
	});

	it("keeps the compacted context when a chained request hook returns only a thinking update", async () => {
		const bulk: AgentTool = {
			name: "bulk",
			label: "Bulk",
			description: "Collect evidence",
			parameters: Type.Object({}),
			execute: async () => ({
				content: [{ type: "text", text: `${"bulk evidence ".repeat(7)}\n`.repeat(100) }],
				details: {},
			}),
		};
		const h = await setup({ tools: [bulk], contextWindow: 20_000, triggerRatio: 0.5 });
		// A hook installed before the session's wrapper that never returns a context.
		h.session.agent.beforeModelRequest = async () => ({ thinkingLevel: "off" });
		(h.session as unknown as { _installBeforeModelRequestCompaction(): void })._installBeforeModelRequestCompaction();
		seed(h, "prior observation ".repeat(1_800));
		let finalContext: Context | undefined;
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("bulk", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage(SUMMARY),
			(context) => {
				finalContext = context;
				return fauxAssistantMessage("final answer");
			},
		]);
		await h.session.prompt("run the bulk check");
		expect(h.eventsOfType("compaction_start")).toHaveLength(1);
		// The pre-compaction loop context has no summary; seeing it proves the compacted context was sent.
		expect(JSON.stringify(finalContext?.messages)).toContain("Preserve the bulk evidence result");
	});

	it("checks the first request again when steering arrives during the pre-run compaction", async () => {
		const h = await setup({ contextWindow: 20_000, triggerRatio: 0.5 });
		seed(h, "prior observation ".repeat(2_400));
		const requestChecks: string[] = [];
		const previous = h.session.agent.beforeModelRequest;
		h.session.agent.beforeModelRequest = async (request, signal) => {
			requestChecks.push(request.phase);
			return previous?.(request, signal);
		};
		let steered = false;
		h.setResponses([
			async () => {
				// Summary request for the pre-run compaction: queue large steering while it runs.
				if (!steered) {
					steered = true;
					await h.session.prompt(`STEER ${"large pasted input ".repeat(2_400)}`, { streamingBehavior: "steer" });
				}
				return fauxAssistantMessage(SUMMARY);
			},
			fauxAssistantMessage(SUMMARY),
			fauxAssistantMessage("answer"),
		]);
		await h.session.prompt("start");
		expect(requestChecks[0]).toBe("initial");
		// Pre-run compaction, then a second compaction for the request that now carries the steering.
		expect(h.eventsOfType("compaction_start").map((event) => event.reason)).toEqual(["threshold", "threshold"]);
		expect(h.getPendingResponseCount()).toBe(0);
	});

	it("checks the first request again when an agent_start listener queues steering", async () => {
		const h = await setup({ contextWindow: 20_000, triggerRatio: 0.5 });
		// ~6K tokens: below the 10K threshold during the pre-run check.
		seed(h, "prior observation ".repeat(1_300));
		let steered = false;
		h.session.subscribe((event) => {
			if (event.type === "agent_start" && !steered) {
				steered = true;
				void h.session.prompt(`STEER ${"large pasted input ".repeat(1_700)}`, { streamingBehavior: "steer" });
			}
		});
		let firstTaskContext: Context | undefined;
		let summarizedContext: Context | undefined;
		const respond = (context: Context) => {
			if (context.systemPrompt === SUMMARIZATION_SYSTEM_PROMPT) {
				summarizedContext ??= context;
				return fauxAssistantMessage(SUMMARY);
			}
			firstTaskContext ??= context;
			return fauxAssistantMessage("answer");
		};
		h.setResponses([respond, respond, respond]);
		await h.session.prompt("start");
		expect(steered).toBe(true);
		expect(h.eventsOfType("compaction_start").map((event) => event.reason)).toEqual(["threshold"]);
		// The steer arrives before the compaction, so the handoff carries it instead of the request.
		expect(JSON.stringify(summarizedContext?.messages)).toContain("STEER");
		expect(JSON.stringify(firstTaskContext?.messages)).toContain(
			"Task in progress. Preserve the bulk evidence result.",
		);
		expect(JSON.stringify(firstTaskContext?.messages)).not.toContain("STEER");
		expect(h.session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
	});

	it("re-measures the first request when an agent_start listener refreshes the model to a smaller window", async () => {
		const h = await setup({ contextWindow: 40_000, triggerRatio: 0.5 });
		// ~15K tokens: below 20K (50% of 40K) during the pre-run check, above 10K (50% of 20K) afterwards.
		seed(h, "prior observation ".repeat(3_300));
		h.session.subscribe((event) => {
			if (event.type === "agent_start") {
				// Same provider/id, new object with a smaller window, as a registry refresh produces.
				h.session.agent.state.model = { ...h.session.agent.state.model, contextWindow: 20_000 };
			}
		});
		let taskContext: Context | undefined;
		const respond = (context: Context) => {
			if (context.systemPrompt === SUMMARIZATION_SYSTEM_PROMPT) return fauxAssistantMessage(SUMMARY);
			taskContext ??= context;
			return fauxAssistantMessage("answer");
		};
		h.setResponses([respond, respond, respond]);
		await h.session.prompt("start");
		expect(h.eventsOfType("compaction_start").map((event) => event.reason)).toEqual(["threshold"]);
		expect(JSON.stringify(taskContext?.messages)).toContain("Preserve the bulk evidence result");
		expect(h.session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
	});

	it.each([
		["native", "off"],
		["default CLM", "clm-v1"],
	] as const)(
		"fails open on %s measurement faults and stops measuring after three",
		async (_label, contextProjection) => {
			const h = await setup({ contextProjection });
			seed(h, "prior observation ".repeat(1_000));
			const measure = vi
				.spyOn(h.session as unknown as { _workingContextTokens: () => number }, "_workingContextTokens")
				.mockImplementation(() => {
					throw new Error("estimator fault");
				});
			for (let attempt = 0; attempt < 5; attempt++) {
				h.setResponses([fauxAssistantMessage(`answer ${attempt}`)]);
				await h.session.prompt(`prompt ${attempt}`);
				expect(h.session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
			}
			expect(measure).toHaveBeenCalledTimes(3);
			expect(h.eventsOfType("compaction_start")).toHaveLength(0);
			const failures = h.sessionManager
				.getEntries()
				.filter((entry) => entry.type === "custom" && entry.customType === "step-compaction-failure");
			expect(failures).toHaveLength(3);
		},
	);
});
