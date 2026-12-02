import { describe, expect, it } from "vitest";
import type { ExtensionAPI, ExtensionContext } from "../src/core/extensions/types.ts";
import {
	detectCycle,
	MAX_TRACKED_CALLS,
	REPEAT_REMINDER_LIMIT,
	REPEAT_STOP_LIMIT,
	type RepeatToolCallOptions,
	registerRepeatToolCallNotice,
} from "../src/features/repeat-tool-call.ts";

interface CallOptions {
	isError?: boolean;
	executed?: boolean;
}

interface Harness {
	/** One full call: start, the policy decision, then the result. Returns the decision. */
	call(id: string, toolName: string, input: Record<string, unknown>, options?: CallOptions): unknown;
	/** Start a call and ask for the policy decision without settling it. */
	decide(id: string, toolName: string, input: Record<string, unknown>): unknown;
	/** Emit one raw host event, for cases the helpers cannot express. */
	fire(name: string, event: unknown): unknown;
	/** Whether the feature takes part in the tool_call decision chain at all. */
	hasToolCallHandler(): boolean;
	/** The request view the host would send, or undefined when no notice is pending. */
	context(): { content?: unknown }[] | undefined;
	userMessage(): void;
	turnStart(): void;
}

function harness(): Harness {
	return harnessWith();
}

function harnessWith(options: RepeatToolCallOptions = {}): Harness {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const registered: string[] = [];
	const pi = {
		on(name: string, handler: (event: unknown, ctx: unknown) => unknown) {
			handlers.set(name, handler);
			registered.push(name);
		},
	} as unknown as ExtensionAPI;
	registerRepeatToolCallNotice(pi, options);

	const fire = (name: string, event: unknown): unknown => handlers.get(name)?.(event, {} as ExtensionContext);

	const start = (id: string, toolName: string, input: Record<string, unknown>): void => {
		fire("tool_execution_start", { type: "tool_execution_start", toolCallId: id, toolName, args: input });
	};
	const settle = (id: string, toolName: string, options: CallOptions = {}): void => {
		fire("tool_execution_end", {
			type: "tool_execution_end",
			toolCallId: id,
			toolName,
			result: {},
			isError: options.isError ?? false,
			executed: options.executed ?? true,
		});
	};

	return {
		call(id, toolName, input, options) {
			start(id, toolName, input);
			const decision = fire("tool_call", { type: "tool_call", toolCallId: id, toolName, input });
			settle(id, toolName, options);
			return decision;
		},
		decide(id, toolName, input) {
			start(id, toolName, input);
			return fire("tool_call", { type: "tool_call", toolCallId: id, toolName, input });
		},
		fire,
		hasToolCallHandler() {
			return registered.includes("tool_call");
		},
		context() {
			const result = fire("context", { type: "context", messages: [] }) as
				| { messages?: { content?: unknown }[] }
				| undefined;
			return result?.messages;
		},
		userMessage() {
			fire("input", { type: "input", text: "next task" });
		},
		turnStart() {
			fire("turn_start", { type: "turn_start" });
		},
	};
}

function noticeText(messages: { content?: unknown }[] | undefined): string {
	return String(messages?.[0]?.content ?? "");
}

