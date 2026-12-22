import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentToolResult } from "@step-harness/agent-core";
import { afterAll, expect, test } from "vitest";
import { createEventBus } from "../src/core/event-bus.ts";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "../src/core/extensions/types.ts";
import {
	createStepSubagentExtension,
	type StepSubagentDetails,
	type StepSubagentRunInput,
	type StepSubagentRunResult,
} from "../src/features/step-subagent.ts";
import { SUBAGENT_TASK_STOPPED_MESSAGE } from "../src/features/subagent/execute.ts";
import { SUBAGENT_LANE_CONTROL_CHANNEL } from "../src/features/subagent/lane-events.ts";

interface SentMessage {
	customType: string;
	content: string;
	details?: { event?: string; status?: string };
	triggerTurn?: boolean;
}

const outputRoot = mkdtempSync(join(tmpdir(), "subagent-task-stop-"));
afterAll(async () => {
	await rm(outputRoot, { recursive: true, force: true });
});

function result(stopReason: "stop" | "aborted"): StepSubagentRunResult {
	return {
		messages: [],
		stderr: "",
		exitCode: stopReason === "stop" ? 0 : 1,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 1 },
		stopReason,
		...(stopReason === "aborted" ? { errorMessage: "Subagent was aborted" } : {}),
	};
}

/** Each task runs until its own signal aborts or the test finishes it by task text. */
function controllableRunner() {
	const started = new Map<string, StepSubagentRunInput>();
	const finishers = new Map<string, () => void>();
	const aborted: string[] = [];
	const runner = (input: StepSubagentRunInput): Promise<StepSubagentRunResult> =>
		new Promise((resolve) => {
			started.set(input.task, input);
			finishers.set(input.task, () => resolve(result("stop")));
			input.signal?.addEventListener(
				"abort",
				() => {
					aborted.push(input.task);
					resolve(result("aborted"));
				},
				{ once: true },
			);
		});
	return { runner, started, aborted, finish: (task: string) => finishers.get(task)?.() };
}

