import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentToolResult } from "@step-harness/agent-core";
import { afterAll, expect, test } from "vitest";
import { createEventBus } from "../src/core/event-bus.ts";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "../src/core/extensions/types.ts";
import {
	createStepGoalExtension,
	STEP_GOAL_LIFECYCLE_CHANNEL,
	type StepGoalStatus,
} from "../src/features/step-schedule.ts";
import {
	createStepSubagentExtension,
	goalLaneStopReason,
	type StepSubagentRunInput,
	type StepSubagentRunResult,
} from "../src/features/step-subagent.ts";

interface SentMessage {
	customType: string;
	content: string;
	details?: { event?: string; status?: string };
	deliverAs?: string;
	triggerTurn?: boolean;
}

const SESSION_ID = "session-goal-lanes";
const outputRoot = mkdtempSync(join(tmpdir(), "subagent-goal-lanes-"));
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

/** A runner whose turn runs until it is aborted or `finish` is called. */
function blockingRunner(): {
	runner: (input: StepSubagentRunInput) => Promise<StepSubagentRunResult>;
	finish: () => void;
	aborted: () => number;
} {
	let abortedCount = 0;
	const finishers: Array<() => void> = [];
	return {
		runner: (input) =>
			new Promise((resolve) => {
				finishers.push(() => resolve(result("stop")));
				input.signal?.addEventListener(
					"abort",
					() => {
						abortedCount += 1;
						resolve(result("aborted"));
					},
					{ once: true },
				);
			}),
		finish: () => {
			for (const finish of finishers.splice(0)) finish();
		},
		aborted: () => abortedCount,
	};
}

function goalEntry(status: StepGoalStatus | "cleared", id = "g1"): { type: string; customType: string; data: unknown } {
	const at = "2026-11-29T00:00:00.000Z";
	return {
		type: "custom",
		customType: "step-goal",
		data:
			status === "cleared"
				? { cleared: true, sessionId: SESSION_ID, updatedAt: at }
				: {
						id,
						sessionId: SESSION_ID,
						objective: "ship it",
						status,
						tokensUsed: 0,
						timeUsedSeconds: 0,
						createdAt: at,
						updatedAt: at,
						iteration: 0,
					},
	};
}

