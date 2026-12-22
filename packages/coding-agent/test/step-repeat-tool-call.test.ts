import { describe, expect, it } from "vitest";
import type { ExtensionAPI, ExtensionContext } from "../src/core/extensions/types.ts";
import {
	batchIdentity,
	callIdentity,
	createRepeatToolCallGuard,
	outputIdentity,
	REPEAT_BLOCKED_BY,
	REPEAT_NOTICE_PREFIX,
	REPEAT_REFUSE_AFTER,
	type RepeatToolCallOptions,
} from "../src/features/repeat-tool-call.ts";

type Args = Record<string, unknown>;
type Call = [id: string, toolName: string, args: Args];

interface SettleOptions {
	isError?: boolean;
	/** The call never ran; only `tool_execution_end` reports it. */
	notRun?: boolean;
	/** The call produced no result event at all (aborted, truncated, or skipped). */
	noEvent?: boolean;
	details?: unknown;
}

interface Harness {
	/** One assistant turn: its calls in issue order, and what each returned. */
	issue(calls: Call[], output: (id: string) => string, options?: SettleOptions): Turn;
	/** A message the person wrote, which is a new instruction. */
	userMessage(): void;
	/** A message an extension produced on the model's behalf. */
	extensionMessage(): void;
	/** A compaction, after which the earlier output is out of view. */
	compact(): void;
}

interface Turn {
	/** The policy decision for a call, as the host would consult it before running. */
	decision(id: string): { block?: boolean; terminate?: boolean; reason?: string; blockedBy?: string } | undefined;
	/** The text the model sees for a call's result, guard notice included. */
	result(id: string): string;
}

function harnessWith(options: RepeatToolCallOptions = {}): Harness {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const pi = {
		on(name: string, handler: (event: unknown, ctx: unknown) => unknown) {
			handlers.set(name, handler);
		},
	} as unknown as ExtensionAPI;
	const guard = createRepeatToolCallGuard(pi, options);
	const fire = (name: string, event: unknown): unknown => handlers.get(name)?.(event, {} as ExtensionContext);

	return {
		userMessage: () => fire("message_start", { message: { role: "user" }, fromUser: true }),
		extensionMessage: () => fire("message_start", { message: { role: "user" }, fromUser: false }),
		compact: () => fire("session_compact", {}),
		issue(calls, output, settle = {}) {
			fire("message_end", {
				message: {
					role: "assistant",
					content: calls.map(([id, toolName, args]) => ({
						type: "toolCall",
						id,
						name: toolName,
						arguments: args,
					})),
					stopReason: "toolUse",
				},
			});
			const decisions = new Map<
				string,
				{ block?: boolean; terminate?: boolean; reason?: string; blockedBy?: string }
			>();
			const results = new Map<string, string>();
			const record = (id: string, toolName: string, text: string, details?: unknown, isError?: boolean) => {
				const replaced = fire("tool_result", {
					toolCallId: id,
					toolName,
					input: {},
					content: [{ type: "text", text }],
					isError: isError ?? settle.isError ?? false,
					details,
				}) as { content?: { text?: string }[] } | undefined;
				results.set(id, (replaced?.content ?? [{ text }]).map((part) => part.text ?? "").join("\n"));
			};
			// Parallel calls settle in an order unrelated to the order they were issued.
			for (const [id, toolName] of [...calls].reverse()) {
				// A reply that was aborted or truncated never offers its calls to the policy.
				if (settle.noEvent) continue;
				const decision = guard.decide(id);
				if (decision?.block) {
					decisions.set(id, decision);
					continue;
				}
				if (settle.notRun) {
					results.set(id, `blocked: ${output(id)}`);
					fire("tool_execution_end", {
						toolCallId: id,
						toolName,
						result: { content: [{ type: "text", text: `blocked: ${output(id)}` }] },
						isError: true,
						executed: false,
					});
					continue;
				}
				record(id, toolName, output(id), settle.details);
			}
			fire("turn_end", { turnIndex: 0, message: {}, toolResults: [] });
			return {
				decision: (id) => decisions.get(id),
				result: (id) => results.get(id) ?? "",
			};
		},
	};
}