function setup(runner: (input: StepSubagentRunInput) => Promise<StepSubagentRunResult>) {
	const tools = new Map<string, ToolDefinition>();
	const sent: SentMessage[] = [];
	const events = createEventBus();
	const api = {
		events,
		registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
		registerCommand: () => {},
		registerMessageRenderer: () => {},
		registerFlag: () => {},
		registerShortcut: () => {},
		on: () => {},
		getActiveTools: () => [],
		setActiveTools: () => {},
		getFlag: () => false,
		appendEntry: () => {},
		sendMessage: (message: SentMessage, options?: { triggerTurn?: boolean }) => {
			sent.push({ ...message, triggerTurn: options?.triggerTurn });
		},
		sendUserMessage: () => {},
	} as unknown as ExtensionAPI;
	createStepSubagentExtension({ agentDir: "/tmp/step-agent-test", runner })(api);
	const ctx = {
		mode: "rpc",
		hasUI: false,
		cwd: "/workspace",
		model: undefined,
		thinkingLevel: "high",
		isIdle: () => true,
		isProjectTrusted: () => true,
		ui: { confirm: async () => true, setWidget: () => {}, notify: () => {} },
		sessionManager: { getEntries: () => [], getSessionId: () => "parent", getSessionDir: () => outputRoot },
	} as unknown as ExtensionContext;
	const call = (params: Record<string, unknown>) =>
		tools.get("subagent")!.execute("call", params as never, undefined, undefined, ctx) as Promise<
			AgentToolResult<StepSubagentDetails>
		>;
	/** Emit a lane/task control event and return its synchronous answer. */
	const stop = (target: { sessionId: string } | { laneId: string }): boolean | undefined => {
		let answer: boolean | undefined;
		events.emit(SUBAGENT_LANE_CONTROL_CHANNEL, {
			action: "stop",
			...target,
			onResult: (stopped: boolean) => {
				answer = stopped;
			},
		});
		return answer;
	};
	return { sent, call, stop };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
	const start = Date.now();
	while (!predicate()) {
		if (Date.now() - start > timeoutMs) throw new Error("Timed out waiting for condition");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

const parallel = { tasks: ["a", "b", "c"].map((task) => ({ agent: "general", task })) };

test("stopping one foreground task leaves its parallel siblings running", async () => {
	const run = controllableRunner();
	const { call, stop } = setup(run.runner);
	const pending = call(parallel);
	await waitFor(() => run.started.size === 3);

	expect(stop({ sessionId: run.started.get("b")!.sessionId! })).toBe(true);
	await waitFor(() => run.aborted.length === 1);
	expect(run.aborted).toEqual(["b"]);
	// A second stop of the same task finds nothing running.
	expect(stop({ sessionId: run.started.get("b")!.sessionId! })).toBe(false);

	run.finish("a");
	run.finish("c");
	const done = await pending;
	const statuses = done.details?.results.map((record) => record.status);
	expect(statuses).toEqual(["completed", "aborted", "completed"]);
	expect(done.details?.results[1].errorMessage).toBe(SUBAGENT_TASK_STOPPED_MESSAGE);
	const text = done.content[0]?.type === "text" ? done.content[0].text : "";
	expect(text).toContain("Parallel: 2/3 succeeded");
	expect(text).toContain(SUBAGENT_TASK_STOPPED_MESSAGE);
});

test("stopping one task of a background parallel lane does not stop the lane", async () => {
	const run = controllableRunner();
	const { sent, call, stop } = setup(run.runner);
	await call({ ...parallel, run_in_background: true });
	await waitFor(() => run.started.size === 3);

	expect(stop({ sessionId: run.started.get("a")!.sessionId! })).toBe(true);
	await waitFor(() => run.aborted.length === 1);
	await new Promise((resolve) => setTimeout(resolve, 30));
	expect(run.aborted).toEqual(["a"]);
	expect(sent).toHaveLength(0);

	run.finish("b");
	run.finish("c");
	await waitFor(() => sent.length === 1);
	// The lane itself was not stopped: it finished, and its counts name the stopped task.
	expect(sent[0]).toMatchObject({ details: { event: "background_done", status: "completed" }, triggerTurn: true });
	expect(sent[0].content).toContain("finished");
	expect(sent[0].content).toContain("2 completed");
	expect(sent[0].content).toContain(SUBAGENT_TASK_STOPPED_MESSAGE);
});

test("stopping the only task of a single lane reads as a stopped lane", async () => {
	const run = controllableRunner();
	const { sent, call, stop } = setup(run.runner);
	await call({ agent: "general", task: "solo", run_in_background: true });
	await waitFor(() => run.started.size === 1);
	expect(stop({ sessionId: run.started.get("solo")!.sessionId! })).toBe(true);
	await waitFor(() => sent.length === 1);
	expect(sent[0]).toMatchObject({
		details: { event: "background_interrupted", status: "aborted" },
		triggerTurn: true,
	});
});

test("unknown ids are refused and a lane id still stops the whole lane", async () => {
	const run = controllableRunner();
	const { sent, call, stop } = setup(run.runner);
	expect(stop({ sessionId: "subagent-missing" })).toBe(false);
	const started = await call({ ...parallel, run_in_background: true });
	const text = started.content[0]?.type === "text" ? started.content[0].text : "";
	const laneId = text.match(/lane_[0-9a-f]{8}/u)?.[0];
	await waitFor(() => run.started.size === 3);
	expect(stop({ laneId: laneId! })).toBe(true);
	await waitFor(() => sent.length === 1);
	expect(run.aborted.sort()).toEqual(["a", "b", "c"]);
	// A user's lane stop still wakes the parent; only a goal's stop is quiet.
	expect(sent[0]).toMatchObject({ details: { event: "background_interrupted" }, triggerTurn: true });
	expect(stop({ laneId: laneId! })).toBe(false);
});
