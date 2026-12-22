import { createHash } from "node:crypto";
import type { AgentMessage, StreamFn, ThinkingLevel } from "@step-harness/agent-core";
import {
	type AssistantMessage,
	contentText,
	createAssistantMessageEventStream,
	fauxAssistantMessage,
	type Tool,
} from "@step-harness/providers";
import type { Context, Message, Model, SimpleStreamOptions } from "@step-harness/providers/compat";
import { describe, expect, it } from "vitest";
import {
	generateSummaryWithUsage,
	SUMMARIZATION_SYSTEM_PROMPT,
	type WarmSummaryRequest,
} from "../src/core/compaction/index.ts";
import { SummaryFailure } from "../src/core/compaction/summary-diagnostics.ts";
import { convertToLlm, createCompactionSummaryMessage } from "../src/core/messages.ts";

const model: Model<"anthropic-messages"> = {
	id: "warm-summary-test",
	name: "Warm summary test",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://example.invalid",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200000,
	maxTokens: 8192,
};

const overflowMessage = "prompt is too long: 234567 tokens > 200000 maximum";

interface Captured {
	context: Context;
	options: SimpleStreamOptions | undefined;
}

function summaryReply(text = "## User Goal\nShip it"): AssistantMessage {
	return fauxAssistantMessage(text);
}

function overflowReply(): AssistantMessage {
	return { ...summaryReply(""), stopReason: "error", errorMessage: overflowMessage };
}

function toolCallReply(): AssistantMessage {
	return { ...summaryReply(""), content: [{ type: "toolCall", id: "call-1", name: "read", arguments: {} }] };
}

/** Records every request the summary path sends, in order. */
function recorder(responses: AssistantMessage[]): { streamFn: StreamFn; captured: Captured[] } {
	const captured: Captured[] = [];
	const streamFn: StreamFn = (_model, context, options) => {
		captured.push({ context: structuredClone(context), options });
		const response = responses[captured.length - 1] ?? responses[responses.length - 1]!;
		const stream = createAssistantMessageEventStream();
		queueMicrotask(() => {
			if (response.stopReason === "error" || response.stopReason === "aborted") {
				stream.push({ type: "error", reason: response.stopReason, error: response });
				return;
			}
			stream.push({
				type: "done",
				// "pending" only exists on an in-flight message; a recorded reply is terminal.
				reason: response.stopReason === "pending" ? "stop" : response.stopReason,
				message: response,
			});
		});
		return stream;
	};
	return { streamFn, captured };
}

function user(text: string): Message {
	return { role: "user", content: [{ type: "text", text }], timestamp: 1 };
}

function toolResult(text: string, toolCallId: string): Message {
	return {
		role: "toolResult",
		toolCallId,
		toolName: "read",
		content: [{ type: "text", text }],
		isError: false,
		timestamp: 4,
	};
}

/** One assistant turn that called `read`, followed by the result it produced. */
function toolTurn(text: string, toolCallId: string): Message[] {
	return [
		{
			...assistant(`Reading ${toolCallId}`),
			content: [{ type: "toolCall", id: toolCallId, name: "read", arguments: { path: toolCallId } }],
			stopReason: "toolUse",
		},
		toolResult(text, toolCallId),
	];
}

function assistant(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "m",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 2,
	};
}

const tools: Tool[] = [
	{
		name: "read",
		description: "Read a file",
		parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
	} as Tool,
];

function warmRequest(overrides: Partial<WarmSummaryRequest> = {}): WarmSummaryRequest {
	return {
		systemPrompt: "You are the live session's system prompt.",
		tools,
		messages: [user("fix the parser"), assistant("on it"), user("also keep the exit code 17")],
		provider: model.provider,
		model: model.id,
		...overrides,
	};
}

const history: AgentMessage[] = [];

function run(
	warm?: WarmSummaryRequest,
	responses: AssistantMessage[] = [summaryReply()],
	previousSummary?: string,
	options?: {
		model?: Model<"anthropic-messages">;
		thinkingLevel?: ThinkingLevel;
		summaryTargetTokens?: number;
	},
) {
	const { streamFn, captured } = recorder(responses);
	const result = generateSummaryWithUsage(
		history,
		options?.model ?? model,
		undefined,
		"api-key",
		undefined,
		undefined,
		undefined,
		previousSummary,
		options?.thinkingLevel,
		streamFn,
		undefined,
		undefined,
		undefined,
		"session-42",
		options?.summaryTargetTokens,
		warm,
	);
	return { result, captured };
}

