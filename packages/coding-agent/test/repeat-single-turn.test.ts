import { createHash } from "node:crypto";
import type { AssistantMessage, AssistantMessageEvent, ToolCall } from "@step-harness/providers";
import { describe, expect, it } from "vitest";
import {
	createRepeatSingleTurnGuard,
	REPEAT_SINGLE_TOOL_CALL_REPEAT_AFTER,
	REPEAT_SINGLE_TURN_MAX_TRACKED_IDENTITIES,
	REPEAT_SINGLE_TURN_RECENT_UNITS,
	type RepeatSingleTurnGuard,
} from "../src/features/repeat-single-turn.ts";

const UNIT = "This is a repeated sentence.\n";
const UNIT_CODE_POINTS = Array.from("This is a repeated sentence").length;
const RUN_ON_CODE_POINTS = 4_096 * 3;

function assistant(content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "test",
		provider: "test",
		model: "test",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 0,
	};
}

function start(guard: RepeatSingleTurnGuard): void {
	guard.observe({ type: "start", partial: assistant([]) });
}

function delta(
	guard: RepeatSingleTurnGuard,
	contentIndex: number,
	text: string,
	channel: "text" | "thinking" = "text",
): void {
	const event: AssistantMessageEvent =
		channel === "text"
			? { type: "text_delta", contentIndex, delta: text, partial: assistant([]) }
			: { type: "thinking_delta", contentIndex, delta: text, partial: assistant([]) };
	guard.observe(event);
}

function toolCall(index: number, name: string, args: Record<string, unknown>): ToolCall {
	return { type: "toolCall", id: `call-${index}`, name, arguments: args };
}

function observeToolCall(guard: RepeatSingleTurnGuard, index: number, call: ToolCall): void {
	guard.observe({ type: "toolcall_end", contentIndex: index, toolCall: call, partial: assistant([]) });
}

function finishText(guard: RepeatSingleTurnGuard, text: string, channel: "text" | "thinking" = "text"): void {
	guard.finish(assistant([channel === "text" ? { type: "text", text } : { type: "thinking", thinking: text }]));
}

/** Deterministic low-diversity text whose token order has no short exact period. */
function aperiodicTokens(tokens: readonly string[], codePoints: number): string {
	let state = 1;
	let result = "";
	let length = 0;
	while (length < codePoints) {
		state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
		const token = tokens[(state >>> 16) % tokens.length];
		result += token;
		length += Array.from(token).length;
	}
	return result;
}

