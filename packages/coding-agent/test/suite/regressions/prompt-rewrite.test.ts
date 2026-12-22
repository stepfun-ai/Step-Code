import { readFileSync } from "node:fs";
import type { AgentMessage } from "@step-harness/agent-core";
import { fauxAssistantMessage } from "@step-harness/providers";
import { expect, it, vi } from "vitest";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { createStepGoalExtension, getStepGoal, StepGoalRuntime } from "../../../src/features/step-schedule.ts";
import { createHarness, getAssistantTexts, getUserTexts } from "../harness.ts";

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

it("rewrites repeatedly in the same session and restores only the active path on reopen", async () => {
	const harness = await createHarness({ sessionPersistence: true });
	try {
		harness.setResponses([
			() => fauxAssistantMessage("old answer"),
			() => fauxAssistantMessage("new answer"),
			() => fauxAssistantMessage("final answer"),
		]);
		await harness.session.prompt("old prompt");
		const id = harness.session.sessionId;
		const file = harness.session.sessionFile!;
		const target = harness.sessionManager
			.getBranch()
			.find((entry) => entry.type === "message" && entry.message.role === "user")!;
		await harness.session.rewritePrompt(target.id, "edited prompt");
		expect(harness.session.sessionId).toBe(id);
		expect(harness.session.sessionFile).toBe(file);
		expect(getUserTexts(harness)).toEqual(["edited prompt"]);
		expect(getAssistantTexts(harness)).toEqual(["new answer"]);
		expect(readFileSync(file, "utf8")).toContain("old prompt");
		const second = harness.sessionManager
			.getBranch()
			.find((entry) => entry.type === "message" && entry.message.role === "user")!;
		await harness.session.rewritePrompt(second.id, "final prompt");
		const restored = SessionManager.open(file).buildSessionContext();
		expect(JSON.stringify(restored.messages)).toContain("final prompt");
		expect(JSON.stringify(restored.messages)).not.toContain("edited prompt");
		expect(JSON.stringify(restored.messages)).not.toContain("old answer");
	} finally {
		harness.cleanup();
	}
});

it("edits the first user entry even when it is the current leaf", async () => {
	const harness = await createHarness();
	try {
		const target = harness.sessionManager.appendMessage({
			role: "user",
			content: "unanswered",
			timestamp: Date.now(),
		});
		harness.setResponses([() => fauxAssistantMessage("answer")]);
		await harness.session.rewritePrompt(target, "replacement");
		expect(getUserTexts(harness)).toEqual(["replacement"]);
	} finally {
		harness.cleanup();
	}
});

it("keeps earlier turns and refuses an edit while another prompt is being admitted", async () => {
	const harness = await createHarness();
	try {
		harness.setResponses([
			() => fauxAssistantMessage("first answer"),
			() => fauxAssistantMessage("second answer"),
			() => fauxAssistantMessage("replacement answer"),
			() => fauxAssistantMessage("next answer"),
		]);
		await harness.session.prompt("first");
		await harness.session.prompt("second");
		const target = [...harness.sessionManager.getBranch()]
			.reverse()
			.find((entry) => entry.type === "message" && entry.message.role === "user")!;
		await harness.session.rewritePrompt(target.id, "replacement");
		expect(getUserTexts(harness)).toEqual(["first", "replacement"]);
		expect(getAssistantTexts(harness)).toEqual(["first answer", "replacement answer"]);
		const current = [...harness.sessionManager.getBranch()]
			.reverse()
			.find((entry) => entry.type === "message" && entry.message.role === "user")!;
		const next = harness.session.prompt("next");
		await expect(harness.session.rewritePrompt(current.id, "must not run")).rejects.toThrow("current session work");
		await next;
		expect(getUserTexts(harness)).toEqual(["first", "replacement", "next"]);
	} finally {
		harness.cleanup();
	}
});