const ids = ["a", "b", "c", "d"];
/**
 * Output that depends only on what was read, not on which turn issued the call:
 * the last character of a call id is the file's own suffix, whatever the run's prefix.
 */
const sameContent = (id: string): string => `content of ${id.slice(-1)}`;
const four = (prefix: string): Call[] => ids.map((id) => [`${prefix}${id}`, "read_file", { path: `${id}.ts` }] as Call);
const nine = (prefix: string): Call[] =>
	["a", "b", "c", "d", "e", "f", "g", "h", "i"].map(
		(id) => [`${prefix}${id}`, "read_file", { path: `${id}.ts` }] as Call,
	);

/** Issue the same batch `times` times, prefixing each run for unique call ids. */
function repeat(
	h: Harness,
	calls: (prefix: string) => Call[],
	output: (id: string) => string,
	times: number,
	from = 1,
): Turn {
	let last: Turn | undefined;
	for (let i = from; i < from + times; i++) last = h.issue(calls(String(i)), output);
	return last!;
}

describe("a batch that keeps returning identical output", () => {
	it("runs the first time and says nothing", () => {
		const h = harnessWith();
		const run = h.issue(four("1"), sameContent);
		expect(run.decision("1a")).toBeUndefined();
		expect(run.result("1a")).toBe(sameContent("1a"));
	});

	it("notices the third identical run in its own results, ahead of the output", () => {
		const h = harnessWith();
		repeat(h, four, sameContent, 2);
		const third = h.issue(four("3"), sameContent);
		for (const id of ids) {
			expect(third.decision(`3${id}`)).toBeUndefined();
			const text = third.result(`3${id}`);
			expect(text).toContain(REPEAT_NOTICE_PREFIX);
			expect(text).toContain("read_file");
			// Ahead of the output, so the retention boundary cannot drop it; the output is still there.
			expect(text.startsWith(REPEAT_NOTICE_PREFIX)).toBe(true);
			expect(text).toContain(sameContent(`3${id}`));
		}
	});

	it("refuses the batch after three identical runs, without ending the run", () => {
		const h = harnessWith();
		repeat(h, four, sameContent, REPEAT_REFUSE_AFTER);
		const refused = h.issue(four("x"), sameContent);
		for (const id of ids) {
			expect(refused.decision(`x${id}`)).toMatchObject({
				block: true,
				terminate: false,
				blockedBy: REPEAT_BLOCKED_BY,
			});
			expect(String(refused.decision(`x${id}`)?.reason)).toContain("read_file");
		}
	});

	it("ends the run when the refused batch is issued again", () => {
		const h = harnessWith();
		repeat(h, four, sameContent, REPEAT_REFUSE_AFTER);
		h.issue(four("x"), sameContent);
		const final = h.issue(four("y"), sameContent);
		for (const id of ids) expect(final.decision(`y${id}`)).toMatchObject({ block: true, terminate: true });
	});

	it("does not count a turn as refused when its reply never reached the policy hook", () => {
		const h = harnessWith();
		repeat(h, four, sameContent, REPEAT_REFUSE_AFTER);
		// An aborted or truncated reply: no call is offered, so nothing was refused.
		h.issue(four("x"), sameContent, { noEvent: true });
		expect(h.issue(four("y"), sameContent).decision("ya")).toMatchObject({ block: true, terminate: false });
	});

	it("keeps counting after the notice joined the results", () => {
		const h = harnessWith();
		repeat(h, four, sameContent, REPEAT_REFUSE_AFTER);
		expect(h.issue(four("x"), sameContent).decision("xa")).toMatchObject({ block: true });
	});

	it("ignores the order the calls settled in", () => {
		const h = harnessWith();
		// The harness settles every batch in reverse issue order.
		repeat(h, four, sameContent, REPEAT_REFUSE_AFTER);
		expect(h.issue(four("x"), sameContent).decision("xa")).toMatchObject({ block: true });
	});

	it("does not care how many calls the batch holds", () => {
		const h = harnessWith();
		repeat(h, nine, sameContent, REPEAT_REFUSE_AFTER);
		expect(h.issue(nine("x"), sameContent).decision("xi")).toMatchObject({ block: true });
	});

	it("counts a call that never ran, so a rejected batch is still a repeat", () => {
		const h = harnessWith();
		const batch = (prefix: string): Call[] => [
			[`${prefix}a`, "read_file", { path: "a.ts" }],
			[`${prefix}b`, "no_such_tool", { x: 1 }],
		];
		for (let i = 1; i <= REPEAT_REFUSE_AFTER; i++) h.issue(batch(String(i)), sameContent, { notRun: true });
		// Only the call the policy can see is refused; the unknown tool never reaches it.
		expect(h.issue(batch("x"), sameContent, { notRun: true }).decision("xa")).toMatchObject({ block: true });
	});
});