describe("single-turn unit detection", () => {
	it("latches after 4000 normalized code points and few distinct hashes", () => {
		const guard = createRepeatSingleTurnGuard();
		start(guard);
		const text = UNIT.repeat(REPEAT_SINGLE_TURN_RECENT_UNITS);
		for (let offset = 0; offset < text.length; offset += 137) delta(guard, 0, text.slice(offset, offset + 137));
		const expectedCount = REPEAT_SINGLE_TURN_RECENT_UNITS;
		expect(guard.result).toEqual({ kind: "text_unit", count: expectedCount });
		finishText(guard, text);
		expect(guard.result).toEqual({ kind: "text_unit", count: expectedCount });
	});

	it("requires a full recent-unit window even when long units exceed the code-point threshold", () => {
		const guard = createRepeatSingleTurnGuard();
		const longUnit = `${"x".repeat(80)}.\n`;
		finishText(guard, longUnit.repeat(100));
		expect(guard.stats.unitCodePoints).toBeGreaterThan(4_000);
		expect(guard.result).toBeUndefined();
		const full = createRepeatSingleTurnGuard();
		finishText(full, longUnit.repeat(REPEAT_SINGLE_TURN_RECENT_UNITS));
		expect(full.result).toMatchObject({ kind: "text_unit" });
	});

	it("does not hit below the cumulative code-point threshold", () => {
		const guard = createRepeatSingleTurnGuard();
		finishText(guard, "abc.\n".repeat(1_000));
		expect(guard.result).toBeUndefined();
		expect(guard.stats.unitCodePoints).toBe(3_000);

		const hit = createRepeatSingleTurnGuard();
		finishText(hit, "abc.\n".repeat(1_334));
		expect(hit.result).toMatchObject({ kind: "text_unit" });
		expect(hit.stats.unitCodePoints).toBe(4_002);
	});

	it("normalizes case, whitespace, and sentence-ending punctuation", () => {
		const guard = createRepeatSingleTurnGuard();
		const variants = ["Repeat ME.\n", "repeat me!\n", "REPEAT ME？\n", "  RePeAt Me.   \n"];
		finishText(guard, variants.join("").repeat(150));
		expect(guard.result).toMatchObject({ kind: "text_unit" });
		expect(guard.stats.distinctUnitHashes).toBe(1);
	});

	it("keeps reasoning and visible text in independent lanes", () => {
		const guard = createRepeatSingleTurnGuard();
		start(guard);
		delta(guard, 0, UNIT.repeat(140), "thinking");
		delta(guard, 1, UNIT.repeat(140), "text");
		guard.finish(
			assistant([
				{ type: "thinking", thinking: UNIT.repeat(140) },
				{ type: "text", text: UNIT.repeat(140) },
			]),
		);
		expect(guard.result).toBeUndefined();
		expect(guard.stats.unitCodePoints).toBe(UNIT_CODE_POINTS * 280);
		expect(guard.stats.distinctUnitHashes).toBe(2);
	});

	it("detects repeated reasoning through the non-streaming fallback", () => {
		const guard = createRepeatSingleTurnGuard();
		finishText(guard, UNIT.repeat(REPEAT_SINGLE_TURN_RECENT_UNITS), "thinking");
		expect(guard.result).toEqual({ kind: "reasoning_unit", count: REPEAT_SINGLE_TURN_RECENT_UNITS });
	});

	it("detects CJK units and counts Unicode code points", () => {
		const guard = createRepeatSingleTurnGuard();
		finishText(guard, "这是一个重复的句子。".repeat(500));
		expect(guard.result).toMatchObject({ kind: "text_unit" });
		expect(guard.stats.unitCodePoints).toBe(4_500);
		expect(guard.result?.count).toBe(REPEAT_SINGLE_TURN_RECENT_UNITS);
	});

	it("ignores units made only of emoji and punctuation", () => {
		const guard = createRepeatSingleTurnGuard();
		finishText(guard, "😀😃😄！\n".repeat(2_000));
		expect(guard.result).toBeUndefined();
		expect(guard.stats.unitCodePoints).toBe(0);
	});

	it("requires at most 16 distinct complete-unit hashes", () => {
		const unique = (index: number): string => `unique ${index} ${"x".repeat(220)}.\n`;
		const allowed = createRepeatSingleTurnGuard();
		finishText(
			allowed,
			Array.from({ length: 16 }, (_, index) => unique(index))
				.join("")
				.repeat(REPEAT_SINGLE_TURN_RECENT_UNITS / 16),
		);
		expect(allowed.result).toMatchObject({ kind: "text_unit" });

		const denied = createRepeatSingleTurnGuard();
		finishText(denied, Array.from({ length: 17 }, (_, index) => unique(index)).join(""));
		expect(denied.result).toBeUndefined();
		expect(denied.stats.distinctUnitHashes).toBe(17);
	});

	it("evicts old units from the 256-entry ring", () => {
		const guard = createRepeatSingleTurnGuard();
		const unique = Array.from({ length: 300 }, (_, index) => `unique line ${index} ${"x".repeat(20)}\n`).join("");
		finishText(guard, unique + UNIT.repeat(260));
		expect(guard.result).toMatchObject({ kind: "text_unit" });
		expect(guard.stats.recentUnits).toBe(REPEAT_SINGLE_TURN_RECENT_UNITS);
		expect(guard.stats.distinctUnitHashes).toBe(1);
	});
});