it("does not change history when credentials are unavailable or the target snapshot is stale", async () => {
	const harness = await createHarness({ withConfiguredAuth: false });
	try {
		const target = harness.sessionManager.appendMessage({ role: "user", content: "keep", timestamp: Date.now() });
		await expect(harness.session.rewritePrompt(target, "replacement")).rejects.toThrow("API key");
		expect(harness.sessionManager.getLeafId()).toBe(target);
		await expect(harness.session.rewritePrompt(target, "replacement", { expectedLeafId: "stale" })).rejects.toThrow(
			"session changed",
		);
		expect(harness.sessionManager.getLeafId()).toBe(target);
	} finally {
		harness.cleanup();
	}
});

it("allows the edited command to start its own deferred turn", async () => {
	const harness = await createHarness({
		extensionFactories: [
			(pi) => {
				pi.registerCommand("edited-task", {
					handler: async () => {
						pi.sendMessage(
							{ customType: "edited-task", content: "new task", display: true },
							{ triggerTurn: true },
						);
					},
				});
			},
		],
	});
	try {
		harness.setResponses([
			() => fauxAssistantMessage("old answer"),
			() => fauxAssistantMessage("edited task answer"),
		]);
		await harness.session.prompt("old prompt");
		const target = harness.sessionManager
			.getBranch()
			.find((entry) => entry.type === "message" && entry.message.role === "user")!;
		await harness.session.rewritePrompt(target.id, "/edited-task");
		expect(getAssistantTexts(harness)).toEqual(["edited task answer"]);
		expect(harness.getPendingResponseCount()).toBe(0);
	} finally {
		harness.cleanup();
	}
});

it("stops a running turn only after preflight and waits for its cleanup before rewriting", async () => {
	const harness = await createHarness({ sessionPersistence: true });
	const started = deferred();
	const cleanup = deferred();
	let aborted = false;
	let newStarted = false;
	let error: unknown;
	harness.setResponses([
		async (_context, options) => {
			started.resolve();
			await new Promise<void>((resolve) =>
				options?.signal?.addEventListener(
					"abort",
					() => {
						aborted = true;
						resolve();
					},
					{ once: true },
				),
			);
			await cleanup.promise;
			return fauxAssistantMessage("old partial answer", { stopReason: "aborted" });
		},
		() => {
			newStarted = true;
			return fauxAssistantMessage("replacement answer");
		},
	]);
	const oldRun = harness.session.prompt("original running prompt");
	try {
		await started.promise;
		const target = harness.sessionManager
			.getBranch()
			.find((entry) => entry.type === "message" && entry.message.role === "user")!;
		const id = harness.session.sessionId;
		const file = harness.session.sessionFile;
		const rewrite = harness.session.rewritePrompt(target.id, "replacement prompt").catch((caught) => {
			error = caught;
		});
		await vi.waitFor(
			() => {
				if (error) throw error;
				expect(aborted).toBe(true);
			},
			{ timeout: 1000 },
		);
		expect(newStarted).toBe(false);
		expect(getUserTexts(harness)).toContain("original running prompt");
		cleanup.resolve();
		await rewrite;
		await oldRun;
		expect(error).toBeUndefined();
		expect(newStarted).toBe(true);
		expect(harness.session.sessionId).toBe(id);
		expect(harness.session.sessionFile).toBe(file);
		expect(getUserTexts(harness)).toEqual(["replacement prompt"]);
		expect(getAssistantTexts(harness)).toEqual(["replacement answer"]);
	} finally {
		cleanup.resolve();
		await harness.session.abort();
		await oldRun;
		harness.cleanup();
	}
});