describe("registerRepeatToolCallNotice", () => {
	it("notices at the reminder limit", () => {
		const h = harness();
		for (let i = 1; i < REPEAT_REMINDER_LIMIT; i++) h.call(`c${i}`, "read", { path: "a.ts" });
		expect(h.context()).toBeUndefined();

		h.call("last", "read", { path: "a.ts" });
		const messages = h.context();
		expect(messages).toHaveLength(1);
		expect(noticeText(messages)).toContain("read");
		expect(noticeText(messages)).toContain(String(REPEAT_REMINDER_LIMIT));
	});

	it("uses the write wording for a write tool", () => {
		const h = harness();
		for (let i = 1; i < REPEAT_REMINDER_LIMIT; i++) h.call(`c${i}`, "write_file", { path: "a.md", content: "x" });
		h.call("last", "write_file", { path: "a.md", content: "x" });
		expect(noticeText(h.context())).toContain("changes nothing");
	});

	it("keeps the stop limit well above the reminder limit", () => {
		expect(REPEAT_STOP_LIMIT).toBeGreaterThan(REPEAT_REMINDER_LIMIT);
	});

	it("does not stop a call below the stop limit", () => {
		const h = harness();
		for (let i = 1; i < REPEAT_STOP_LIMIT; i++) {
			expect(h.call(`c${i}`, "read", { path: "a.ts" })).toBeUndefined();
		}
	});

	it("stops the run at the stop limit", () => {
		const h = harness();
		for (let i = 1; i < REPEAT_STOP_LIMIT; i++) h.call(`c${i}`, "read", { path: "a.ts" });
		const decision = h.decide("stop", "read", { path: "a.ts" });
		expect(decision).toMatchObject({ block: true, terminate: true });
		expect(String((decision as { reason?: string }).reason)).toContain(String(REPEAT_STOP_LIMIT));
	});

	it("says nothing about different arguments", () => {
		const h = harness();
		for (let i = 1; i <= REPEAT_STOP_LIMIT; i++) h.call(`c${i}`, "read", { path: `file-${i}.md` });
		expect(h.context()).toBeUndefined();
	});

	it("treats argument key order as irrelevant", () => {
		const h = harness();
		for (let i = 1; i <= REPEAT_REMINDER_LIMIT - 1; i++)
			h.call(`c${i}`, "write_file", { path: "a.md", content: "x" });
		h.call("last", "write_file", { content: "x", path: "a.md" });
		expect(h.context()).toHaveLength(1);
	});

	it("resets on a failed call, so a retry is not a repeat", () => {
		const h = harness();
		for (let i = 1; i < REPEAT_REMINDER_LIMIT; i++) h.call(`c${i}`, "read", { path: "a.ts" });
		h.call("boom", "read", { path: "a.ts" }, { isError: true });
		h.call("retry", "read", { path: "a.ts" });
		expect(h.context()).toBeUndefined();
	});

	it("resets when the call never ran", () => {
		const h = harness();
		for (let i = 1; i < REPEAT_REMINDER_LIMIT; i++) h.call(`c${i}`, "read", { path: "a.ts" });
		h.call("blocked", "read", { path: "a.ts" }, { executed: false, isError: true });
		h.call("next", "read", { path: "a.ts" });
		expect(h.context()).toBeUndefined();
	});

	it("resets on a user message", () => {
		const h = harness();
		for (let i = 1; i < REPEAT_REMINDER_LIMIT; i++) h.call(`c${i}`, "read", { path: "a.ts" });
		h.userMessage();
		h.call("next", "read", { path: "a.ts" });
		expect(h.context()).toBeUndefined();
	});

	it("resets when the repeated call is a different tool", () => {
		const h = harness();
		for (let i = 1; i < REPEAT_REMINDER_LIMIT; i++) h.call(`c${i}`, "read", { path: "a.ts" });
		h.call("other", "grep", { pattern: "x" });
		expect(h.context()).toBeUndefined();
	});

	it("keeps the streak across turns but spends one notice per turn", () => {
		const h = harness();
		// Three of one call, then three of another, in the same turn: one notice.
		for (let i = 1; i <= REPEAT_REMINDER_LIMIT; i++) h.call(`a${i}`, "read", { path: "a.ts" });
		expect(h.context()).toHaveLength(1);
		for (let i = 1; i <= REPEAT_REMINDER_LIMIT; i++) h.call(`b${i}`, "grep", { pattern: "x" });
		expect(h.context()).toBeUndefined();

		// The next turn may speak again.
		h.turnStart();
		for (let i = 1; i <= REPEAT_REMINDER_LIMIT; i++) h.call(`c${i}`, "read", { path: "b.ts" });
		expect(h.context()).toHaveLength(1);
	});

	it("keeps the stop decision even after the notice was spent", () => {
		const h = harness();
		for (let i = 1; i < REPEAT_STOP_LIMIT; i++) h.call(`c${i}`, "read", { path: "a.ts" });
		const decision = h.decide("stop", "read", { path: "a.ts" });
		expect(decision).toMatchObject({ block: true, terminate: true });
	});

	it("keeps the decision available when the host dispatches the policy hook first", () => {
		const h = harness();
		for (let i = 1; i < REPEAT_STOP_LIMIT; i++) h.call(`c${i}`, "read", { path: "a.ts" });
		// No start event for this call: the decision must still come from the input.
		const decision = h.fire("tool_call", {
			type: "tool_call",
			toolCallId: "policy-first",
			toolName: "read",
			input: { path: "a.ts" },
		});
		expect(decision).toMatchObject({ block: true, terminate: true });
	});

	it("takes part in the decision chain only to stop a loop", () => {
		const h = harness();
		expect(h.hasToolCallHandler()).toBe(true);
		expect(h.call("first", "read", { path: "a.ts" })).toBeUndefined();
	});

	it("evicts the oldest unfinished call instead of growing without bound", () => {
		const h = harness();
		h.fire("tool_execution_start", {
			type: "tool_execution_start",
			toolCallId: "oldest",
			toolName: "read",
			args: { path: "a.ts" },
		});
		for (let i = 0; i < MAX_TRACKED_CALLS; i++) {
			h.fire("tool_execution_start", {
				type: "tool_execution_start",
				toolCallId: `orphan-${i}`,
				toolName: "read",
				args: { path: "a.ts" },
			});
		}
		// The first entry was evicted, so its result no longer resolves to a call
		// and cannot extend a streak. Without eviction this would count.
		h.fire("tool_execution_end", {
			type: "tool_execution_end",
			toolCallId: "oldest",
			toolName: "read",
			result: {},
			isError: false,
			executed: true,
		});
		expect(h.context()).toBeUndefined();
	});
});