describe("single-turn run-on detection", () => {
	it("carries an exact short period across 4096-code-point block boundaries", () => {
		const guard = createRepeatSingleTurnGuard();
		const pattern = "abcdefghijklm";
		finishText(guard, pattern.repeat(Math.ceil(RUN_ON_CODE_POINTS / pattern.length)));
		expect(guard.result).toEqual({ kind: "text_run_on", count: 3 });
	});

	it("detects a long exact period with more than eight token types", () => {
		const guard = createRepeatSingleTurnGuard();
		const sentence = "This is a long repeated sentence with more than eight distinct words and no delimiters ";
		finishText(guard, sentence.repeat(Math.ceil(RUN_ON_CODE_POINTS / Array.from(sentence).length)));
		expect(guard.result).toEqual({ kind: "text_run_on", count: 3 });
	});

	it("detects a long period that starts after an aperiodic prefix", () => {
		const guard = createRepeatSingleTurnGuard();
		const sentence = "This is a long repeated sentence with more than eight distinct words and no delimiters ";
		const prefix = aperiodicTokens(
			["alpha ", "beta ", "gamma ", "delta ", "epsilon ", "zeta ", "eta ", "theta "],
			4_096,
		);
		finishText(guard, prefix + sentence.repeat(Math.ceil((RUN_ON_CODE_POINTS * 2) / Array.from(sentence).length)));
		expect(guard.result).toEqual({ kind: "text_run_on", count: 3 });
	});

	it.each(["abc", "-", "无限循环"])("detects a short period after an aperiodic prefix: %s", (pattern) => {
		const guard = createRepeatSingleTurnGuard();
		const prefix = aperiodicTokens(
			["alpha ", "beta ", "gamma ", "delta ", "epsilon ", "zeta ", "eta ", "theta "],
			4_096,
		);
		finishText(guard, prefix + pattern.repeat(Math.ceil((RUN_ON_CODE_POINTS * 2) / Array.from(pattern).length)));
		expect(guard.result).toEqual({ kind: "text_run_on", count: 3 });
	});

	it("detects a repeated CJK run-on", () => {
		const guard = createRepeatSingleTurnGuard();
		finishText(guard, "无限循环".repeat(RUN_ON_CODE_POINTS / 4));
		expect(guard.result).toEqual({ kind: "text_run_on", count: 3 });
	});

	it("detects low-diversity word and emoji blocks", () => {
		const words = createRepeatSingleTurnGuard();
		finishText(words, aperiodicTokens(["a ", "bb ", "ccc ", "dddd "], RUN_ON_CODE_POINTS));
		expect(words.result).toEqual({ kind: "text_run_on", count: 3 });

		const emoji = createRepeatSingleTurnGuard();
		finishText(emoji, aperiodicTokens(["😀", "😃", "😄", "😁"], RUN_ON_CODE_POINTS));
		expect(emoji.result).toEqual({ kind: "text_run_on", count: 3 });
	});

	it("allows an exact short period made only of symbols", () => {
		const guard = createRepeatSingleTurnGuard();
		finishText(guard, "-".repeat(RUN_ON_CODE_POINTS));
		expect(guard.result).toEqual({ kind: "text_run_on", count: 3 });
	});

	it("does not apply the token-density rule to aperiodic symbols", () => {
		const guard = createRepeatSingleTurnGuard();
		finishText(guard, aperiodicTokens(["-", "=", "*", "+"], RUN_ON_CODE_POINTS));
		expect(guard.result).toBeUndefined();

		const pictographicSymbols = createRepeatSingleTurnGuard();
		finishText(pictographicSymbols, aperiodicTokens(["©", "®", "™", "↔"], RUN_ON_CODE_POINTS));
		expect(pictographicSymbols.result).toBeUndefined();
	});
});

describe("content that must not look like a loop", () => {
	it("allows long hex hashes", () => {
		const guard = createRepeatSingleTurnGuard();
		const text = Array.from({ length: 200 }, (_, index) =>
			createHash("sha256").update(`hash-${index}`).digest("hex"),
		).join("");
		finishText(guard, text);
		expect(guard.result).toBeUndefined();
	});

	it("allows long base64 data", () => {
		const guard = createRepeatSingleTurnGuard();
		const text = Array.from({ length: 200 }, (_, index) =>
			createHash("sha256").update(`base64-${index}`).digest("base64"),
		).join("");
		finishText(guard, text);
		expect(guard.result).toBeUndefined();
	});

	it("allows varied code, including a single-line run-on", () => {
		const guard = createRepeatSingleTurnGuard();
		const text = Array.from({ length: 300 }, (_, index) => `const value${index} = compute(${index}); `).join("");
		finishText(guard, text);
		expect(guard.result).toBeUndefined();
	});

	it("allows varied table rows", () => {
		const guard = createRepeatSingleTurnGuard();
		const text = Array.from(
			{ length: 200 },
			(_, index) => `| row-${index} | value-${index} | status-${index} |\n`,
		).join("");
		finishText(guard, text);
		expect(guard.result).toBeUndefined();
	});

	it("allows varied pretty-printed JSON", () => {
		const guard = createRepeatSingleTurnGuard();
		const text = Array.from({ length: 120 }, (_, index) =>
			JSON.stringify({ index, value: `value-${index}`, nested: { index } }, null, 2),
		).join("\n");
		finishText(guard, text);
		expect(guard.result).toBeUndefined();
	});
});