it("keeps a second running rewrite guarded while the first rewrite finishes", async () => {
	const harness = await createHarness();
	const firstStarted = deferred();
	const secondStarted = deferred();
	const secondCleanup = deferred();
	let secondAborted = false;
	harness.setResponses([
		async (_context, options) => {
			firstStarted.resolve();
			await new Promise<void>((resolve) =>
				options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
			);
			return fauxAssistantMessage("first interrupted", { stopReason: "aborted" });
		},
		async (_context, options) => {
			secondStarted.resolve();
			await new Promise<void>((resolve) =>
				options?.signal?.addEventListener(
					"abort",
					() => {
						secondAborted = true;
						resolve();
					},
					{ once: true },
				),
			);
			await secondCleanup.promise;
			return fauxAssistantMessage("second interrupted", { stopReason: "aborted" });
		},
		() => fauxAssistantMessage("final answer"),
	]);
	const original = harness.session.prompt("original");
	const pending: Promise<void>[] = [original];
	try {
		await firstStarted.promise;
		const first = harness.sessionManager
			.getBranch()
			.find((entry) => entry.type === "message" && entry.message.role === "user")!;
		pending.push(harness.session.rewritePrompt(first.id, "first replacement"));
		await secondStarted.promise;
		const second = harness.sessionManager
			.getBranch()
			.find((entry) => entry.type === "message" && entry.message.role === "user")!;
		pending.push(harness.session.rewritePrompt(second.id, "final replacement"));
		await vi.waitFor(() => expect(secondAborted).toBe(true));
		await expect(harness.session.prompt("must not race")).rejects.toThrow("prompt edit");
		secondCleanup.resolve();
		await Promise.all(pending);
		expect(getUserTexts(harness)).toEqual(["final replacement"]);
		expect(getAssistantTexts(harness)).toEqual(["final answer"]);
	} finally {
		secondCleanup.resolve();
		await harness.session.abort();
		await Promise.allSettled(pending);
		harness.cleanup();
	}
});

it("a failed running-edit authentication check leaves the old turn running", async () => {
	const harness = await createHarness();
	const started = deferred();
	let aborted = false;
	harness.setResponses([
		async (_context, options) => {
			started.resolve();
			await new Promise<void>((resolve) =>
				options?.signal?.addEventListener(
					"abort",
					() => {
						aborted = true;
						resolve();
					},
					{ once: true },
				),
			);
			return fauxAssistantMessage("old answer", { stopReason: "aborted" });
		},
	]);
	const oldRun = harness.session.prompt("keep running");
	try {
		await started.promise;
		const target = harness.sessionManager
			.getBranch()
			.find((entry) => entry.type === "message" && entry.message.role === "user")!;
		vi.spyOn(harness.session.modelRuntime, "hasConfiguredAuth").mockReturnValue(false);
		vi.spyOn(harness.session.modelRuntime, "checkAuth").mockResolvedValue(undefined);
		await expect(harness.session.rewritePrompt(target.id, "replacement")).rejects.toThrow("API key");
		expect(aborted).toBe(false);
		expect(harness.session.isStreaming).toBe(true);
		expect(getUserTexts(harness)).toEqual(["keep running"]);
	} finally {
		vi.restoreAllMocks();
		await harness.session.abort();
		await oldRun;
		harness.cleanup();
	}
});

for (const newerInput of [false, true]) {
	it(`revalidates the latest input after preflight while the old turn completes (newer input: ${newerInput})`, async () => {
		const harness = await createHarness();
		const started = deferred();
		const finish = deferred();
		const authGate = deferred();
		harness.setResponses([
			async () => {
				started.resolve();
				await finish.promise;
				return fauxAssistantMessage("old reply");
			},
			() => fauxAssistantMessage("next reply"),
		]);
		const oldRun = harness.session.prompt("original");
		try {
			await started.promise;
			const target = harness.sessionManager
				.getBranch()
				.find((entry) => entry.type === "message" && entry.message.role === "user")!;
			const auth = await harness.session.modelRuntime.checkAuth(harness.getModel().provider);
			vi.spyOn(harness.session.modelRuntime, "hasConfiguredAuth").mockReturnValue(false);
			vi.spyOn(harness.session.modelRuntime, "checkAuth").mockImplementation(async () => {
				await authGate.promise;
				return auth;
			});
			const stopped = vi.spyOn(harness.session, "abort");
			const rewrite = harness.session.rewritePrompt(target.id, "replacement");
			if (newerInput) await harness.session.steer("new user input");
			finish.resolve();
			await oldRun;
			authGate.resolve();
			if (newerInput) {
				await expect(rewrite).rejects.toThrow("session changed");
				expect(getUserTexts(harness)).toEqual(["original", "new user input"]);
			} else {
				await rewrite;
				expect(getUserTexts(harness)).toEqual(["replacement"]);
			}
			expect(stopped).not.toHaveBeenCalled();
		} finally {
			finish.resolve();
			authGate.resolve();
			vi.restoreAllMocks();
			await harness.session.abort();
			await oldRun;
			harness.cleanup();
		}
	});
}

