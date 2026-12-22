import { isRetryableAssistantError, type ProviderErrorKind } from "@step-harness/providers";
import { describe, expect, it } from "vitest";
import {
	classifyGoalFailure,
	GOAL_RECOVERY_MAX_ATTEMPTS,
	GOAL_RECOVERY_WINDOW_MS,
	type GoalFailureKind,
	nextRecoveryDelay,
} from "../src/features/goal-recovery.ts";

describe("goal failure classification", () => {
	it("keeps a closed model queue recoverable despite its 410/queue_closed kind", () => {
		// Step's queue wrapper synthesizes a 410 with `code: "queue_closed"`, which
		// the provider classifier reads as `invalid_request` (every 4xx that is not
		// one of the classified ones). Nothing about the request is wrong: the place
		// in line ended, so a goal must wait rather than block.
		const cases: Array<[string, GoalFailureKind]> = [
			["The request queue is full. Try again later. (queue_full)", "transient"],
			[
				"You have too many requests waiting in line. Wait for them to finish and try again. (user_limit)",
				"transient",
			],
			["The request waited in line too long. Try again later. (max_wait_exceeded)", "transient"],
			["The request left the queue. Send it again.", "transient"],
			["Queue status request failed with HTTP 500", "transient"],
		];
		for (const [errorMessage, expected] of cases) {
			expect(classifyGoalFailure({ errorKind: "invalid_request", errorMessage })).toBe(expected);
			// ... and the same text is still classified the same way with no kind.
			expect(classifyGoalFailure({ errorMessage })).toBe(expected);
		}
	});

	it("keeps a plain rejected request fatal", () => {
		// The closed-queue exception must not widen: a 400 about the request itself
		// still fails identically on every attempt.
		expect(classifyGoalFailure({ errorKind: "invalid_request", errorMessage: "unsupported parameter: seed" })).toBe(
			"fatal",
		);
	});

	it("treats the measured outage text as transient", () => {
		// A real outage recorded `Connection error.` with no errorKind at all.
		expect(classifyGoalFailure({ errorMessage: "Connection error." })).toBe("transient");
	});

	it("keeps transport, timeout, and gateway failures recoverable", () => {
		for (const errorMessage of [
			"terminated",
			"fetch failed",
			"Request timed out.",
			"502 Bad Gateway",
			"503 Service Unavailable",
			"504 Gateway Timeout",
			"overloaded_error",
			"429 concurrency reached",
			"other side closed",
			"socket hang up",
			"The request queue is full. Try again later. (queue_full)",
			"The request waited in line too long. Try again later. (max_wait_exceeded)",
		])
			expect(classifyGoalFailure({ errorMessage })).toBe("transient");
	});

	it("trusts a structured kind over the text", () => {
		expect(classifyGoalFailure({ errorKind: "transient", errorMessage: "opaque" })).toBe("transient");
		expect(classifyGoalFailure({ errorKind: "rate_limit", errorMessage: "opaque" })).toBe("transient");
		expect(classifyGoalFailure({ errorKind: "quota", errorMessage: "overloaded" })).toBe("usage_limit");
		expect(classifyGoalFailure({ errorKind: "auth", errorMessage: "network" })).toBe("fatal");
		expect(classifyGoalFailure({ errorKind: "invalid_request", errorMessage: "timeout" })).toBe("fatal");
	});

	it("keeps usage and credit exhaustion distinct", () => {
		for (const errorMessage of [
			"402 you have no left credit for step plan",
			"insufficient_quota",
			"Monthly usage limit reached",
			"Your Step usage limit was reached.",
		])
			expect(classifyGoalFailure({ errorMessage })).toBe("usage_limit");
	});

	it("is transient exactly when the session would have retried the failure", () => {
		// Reported in review: a private copy of the session's predicate drifted. An unclassified 500
		// was retried by the session yet ended the goal as blocked — and Autopilot, yielding to the
		// active goal, did not resume it either. A 400 mentioning "5020" counted as transient.
		const cases: Array<{ errorKind?: ProviderErrorKind; errorMessage: string }> = [
			{ errorMessage: "500 Internal Server Error" },
			{ errorMessage: "server_error: upstream failed" },
			{ errorMessage: "internal error" },
			{ errorMessage: "Provider returned error" },
			{ errorMessage: "Connection error." },
			{ errorMessage: "429 Too Many Requests" },
			{ errorKind: "transient", errorMessage: "opaque" },
			{ errorKind: "rate_limit", errorMessage: "opaque" },
			{ errorKind: "invalid_request", errorMessage: "unsupported parameter 5020" },
			{ errorKind: "auth", errorMessage: "network" },
			{ errorMessage: "invalid_request_error: unknown field" },
		];
		for (const facts of cases) {
			const retried = isRetryableAssistantError({ stopReason: "error", ...facts });
			expect(classifyGoalFailure(facts), JSON.stringify(facts)).toBe(retried ? "transient" : "fatal");
		}
		expect(classifyGoalFailure({ errorMessage: "500 Internal Server Error" })).toBe("transient");
		expect(classifyGoalFailure({ errorKind: "invalid_request", errorMessage: "unsupported parameter 5020" })).toBe(
			"fatal",
		);
	});

	it("blocks what cannot be fixed by waiting", () => {
		expect(classifyGoalFailure(undefined)).toBe("fatal");
		expect(classifyGoalFailure({})).toBe("fatal");
		expect(classifyGoalFailure({ errorMessage: "invalid_request_error: unknown field" })).toBe("fatal");
		expect(classifyGoalFailure({ errorMessage: "The model returned no visible answer." })).toBe("fatal");
	});
});