describe("stream fallback and attempt isolation", () => {
	it("does not count streamed text again when message_end carries the same final content", () => {
		const guard = createRepeatSingleTurnGuard();
		start(guard);
		const text = UNIT.repeat(100);
		const midpoint = Math.floor(text.length / 2);
		delta(guard, 0, text.slice(0, midpoint));
		delta(guard, 0, text.slice(midpoint));
		finishText(guard, text);
		expect(guard.result).toBeUndefined();
		expect(guard.stats.unitCodePoints).toBe(UNIT_CODE_POINTS * 100);
	});

	it("appends only the unseen final-content suffix", () => {
		const guard = createRepeatSingleTurnGuard();
		start(guard);
		delta(guard, 0, UNIT.repeat(100));
		finishText(guard, UNIT.repeat(REPEAT_SINGLE_TURN_RECENT_UNITS));
		expect(guard.result).toMatchObject({ kind: "text_unit" });
		expect(guard.stats.unitCodePoints).toBe(UNIT_CODE_POINTS * REPEAT_SINGLE_TURN_RECENT_UNITS);
	});

	it("starts fresh for each physical assistant attempt", () => {
		const guard = createRepeatSingleTurnGuard();
		start(guard);
		finishText(guard, UNIT.repeat(REPEAT_SINGLE_TURN_RECENT_UNITS));
		expect(guard.result).toMatchObject({ kind: "text_unit" });
		start(guard);
		expect(guard.result).toBeUndefined();
		finishText(guard, UNIT);
		expect(guard.result).toBeUndefined();
	});

	it("keeps the first match latched until reset", () => {
		const guard = createRepeatSingleTurnGuard();
		finishText(guard, UNIT.repeat(REPEAT_SINGLE_TURN_RECENT_UNITS));
		const first = guard.result;
		finishText(guard, UNIT.repeat(REPEAT_SINGLE_TURN_RECENT_UNITS));
		expect(guard.result).toBe(first);
		guard.reset();
		expect(guard.result).toBeUndefined();
	});
});