it("rejects an edit into a command that starts no turn, keeping the old prompt", async () => {
	const harness = await createHarness({
		extensionFactories: [
			(pi) => {
				pi.registerCommand("noop", { handler: async () => {} });
				pi.registerCommand("boom", {
					handler: async () => {
						throw new Error("handler failed");
					},
				});
			},
		],
	});
	try {
		harness.setResponses([() => fauxAssistantMessage("original answer")]);
		await harness.session.prompt("original prompt");
		const target = harness.sessionManager
			.getBranch()
			.find((entry) => entry.type === "message" && entry.message.role === "user")!;
		const original = JSON.stringify(harness.session.messages);
		// The answer's entry; trace records written after it are not messages.
		const originalAnswer = [...harness.sessionManager.getBranch()]
			.reverse()
			.find((entry) => entry.type === "message")!.id;
		// A handler that only returns, and one that fails, both leave no new input:
		// accepting either would have dropped the old turn for nothing.
		for (const command of ["/noop", "/boom"]) {
			const accepted: boolean[] = [];
			await expect(
				harness.session.rewritePrompt(target.id, command, {
					preflightResult: (ok) => accepted.push(ok),
				}),
			).rejects.toThrow(command === "/boom" ? "handler failed" : "does not start a turn");
			expect(JSON.stringify(harness.session.messages)).toBe(original);
			expect(accepted).toEqual([false]);
			// The branch is back where it was: the answer to the old prompt still ends it.
			expect([...harness.sessionManager.getBranch()].reverse().find((entry) => entry.type === "message")!.id).toBe(
				originalAnswer,
			);
		}
		// The old prompt is still the latest input, so it can be edited again.
		harness.setResponses([() => fauxAssistantMessage("recovered")]);
		await harness.session.rewritePrompt(target.id, "recovered prompt");
		expect(getUserTexts(harness)).toEqual(["recovered prompt"]);
	} finally {
		harness.cleanup();
	}
});

it("re-derives the goal from the new branch after a rewrite", async () => {
	// The real goal extension, not a stand-in: its `step-goal` entry is what the
	// branch carries, and the runtime it holds in memory is what a rewrite must
	// re-derive from the rewritten branch.
	const runtime = new StepGoalRuntime();
	// An injected runtime owns its persistence (the extension only wires it for a
	// runtime it creates), so record the snapshots this test's branch needs.
	let manager: SessionManager | undefined;
	runtime.bindHost({
		persist: (snapshot) => {
			manager?.appendCustomEntry("step-goal", snapshot);
		},
	});
	const harness = await createHarness({
		extensionFactories: [createStepGoalExtension({ enabled: true, runtime })],
		bindings: {},
	});
	manager = harness.sessionManager;
	try {
		harness.setResponses([() => fauxAssistantMessage("original answer")]);
		await harness.session.prompt("original prompt");
		// `/goal` records the goal next to the branch; the prompt above it is the
		// input a rewrite replaces.
		await harness.session.prompt("/goal keep the build green");
		expect(runtime.get()?.objective).toBe("keep the build green");
		expect(getStepGoal(harness.sessionManager.getBranch(), harness.sessionManager.getSessionId())?.objective).toBe(
			"keep the build green",
		);
		const target = [...harness.sessionManager.getBranch()]
			.reverse()
			.find((entry) => entry.type === "message" && entry.message.role === "user")!;
		harness.setResponses([() => fauxAssistantMessage("replacement answer")]);
		await harness.session.rewritePrompt(target.id, "no goal here");
		// The rewritten branch has no goal entry, so the runtime must not keep running
		// the old branch's goal. Deleting the `session_tree` handler leaves it set.
		expect(runtime.get()).toBeUndefined();
		expect(getStepGoal(harness.sessionManager.getBranch(), harness.sessionManager.getSessionId())).toBeUndefined();
		expect(getAssistantTexts(harness)).toEqual(["replacement answer"]);
	} finally {
		harness.cleanup();
	}
});

