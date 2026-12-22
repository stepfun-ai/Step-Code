import type { AssistantMessage, ImageContent } from "@step-harness/providers";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionShutdownEvent } from "../src/index.ts";
import { runPrintMode } from "../src/modes/print-mode.ts";

type EmitEvent = SessionShutdownEvent;

type FakeExtensionRunner = {
	hasHandlers: (eventType: string) => boolean;
	emit: ReturnType<typeof vi.fn<(event: EmitEvent) => Promise<void>>>;
};

type FakeSession = {
	sessionManager: { getHeader: () => object | undefined };
	agent: { waitForIdle: () => Promise<void>; subscribe: ReturnType<typeof vi.fn> };
	state: { messages: AssistantMessage[] };
	extensionRunner: FakeExtensionRunner;
	bindExtensions: ReturnType<typeof vi.fn>;
	subscribe: ReturnType<typeof vi.fn>;
	getUnknownToolSelectors: () => { tools: string[]; excludeTools: string[]; knownTools: string[] };
	prompt: ReturnType<typeof vi.fn>;
	reload: ReturnType<typeof vi.fn>;
	setIncompleteTurnRecoveryEnabled: ReturnType<typeof vi.fn>;
	emitToListeners: (event: unknown) => void;
};

type FakeRuntimeHost = {
	session: FakeSession;
	newSession: ReturnType<typeof vi.fn>;
	fork: ReturnType<typeof vi.fn>;
	switchSession: ReturnType<typeof vi.fn>;
	dispose: ReturnType<typeof vi.fn>;
	setRebindSession: ReturnType<typeof vi.fn>;
};

function createAssistantMessage(options?: {
	text?: string;
	stopReason?: AssistantMessage["stopReason"];
	errorMessage?: string;
}): AssistantMessage {
	return {
		role: "assistant",
		content: options?.text ? [{ type: "text", text: options.text }] : [],
		api: "openai-responses",
		provider: "openai",
		model: "gpt-4o-mini",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: options?.stopReason ?? "stop",
		errorMessage: options?.errorMessage,
		timestamp: Date.now(),
	};
}

function createRuntimeHost(assistantMessage: AssistantMessage): FakeRuntimeHost {
	const extensionRunner: FakeExtensionRunner = {
		hasHandlers: (eventType: string) => eventType === "session_shutdown",
		emit: vi.fn(async () => {}),
	};

	const state = { messages: [assistantMessage] };
	const listeners: Array<(event: unknown) => void> = [];

	const session: FakeSession = {
		sessionManager: { getHeader: () => undefined },
		agent: { waitForIdle: async () => {}, subscribe: vi.fn(() => () => {}) },
		state,
		extensionRunner,
		bindExtensions: vi.fn(async () => {}),
		subscribe: vi.fn((listener: (event: unknown) => void) => {
			listeners.push(listener);
			return () => {};
		}),
		getUnknownToolSelectors: () => ({ tools: [], excludeTools: [], knownTools: [] }),
		// A prompt starts a turn and ends with its answer, which the session reports
		// the way a real one does. An answer already in the list belongs to an earlier
		// run and is never announced again.
		prompt: vi.fn(async () => {
			state.messages.push(assistantMessage);
			for (const listener of listeners) listener({ type: "message_end", message: assistantMessage });
		}),
		reload: vi.fn(async () => {}),
		setIncompleteTurnRecoveryEnabled: vi.fn(),
		emitToListeners: (event: unknown) => {
			for (const listener of listeners) listener(event);
		},
	};

	return {
		session,
		newSession: vi.fn(async () => undefined),
		fork: vi.fn(async () => ({ selectedText: "" })),
		switchSession: vi.fn(async () => undefined),
		dispose: vi.fn(async () => {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		}),
		setRebindSession: vi.fn(),
	};
}

afterEach(() => {
	vi.restoreAllMocks();
});

/** A stream `write` stand-in that completes like a real one, so flushes settle. */
function capturedWrite(...args: unknown[]): boolean {
	const done = args.find((arg): arg is (error?: Error | null) => void => typeof arg === "function");
	done?.(null);
	return true;
}