describe("what must never be treated as a repeat", () => {
	it("allows a poll whose output keeps growing", () => {
		const h = harnessWith();
		for (let i = 1; i <= 20; i++) {
			const run = h.issue([["t", "run_command", { command: "tail -n 60 build.log" }]], () => `log line ${i}\n`);
			expect(run.decision("t")).toBeUndefined();
			expect(run.result("t")).not.toContain(REPEAT_NOTICE_PREFIX);
		}
	});

	it("lets a long wait go on once it waits inside a command", () => {
		const h = harnessWith();
		const poll: Call[] = [["t", "run_command", { command: "tail build.log" }]];
		for (let i = 1; i <= REPEAT_REFUSE_AFTER; i++) h.issue(poll, () => "still building");
		// The refusal does not end the run; the model is told to wait inside one command.
		expect(h.issue(poll, () => "still building").decision("t")).toMatchObject({ block: true, terminate: false });
		const wait = h.issue([["w", "run_command", { command: "sleep 30; tail build.log" }]], () => "built");
		expect(wait.decision("w")).toBeUndefined();
		// Its new output is evidence, so the plain poll is allowed again.
		expect(h.issue(poll, () => "built").decision("t")).toBeUndefined();
	});

	it("allows an edit and a test that make progress", () => {
		const h = harnessWith();
		for (let i = 1; i <= 8; i++) {
			const run = h.issue(
				[
					[`e${i}`, "edit_file", { path: "a.ts", search: `x${i}`, replace: `y${i}` }],
					[`t${i}`, "run_command", { command: "pnpm test" }],
				],
				(id) => (id.startsWith("e") ? "edited" : `pass ${i}`),
			);
			expect(run.decision(`t${i}`)).toBeUndefined();
		}
	});

	it("allows the same output when the arguments differ", () => {
		const h = harnessWith();
		for (let i = 1; i <= 8; i++) {
			expect(
				h.issue([["r", "run_command", { command: `test suite ${i}` }]], () => "ok").decision("r"),
			).toBeUndefined();
		}
	});

	it("counts an identical failure, because retrying it learns nothing", () => {
		const h = harnessWith();
		for (let i = 0; i < REPEAT_REFUSE_AFTER; i++) {
			h.issue([["t", "run_command", { command: "pnpm test" }]], () => "1 failed", { isError: true });
		}
		expect(
			h.issue([["t", "run_command", { command: "pnpm test" }]], () => "1 failed", { isError: true }).decision("t"),
		).toMatchObject({ block: true });
	});

	it("allows a retry after an error whose output changed", () => {
		const h = harnessWith();
		for (let i = 1; i <= 5; i++) {
			expect(
				h
					.issue([["t", "run_command", { command: "pnpm test" }]], () => `failure ${i}`, { isError: true })
					.decision("t"),
			).toBeUndefined();
		}
	});

	it("ignores a retention path that differs on every run of the same output", () => {
		const h = harnessWith();
		const command: Call[] = [["t", "run_command", { command: "pnpm build" }]];
		let run = 1;
		const output = () => `the same build log\n\n[Full output: /tmp/step-output-${run++}.log]`;
		// The path is what the tool reported; the output before it is unchanged.
		const settle = () => ({ details: { fullOutputPath: `/tmp/step-output-${run}.log` } });
		for (let i = 0; i < REPEAT_REFUSE_AFTER; i++) h.issue(command, output, settle());
		const path = `/tmp/step-output-${run}.log`;
		const refused = h.issue(command, () => `the same build log\n\n[Full output: ${path}]`, {
			details: { fullOutputPath: path },
		});
		expect(refused.decision("t")).toMatchObject({ block: true });
	});

	it("treats argument key order as irrelevant", () => {
		const h = harnessWith();
		h.issue([["a", "write_file", { path: "a.md", content: "x" }]], () => "wrote");
		h.issue([["b", "write_file", { content: "x", path: "a.md" }]], () => "wrote");
		h.issue([["c", "write_file", { path: "a.md", content: "x" }]], () => "wrote");
		expect(h.issue([["d", "write_file", { content: "x", path: "a.md" }]], () => "wrote").decision("d")).toMatchObject(
			{
				block: true,
			},
		);
	});
});