it("creates a goal when an edit adds one to a session that had none", async () => {
	// `/goal <objective>` starts its first turn from a custom message forwarded by
	// the command. The edit must treat that as the turn it asked for instead of
	// reporting that nothing started.
	// No injected runtime: the extension must wire its own continuation host, which
	// is the path that starts the goal's first turn from the edited input.
	const harness = await createHarness({
		extensionFactories: [createStepGoalExtension({ enabled: true })],
		bindings: {},
	});
	try {
		harness.setResponses([() => fauxAssistantMessage("original answer")]);
		await harness.session.prompt("original prompt");
		const target = [...harness.sessionManager.getBranch()]
			.reverse()
			.find((entry) => entry.type === "message" && entry.message.role === "user")!;
		harness.setResponses([() => fauxAssistantMessage("goal answer")]);
		await harness.session.rewritePrompt(target.id, "/goal keep the build green");
		expect(getStepGoal(harness.sessionManager.getBranch(), harness.sessionManager.getSessionId())?.objective).toBe(
			"keep the build green",
		);
	} finally {
		harness.cleanup();
	}
});

it("rejects an edit that would replace the session, keeping this branch", async () => {
	const harness = await createHarness();
	try {
		await harness.session.prompt("keep running");
		const target = harness.sessionManager
			.getBranch()
			.find((entry) => entry.type === "message" && entry.message.role === "user")!;
		for (const command of ["/clear", "/new"]) {
			await expect(harness.session.rewritePrompt(target.id, command)).rejects.toThrow("new session");
			const messages = JSON.stringify(harness.session.messages);
			expect(messages).toContain("keep running");
			expect(messages).not.toContain(command);
			const latest = [...harness.sessionManager.getBranch()]
				.reverse()
				.find((entry) => entry.type === "message" && entry.message.role === "user")!;
			expect(latest.id).toBe(target.id);
		}
		// An unregistered slash line is ordinary text, so it still edits normally.
		harness.setResponses([() => fauxAssistantMessage("answer")]);
		await harness.session.rewritePrompt(target.id, "/edited-task-free");
		expect(getUserTexts(harness)).toEqual(["/edited-task-free"]);
	} finally {
		harness.cleanup();
	}
});

it("restores history before rejecting failed preparation and can retry the same target", async () => {
	let reject = false;
	const harness = await createHarness({ sessionPersistence: true });
	try {
		harness.setResponses([() => fauxAssistantMessage("original answer"), () => fauxAssistantMessage("retried")]);
		await harness.session.prompt("original");
		const target = harness.sessionManager
			.getBranch()
			.find((entry) => entry.type === "message" && entry.message.role === "user")!;
		const original = JSON.stringify(harness.session.messages);
		await expect(
			harness.session.rewritePrompt(target.id, "replacement", {
				beforePrompt: () => {
					throw new Error("preparation failed");
				},
				preflightResult: (accepted) => {
					reject = !accepted;
				},
			}),
		).rejects.toThrow("preparation failed");
		expect(reject).toBe(true);
		expect(JSON.stringify(harness.session.messages)).toBe(original);
		expect(JSON.stringify(SessionManager.open(harness.session.sessionFile!).buildSessionContext().messages)).toBe(
			original,
		);
		await harness.session.rewritePrompt(target.id, "replacement");
		expect(getUserTexts(harness)).toEqual(["replacement"]);
	} finally {
		harness.cleanup();
	}
});