describe("the guard can be turned off", () => {
	it("says nothing and stops nothing when disabled", () => {
		const h = harnessWith({ enabled: () => false });
		for (let i = 1; i <= REPEAT_STOP_LIMIT + 2; i++) {
			expect(h.call(`c${i}`, "read", { path: "a.ts" })).toBeUndefined();
		}
		expect(h.context()).toBeUndefined();
	});

	it("reads the setting on every call, so a change lands without a new session", () => {
		let on = true;
		const h = harnessWith({ enabled: () => on });
		for (let i = 1; i <= REPEAT_REMINDER_LIMIT; i++) h.call(`c${i}`, "read", { path: "a.ts" });
		expect(h.context()).toHaveLength(1);

		on = false;
		for (let i = 1; i <= REPEAT_STOP_LIMIT + 2; i++) h.call(`d${i}`, "read", { path: "b.ts" });
		expect(h.context()).toBeUndefined();
	});
});

describe("detectCycle", () => {
	const a = "read\u00004\u0000aaaa";
	const b = "test\u00004\u0000bbbb";
	const c = "grep\u00004\u0000cccc";

	it("does not see a cycle in a short tail", () => {
		expect(detectCycle([a, b])).toBeUndefined();
	});

	it("detects ABAB repeated three times", () => {
		expect(detectCycle([a, b, a, b, a, b])).toEqual({ period: 2 });
	});

	it("detects ABCABC repeated three times", () => {
		expect(detectCycle([a, b, c, a, b, c, a, b, c])).toEqual({ period: 3 });
	});

	it("leaves a single repeated call to the streak", () => {
		expect(detectCycle([a, a, a, a, a, a])).toBeUndefined();
	});

	it("does not treat an advancing sequence as a cycle", () => {
		expect(detectCycle([a, b, c, a, b, c].map((k, i) => `${k}-${i}`))).toBeUndefined();
	});

	it("finds the shortest repeating period first", () => {
		expect(detectCycle([a, b, a, b, a, b, a, b])).toEqual({ period: 2 });
	});
});

describe("repeated call cycles", () => {
	it("notices a repeating two-call cycle without stopping it", () => {
		const h = harness();
		for (let round = 1; round <= 3; round++) {
			expect(h.call(`a${round}`, "read", { path: "a.ts" })).toBeUndefined();
			expect(h.call(`b${round}`, "test", { path: "." })).toBeUndefined();
		}
		const messages = h.context();
		expect(messages).toHaveLength(1);
		const text = String(messages?.[0]?.content ?? "");
		expect(text).toContain("read -> test");
		expect(text).toContain("same 2 calls repeating");
	});

	it("notices a repeating three-call cycle", () => {
		const h = harness();
		for (let round = 1; round <= 3; round++) {
			h.call(`a${round}`, "read", { path: "a.ts" });
			h.call(`b${round}`, "test", { path: "." });
			h.call(`c${round}`, "grep", { pattern: "x" });
		}
		const text = String(h.context()?.[0]?.content ?? "");
		expect(text).toContain("same 3 calls repeating");
	});

	it("stays quiet when the second call differs, which is what real work looks like", () => {
		const h = harness();
		// edit -> test -> edit -> test, but the two edits differ.
		h.call("e1", "edit", { path: "a.ts", search: "x", replace: "y" });
		h.call("t1", "test", { path: "." });
		h.call("e2", "edit", { path: "a.ts", search: "y", replace: "z" });
		h.call("t2", "test", { path: "." });
		h.call("e3", "edit", { path: "a.ts", search: "z", replace: "w" });
		h.call("t3", "test", { path: "." });
		expect(h.context()).toBeUndefined();
	});

	it("does not stop a cycle, only reports it", () => {
		const h = harness();
		for (let round = 1; round <= 8; round++) {
			expect(h.call(`a${round}`, "read", { path: "a.ts" })).toBeUndefined();
			expect(h.call(`b${round}`, "test", { path: "." })).toBeUndefined();
		}
	});

	it("shares the one-notice-per-turn budget with the streak", () => {
		const h = harness();
		// A streak notice first.
		for (let i = 1; i <= REPEAT_REMINDER_LIMIT; i++) h.call(`s${i}`, "read", { path: "a.ts" });
		expect(h.context()).toHaveLength(1);
		// The cycle that follows is silent for the rest of the turn.
		for (let round = 1; round <= 3; round++) {
			h.call(`c${round}a`, "grep", { pattern: "x" });
			h.call(`c${round}b`, "read", { path: "b.ts" });
		}
		expect(h.context()).toBeUndefined();
	});

	it("clears the cycle history on a failure", () => {
		const h = harness();
		h.call("a1", "read", { path: "a.ts" });
		h.call("b1", "test", { path: "." });
		h.call("a2", "read", { path: "a.ts" });
		h.call("boom", "test", { path: "." }, { isError: true });
		h.call("a3", "read", { path: "a.ts" });
		h.call("b3", "test", { path: "." });
		expect(h.context()).toBeUndefined();
	});

	it("keeps counting across turns so a long cycle is still seen", () => {
		const h = harness();
		h.call("a1", "read", { path: "a.ts" });
		h.call("b1", "test", { path: "." });
		h.turnStart();
		h.call("a2", "read", { path: "a.ts" });
		h.call("b2", "test", { path: "." });
		h.call("a3", "read", { path: "a.ts" });
		h.call("b3", "test", { path: "." });
		expect(h.context()).toHaveLength(1);
	});
});