describe("new evidence", () => {
	const other = (prefix: string, output: string): [Call[], (id: string) => string] => [
		[[`${prefix}e`, "read_file", { path: "e.ts" }]],
		() => output,
	];

	it("drops every count when another call returns something new", () => {
		const h = harnessWith();
		repeat(h, four, sameContent, REPEAT_REFUSE_AFTER);
		h.issue(...other("n", "changed on disk"));
		expect(h.issue(four("x"), sameContent).decision("xa")).toBeUndefined();
	});

	it("drops every count even when the turn that saw it was cut short", () => {
		const h = harnessWith();
		repeat(h, four, sameContent, REPEAT_REFUSE_AFTER);
		// The new output settles, then its sibling never does: the turn is not accounted, the evidence still is.
		h.issue(
			[
				["ne", "read_file", { path: "e.ts" }],
				["nf", "read_file", { path: "f.ts" }],
			],
			(id) => `fresh ${id}`,
		);
		expect(h.issue(four("x"), sameContent).decision("xa")).toBeUndefined();
	});

	it("keeps identical output counting from one after new evidence", () => {
		const h = harnessWith();
		repeat(h, four, sameContent, REPEAT_REFUSE_AFTER);
		h.issue(...other("n", "changed on disk"));
		// The run before the evidence is still the latest identical one, so two more reach the limit.
		repeat(h, four, sameContent, REPEAT_REFUSE_AFTER - 1, 10);
		expect(h.issue(four("x"), sameContent).decision("xa")).toMatchObject({ block: true });
	});
});

describe("a user message", () => {
	it("drops the counts, because the user may be asking for the same check on purpose", () => {
		const h = harnessWith();
		repeat(h, four, sameContent, REPEAT_REFUSE_AFTER);
		h.userMessage();
		expect(h.issue(four("x"), sameContent).decision("xa")).toBeUndefined();
	});

	it("still stops a loop that resumes right after the user objects", () => {
		const h = harnessWith();
		repeat(h, four, sameContent, REPEAT_REFUSE_AFTER);
		h.issue(four("x"), sameContent);
		h.userMessage();
		// The run before the message is still the latest identical one, so two more reach the limit.
		repeat(h, four, sameContent, REPEAT_REFUSE_AFTER - 1, 20);
		// One refusal, then the run ends: the user's objection is never ignored indefinitely.
		expect(h.issue(four("y"), sameContent).decision("ya")).toMatchObject({ block: true, terminate: false });
		expect(h.issue(four("z"), sameContent).decision("za")).toMatchObject({ block: true, terminate: true });
	});

	it("ignores a message an extension produced on the model's behalf", () => {
		const h = harnessWith();
		repeat(h, four, sameContent, REPEAT_REFUSE_AFTER);
		h.extensionMessage();
		expect(h.issue(four("x"), sameContent).decision("xa")).toMatchObject({ block: true });
	});
});

describe("compaction", () => {
	it("starts over, because the earlier output is no longer in view", () => {
		const h = harnessWith();
		repeat(h, four, sameContent, REPEAT_REFUSE_AFTER);
		h.compact();
		expect(h.issue(four("x"), sameContent).decision("xa")).toBeUndefined();
	});
});