for (const mode of ["context-only", "prepare-failure", "handler-failure", "handled-input"] as const) {
	it(`restores an unaccepted command rewrite (${mode})`, async () => {
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.registerCommand("forward", {
						handler: async () => {
							if (mode === "context-only")
								pi.sendMessage({ customType: "note", content: "note", display: false });
							else pi.sendUserMessage("forwarded input");
							if (mode === "handler-failure") throw new Error("forward failed");
						},
					});
					pi.on("input", (event) =>
						mode === "handled-input" && event.text === "forwarded input"
							? { action: "handled" }
							: { action: "continue" },
					);
				},
			],
		});
		try {
			harness.setResponses([() => fauxAssistantMessage("original answer")]);
			await harness.session.prompt("original");
			const target = harness.sessionManager
				.getBranch()
				.find((entry) => entry.type === "message" && entry.message.role === "user")!;
			const original = JSON.stringify(harness.session.messages);
			const preflight: boolean[] = [];
			const preparation = vi.spyOn(harness.session.extensionRunner, "emitBeforeAgentStart");
			if (mode === "prepare-failure") preparation.mockRejectedValue(new Error("prepare failed"));
			await expect(
				harness.session.rewritePrompt(target.id, "/forward", { preflightResult: (ok) => preflight.push(ok) }),
			).rejects.toThrow();
			expect(preflight).toEqual([false]);
			expect(JSON.stringify(harness.session.messages)).toBe(original);
			preparation.mockRestore();
		} finally {
			harness.cleanup();
		}
	});
}

for (const failure of ["pause-write", "preparation"] as const) {
	it(`restores an active goal after rejected edit (${failure})`, async () => {
		const runtime = new StepGoalRuntime();
		let manager: SessionManager | undefined;
		let failPause = false;
		runtime.bindHost({
			persist: (snapshot) => {
				if (failPause && snapshot && "status" in snapshot && snapshot.status === "paused")
					throw new Error("pause write failed");
				manager?.appendCustomEntry("step-goal", snapshot);
			},
		});
		const harness = await createHarness({
			extensionFactories: [createStepGoalExtension({ enabled: true, runtime })],
			bindings: {},
		});
		manager = harness.sessionManager;
		try {
			await harness.session.prompt("/goal keep the build green");
			harness.setResponses([() => fauxAssistantMessage("original answer")]);
			await harness.session.prompt("original");
			const target = [...manager.getBranch()]
				.reverse()
				.find((entry) => entry.type === "message" && entry.message.role === "user")!;
			const original = JSON.stringify(harness.session.messages);
			const accepted: boolean[] = [];
			const prepare = vi.spyOn(harness.session.extensionRunner, "emitBeforeAgentStart");
			if (failure === "preparation") prepare.mockRejectedValue(new Error("prepare failed"));
			failPause = failure === "pause-write";
			await expect(
				harness.session.rewritePrompt(target.id, "replacement", { preflightResult: (ok) => accepted.push(ok) }),
			).rejects.toThrow(failure === "pause-write" ? "Unable to persist goal state" : "prepare failed");
			expect(accepted).toEqual([false]);
			expect(JSON.stringify(harness.session.messages)).toBe(original);
			expect(runtime.get()?.status).toBe("active");
			expect(getStepGoal(manager.getBranch(), manager.getSessionId())?.status).toBe("active");
			prepare.mockRestore();
		} finally {
			harness.cleanup();
		}
	});
}

