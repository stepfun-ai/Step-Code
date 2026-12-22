import type { AgentTool } from "@step-harness/agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@step-harness/providers";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentSession } from "../../src/core/agent-session.ts";
import type { GuardStopReason, TaskStopEvent } from "../../src/index.ts";
import { createHarness, getAssistantTexts, getUserTexts, type Harness } from "./harness.ts";

type SessionInternals = {
	_handlePostAgentRun(): Promise<"stop" | "retry" | "recover" | "deliver" | "recover-incomplete">;
	_runFailure?: unknown;
};

function taskStopEntries(harness: Harness, customType: "step-task-stop" | "step-task-resume") {
	return harness.sessionManager
		.getBranch()
		.filter((entry) => entry.type === "custom" && entry.customType === customType);
}

function recreateSession(harness: Harness, previousShouldStopAfterTurn?: AgentSession["agent"]["shouldStopAfterTurn"]) {
	harness.session.dispose();
	if (previousShouldStopAfterTurn) harness.session.agent.shouldStopAfterTurn = previousShouldStopAfterTurn;
	return new AgentSession({
		agent: harness.session.agent,
		sessionManager: harness.sessionManager,
		settingsManager: harness.settingsManager,
		cwd: harness.tempDir,
		modelRuntime: harness.session.modelRuntime,
		resourceLoader: harness.session.resourceLoader,
		baseToolsOverride: {},
	});
}