function setup(runner: (input: StepSubagentRunInput) => Promise<StepSubagentRunResult>, withGoal = false) {
	const tools = new Map<string, ToolDefinition>();
	const commands = new Map<string, (args: string, ctx: ExtensionContext) => Promise<void>>();
	const sent: SentMessage[] = [];
	const branch: Array<{ type: string; customType: string; data: unknown }> = [];
	const api = {
		events: createEventBus(),
		registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
		registerCommand: (name: string, command: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) =>
			commands.set(name, command.handler),
		registerMessageRenderer: () => {},
		registerFlag: () => {},
		registerShortcut: () => {},
		on: () => {},
		getActiveTools: () => [],
		setActiveTools: () => {},
		getFlag: () => false,
		appendEntry: (customType: string, data: unknown) => {
			branch.push({ type: "custom", customType, data });
		},
		sendMessage: (message: SentMessage, options?: { deliverAs?: string; triggerTurn?: boolean }) => {
			sent.push({ ...message, deliverAs: options?.deliverAs, triggerTurn: options?.triggerTurn });
		},
		sendUserMessage: () => {},
	} as unknown as ExtensionAPI;
	createStepSubagentExtension({ agentDir: "/tmp/step-agent-test", runner })(api);
	if (withGoal) createStepGoalExtension({ enabled: true })(api);
	const ctx = {
		mode: "rpc",
		hasUI: false,
		cwd: "/workspace",
		model: undefined,
		thinkingLevel: "high",
		isIdle: () => true,
		hasPendingMessages: () => false,
		abort: () => {},
		isProjectTrusted: () => true,
		ui: { confirm: async () => true, setWidget: () => {}, setStatus: () => {}, notify: () => {} },
		sessionManager: {
			getEntries: () => branch,
			getBranch: () => branch,
			getSessionId: () => SESSION_ID,
			getSessionDir: () => outputRoot,
		},
	} as unknown as ExtensionContext;
	const startLane = async (): Promise<string> => {
		const started = (await tools
			.get("subagent")!
			.execute(
				"call",
				{ agent: "general", task: "work", run_in_background: true } as never,
				undefined,
				undefined,
				ctx,
			)) as AgentToolResult<unknown>;
		const text = started.content[0]?.type === "text" ? started.content[0].text : "";
		const id = text.match(/lane_[0-9a-f]{8}/u)?.[0];
		if (!id) throw new Error(`no lane id in: ${text}`);
		return id;
	};
	const emitGoalChange = (stateAfter: StepGoalStatus | null, changeKind = "status_changed", goalId = "g1"): void => {
		api.events.emit(STEP_GOAL_LIFECYCLE_CHANNEL, {
			changeKind,
			goal: { id: goalId, sessionId: SESSION_ID },
			revision: 2,
			stateBefore: "active",
			stateAfter,
			source: "user",
		});
	};
	const reply = (laneId: string, prompt: string) =>
		tools
			.get("agent_send")!
			.execute("reply", { lane_id: laneId, action: "reply", prompt } as never, undefined, undefined, ctx);
	return { sent, branch, startLane, emitGoalChange, tools, commands, ctx, reply };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
	const start = Date.now();
	while (!predicate()) {
		if (Date.now() - start > timeoutMs) throw new Error("Timed out waiting for condition");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

test.each([
	["paused", "the goal was paused"],
	["budget_limited", "the goal's token budget ran out"],
	["usage_limited", "the goal stopped on a usage limit"],
	["blocked", "the goal was marked blocked"],
] as const)("a goal that becomes %s stops its background lanes without waking the parent", async (status, reason) => {
	const run = blockingRunner();
	const { sent, branch, startLane, emitGoalChange } = setup(run.runner);
	branch.push(goalEntry("active"));
	const lane = await startLane();

	branch.push(goalEntry(status));
	emitGoalChange(status);

	await waitFor(() => sent.length === 1);
	expect(run.aborted()).toBe(1);
	expect(sent[0]).toMatchObject({
		customType: "agent-notification",
		details: { event: "background_interrupted", status: "aborted" },
		triggerTurn: false,
	});
	expect(sent[0].deliverAs).toBeUndefined();
	expect(sent[0].content).toContain(`Lane ${lane} was stopped because ${reason}`);
});

test("clearing the goal stops its lanes quietly", async () => {
	const run = blockingRunner();
	const { sent, branch, startLane, emitGoalChange } = setup(run.runner);
	branch.push(goalEntry("active"));
	await startLane();
	branch.push(goalEntry("cleared"));
	emitGoalChange(null, "cleared");
	await waitFor(() => sent.length === 1);
	expect(sent[0]).toMatchObject({ details: { event: "background_interrupted" }, triggerTurn: false });
	expect(sent[0].content).toContain("because the goal was cleared");
});

test("lanes outside the goal, and a completed goal's lanes, keep running and wake the parent", async () => {
	const run = blockingRunner();
	const { sent, branch, startLane, emitGoalChange } = setup(run.runner);
	// Started with no goal: a later goal pause is not its concern.
	await startLane();
	branch.push(goalEntry("active"));
	const goalLane = await startLane();
	// Completion is the agent's own decision; its remaining lanes report normally.
	branch.push(goalEntry("complete"));
	emitGoalChange("complete");
	await new Promise((resolve) => setTimeout(resolve, 30));
	expect(run.aborted()).toBe(0);
	expect(sent).toHaveLength(0);

	run.finish();
	await waitFor(() => sent.length === 2);
	expect(sent.every((message) => message.details?.event === "background_done")).toBe(true);
	expect(sent.every((message) => message.triggerTurn === true && message.deliverAs === "steer")).toBe(true);
	expect(sent.some((message) => message.content.includes(goalLane))).toBe(true);
});

test("a lane started while the goal is not active does not belong to it", async () => {
	const run = blockingRunner();
	const { sent, branch, startLane, emitGoalChange } = setup(run.runner);
	branch.push(goalEntry("paused"));
	await startLane();
	emitGoalChange("paused");
	await new Promise((resolve) => setTimeout(resolve, 30));
	expect(run.aborted()).toBe(0);
	run.finish();
	await waitFor(() => sent.length === 1);
	expect(sent[0]).toMatchObject({ details: { event: "background_done" }, triggerTurn: true });
});

test("/goal pause through the goal extension stops the lane the goal started", async () => {
	const run = blockingRunner();
	const { sent, startLane, tools, commands, ctx } = setup(run.runner, true);
	await tools.get("create_goal")!.execute("goal", { objective: "ship it" } as never, undefined, undefined, ctx);
	const lane = await startLane();
	await commands.get("goal")!("pause", ctx);
	await waitFor(() => sent.length === 1);
	expect(run.aborted()).toBe(1);
	expect(sent[0]).toMatchObject({ details: { event: "background_interrupted" }, triggerTurn: false });
	expect(sent[0].content).toContain(`Lane ${lane} was stopped because the goal was paused`);
});

test("a goal replaced by a new objective still stops the lanes the old one started", async () => {
	const run = blockingRunner();
	const { sent, branch, startLane, emitGoalChange } = setup(run.runner);
	branch.push(goalEntry("active", "g1"));
	await startLane();
	// `/goal <objective>` replaces the unfinished goal with a new id; its lanes keep the old tag.
	branch.push(goalEntry("active", "g2"));
	emitGoalChange("active", "created", "g2");
	await new Promise((resolve) => setTimeout(resolve, 30));
	expect(run.aborted()).toBe(0);
	branch.push(goalEntry("paused", "g2"));
	emitGoalChange("paused", "status_changed", "g2");
	await waitFor(() => sent.length === 1);
	expect(run.aborted()).toBe(1);
	expect(sent[0]).toMatchObject({ details: { event: "background_interrupted" }, triggerTurn: false });
});

test("a reply re-reads the goal, so a lane continued while the goal is paused is not the goal's", async () => {
	const run = blockingRunner();
	const { sent, branch, startLane, emitGoalChange, reply } = setup(run.runner);
	branch.push(goalEntry("active"));
	const lane = await startLane();
	run.finish();
	await waitFor(() => sent.length === 1);
	branch.push(goalEntry("paused"));
	await reply(lane, "continue on your own");
	// Resume and pause again: the reply turn started under a paused goal and is left alone.
	branch.push(goalEntry("active"));
	emitGoalChange("paused");
	await new Promise((resolve) => setTimeout(resolve, 30));
	expect(run.aborted()).toBe(0);
	run.finish();
	await waitFor(() => sent.length === 2);
	expect(sent[1]).toMatchObject({ details: { event: "background_done" }, triggerTurn: true });
});

test("goalLaneStopReason accepts only a goal leaving active, or a clear", () => {
	const change = (stateBefore: string | null, stateAfter: string | null, changeKind = "status_changed") => ({
		changeKind,
		goal: { id: "g1" },
		stateBefore,
		stateAfter,
	});
	expect(goalLaneStopReason(change("active", "paused"))).toEqual({ goalId: "g1", reason: "the goal was paused" });
	expect(goalLaneStopReason(change("paused", null, "cleared"))?.reason).toBe("the goal was cleared");
	expect(goalLaneStopReason(change("active", "complete"))).toBeUndefined();
	expect(goalLaneStopReason(change("paused", "active"))).toBeUndefined();
	expect(goalLaneStopReason(change("active", "active", "objective_changed"))).toBeUndefined();
	expect(goalLaneStopReason({ changeKind: "cleared" })).toBeUndefined();
	expect(goalLaneStopReason(null)).toBeUndefined();
});