describe("repeated tool calls in one assistant message", () => {
	it("hits on five identical name and canonical-argument signatures", () => {
		const guard = createRepeatSingleTurnGuard();
		start(guard);
		for (let index = 0; index < REPEAT_SINGLE_TOOL_CALL_REPEAT_AFTER; index++) {
			const args =
				index % 2 === 0 ? { path: "a.ts", nested: { a: 1, b: 2 } } : { nested: { b: 2, a: 1 }, path: "a.ts" };
			observeToolCall(guard, index, toolCall(index, "read_file", args));
		}
		expect(guard.result).toEqual({ kind: "tool_call", count: 5 });
	});

	it("does not count four calls, different names, or different arguments", () => {
		const guard = createRepeatSingleTurnGuard();
		for (let index = 0; index < 4; index++)
			observeToolCall(guard, index, toolCall(index, "read_file", { path: "a.ts" }));
		for (let index = 4; index < 8; index++)
			observeToolCall(guard, index, toolCall(index, "write_file", { path: "a.ts" }));
		for (let index = 8; index < 12; index++)
			observeToolCall(guard, index, toolCall(index, "read_file", { path: `${index}.ts` }));
		expect(guard.result).toBeUndefined();
	});

	it("deduplicates toolcall_end and message_end by contentIndex", () => {
		const guard = createRepeatSingleTurnGuard();
		const calls = Array.from({ length: 4 }, (_, index) => toolCall(index, "read_file", { path: "a.ts" }));
		for (const [index, call] of calls.entries()) {
			observeToolCall(guard, index, call);
			observeToolCall(guard, index, call);
		}
		guard.finish(assistant(calls));
		expect(guard.result).toBeUndefined();
		expect(guard.stats.trackedToolSignatures).toBe(1);
	});

	it("uses final content for non-streaming tool calls", () => {
		const guard = createRepeatSingleTurnGuard();
		guard.finish(assistant(Array.from({ length: 5 }, (_, index) => toolCall(index, "read_file", { path: "a.ts" }))));
		expect(guard.result).toEqual({ kind: "tool_call", count: 5 });
	});

	it("does not share tool-call counts across physical attempts", () => {
		const guard = createRepeatSingleTurnGuard();
		for (let index = 0; index < 4; index++)
			observeToolCall(guard, index, toolCall(index, "read_file", { path: "a.ts" }));
		start(guard);
		observeToolCall(guard, 0, toolCall(0, "read_file", { path: "a.ts" }));
		expect(guard.result).toBeUndefined();
	});

	it("bounds the signature map to 512 entries", () => {
		const guard = createRepeatSingleTurnGuard();
		for (let index = 0; index <= REPEAT_SINGLE_TURN_MAX_TRACKED_IDENTITIES; index++) {
			observeToolCall(guard, index, toolCall(index, "read_file", { path: `${index}.ts` }));
		}
		expect(guard.stats.trackedToolSignatures).toBe(REPEAT_SINGLE_TURN_MAX_TRACKED_IDENTITIES);
		for (let repeat = 0; repeat < 4; repeat++) {
			observeToolCall(guard, 600 + repeat, toolCall(600 + repeat, "read_file", { path: "0.ts" }));
		}
		expect(guard.result).toBeUndefined();
		for (let repeat = 0; repeat < 4; repeat++) {
			observeToolCall(guard, 700 + repeat, toolCall(700 + repeat, "read_file", { path: "512.ts" }));
		}
		expect(guard.result).toEqual({ kind: "tool_call", count: 5 });
		expect(guard.stats.trackedToolSignatures).toBe(REPEAT_SINGLE_TURN_MAX_TRACKED_IDENTITIES);
	});
});

describe("privacy and fail-open behavior", () => {
	it("never exposes unit text or tool arguments", () => {
		const secret = "private-generated-text-that-must-not-escape";
		const guard = createRepeatSingleTurnGuard();
		finishText(guard, `${secret}.\n`.repeat(REPEAT_SINGLE_TURN_RECENT_UNITS));
		expect(guard.result).toBeDefined();
		expect(JSON.stringify(guard)).not.toContain(secret);
		expect(JSON.stringify(guard.result)).not.toContain(secret);
		expect(Object.keys(guard.stats).sort()).toEqual([
			"activeStreams",
			"bufferedCodePoints",
			"distinctUnitHashes",
			"recentUnits",
			"trackedToolSignatures",
			"unitCodePoints",
		]);

		const toolGuard = createRepeatSingleTurnGuard();
		const calls = Array.from({ length: 5 }, (_, index) => toolCall(index, "write_file", { content: secret }));
		toolGuard.finish(assistant(calls));
		expect(JSON.stringify(toolGuard)).not.toContain(secret);
		expect(JSON.stringify(toolGuard.result)).not.toContain(secret);
	});

	it("contains internal exceptions and recovers for later events", () => {
		const guard = createRepeatSingleTurnGuard();
		const args: Record<string, unknown> = {};
		Object.defineProperty(args, "throws", {
			enumerable: true,
			get() {
				throw new Error("malformed arguments");
			},
		});
		expect(() => observeToolCall(guard, 0, toolCall(0, "read_file", args))).not.toThrow();
		expect(guard.result).toBeUndefined();
		expect(guard.stats.trackedToolSignatures).toBe(0);
		for (let index = 0; index < 5; index++)
			observeToolCall(guard, index, toolCall(index, "read_file", { path: "a.ts" }));
		expect(guard.result).toEqual({ kind: "tool_call", count: 5 });
	});
});