describe("the guard can be turned off", () => {
	it("says nothing and stops nothing when disabled", () => {
		const h = harnessWith({ enabled: () => false });
		for (let i = 1; i <= REPEAT_REFUSE_AFTER + 3; i++) {
			const run = h.issue(four(String(i)), sameContent);
			expect(run.decision(`${i}a`)).toBeUndefined();
			expect(run.result(`${i}a`)).not.toContain(REPEAT_NOTICE_PREFIX);
		}
	});

	it("reads the setting on every turn, so a change lands without a new session", () => {
		let on = true;
		const h = harnessWith({ enabled: () => on });
		repeat(h, four, sameContent, REPEAT_REFUSE_AFTER);
		on = false;
		expect(h.issue(four("x"), sameContent).decision("xa")).toBeUndefined();
	});
});

describe("a pending user decision", () => {
	it("honors stop even when the guard is disabled while the dialog is open", async () => {
		const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
		const pi = {
			on(name: string, handler: (event: unknown, ctx: unknown) => unknown) {
				handlers.set(name, handler);
			},
		} as unknown as ExtensionAPI;
		let enabled = true;
		let resolveChoice!: (choice: "stop") => void;
		const guard = createRepeatToolCallGuard(pi, {
			enabled: () => enabled,
			clarify: () =>
				new Promise<"stop">((resolve) => {
					resolveChoice = resolve;
				}),
		});
		const fire = (name: string, event: unknown): unknown => handlers.get(name)?.(event, {} as ExtensionContext);
		for (let run = 1; run <= REPEAT_REFUSE_AFTER; run++) {
			fire("message_end", {
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: `r${run}`, name: "read_file", arguments: { path: "a.md" } }],
				},
			});
			fire("tool_result", {
				toolCallId: `r${run}`,
				toolName: "read_file",
				content: [{ type: "text", text: "alpha" }],
				isError: false,
			});
			fire("turn_end", {});
		}
		fire("message_end", {
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: "refused", name: "read_file", arguments: { path: "a.md" } }],
			},
		});

		const pending = guard.decide("refused", {} as ExtensionContext);
		enabled = false;
		resolveChoice("stop");
		await expect(pending).resolves.toMatchObject({ block: true, terminate: true, stopTurn: true });
	});
});

describe("identities", () => {
	it("separates calls by tool and by every argument", () => {
		expect(callIdentity("read_file", { path: "a" })).not.toBe(callIdentity("read_file", { path: "b" }));
		expect(callIdentity("read_file", { path: "a" })).not.toBe(callIdentity("grep", { path: "a" }));
		expect(callIdentity("write_file", { a: 1, b: 2 })).toBe(callIdentity("write_file", { b: 2, a: 1 }));
	});

	it("separates output by content and by failure", () => {
		expect(outputIdentity([{ type: "text", text: "x" }], false)).not.toBe(
			outputIdentity([{ type: "text", text: "y" }], false),
		);
		expect(outputIdentity([{ type: "text", text: "x" }], false)).not.toBe(
			outputIdentity([{ type: "text", text: "x" }], true),
		);
	});

	it("replaces only the retention path it was told about", () => {
		const details = { fullOutputPath: "/tmp/step-output-1.log" };
		expect(outputIdentity([{ type: "text", text: "log /tmp/step-output-1.log" }], false, details)).toBe(
			outputIdentity([{ type: "text", text: "log /tmp/step-output-2.log" }], false, {
				fullOutputPath: "/tmp/step-output-2.log",
			}),
		);
		// A path the tool did not report is part of the output.
		expect(outputIdentity([{ type: "text", text: "log /other/a.log" }], false, details)).not.toBe(
			outputIdentity([{ type: "text", text: "log /other/b.log" }], false, details),
		);
	});

	it("ignores the order of a batch", () => {
		const a = callIdentity("read_file", { path: "a" });
		const b = callIdentity("read_file", { path: "b" });
		expect(batchIdentity([a, b])).toBe(batchIdentity([b, a]));
	});

	it("compares a batch of one call as its own shape", () => {
		const a = callIdentity("read_file", { path: "a" });
		expect(batchIdentity([a])).not.toBe(batchIdentity([a, a]));
	});
});