describe("automatic recovery schedule", () => {
	const start = 1_700_000_000_000;

	it("waits 1, 2 and 5 minutes and then stops", () => {
		const delays: number[] = [];
		let now = start;
		for (let completed = 0; completed < GOAL_RECOVERY_MAX_ATTEMPTS; completed++) {
			const delay = nextRecoveryDelay(completed, start, now);
			expect(delay).toBeDefined();
			delays.push(delay as number);
			now += delay as number;
		}
		expect(delays).toEqual([60_000, 120_000, 300_000]);
		expect(nextRecoveryDelay(GOAL_RECOVERY_MAX_ATTEMPTS, start, now)).toBeUndefined();
	});

	it("fits every tier into the window when each attempt spends the default ten-minute retry budget", () => {
		// Reported in review: five tiers were listed, but with each continuation retrying for ten minutes
		// before it fails, only three ever started. The schedule now lists what is reached.
		const retryBudget = 10 * 60_000;
		let now = start;
		const startedAt: number[] = [];
		for (let completed = 0; ; completed++) {
			const delay = nextRecoveryDelay(completed, start, now);
			if (delay === undefined) break;
			now += delay;
			startedAt.push(Math.round((now - start) / 60_000));
			now += retryBudget;
		}
		expect(startedAt).toEqual([1, 13, 28]);
		expect(startedAt.length).toBe(GOAL_RECOVERY_MAX_ATTEMPTS);
	});

	it("stops at the thirty minute window even with an attempt left", () => {
		// One attempt left, but the next wait would start after the window closed.
		const now = start + GOAL_RECOVERY_WINDOW_MS - 30_000;
		expect(nextRecoveryDelay(1, start, now)).toBeUndefined();
		expect(nextRecoveryDelay(1, start, start)).toBe(120_000);
	});

	it("does not postpone on a clock that went backwards", () => {
		expect(nextRecoveryDelay(0, start, start - 60_000)).toBe(60_000);
	});

	it("rejects nonsense input instead of scheduling", () => {
		expect(nextRecoveryDelay(-1, start, start)).toBeUndefined();
		expect(nextRecoveryDelay(0, Number.NaN, start)).toBeUndefined();
		expect(nextRecoveryDelay(0, start, Number.NaN)).toBeUndefined();
	});
});
