import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Context, fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from "@step-harness/providers";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionBindings } from "../../src/core/agent-session.ts";
import type { ExtensionAPI, ExtensionUIContext } from "../../src/core/extensions/types.ts";
import { RepeatGuardCoordinator } from "../../src/features/repeat-guard.ts";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

const all: Harness[] = [];
afterEach(() => {
	for (const h of all.splice(0)) h.cleanup();
});

const thinking = "same reasoning ".repeat(32);
const loopText = Array.from({ length: 600 }, () => "same line").join("\n");

function coordinator(options?: { tool?: boolean; reasoning?: boolean; singleTurn?: boolean }): {
	name: string;
	factory: (pi: ExtensionAPI) => void;
} {
	return {
		name: "repeat-guard-v2",
		factory: (pi) =>
			new RepeatGuardCoordinator(pi, {
				toolEnabled: () => options?.tool ?? true,
				reasoningEnabled: () => options?.reasoning ?? true,
				singleTurnEnabled: () => options?.singleTurn ?? true,
			}),
	};
}

async function harness(bindings?: ExtensionBindings, persist = false): Promise<Harness> {
	const h = await createHarness({
		sessionPersistence: persist,
		extensionFactories: [coordinator()],
		bindings,
	});
	all.push(h);
	return h;
}

function clarification(value: "continue" | "stop"): ExtensionUIContext {
	return {
		clarify: vi.fn(async (questions) => ({
			answers: [
				{
					id: questions[0]!.id,
					value,
					label: value,
					wasCustom: false,
					index: value === "continue" ? 1 : 0,
				},
			],
			cancelled: false,
		})),
	} as unknown as ExtensionUIContext;
}

