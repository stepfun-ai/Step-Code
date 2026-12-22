import { expect, test } from "vitest";
import type { StepSubagentRunResult } from "../src/features/step-subagent.ts";
import {
	isFailed,
	parseJsonEvent,
	readSettledFailure,
	resultText,
	settledTurnOutcome,
} from "../src/features/step-subagent.ts";
import { emptyUsage } from "../src/features/subagent/helpers.ts";

function emptyResult(): StepSubagentRunResult {
	return { messages: [], stderr: "", exitCode: 0, usage: emptyUsage() };
}

test("a settled run without failure is a success", () => {
	expect(readSettledFailure({ type: "agent_settled" })).toBeUndefined();
});

test("a settled run that reports a failure carries its structure and message", () => {
	const failure = {
		kind: "incomplete_turn",
		reason: "no_visible_output",
		message: "The model returned no visible answer or executable tool call.",
	} as const;
	expect(readSettledFailure({ type: "agent_settled", failure })).toEqual(failure);
});

test.each(["single_turn_loop", "repeated_reasoning_no_progress", "repeated_tool_calls"] as const)(
	"a settled guard stop preserves the %s reason code",
	(reason) => {
		const failure = { kind: "guard_stop", reason, message: "Repeat guard stopped the child." } as const;
		expect(readSettledFailure({ type: "agent_settled", failure })).toEqual(failure);
	},
);

test("a settled run whose failure has no usable message still fails", () => {
	expect(
		readSettledFailure({
			type: "agent_settled",
			failure: { kind: "incomplete_turn", reason: "no_visible_output" },
		}),
	).toEqual({
		kind: "incomplete_turn",
		reason: "no_visible_output",
		message: "The agent run ended without a usable answer.",
	});
});

test("only agent_settled reports a run-level failure", () => {
	expect(readSettledFailure({ type: "agent_end", failure: { message: "ignored" } })).toBeUndefined();
	expect(readSettledFailure({ type: "message_end", failure: { message: "ignored" } })).toBeUndefined();
});

test("the JSON projection of an empty turn keeps the provider stop reason", () => {
	const current = emptyResult();
	// The assistant message keeps `stop`, so a parent reading only message_end would
	// call this a success; the failure arrives on agent_settled instead.
	parseJsonEvent(
		JSON.stringify({
			type: "message_end",
			message: {
				role: "assistant",
				content: [{ type: "thinking", thinking: "reasoning only" }],
				api: "openai-responses",
				provider: "openai",
				model: "mock",
				usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
				stopReason: "stop",
				incomplete: "no_visible_output",
				timestamp: 1,
			},
		}),
		current,
		undefined,
	);
	expect(current.stopReason).toBe("stop");
	expect(isFailed(current)).toBe(false);
	expect(resultText(current)).toBe("(no output)");
});

test("a failed lane surfaces the structured run failure instead of an empty answer", () => {
	const current = emptyResult();
	const failure = readSettledFailure({
		type: "agent_settled",
		failure: {
			kind: "guard_stop",
			reason: "single_turn_loop",
			message: "Repeat guard stopped the child after a single-turn loop.",
		},
	});
	Object.assign(current, settledTurnOutcome(failure, false));
	expect(isFailed(current)).toBe(true);
	expect(resultText(current)).toBe("Repeat guard stopped the child after a single-turn loop.");
	expect(current.failure).toEqual(failure);
	expect(current.failureKind).toBe("guard_stop");
	expect(current.reasonCode).toBe("single_turn_loop");
});

test("a settled run without a reported failure succeeds even when the turn is empty", () => {
	const current = emptyResult();
	// The assistant message keeps `stop`, so nothing in the transcript says the run
	// failed. Only `agent_settled.failure` may, and this run did not report one.
	Object.assign(current, settledTurnOutcome(undefined, false));
	expect(current.exitCode).toBe(0);
	expect(current.stopReason).toBeUndefined();
});

test("a cancelled lane is the caller's stop, not a failure", () => {
	const current = emptyResult();
	Object.assign(
		current,
		settledTurnOutcome(
			{ kind: "guard_stop", reason: "repeated_tool_calls", message: "Repeat guard stopped the child." },
			true,
		),
	);
	expect(current.stopReason).toBe("aborted");
	expect(current.errorMessage).toBe("Subagent was aborted");
	expect(current.failure).toBeUndefined();
	expect(current.failureKind).toBeUndefined();
	expect(current.reasonCode).toBeUndefined();
});