describe("AgentSession guard stop", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	async function makeHarness(options: Parameters<typeof createHarness>[0] = {}): Promise<Harness> {
		const harness = await createHarness(options);
		harnesses.push(harness);
		return harness;
	}

	it("persists idempotent stop and resume markers and reports stop persistence failures", async () => {
		const harness = await makeHarness();
		const reason: GuardStopReason = "repeated_tool_calls";
		const append = vi.spyOn(harness.sessionManager, "appendCustomEntry");
		append.mockImplementationOnce(() => {
			throw new Error("disk full");
		});

		expect(() => harness.session.stopTask(reason)).not.toThrow();
		expect(harness.session.isTaskStopped()).toBe(true);
		expect(harness.session.taskStopReason).toBe(reason);
		expect(harness.session.hasPendingUserDecision).toBe(true);
		expect(harness.eventsOfType("task_stop")).toEqual([{ type: "task_stop", reason, persistenceError: "disk full" }]);
		harness.session.stopTask(reason);
		expect(append).toHaveBeenCalledTimes(1);

		append.mockImplementationOnce(() => {
			throw new Error("resume write failed");
		});
		expect(() => harness.session.resumeTask()).toThrow("resume write failed");
		expect(harness.session.isTaskStopped()).toBe(true);
		append.mockRestore();

		harness.session.resumeTask();
		harness.session.resumeTask();
		expect(harness.session.isTaskStopped()).toBe(false);
		expect(harness.session.taskStopReason).toBeUndefined();
		expect(taskStopEntries(harness, "step-task-resume")).toHaveLength(1);

		harness.session.stopTask("single_turn_loop");
		harness.session.stopTask("single_turn_loop");
		expect(taskStopEntries(harness, "step-task-stop")).toHaveLength(1);
		expect(
			harness
				.eventsOfType("entry_appended")
				.flatMap((event) => (event.entry.type === "custom" ? [event.entry.customType] : [])),
		).toEqual(["step-task-resume", "step-task-stop"]);
	});

	it("keeps an unpersisted stop latched across reload", async () => {
		const harness = await makeHarness({ bindings: {} });
		const append = vi.spyOn(harness.sessionManager, "appendCustomEntry").mockImplementation(() => {
			throw new Error("disk full");
		});
		harness.session.stopTask("single_turn_loop");
		await harness.session.reload();
		expect(harness.session.isTaskStopped()).toBe(true);
		expect(harness.session.taskStopReason).toBe("single_turn_loop");
		append.mockRestore();
	});

	it("does not carry an unpersisted stop onto another branch", async () => {
		const harness = await makeHarness();
		const base = harness.sessionManager.appendCustomEntry("branch-base", { version: 1 });
		harness.sessionManager.appendCustomEntry("branch-a", { version: 1 });
		const append = vi.spyOn(harness.sessionManager, "appendCustomEntry").mockImplementation(() => {
			throw new Error("disk full");
		});
		harness.session.stopTask("single_turn_loop");

		await harness.session.navigateTree(base, { position: "at" });

		expect(harness.session.isTaskStopped()).toBe(false);
		expect(taskStopEntries(harness, "step-task-stop")).toHaveLength(0);
		expect(append).toHaveBeenCalledTimes(1);
		append.mockRestore();
	});

	it("sends task_stop to session subscribers and extension handlers", async () => {
		const extensionEvents: TaskStopEvent[] = [];
		const harness = await makeHarness({
			extensionFactories: [
				(pi) => {
					pi.on("task_stop", (event) => {
						extensionEvents.push(event);
					});
				},
			],
		});

		harness.session.stopTask("repeated_reasoning_no_progress");
		await Promise.resolve();

		expect(extensionEvents).toEqual([{ type: "task_stop", reason: "repeated_reasoning_no_progress" }]);
		expect(harness.eventsOfType("task_stop")).toEqual(extensionEvents);
	});

	it("restores the latest valid marker on construction and before extension binding", async () => {
		const harness = await makeHarness({
			extensionFactories: [
				(pi) => {
					pi.on("session_start", (_event, ctx) => {
						expect(ctx.isTaskStopped()).toBe(true);
					});
				},
			],
		});
		harness.session.stopTask("single_turn_loop");
		await harness.session.bindExtensions({});
		const restored = recreateSession(harness);
		try {
			expect(restored.isTaskStopped()).toBe(true);
			expect(restored.taskStopReason).toBe("single_turn_loop");
		} finally {
			restored.dispose();
		}
	});

	it("restores branch-local state after leaf navigation without reading sibling markers", async () => {
		const harness = await makeHarness();
		const base = harness.sessionManager.appendCustomEntry("branch-base", { version: 1 });
		harness.session.stopTask("repeated_tool_calls");
		const stoppedLeaf = harness.sessionManager.getLeafId();
		harness.sessionManager.branch(base);
		harness.session.resumeTask();
		const resumedLeaf = harness.sessionManager.getLeafId();

		await harness.session.navigateTree(stoppedLeaf!, { position: "at" });
		expect(harness.session.isTaskStopped()).toBe(true);
		expect(harness.session.taskStopReason).toBe("repeated_tool_calls");

		await harness.session.navigateTree(resumedLeaf!, { position: "at" });
		expect(harness.session.isTaskStopped()).toBe(false);
	});

	it("ignores and reports invalid markers while retaining the last valid state", async () => {
		const harness = await makeHarness();
		const errors: string[] = [];
		harness.session.stopTask("repeated_reasoning_no_progress");
		harness.sessionManager.appendCustomEntry("step-task-stop", { version: 2, reason: "single_turn_loop" });

		await harness.session.bindExtensions({
			onError: (error) => errors.push(`${error.event}:${error.error}`),
		});

		expect(harness.session.isTaskStopped()).toBe(true);
		expect(harness.session.taskStopReason).toBe("repeated_reasoning_no_progress");
		expect(errors).toHaveLength(1);
		expect(errors[0]).toContain("task_stop_restore");
		expect(errors[0]).toContain("step-task-stop");
	});

	it("restores stop state before reload shutdown handlers run", async () => {
		let stoppedDuringShutdown: boolean | undefined;
		const harness = await makeHarness({
			bindings: {},
			extensionFactories: [
				(pi) => {
					pi.on("session_shutdown", (event, ctx) => {
						if (event.reason === "reload") stoppedDuringShutdown = ctx.isTaskStopped();
					});
				},
			],
		});
		harness.session.stopTask("single_turn_loop");

		await harness.session.reload();

		expect(stoppedDuringShutdown).toBe(true);
		expect(harness.session.isTaskStopped()).toBe(true);
	});

	it("preserves the previous shouldStopAfterTurn callback and latches a stop", async () => {
		const harness = await makeHarness();
		const previous = vi.fn(async () => false);
		const session = recreateSession(harness, previous);
		try {
			const context = {} as Parameters<NonNullable<AgentSession["agent"]["shouldStopAfterTurn"]>>[0];
			expect(await session.agent.shouldStopAfterTurn?.(context)).toBe(false);
			session.stopTask("single_turn_loop");
			expect(await session.agent.shouldStopAfterTurn?.(context)).toBe(true);
			expect(previous).toHaveBeenCalledTimes(2);
		} finally {
			session.dispose();
		}
	});

	it("blocks tools before handler lookup and settles the run as guard_stop", async () => {
		const toolRuns: string[] = [];
		const echo: AgentTool = {
			name: "echo",
			label: "Echo",
			description: "Echo text",
			parameters: Type.Object({ text: Type.String() }),
			execute: async (_id, params) => {
				const text = String((params as { text: string }).text);
				toolRuns.push(text);
				return { content: [{ type: "text", text }], details: {} };
			},
		};
		const harness = await makeHarness({
			tools: [echo],
			settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("message_start", (event, ctx) => {
						if (event.message.role === "assistant") ctx.stopTask("repeated_tool_calls");
					});
				},
			],
		});
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			fauxAssistantMessage([fauxToolCall("echo", { text: "secret tool input" })], { stopReason: "toolUse" }),
		]);

		await harness.session.prompt("start");

		expect(harness.faux.state.callCount).toBe(1);
		expect(toolRuns).toEqual([]);
		expect(harness.eventsOfType("agent_end").map((event) => event.willRetry)).toEqual([false]);
		expect(harness.eventsOfType("agent_settled").at(-1)?.failure).toMatchObject({
			kind: "guard_stop",
			reason: "repeated_tool_calls",
		});

		const blocked = await harness.session.agent.beforeToolCall?.({
			assistantMessage: fauxAssistantMessage(""),
			toolCall: fauxToolCall("echo", { text: "secret tool input" }),
			args: { text: "secret tool input" },
			context: { systemPrompt: "", messages: [], tools: [] },
		});
		expect(blocked).toMatchObject({ block: true, terminate: true, stopTurn: true, blockedBy: "task_stop_pending" });
		expect(blocked?.reason).not.toContain("secret tool input");
	});

	it("records a task-stop tool block when no tool_call handler exists", async () => {
		let executions = 0;
		const tool: AgentTool = {
			name: "never",
			label: "Never",
			description: "Must not run",
			parameters: Type.Object({}),
			execute: async () => {
				executions++;
				return { content: [{ type: "text", text: "ran" }], details: {} };
			},
		};
		const harness = await makeHarness({
			tools: [tool],
			extensionFactories: [
				(pi) => {
					pi.on("message_start", (event, ctx) => {
						if (event.message.role === "assistant") ctx.stopTask("repeated_tool_calls");
					});
				},
			],
		});
		harness.setResponses([fauxAssistantMessage([fauxToolCall("never", {})], { stopReason: "toolUse" })]);

		await harness.session.prompt("start");

		expect(executions).toBe(0);
		expect(harness.session.extensionRunner.hasHandlers("tool_call")).toBe(false);
		expect(harness.eventsOfType("tool_execution_end").at(-1)).toMatchObject({
			toolName: "never",
			executed: false,
			result: { content: [{ type: "text", text: expect.stringContaining("Task is stopped") }] },
		});
	});

	it("overrides an incomplete-turn failure with guard_stop at post-run", async () => {
		const harness = await makeHarness({
			extensionFactories: [
				(pi) => {
					pi.on("message_start", (event, ctx) => {
						if (event.message.role === "assistant") ctx.stopTask("repeated_reasoning_no_progress");
					});
				},
			],
		});
		harness.setResponses([fauxAssistantMessage("", { stopReason: "length" })]);

		await harness.session.prompt("start");

		expect(harness.faux.state.callCount).toBe(1);
		expect(harness.eventsOfType("agent_settled").at(-1)?.failure).toMatchObject({
			kind: "guard_stop",
			reason: "repeated_reasoning_no_progress",
		});
		const internals = harness.session as unknown as SessionInternals;
		internals._runFailure = { kind: "incomplete_turn", reason: "no_visible_output", message: "stale" };
		expect(await internals._handlePostAgentRun()).toBe("stop");
		expect(internals._runFailure).toMatchObject({ kind: "guard_stop", reason: "repeated_reasoning_no_progress" });
	});

	it("does not let an admitted user prompt resume a stop raised during preparation", async () => {
		const harness = await makeHarness({
			extensionFactories: [
				(pi) => {
					pi.on("before_agent_start", (_event, ctx) => ctx.stopTask("single_turn_loop"));
				},
			],
		});
		harness.setResponses([fauxAssistantMessage("not reached")]);

		await harness.session.prompt("start");

		expect(harness.faux.state.callCount).toBe(0);
		expect(harness.session.isTaskStopped()).toBe(true);
		expect(harness.eventsOfType("agent_settled").at(-1)?.failure).toMatchObject({
			kind: "guard_stop",
			reason: "single_turn_loop",
		});
	});

	it("does not admit request compaction after stop", async () => {
		const harness = await makeHarness();
		harness.session.stopTask("single_turn_loop");
		const internals = harness.session as unknown as {
			_compactForRequest(context: unknown): Promise<unknown>;
			_runAutoCompaction(reason: "overflow" | "threshold", willRetry: boolean): Promise<boolean>;
		};
		const context = { systemPrompt: "", messages: [], tools: [] };
		expect(await internals._compactForRequest(context)).toBe(context);
		expect(await internals._runAutoCompaction("threshold", false)).toBe(false);
		expect(harness.faux.state.callCount).toBe(0);
	});

	it("lets a real queued user message resume a stopped task", async () => {
		let releaseTool: (() => void) | undefined;
		const toolRelease = new Promise<void>((resolve) => {
			releaseTool = resolve;
		});
		let toolStarted = false;
		const wait: AgentTool = {
			name: "wait",
			label: "Wait",
			description: "Wait for release",
			parameters: Type.Object({}),
			execute: async () => {
				toolStarted = true;
				await toolRelease;
				return { content: [{ type: "text", text: "released" }], details: {} };
			},
		};
		const harness = await makeHarness({ tools: [wait] });
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("wait", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("resumed answer"),
		]);
		const prompt = harness.session.prompt("start");
		while (!toolStarted) await new Promise((resolve) => setTimeout(resolve, 0));

		await harness.session.steer("real user continuation");
		harness.session.stopTask("single_turn_loop");
		releaseTool?.();
		await prompt;

		expect(harness.session.isTaskStopped()).toBe(false);
		expect(getUserTexts(harness)).toEqual(["start", "real user continuation"]);
		expect(getAssistantTexts(harness)).toContain("resumed answer");
		expect(taskStopEntries(harness, "step-task-resume")).toHaveLength(1);
	});
});