it("refuses an edit while a run holds a prompt it has not journaled yet", { timeout: 60_000 }, async () => {
	// A prompt is accepted (the host answers 202) before the pre-run context edit has
	// written it to the branch. Editing in that window used to abort the new run and
	// lose the message the user had just sent.
	const contextWindow = 16000;
	const harness = await createHarness({
		models: [{ id: "small-window", contextWindow, maxTokens: 8192 }],
		settings: {
			compaction: {
				enabled: true,
				reserveTokens: 2048,
				contextProjection: "clm-v1",
				autoClm: { softThresholdRatio: 0.6 },
			},
		},
	});
	// Enough history that the next prompt crosses the native threshold, so the run
	// starts with maintenance before `agent.prompt` journals the new message.
	const seeded: AgentMessage[] = [
		{ role: "user", content: "Repair the parser without changing the public API", timestamp: 1 },
		fauxAssistantMessage("old completed observation\n".repeat(8800), { timestamp: 2 }),
	];
	for (const message of seeded)
		if (message.role === "assistant" || message.role === "user") harness.sessionManager.appendMessage(message);
	harness.session.agent.state.messages = seeded;

	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const target = [...harness.sessionManager.getBranch()]
		.reverse()
		.find((entry) => entry.type === "message" && entry.message.role === "user")!;
	try {
		harness.setResponses([
			async () => {
				await gate;
				return fauxAssistantMessage("done");
			},
			() => fauxAssistantMessage("second answer"),
		]);
		const second = harness.session.prompt("NEW REQUIREMENT: preserve output order");
		const deadline = Date.now() + 5000;
		while (!harness.session.isStreaming && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
		expect(harness.session.isStreaming).toBe(true);
		await expect(harness.session.rewritePrompt(target.id, "replacement")).rejects.toThrow(
			"Wait for the current session work to finish",
		);
		release();
		await second;
		// The message the user sent is still in history: the edit refused instead of
		// aborting the run that carries it.
		expect(getUserTexts(harness).some((text) => text.includes("NEW REQUIREMENT"))).toBe(true);
	} finally {
		release();
		harness.cleanup();
	}
});

it("edits while a run started by a continuation message is running", async () => {
	// A goal continuation (or a retry/recovery) starts a run whose own input is a
	// custom message, not a prompt. Nothing about the branch's latest prompt is
	// stale then, so the busy guard must not block the edit for the whole run.
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const harness = await createHarness();
	try {
		harness.setResponses([() => fauxAssistantMessage("first answer")]);
		await harness.session.prompt("original prompt");
		const target = [...harness.sessionManager.getBranch()]
			.reverse()
			.find((entry) => entry.type === "message" && entry.message.role === "user")!;
		harness.setResponses([
			async () => {
				await gate;
				return fauxAssistantMessage("continuation answer");
			},
		]);
		const continuation = harness.session.sendCustomMessage(
			{ customType: "fixture-continuation", content: "keep going", display: false },
			{ triggerTurn: true },
		);
		const deadline = Date.now() + 5000;
		while (!harness.session.isStreaming && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
		expect(harness.session.isStreaming).toBe(true);
		// The guard runs before any await, so start the edit and then unblock the model:
		// the rewrite stops this run, and a held response would never settle otherwise.
		const editing = harness.session.rewritePrompt(target.id, "replacement");
		release();
		await expect(editing).resolves.toBeUndefined();
		await continuation.catch(() => {});
		expect(getUserTexts(harness)).toContain("replacement");
	} finally {
		release();
		harness.cleanup();
	}
});

it("pauses an active goal when an edit replaces the turn it was driving", async () => {
	const runtime = new StepGoalRuntime();
	const continuation = vi.fn();
	runtime.bindHost({ requestContinuation: continuation });
	let manager: SessionManager | undefined;
	runtime.bindHost({
		persist: (snapshot) => {
			manager?.appendCustomEntry("step-goal", snapshot);
		},
	});
	const harness = await createHarness({
		extensionFactories: [createStepGoalExtension({ enabled: true, runtime })],
		bindings: {},
	});
	manager = harness.sessionManager;
	try {
		harness.setResponses([() => fauxAssistantMessage("goal answer")]);
		await harness.session.prompt("/goal keep the build green");
		expect(runtime.get()?.status).toBe("active");
		harness.setResponses([() => fauxAssistantMessage("working")]);
		await harness.session.prompt("work on it");
		const target = [...harness.sessionManager.getBranch()]
			.reverse()
			.find((entry) => entry.type === "message" && entry.message.role === "user")!;
		harness.setResponses([() => fauxAssistantMessage("redone")]);
		continuation.mockClear();
		await harness.session.rewritePrompt(target.id, "work differently");
		// The goal entry predates the edit, so it survives on the new branch — but the
		// turn it was driving is gone, so it waits for the user instead of running on.
		expect(runtime.get()?.status).toBe("paused");
		expect(getStepGoal(harness.sessionManager.getBranch(), harness.sessionManager.getSessionId())?.status).toBe(
			"paused",
		);
		expect(getUserTexts(harness)).toContain("work differently");
		expect(continuation).not.toHaveBeenCalled();
		await harness.session.prompt("/goal resume");
		expect(runtime.get()?.status).toBe("active");
		expect(continuation).toHaveBeenCalledTimes(1);
	} finally {
		harness.cleanup();
	}
});