describe("warm summary request", () => {
	it("replays the session's own prefix and appends one instruction", async () => {
		const warm = warmRequest();
		const { result, captured } = run(warm);
		const value = await result;

		expect(value.text).toContain("## User Goal");
		expect(captured).toHaveLength(1);
		const [request] = captured;
		expect(request?.context.systemPrompt).toBe(warm.systemPrompt);
		expect(request?.context.tools).toEqual(warm.tools);
		expect(request?.context.messages).toHaveLength(warm.messages.length + 1);
		expect(request?.context.messages.slice(0, warm.messages.length)).toEqual(warm.messages);
		const instruction = request?.context.messages.at(-1);
		expect(instruction?.role).toBe("user");
		expect(contentText(instruction!.content)).toContain("9. Optional Next Step:");
		expect(contentText(instruction!.content)).not.toContain("<conversation>");
	});

	it("replays the conversation being summarized, not the request that preceded it", async () => {
		// The session builds these from its own context, so the newest turn is included by
		// construction. What the summary must never do is replay a prefix and skip its tail.
		const warm = warmRequest({
			messages: [user("q1"), assistant("ANSWER-AFTER-THE-REQUEST"), user("tool output after it")],
		});
		const { result, captured } = run(warm);
		await result;

		const messages = captured[0]!.context.messages;
		expect(messages.slice(0, warm.messages.length)).toEqual(warm.messages);
		expect(contentText(messages.at(-1)!.content)).toContain("Respond with TEXT ONLY");
		expect(JSON.stringify(messages)).toContain("ANSWER-AFTER-THE-REQUEST");
	});

	it("trims the oldest turns and retries when the replay is rejected as too long", async () => {
		const warm = warmRequest({
			messages: [
				user("TASK-ANCHOR"),
				assistant("OLD-TURN-1"),
				user("OLD-TURN-2"),
				assistant("old reply 2"),
				user("NEWEST-TURN-3"),
				assistant("newest reply 3"),
			],
		});
		const { result, captured } = run(warm, [overflowReply(), summaryReply("trimmed summary")]);
		await result;

		expect(captured).toHaveLength(2);
		// Not the cold serialized form: the retry is still a replay, so the cache still applies.
		expect(captured[1]!.context.systemPrompt).toBe(warm.systemPrompt);
		const retried = captured[1]!.context.messages;
		// The pinned task statement survives; the turn after it is the one that goes.
		expect(contentText(retried[0]!.content)).toContain("TASK-ANCHOR");
		expect(JSON.stringify(retried)).not.toContain("OLD-TURN-1");
		expect(JSON.stringify(retried)).toContain("NEWEST-TURN-3");
		expect(contentText(retried.at(-1)!.content)).toContain("Respond with TEXT ONLY");
	});

	it("trims whole tool turns when the conversation hangs off one user message", async () => {
		// The shape every post-compaction context has: the previous summary is the only user turn, and
		// everything after it is assistant/tool output. Grouping by user messages alone finds one turn
		// and gives up, which is why the retry never trimmed anything in a long session.
		const warm = warmRequest({
			messages: [
				user("TASK-ANCHOR"),
				...toolTurn("OLDEST-READ", "call-1"),
				...toolTurn("MIDDLE-READ", "call-2"),
				...toolTurn("NEWEST-READ", "call-3"),
			],
		});
		const { result, captured } = run(warm, [overflowReply(), summaryReply("trimmed summary")]);
		await result;

		expect(captured).toHaveLength(2);
		expect(captured[1]!.context.systemPrompt).toBe(warm.systemPrompt);
		const retried = captured[1]!.context.messages;
		const text = JSON.stringify(retried);
		expect(text).toContain("TASK-ANCHOR");
		expect(text).not.toContain("OLDEST-READ");
		expect(text).toContain("MIDDLE-READ");
		expect(text).toContain("NEWEST-READ");
		// The gap is named right after the pinned turn, and the call that survived still leads with
		// its assistant message rather than an orphaned result.
		expect(contentText(retried[0]!.content)).toContain("TASK-ANCHOR");
		expect(contentText(retried[1]!.content)).toContain("truncated for compaction retry");
		expect(retried[2]!.role).toBe("assistant");
	});

	it("opens a trimmed replay with a user turn when no user turn leads it", async () => {
		const warm = warmRequest({
			messages: [
				...toolTurn("OLDEST-READ", "call-1"),
				...toolTurn("MIDDLE-READ", "call-2"),
				...toolTurn("NEWEST-READ", "call-3"),
			],
		});
		const { result, captured } = run(warm, [overflowReply(), summaryReply("trimmed summary")]);
		await result;

		const retried = captured[1]!.context.messages;
		expect(contentText(retried[0]!.content)).toContain("truncated for compaction retry");
		expect(retried[1]!.role).toBe("assistant");
		expect(JSON.stringify(retried)).not.toContain("OLDEST-READ");
		expect(JSON.stringify(retried)).toContain("NEWEST-READ");
	});

	it("falls back to the cold request when nothing is left to trim", async () => {
		// A single turn cannot be trimmed: dropping it would leave the summary nothing to read.
		const warm = warmRequest({ messages: [user("ONLY-TURN")] });
		const { result, captured } = run(warm, [overflowReply(), summaryReply("recovered")]);
		await result;

		expect(captured).toHaveLength(2);
		expect(captured[1]!.context.systemPrompt).toBe(SUMMARIZATION_SYSTEM_PROMPT);
		expect(captured[1]!.options?.cacheRetention).toBe("none");
	});

	it("reads the session's cache instead of writing a new one", async () => {
		const { result, captured } = run(warmRequest());
		await result;

		expect(captured[0]?.options?.cacheRetention).toBe("short");
		expect(captured[0]?.options?.skipFinalCacheWrite).toBe(true);
		expect(captured[0]?.options?.sessionId).toBe("session-42");
	});

	it("falls back when the replay answers with a tool call and no text", async () => {
		const { result, captured } = run(warmRequest(), [toolCallReply(), summaryReply("recovered again")]);

		await expect(result).resolves.toMatchObject({ text: "recovered again" });
		expect(captured).toHaveLength(2);
		expect(captured[1]?.context.systemPrompt).toBe(SUMMARIZATION_SYSTEM_PROMPT);
	});

	it("keeps the cold request when the prefix came from another model", async () => {
		const { result, captured } = run(warmRequest({ model: "some-other-model" }));
		await result;

		expect(captured).toHaveLength(1);
		expect(captured[0]?.context.systemPrompt).toBe(SUMMARIZATION_SYSTEM_PROMPT);
		expect(captured[0]?.options?.cacheRetention).toBe("none");
	});

	it("caps warm summary output budget and degrades length stops with thinking-off then tight-target", async () => {
		const reasoningModel: Model<"anthropic-messages"> = { ...model, reasoning: true, maxTokens: 65536 };
		const lengthReply = (output: number, reasoning: number): AssistantMessage => ({
			...summaryReply("partial"),
			stopReason: "length",
			usage: {
				input: 1000,
				output,
				cacheRead: 0,
				cacheWrite: 0,
				reasoning,
				totalTokens: 1000 + output,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		});

		// Recovery on thinking-off: warm replay succeeds on attempt 2 without falling back to cold.
		const recovered = run(warmRequest(), [lengthReply(32000, 24000), summaryReply("warm recovered")], undefined, {
			model: reasoningModel,
			thinkingLevel: "medium",
		});
		const value = await recovered.result;
		expect(value.text).toBe("warm recovered");
		expect(recovered.captured).toHaveLength(2);
		expect(recovered.captured[0]?.options).toMatchObject({ maxTokens: 32_000, reasoning: "medium" });
		expect(recovered.captured[1]?.options).toMatchObject({ maxTokens: 32_000 });
		expect(recovered.captured[1]?.options).not.toHaveProperty("reasoning");
		expect(recovered.captured[1]?.context.systemPrompt).toBe(warmRequest().systemPrompt);
		expect(value.diagnostics?.degradations).toEqual(["thinking-off"]);
		expect(value.diagnostics?.attemptDetails).toHaveLength(2);

		// Exhausted ladder fails closed as SummaryFailure without falling back to cold.
		const exhausted = run(
			warmRequest(),
			[lengthReply(32000, 24000), lengthReply(32000, 0), lengthReply(32000, 0)],
			undefined,
			{ model: reasoningModel, thinkingLevel: "medium" },
		);
		let caught: unknown;
		try {
			await exhausted.result;
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(SummaryFailure);
		expect((caught as Error).message).toContain("generation hit the token cap");
		expect(exhausted.captured).toHaveLength(3);
		expect(contentText(exhausted.captured[2]!.context.messages.at(-1)!.content)).toContain(
			"Rewrite the summary at half the length",
		);
		expect((caught as SummaryFailure).diagnostics).toMatchObject({
			attempts: 3,
			degradations: ["thinking-off", "tight-target"],
			stopReason: "length",
		});
		expect((caught as SummaryFailure).diagnostics.attemptDetails).toHaveLength(3);
	});

	it("replays with the cached prefix thinkingLevel and thinkingBudgets while cold fallback keeps the capped level", async () => {
		const reasoningModel: Model<"anthropic-messages"> = { ...model, reasoning: true, maxTokens: 65536 };
		const budgets = { high: 12_000 };

		// Warm replay honors warm.thinkingLevel ("max") and warm.thinkingBudgets even when the
		// cold compaction thinkingLevel is capped at "low".
		const warmHit = run(
			warmRequest({ thinkingLevel: "max", thinkingBudgets: budgets }),
			[summaryReply("warm ok")],
			undefined,
			{ model: reasoningModel, thinkingLevel: "low" },
		);
		await expect(warmHit.result).resolves.toMatchObject({ text: "warm ok" });
		expect(warmHit.captured).toHaveLength(1);
		expect(warmHit.captured[0]?.options).toMatchObject({ reasoning: "max", thinkingBudgets: budgets });

		// When warm replay falls back to the serialized cold request (e.g. tool call), the cold
		// request uses the capped thinkingLevel ("low") without warm thinkingBudgets.
		const fallback = run(
			warmRequest({ thinkingLevel: "max", thinkingBudgets: budgets }),
			[toolCallReply(), summaryReply("cold recovered")],
			undefined,
			{ model: reasoningModel, thinkingLevel: "low" },
		);
		await expect(fallback.result).resolves.toMatchObject({ text: "cold recovered" });
		expect(fallback.captured).toHaveLength(2);
		expect(fallback.captured[0]?.options).toMatchObject({ reasoning: "max", thinkingBudgets: budgets });
		expect(fallback.captured[1]?.context.systemPrompt).toBe(SUMMARIZATION_SYSTEM_PROMPT);
		expect(fallback.captured[1]?.options).toMatchObject({ reasoning: "low" });
		expect(fallback.captured[1]?.options).not.toHaveProperty("thinkingBudgets");

		// A warm prefix sent with reasoning off stays off even if cold thinkingLevel is non-off.
		const warmOff = run(warmRequest({ thinkingLevel: "off" }), [summaryReply("warm off ok")], undefined, {
			model: reasoningModel,
			thinkingLevel: "low",
		});
		await warmOff.result;
		expect(warmOff.captured[0]?.options).not.toHaveProperty("reasoning");

		// Length-stop degradation on warm replay strips both reasoning and thinkingBudgets.
		const lengthStop: AssistantMessage = { ...summaryReply("partial"), stopReason: "length" };
		const degraded = run(
			warmRequest({ thinkingLevel: "max", thinkingBudgets: budgets }),
			[lengthStop, summaryReply("degraded ok")],
			undefined,
			{ model: reasoningModel, thinkingLevel: "low" },
		);
		await expect(degraded.result).resolves.toMatchObject({ text: "degraded ok" });
		expect(degraded.captured).toHaveLength(2);
		expect(degraded.captured[0]?.options).toMatchObject({ reasoning: "max", thinkingBudgets: budgets });
		expect(degraded.captured[1]?.options).not.toHaveProperty("reasoning");
		expect(degraded.captured[1]?.options).not.toHaveProperty("thinkingBudgets");
	});
});

describe("compaction summary contract", () => {
	it("asks for Claude Code's nine sections, in order", async () => {
		const { result, captured } = run();
		await result;

		const prompt = contentText(captured[0]!.context.messages[0]!.content);
		const order = [
			"1. Primary Request and Intent:",
			"2. Key Technical Concepts:",
			"3. Files and Code Sections:",
			"4. Errors and fixes:",
			"5. Problem Solving:",
			"6. All user messages:",
			"7. Pending Tasks:",
			"8. Current Work:",
			"9. Optional Next Step:",
		];
		const positions = order.map((heading) => prompt.indexOf(heading));
		expect(positions.every((position) => position >= 0)).toBe(true);
		expect([...positions].sort((a, b) => a - b)).toEqual(positions);
		// Claude Code asks for the whole file's relevant code, which is what replaces the tail we no longer keep.
		expect(prompt).toContain("include full code snippets where applicable");
		expect(prompt).toContain("condense or drop old code snippets");
		expect(prompt).not.toContain("## Do Not Repeat");
		expect(prompt).not.toContain("Detail requirements:");
		expect(prompt).not.toContain("A complete handoff matters more than brevity");
	});

	it("guides warm and update compactions to condense finished earlier requests", async () => {
		const warmRun = run(warmRequest());
		await warmRun.result;
		const warmPrompt = contentText(warmRun.captured[0]!.context.messages.at(-1)!.content);
		expect(warmPrompt).toContain("condense completed historical requests to outcomes and file-path indexes");

		const updateRun = run(undefined, [summaryReply()], "1. Primary Request and Intent:\nEarlier work");
		await updateRun.result;
		const updatePrompt = contentText(updateRun.captured[0]!.context.messages[0]!.content);
		expect(updatePrompt).toContain("active or unresolved goals");
		expect(updatePrompt).toContain("instead of carrying old code snippets forward verbatim");
		expect(updatePrompt).not.toContain("Do not drop or dilute them.");
	});

	it("lists only what the user typed, not the frames the harness injects", async () => {
		const { result, captured } = run();
		await result;

		const prompt = contentText(captured[0]!.context.messages[0]!.content);
		const section = prompt.slice(prompt.indexOf("6. All user messages:"), prompt.indexOf("7. Pending Tasks:"));
		expect(section).toContain("List ALL user messages that are not tool results");
		// The runtime-context snapshot reaches the summarizer as a user turn; naming the frame
		// is what stops it from being quoted as something the person said.
		expect(section).toContain("<system-reminder>");
		expect(section).toContain("background or notification deliveries");
		expect(section).toContain("and this summarization request itself");
		expect(section).toContain("under 1. Primary Request and Intent");
	});

	it("pins the default-budget history, update, and warm templates", async () => {
		// docs/compaction-integrity.md publishes these hashes for the default 16k target / 32k ceiling.
		const defaultBudgetModel: Model<"anthropic-messages"> = { ...model, maxTokens: 65536 };
		const framing = "\n</conversation>\n\n";
		const suffixOf = (text: string) => text.slice(text.lastIndexOf(framing) + framing.length);
		const digest = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

		const cold = run(undefined, [summaryReply()], undefined, { model: defaultBudgetModel });
		await cold.result;
		expect(digest(suffixOf(contentText(cold.captured[0]!.context.messages[0]!.content)))).toBe(
			"00855fc61b7741d67009f019f9afd1ac4fc8b171c0331f22a3f10f184dec1671",
		);

		const update = run(undefined, [summaryReply()], "## User Goal\nearlier", { model: defaultBudgetModel });
		await update.result;
		const updatePrompt = contentText(update.captured[0]!.context.messages[0]!.content);
		const updateFraming = "\n</previous-summary>\n\n";
		expect(digest(updatePrompt.slice(updatePrompt.lastIndexOf(updateFraming) + updateFraming.length))).toBe(
			"cb4f3ec964b45c2abc71e121021e6bd0b299868d3f38a620d7a7dca3a9565a97",
		);

		const warm = run(warmRequest(), [summaryReply()], undefined, { model: defaultBudgetModel });
		await warm.result;
		expect(digest(contentText(warm.captured[0]!.context.messages.at(-1)!.content))).toBe(
			"aa6855a68ab63a222536d8e9df7fc1626ebcd15b990bf377ef6fb80031732e79",
		);
	});

	it("points the next model at the state and next step instead of redoing work", () => {
		const converted = convertToLlm([
			createCompactionSummaryMessage("8. Current Work:\nEditing the parser", 100, "2026-12-07T00:00:00.000Z"),
		]);
		const text = contentText(converted[0]!.content);
		expect(text).toContain("Section 8 is where the work stands");
		expect(text).toContain("does not need running again");
		expect(text).toContain("do not acknowledge this summary");
		expect(text).not.toContain("read the full transcript at:");
	});

	it("includes the full transcript path when backed by a session file", () => {
		const transcriptPath = "/tmp/sessions/2026-12-08_session.jsonl";
		const converted = convertToLlm([
			createCompactionSummaryMessage(
				"8. Current Work:\nEditing the parser",
				100,
				"2026-12-07T00:00:00.000Z",
				transcriptPath,
			),
		]);
		const text = contentText(converted[0]!.content);
		const closeTag = text.indexOf("</summary>");
		const escapeHatch = text.indexOf(`read the full transcript at: ${transcriptPath}`);
		const resume = text.indexOf("Resume the work from where it stopped:");
		expect(closeTag).toBeGreaterThan(0);
		expect(escapeHatch).toBeGreaterThan(closeTag);
		expect(resume).toBeGreaterThan(escapeHatch);
	});
});