describe("Repeat Guard v2 in a real session", () => {
	it("hard-stops a single-turn loop before any tool executes without UI", async () => {
		const h = await harness();
		writeFileSync(join(h.tempDir, "a.md"), "alpha");
		h.setResponses([
			fauxAssistantMessage([fauxText(loopText), fauxToolCall("read", { path: "a.md" })], {
				stopReason: "toolUse",
			}),
			() => fauxAssistantMessage("not reached"),
		]);

		await h.session.prompt("Keep going.");

		expect(h.faux.state.callCount).toBe(1);
		const toolEnds = h.eventsOfType("tool_execution_end");
		expect(toolEnds).toHaveLength(1);
		expect(toolEnds.every((event) => event.executed === false)).toBe(true);
		expect(h.session.pendingMessageCount).toBe(0);
		expect(h.session.agent.hasQueuedMessages()).toBe(false);
		expect(h.eventsOfType("agent_settled").at(-1)?.failure).toEqual({
			kind: "guard_stop",
			reason: "single_turn_loop",
			message: expect.any(String),
		});
		expect(h.session.messages.some((message) => getMessageText(message).includes("not reached"))).toBe(false);
	});

	it("hard-stops five identical tool calls inside one assistant reply", async () => {
		const h = await harness();
		writeFileSync(join(h.tempDir, "a.md"), "alpha");
		h.setResponses([
			fauxAssistantMessage(
				Array.from({ length: 5 }, () => fauxToolCall("read", { path: "a.md" })),
				{ stopReason: "toolUse" },
			),
			() => fauxAssistantMessage("not reached"),
		]);

		await h.session.prompt("Keep going.");

		expect(h.faux.state.callCount).toBe(1);
		const toolEnds = h.eventsOfType("tool_execution_end");
		expect(toolEnds).toHaveLength(5);
		expect(toolEnds.every((event) => event.executed === false)).toBe(true);
		expect(h.session.pendingMessageCount).toBe(0);
		expect(h.session.agent.hasQueuedMessages()).toBe(false);
		expect(h.eventsOfType("agent_settled").at(-1)?.failure).toMatchObject({
			kind: "guard_stop",
			reason: "single_turn_loop",
		});
	});

	it("does not turn an aborted repeated stream into a persistent task stop", async () => {
		const ui = clarification("stop");
		const h = await harness({ mode: "rpc", uiContext: ui });
		h.setResponses([fauxAssistantMessage(fauxText(loopText), { stopReason: "aborted" })]);

		await h.session.prompt("Keep going.");

		expect(ui.clarify).not.toHaveBeenCalled();
		expect(h.eventsOfType("task_stop")).toHaveLength(0);
		expect(h.session.isTaskStopped()).toBe(false);
	});

	it("asks before a single-turn loop and executes the batch after Continue", async () => {
		const ui = clarification("continue");
		const h = await harness({ mode: "rpc", uiContext: ui });
		writeFileSync(join(h.tempDir, "a.md"), "alpha");
		h.setResponses([
			fauxAssistantMessage([fauxText(loopText), fauxToolCall("read", { path: "a.md" })], {
				stopReason: "toolUse",
			}),
			() => fauxAssistantMessage("done"),
		]);

		await h.session.prompt("Keep going.");

		expect(ui.clarify).toHaveBeenCalledTimes(1);
		expect(h.faux.state.callCount).toBe(2);
		expect(h.eventsOfType("tool_execution_end").filter((event) => event.executed === true)).toHaveLength(1);
		expect(h.eventsOfType("agent_settled").at(-1)?.failure).toBeUndefined();
	});

	it("keeps single-turn Continue authoritative when Step re-decides the tool batch", async () => {
		const ui = clarification("continue");
		let guard: RepeatGuardCoordinator | undefined;
		const h = await createHarness({
			bindings: { mode: "rpc", uiContext: ui },
			extensionFactories: [
				{
					name: "repeat-guard-v2",
					factory: (pi) => {
						guard = new RepeatGuardCoordinator(pi, {
							toolEnabled: () => true,
							reasoningEnabled: () => false,
							singleTurnEnabled: () => true,
						});
						pi.on("tool_call", (event, ctx) => guard!.decide(event.toolCallId, ctx));
					},
				},
			],
		});
		all.push(h);
		writeFileSync(join(h.tempDir, "a.md"), "alpha");
		const sameTool = () => fauxAssistantMessage([fauxToolCall("read", { path: "a.md" })], { stopReason: "toolUse" });
		h.setResponses([
			sameTool,
			sameTool,
			sameTool,
			fauxAssistantMessage([fauxText(loopText), fauxToolCall("read", { path: "a.md" })], {
				stopReason: "toolUse",
			}),
			() => fauxAssistantMessage("done"),
		]);

		await h.session.prompt("Inspect the file.");

		expect(ui.clarify).toHaveBeenCalledTimes(1);
		expect(h.faux.state.callCount).toBe(5);
		expect(h.eventsOfType("tool_execution_end").filter((event) => event.executed === true)).toHaveLength(4);
		expect(h.eventsOfType("agent_settled").at(-1)?.failure).toBeUndefined();
	});

	it("asks before a single-turn loop and stops before tools after Stop", async () => {
		const ui = clarification("stop");
		const h = await harness({ mode: "rpc", uiContext: ui });
		writeFileSync(join(h.tempDir, "a.md"), "alpha");
		h.setResponses([
			fauxAssistantMessage([fauxText(loopText), fauxToolCall("read", { path: "a.md" })], {
				stopReason: "toolUse",
			}),
			() => fauxAssistantMessage("not reached"),
		]);

		await h.session.prompt("Keep going.");

		expect(ui.clarify).toHaveBeenCalledTimes(1);
		expect(h.faux.state.callCount).toBe(1);
		const toolEnds = h.eventsOfType("tool_execution_end");
		expect(toolEnds).toHaveLength(1);
		expect(toolEnds.every((event) => event.executed === false)).toBe(true);
		expect(h.session.pendingMessageCount).toBe(0);
		expect(h.session.agent.hasQueuedMessages()).toBe(false);
		expect(h.eventsOfType("agent_settled").at(-1)?.failure?.kind).toBe("guard_stop");
	});

	it("stops repeated reasoning only after the previous turn made no progress", async () => {
		const h = await harness();
		writeFileSync(join(h.tempDir, "a.md"), "alpha");
		const requests: Context[] = [];
		const repeated = (context: Context) => {
			requests.push({ systemPrompt: context.systemPrompt, messages: structuredClone(context.messages) });
			return fauxAssistantMessage([fauxThinking(thinking), fauxToolCall("read", { path: "a.md" })], {
				stopReason: "toolUse",
			});
		};
		h.setResponses([repeated, repeated, repeated, repeated, () => fauxAssistantMessage("not reached")]);

		await h.session.prompt("Inspect the file.");

		expect(h.faux.state.callCount).toBe(4);
		expect(h.eventsOfType("tool_execution_end").filter((event) => event.executed === true)).toHaveLength(3);
		expect(h.eventsOfType("agent_settled").at(-1)?.failure).toMatchObject({
			kind: "guard_stop",
			reason: "repeated_reasoning_no_progress",
		});
		expect(requests[3]!.messages.map(getMessageText).join("\n")).toContain("repeated the same exposed reasoning");
	});

	it("does not stop repeated reasoning while each turn receives new output", async () => {
		const h = await harness();
		for (const name of ["a.md", "b.md", "c.md", "d.md"]) writeFileSync(join(h.tempDir, name), name);
		let index = 0;
		h.setResponses([
			...Array.from({ length: 4 }, () => () => {
				const path = ["a.md", "b.md", "c.md", "d.md"][index++]!;
				return fauxAssistantMessage([fauxThinking(thinking), fauxToolCall("read", { path })], {
					stopReason: "toolUse",
				});
			}),
			() => fauxAssistantMessage("done"),
		]);

		await h.session.prompt("Inspect each file.");

		expect(h.faux.state.callCount).toBe(5);
		expect(h.eventsOfType("tool_execution_end").filter((event) => event.executed === true)).toHaveLength(4);
		expect(h.eventsOfType("agent_settled").at(-1)?.failure).toBeUndefined();
	});

	it("blocks length recovery after a single-turn loop", async () => {
		const h = await harness();
		const lengthLoop = fauxAssistantMessage(fauxText(loopText), { stopReason: "length" });
		h.setResponses([lengthLoop, () => fauxAssistantMessage("not reached")]);

		await h.session.prompt("Keep going.");

		expect(h.faux.state.callCount).toBe(1);
		expect(h.eventsOfType("agent_settled").at(-1)?.failure).toMatchObject({
			kind: "guard_stop",
			reason: "single_turn_loop",
		});
	});

	it("latches a terminating repeated batch that only reaches turn_end", async () => {
		const h = await createHarness({
			extensionFactories: [coordinator({ tool: true, reasoning: false, singleTurn: false })],
		});
		all.push(h);
		writeFileSync(join(h.tempDir, "a.md"), "alpha");
		const sameTool = () => fauxAssistantMessage([fauxToolCall("read", { path: "a.md" })], { stopReason: "toolUse" });
		const sameLength = () => fauxAssistantMessage([fauxToolCall("read", { path: "a.md" })], { stopReason: "length" });
		h.setResponses([sameTool, sameTool, sameTool, sameLength, sameLength, () => fauxAssistantMessage("not reached")]);

		await h.session.prompt("Inspect the file.");

		expect(h.faux.state.callCount).toBe(4);
		expect(h.eventsOfType("tool_execution_end").filter((event) => event.executed === true)).toHaveLength(3);
		expect(h.session.pendingMessageCount).toBe(0);
		expect(h.session.agent.hasQueuedMessages()).toBe(false);
		expect(h.session.isTaskStopped()).toBe(true);
		expect(h.eventsOfType("agent_settled").at(-1)?.failure).toMatchObject({
			kind: "guard_stop",
			reason: "repeated_tool_calls",
		});
	});

	it("persists Stop across reopen and clears it on the next real user message", async () => {
		const first = await harness(undefined, true);
		first.setResponses([fauxAssistantMessage(fauxText(loopText), { stopReason: "stop" })]);
		await first.session.prompt("Keep going.");
		expect(first.session.isTaskStopped()).toBe(true);
		const file = first.sessionManager.getSessionFile();
		if (!file) throw new Error("expected a persisted session file");

		const second = await createHarness({
			reopen: { workspace: first.tempDir, sessionFile: file },
			extensionFactories: [coordinator()],
		});
		all.push(second);
		expect(second.session.isTaskStopped()).toBe(true);
		second.setResponses([() => fauxAssistantMessage("done")]);
		await second.session.prompt("Continue now.");
		expect(second.session.isTaskStopped()).toBe(false);
		expect(second.faux.state.callCount).toBe(1);
		const customTypes = second.sessionManager
			.getBranch()
			.filter((entry) => entry.type === "custom")
			.map((entry) => entry.customType);
		expect(customTypes).toContain("step-task-stop");
		expect(customTypes).toContain("step-task-resume");
	});
});