describe("runPrintMode", () => {
	it("emits session_shutdown in text mode", async () => {
		const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "done" }));
		const { session } = runtimeHost;
		const images: ImageContent[] = [{ type: "image", mimeType: "image/png", data: "abc" }];

		const exitCode = await runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
			mode: "text",
			initialMessage: "Say done",
			initialImages: images,
		});

		expect(exitCode).toBe(0);
		expect(session.prompt).toHaveBeenCalledWith("Say done", { images });
		expect(session.extensionRunner.emit).toHaveBeenCalledTimes(1);
		expect(session.extensionRunner.emit).toHaveBeenCalledWith({ type: "session_shutdown", reason: "quit" });
	});

	it("owns incomplete-turn recovery unless a completion feature supersedes it", async () => {
		const plain = createRuntimeHost(createAssistantMessage({ text: "done" }));
		await runPrintMode(plain as unknown as Parameters<typeof runPrintMode>[0], {
			mode: "text",
			initialMessage: "Say done",
		});
		expect(plain.session.setIncompleteTurnRecoveryEnabled.mock.calls).toEqual([[true]]);

		const checked = createRuntimeHost(createAssistantMessage({ text: "done" }));
		await runPrintMode(checked as unknown as Parameters<typeof runPrintMode>[0], {
			mode: "text",
			initialMessage: "Say done",
			completionReview: true,
		});
		expect(checked.session.setIncompleteTurnRecoveryEnabled.mock.calls).toEqual([[false]]);
	});

	it("does not print a previous assistant answer", async () => {
		const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "previous session answer" }));
		const { session } = runtimeHost;
		// A resumed session whose last turn ended with context after its answer, and a
		// prompt that writes only context of its own: a command that starts no turn.
		const contextMessage = () =>
			({
				role: "custom",
				customType: "step-plan-mode",
				content: [],
				display: false,
				timestamp: Date.now(),
			}) as never;
		session.state.messages.push(contextMessage());
		session.prompt = vi.fn(async () => {
			session.state.messages.push(contextMessage());
		});
		const stdout = vi.spyOn(process.stdout, "write").mockImplementation(capturedWrite);
		try {
			const exitCode = await runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
				mode: "text",
				initialMessage: "/plan off",
			});

			expect(exitCode).toBe(0);
			expect(stdout.mock.calls.map(([chunk]) => String(chunk)).join("")).toBe("");
		} finally {
			stdout.mockRestore();
		}
	});

	it("prints what this run answered after automatic compaction replaced the list", async () => {
		const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "old answer" }));
		const { session } = runtimeHost;
		// A resumed session with a history of its own: the run starts well after it.
		for (let index = 0; index < 4; index++)
			session.state.messages.push(createAssistantMessage({ text: `old ${index}` }));
		let turn = 0;
		session.prompt = vi.fn(async () => {
			turn += 1;
			if (turn === 1) {
				// Automatic compaction swaps the whole list for a summary mid-run, so a
				// position recorded at launch no longer means anything.
				session.state.messages.length = 0;
				session.state.messages.push(createAssistantMessage({ stopReason: "stop", text: "" }));
			}
			const answer = createAssistantMessage({ text: turn === 1 ? "first answer" : "second answer" });
			session.state.messages.push(answer);
			session.emitToListeners({ type: "message_end", message: answer });
		});
		const stdout = vi.spyOn(process.stdout, "write").mockImplementation(capturedWrite);
		try {
			const exitCode = await runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
				mode: "text",
				messages: ["first", "second"],
			});

			expect(exitCode).toBe(0);
			expect(stdout.mock.calls.map(([chunk]) => String(chunk)).join("")).toBe("second answer\n");
		} finally {
			stdout.mockRestore();
		}
	});

	it("emits session_shutdown in json mode", async () => {
		const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "done" }));
		const { session } = runtimeHost;

		const exitCode = await runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
			mode: "json",
			messages: ["hello"],
		});

		expect(exitCode).toBe(0);
		expect(session.prompt).toHaveBeenCalledWith("hello");
		expect(session.extensionRunner.emit).toHaveBeenCalledTimes(1);
		expect(session.extensionRunner.emit).toHaveBeenCalledWith({ type: "session_shutdown", reason: "quit" });
	});

	it("reports each queue report on stderr in text mode in the host's wording, keeping stdout for the answer", async () => {
		const run = async (formatModelQueue?: (queue: { state: "waiting" | "ready"; position?: number }) => string) => {
			const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "done" }));
			const { session } = runtimeHost;
			const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
			const stdout = vi.spyOn(process.stdout, "write").mockImplementation(capturedWrite);
			session.prompt.mockImplementation(async () => {
				// The wrapper reports changes only, so every report is a line.
				for (const queue of [
					{ state: "waiting" as const, position: 2 },
					{ state: "waiting" as const, position: 1 },
					{ state: "ready" as const },
					null,
				]) {
					session.emitToListeners({ type: "model_queue", queueId: "q1", queue });
				}
			});
			const exitCode = await runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
				mode: "text",
				initialMessage: "hello",
				...(formatModelQueue ? { formatModelQueue } : {}),
			});
			const lines = {
				exitCode,
				stderr: stderr.mock.calls,
				stdout: stdout.mock.calls.map(([chunk]) => String(chunk)).join(""),
			};
			stderr.mockRestore();
			stdout.mockRestore();
			return lines;
		};

		const formatted = await run((queue) => (queue.state === "ready" ? "starting" : `waiting at ${queue.position}`));
		expect(formatted.exitCode).toBe(0);
		// Each phase is a line: the admitted place starts instead of naming a place it no longer has.
		expect(formatted.stderr).toEqual([["waiting at 2"], ["waiting at 1"], ["starting"]]);
		expect(formatted.stdout).not.toContain("waiting at");
		// A host that supplies no wording gets no queue lines.
		expect((await run()).stderr).toEqual([]);
	});

	it("writes queue reports to the JSON stream only with live events", async () => {
		const run = async (includeLiveEvents: boolean) => {
			const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "done" }));
			const { session } = runtimeHost;
			const stdout = vi.spyOn(process.stdout, "write").mockImplementation(capturedWrite);
			session.prompt.mockImplementation(async () => {
				session.emitToListeners({ type: "model_queue", queueId: "r1", queue: { state: "waiting", position: 3 } });
				session.emitToListeners({ type: "model_queue", queueId: "r1", queue: { state: "ready" } });
				session.emitToListeners({ type: "model_queue", queueId: "r1", queue: null });
			});
			await runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
				mode: "json",
				initialMessage: "hello",
				includeLiveEvents,
			});
			const lines = stdout.mock.calls
				.map(([chunk]) => String(chunk))
				.join("")
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line) as { type: string });
			stdout.mockRestore();
			return lines.filter((line) => line.type === "model_queue");
		};
		expect(await run(false)).toEqual([]);
		expect(await run(true)).toEqual([
			{ type: "model_queue", queueId: "r1", queue: { state: "waiting", position: 3 } },
			{ type: "model_queue", queueId: "r1", queue: { state: "ready" } },
			{ type: "model_queue", queueId: "r1", queue: null },
		]);
	});

	// Feedback issue-d8b499026f19831c: with no UI, a denied tool call only reached
	// the model, so the run looked like it silently did nothing.
	it("reports a terminating tool block on stderr and exits non-zero", async () => {
		const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "" }));
		const { session } = runtimeHost;
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		session.prompt.mockImplementation(async () => {
			session.emitToListeners({
				type: "tool_execution_end",
				toolCallId: "call_1",
				toolName: "run_command",
				isError: true,
				result: {
					content: [
						{ type: "text", text: "run_command requires approval (no interactive approval is available)" },
					],
					details: {},
					terminate: true,
				},
			});
		});

		const exitCode = await runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
			mode: "text",
			initialMessage: "clean the directory",
		});

		expect(exitCode).toBe(1);
		expect(errorSpy).toHaveBeenCalledWith(
			"Blocked run_command: run_command requires approval (no interactive approval is available)",
		);
	});

	it("keeps a terminating tool block sticky across explicit messages", async () => {
		const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "" }));
		const { session } = runtimeHost;
		vi.spyOn(console, "error").mockImplementation(() => {});
		session.prompt.mockImplementation(async () => {
			session.emitToListeners({
				type: "tool_execution_end",
				toolCallId: "call_1",
				toolName: "run_command",
				isError: true,
				result: {
					content: [{ type: "text", text: "approval required" }],
					details: {},
					terminate: true,
				},
			});
		});

		const exitCode = await runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
			mode: "text",
			messages: ["first", "second"],
			completionReview: true,
		});

		expect(exitCode).toBe(1);
		expect(session.prompt).toHaveBeenCalledTimes(1);
	});

	it("reports a settled guard stop without printing degenerate assistant text", async () => {
		const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "loop loop loop" }));
		const { session } = runtimeHost;
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const stdout = vi.spyOn(process.stdout, "write").mockImplementation(capturedWrite);
		session.prompt.mockImplementation(async () => {
			session.emitToListeners({
				type: "agent_settled",
				failure: {
					kind: "guard_stop",
					reason: "single_turn_loop",
					message: "Model output repeated in a single turn.",
				},
			});
		});

		const exitCode = await runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
			mode: "text",
			initialMessage: "keep going",
		});

		expect(exitCode).toBe(1);
		expect(errorSpy).toHaveBeenCalledWith("Model output repeated in a single turn.");
		expect(stdout.mock.calls.map(([chunk]) => String(chunk)).join("")).not.toContain("loop loop loop");
	});

	it("does not carry a guard stop into a later explicit prompt", async () => {
		const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "loop loop loop" }));
		const { session } = runtimeHost;
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		let prompt = 0;
		session.prompt.mockImplementation(async () => {
			prompt += 1;
			if (prompt === 1) {
				session.emitToListeners({
					type: "agent_settled",
					failure: {
						kind: "guard_stop",
						reason: "single_turn_loop",
						message: "Model output repeated in a single turn.",
					},
				});
				return;
			}
			session.state.messages = [createAssistantMessage({ text: "recovered" })];
		});

		const exitCode = await runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
			mode: "text",
			messages: ["first", "second"],
		});

		expect(exitCode).toBe(0);
		expect(errorSpy).not.toHaveBeenCalled();
		expect(session.prompt).toHaveBeenCalledTimes(2);
	});

	it("leaves a recoverable tool error alone", async () => {
		const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "recovered" }));
		const { session } = runtimeHost;
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		session.prompt.mockImplementation(async () => {
			session.emitToListeners({
				type: "tool_execution_end",
				toolCallId: "call_1",
				toolName: "read_file",
				isError: true,
				result: { content: [{ type: "text", text: "ENOENT" }], details: {} },
			});
		});

		const exitCode = await runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
			mode: "text",
			initialMessage: "read a missing file",
		});

		expect(exitCode).toBe(0);
		expect(errorSpy).not.toHaveBeenCalled();
	});

	it("reports a blocked call with no reason text", async () => {
		const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "" }));
		const { session } = runtimeHost;
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		session.prompt.mockImplementation(async () => {
			session.emitToListeners({
				type: "tool_execution_end",
				toolCallId: "call_1",
				toolName: "write_file",
				isError: true,
				result: { content: [], details: {}, terminate: true },
			});
		});

		const exitCode = await runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
			mode: "text",
			initialMessage: "write something",
		});

		expect(exitCode).toBe(1);
		expect(errorSpy).toHaveBeenCalledWith("Blocked write_file: no reason given");
	});

	it("emits session_shutdown and returns non-zero on assistant error", async () => {
		const runtimeHost = createRuntimeHost(
			createAssistantMessage({ stopReason: "error", errorMessage: "provider failure" }),
		);
		const { session } = runtimeHost;
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		const exitCode = await runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
			mode: "text",
			initialMessage: "Say done",
		});

		expect(exitCode).toBe(1);
		expect(errorSpy).toHaveBeenCalledWith("provider failure");
		expect(session.extensionRunner.emit).toHaveBeenCalledTimes(1);
		expect(session.extensionRunner.emit).toHaveBeenCalledWith({ type: "session_shutdown", reason: "quit" });
	});

	// Feedback: json mode returned exit code 0 on a failed request even though the
	// stream carried a stopReason:error message. Exit code must match text mode.
	it("returns non-zero on assistant error in json mode", async () => {
		const runtimeHost = createRuntimeHost(
			createAssistantMessage({ stopReason: "error", errorMessage: "provider failure" }),
		);
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		const exitCode = await runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
			mode: "json",
			initialMessage: "OK",
		});

		expect(exitCode).toBe(1);
		expect(errorSpy).toHaveBeenCalledWith("provider failure");
	});
});
