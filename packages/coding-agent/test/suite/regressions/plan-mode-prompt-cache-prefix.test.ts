import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Message } from "@step-harness/providers";
import { fauxAssistantMessage, fauxToolCall } from "@step-harness/providers";
import { Type } from "typebox";
import { beforeAll, expect, it } from "vitest";
import { getPlanFilePath } from "../../../src/features/plan-mode-tools.ts";
import { createStepCapabilitiesExtension } from "../../../src/features/step-capabilities.ts";
import { createStepPlanExtension } from "../../../src/features/step-plan.ts";
import { initTheme } from "../../../src/theme/theme.ts";
import { createHarness, getMessageText } from "../harness.ts";
import { expectRequestContinues } from "../invariants.ts";

/**
 * Plan mode is a permission narrowing, not a capability change. The provider
 * serializes `tools` ahead of the system prompt and messages, so rewriting the
 * tool block invalidates the cached prefix for the entire conversation.
 *
 * A real Step profile already offers every plan tool; entering plan mode used to
 * reorder that same set and re-bill the whole prompt. Measured on a live session,
 * one entry at a ~230k-token prompt read back only 1.6k tokens.
 */

const PLAN_TOOLS = [
	"read_file",
	"find_files",
	"search_files",
	"list_directory",
	"run_command",
	"clarify_user",
	"write_file",
	"edit_file",
] as const;

function stepTool(name: string, execute?: (args: Record<string, unknown>) => void) {
	return {
		name,
		label: name,
		description: `${name} tool`,
		parameters: Type.Object({ path: Type.Optional(Type.String()), content: Type.Optional(Type.String()) }),
		execute: async (_toolCallId: string, params: unknown) => {
			execute?.((params ?? {}) as Record<string, unknown>);
			return { content: [{ type: "text" as const, text: name }], details: {} };
		},
	};
}

// The plan extension paints its status line through the active theme.
beforeAll(() => initTheme("dark"));

interface CapturedRequest {
	tools: string[];
	systemPrompt: string;
}

/** Request-scoped task metadata: it changes with the work, so it is not replayed. */
function withoutTaskState(messages: Message[]): Message[] {
	return messages.filter((message) => !getMessageText(message).startsWith("Current task state"));
}

/**
 * Snapshots the session rebuilds for every request — runtime context and task
 * state. They are projections, not history, so they are not part of the durable
 * prefix these regressions compare.
 */
function requestScoped(message: Message): boolean {
	const text = getMessageText(message);
	return text.startsWith("Current task state") || text.startsWith("<system-reminder>");
}

it("keeps the request tool block and system prompt byte-identical across a plan-mode cycle", async () => {
	// Filled in once the harness owns its workspace; the tool only runs later.
	let workspace = "";
	const harness = await createHarness({
		tools: [...PLAN_TOOLS, "find_tools"].map((name) =>
			stepTool(name, (args) => {
				if (name !== "write_file" || typeof args.path !== "string") return;
				const target = path.resolve(workspace, args.path);
				mkdirSync(path.dirname(target), { recursive: true });
				writeFileSync(target, typeof args.content === "string" ? args.content : "");
			}),
		),
		extensionFactories: [{ name: "step-plan", factory: createStepPlanExtension(), hidden: true }],
	});
	workspace = harness.tempDir;

	try {
		// The shape of an ordinary Step profile: every plan tool is already active,
		// so plan mode has nothing to add.
		harness.session.setActiveToolsByName([...PLAN_TOOLS, "find_tools", "exit_plan_mode"]);
		const planPath = getPlanFilePath(harness.sessionManager.getSessionId(), harness.tempDir);

		const captured: CapturedRequest[] = [];
		const capture = (context: {
			tools?: Array<{ name: string; description?: string; parameters?: unknown }>;
			systemPrompt?: string;
		}) => {
			captured.push({
				// Names, descriptions, and schemas: everything the provider serializes.
				tools: (context.tools ?? []).map((tool) =>
					JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters }),
				),
				systemPrompt: context.systemPrompt ?? "",
			});
		};
		harness.setResponses([
			(context) => {
				capture(context);
				return fauxAssistantMessage("default turn");
			},
			(context) => {
				capture(context);
				return fauxAssistantMessage(
					fauxToolCall("write_file", {
						path: path.relative(workspace, planPath),
						content: "# Plan\n\n1. Do it.\n",
					}),
					{ stopReason: "toolUse" },
				);
			},
			(context) => {
				capture(context);
				return fauxAssistantMessage(fauxToolCall("exit_plan_mode", {}), { stopReason: "toolUse" });
			},
			(context) => {
				capture(context);
				return fauxAssistantMessage("done");
			},
		]);

		// The user enters plan mode; the announcement rides in the messages, never
		// in the tool block or system prompt. Run a default-mode turn first so the
		// comparison spans default → plan → default.
		await harness.session.prompt("Hello.");
		await harness.session.prompt("/plan");
		await harness.session.prompt("Propose an approach.");
		await harness.session.prompt("Continue.");

		// The system prompt embeds the active tool snippets, so equal tools plus an
		// equal prompt is exactly the prefix the provider caches.
		expect(captured).toHaveLength(4);
		const announcements = harness.session.messages.filter(
			(message) => message.role === "custom" && message.customType === "step-plan-mode",
		);
		expect(announcements.map((message) => (message as { details?: { mode?: string } }).details?.mode)).toEqual([
			"plan",
			"default",
		]);
		expect(captured[0]?.tools.some((tool) => tool.includes('"name":"exit_plan_mode"'))).toBe(true);
		for (const request of captured.slice(1)) {
			expect(request.tools).toEqual(captured[0]?.tools);
			expect(request.systemPrompt).toBe(captured[0]?.systemPrompt);
		}
		expect(harness.getPendingResponseCount()).toBe(0);
	} finally {
		harness.cleanup();
	}
});

it("still blocks non-plan mutations after entering plan mode with tools intact", async () => {
	const harness = await createHarness({
		tools: [...PLAN_TOOLS, "find_tools"].map((name) => stepTool(name)),
		extensionFactories: [{ name: "step-plan", factory: createStepPlanExtension(), hidden: true }],
	});

	try {
		harness.session.setActiveToolsByName([...PLAN_TOOLS, "find_tools", "exit_plan_mode"]);
		const toolsBefore = harness.session.agent.state.tools.map((tool) => tool.name);

		await harness.session.prompt("/plan");
		harness.setResponses([
			// The editing tool is still visible; the policy must reject the target.
			() =>
				fauxAssistantMessage(fauxToolCall("write_file", { path: "src/app.ts", content: "x" }), {
					stopReason: "toolUse",
				}),
			() => fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("Propose an approach.");

		const results = harness.session.messages.filter((message) => message.role === "toolResult");
		const blocked = results.find((message) => message.toolName === "write_file");
		expect(blocked?.isError).toBe(true);
		expect(JSON.stringify(blocked?.content)).toContain("Plan mode is active");
		// Nothing was removed: the guard, not the tool list, enforces plan mode.
		expect(harness.session.agent.state.tools.map((tool) => tool.name)).toEqual(toolsBefore);
	} finally {
		harness.cleanup();
	}
});

it("replays a mid-run mode announcement at its recorded boundary after the session is reopened", async () => {
	const tools = PLAN_TOOLS.map((name) => stepTool(name));
	const extensions = [
		{
			name: "step-capabilities",
			factory: createStepCapabilitiesExtension({ workflow: { enabled: false } }),
			hidden: true,
		},
	];
	const first = await createHarness({ sessionPersistence: true, tools, extensionFactories: extensions });
	let second: Awaited<ReturnType<typeof createHarness>> | undefined;
	try {
		first.session.setActiveToolsByName([...PLAN_TOOLS, "exit_plan_mode", "task_create", "task_update", "task_list"]);
		const requests: Message[][] = [];
		first.setResponses([
			(context) => {
				requests.push(structuredClone(context.messages));
				return fauxAssistantMessage(
					fauxToolCall("task_create", { subject: "Inspect the parser", description: "Read its implementation" }),
					{ stopReason: "toolUse" },
				);
			},
			async (context) => {
				requests.push(structuredClone(context.messages));
				// The mode changes after this request was built, so the block is owed
				// to the rest of the run and to every later runtime.
				await first.session.prompt("/plan on");
				return fauxAssistantMessage(fauxToolCall("task_list", {}), { stopReason: "toolUse" });
			},
			(context) => {
				requests.push(structuredClone(context.messages));
				return fauxAssistantMessage(fauxToolCall("task_update", { taskId: "1", status: "completed" }), {
					stopReason: "toolUse",
				});
			},
			(context) => {
				requests.push(structuredClone(context.messages));
				return fauxAssistantMessage("Inspection complete; waiting for the user's plan decision.");
			},
		]);
		await first.session.prompt("Inspect the parser before changing it.");
		expect(requests).toHaveLength(4);
		for (let index = 1; index < requests.length; index++) {
			expectRequestContinues(requests[index - 1]!, requests[index]!, { ignore: requestScoped });
		}
		const sessionFile = first.sessionManager.getSessionFile();
		expect(sessionFile).toBeTruthy();

		// A second process reads the same transcript. It has never seen the live
		// mode, so the block can only come from the history it was shown at.
		second = await createHarness({
			reopen: { workspace: first.tempDir, sessionFile: sessionFile! },
			tools,
			extensionFactories: extensions,
		});
		second.session.setActiveToolsByName([...PLAN_TOOLS, "exit_plan_mode", "task_create", "task_update", "task_list"]);
		second.setResponses([
			(context) => {
				requests.push(structuredClone(context.messages));
				return fauxAssistantMessage("Still planning; no changes have been made.");
			},
		]);
		await second.session.prompt("Explain the parser's boundaries.");
		expect(requests).toHaveLength(5);
		// The task snapshot is request-scoped metadata the transcript never carries,
		// so it re-anchors once on resume; the mode block is the durable fact here.
		expectRequestContinues(requests[3]!, requests[4]!, { ignore: requestScoped });
		const modeBlock = (request: Message[]) => {
			const plain = withoutTaskState(request);
			return plain.findIndex((message) => getMessageText(message).startsWith("<collaboration_mode>"));
		};
		expect(modeBlock(requests[4]!)).toBeGreaterThan(1);
		expect(modeBlock(requests[4]!)).toBe(modeBlock(requests[3]!));
		expect(requests[4]!.filter((message) => getMessageText(message).startsWith("<collaboration_mode>"))).toHaveLength(
			1,
		);
		expect(second.getPendingResponseCount()).toBe(0);
	} finally {
		second?.cleanup();
		first.cleanup();
	}
});

it("repairs a transcript that lost the block without writing it back", async () => {
	const tools = PLAN_TOOLS.map((name) => stepTool(name));
	const extensions = [
		{
			name: "step-capabilities",
			factory: createStepCapabilitiesExtension({ workflow: { enabled: false } }),
			hidden: true,
		},
	];
	const first = await createHarness({ sessionPersistence: true, tools, extensionFactories: extensions });
	let second: Awaited<ReturnType<typeof createHarness>> | undefined;
	try {
		first.session.setActiveToolsByName([...PLAN_TOOLS, "exit_plan_mode"]);
		first.setResponses([fauxAssistantMessage("Planning."), fauxAssistantMessage("First answer.")]);
		await first.session.prompt("/plan on");
		await first.session.prompt("first task");
		const file = first.sessionManager.getSessionFile()!;
		// A transcript whose build kept the mode but never recorded the announcement.
		writeFileSync(file, readFileSync(file, "utf8").replaceAll('"step-plan-mode"', '"retired-plan-mode"'));

		second = await createHarness({
			reopen: { workspace: first.tempDir, sessionFile: file },
			tools,
			extensionFactories: extensions,
		});
		second.session.setActiveToolsByName([...PLAN_TOOLS, "exit_plan_mode"]);
		const requests: Message[][] = [];
		second.setResponses([
			(context) => {
				requests.push(structuredClone(context.messages));
				return fauxAssistantMessage("Second answer.");
			},
			(context) => {
				requests.push(structuredClone(context.messages));
				return fauxAssistantMessage("Third answer.");
			},
		]);
		const recordedBefore = second.sessionManager.getEntries().length;
		await second.session.prompt("second task");
		await second.session.prompt("third task");

		// The repair is placed by the request hook, so it sits at the mode's boundary
		// in both requests. Delivered as a turn's message instead, it would be recorded
		// after that turn's user message and the next request would carry it elsewhere.
		expectRequestContinues(requests[0]!, requests[1]!, { ignore: requestScoped });
		const modeBlock = (request: Message[]) =>
			withoutTaskState(request).findIndex((message) => getMessageText(message).startsWith("<collaboration_mode>"));
		expect(modeBlock(requests[0]!)).toBe(0);
		expect(modeBlock(requests[1]!)).toBe(0);
		expect(
			second.sessionManager
				.getEntries()
				.slice(recordedBefore)
				.filter((entry) => entry.type === "custom_message" && entry.customType === "step-plan-mode"),
		).toHaveLength(0);
	} finally {
		second?.cleanup();
		first.cleanup();
	}
});

it("records a mode change made during the final turn exactly once", async () => {
	const harness = await createHarness({
		tools: PLAN_TOOLS.map((name) => stepTool(name)),
		extensionFactories: [{ name: "step-plan", factory: createStepPlanExtension(), hidden: true }],
	});
	try {
		harness.session.setActiveToolsByName([...PLAN_TOOLS, "exit_plan_mode"]);
		const modeBlocks = () =>
			harness.session.messages.filter(
				(message) => message.role === "custom" && message.customType === "step-plan-mode",
			);
		const requests: Message[][] = [];
		harness.setResponses([() => fauxAssistantMessage("Planning.")]);
		await harness.session.prompt("/plan on");
		expect(modeBlocks()).toHaveLength(1);

		harness.setResponses([
			async (context) => {
				requests.push(structuredClone(context.messages));
				// The mode ends after this request was built, and nothing follows it
				// in this run to carry the block.
				await harness.session.prompt("/plan off");
				return fauxAssistantMessage("Done planning.");
			},
		]);
		await harness.session.prompt("Inspect the parser.");
		harness.setResponses([
			(context) => {
				requests.push(structuredClone(context.messages));
				return fauxAssistantMessage("Read it.");
			},
		]);
		await harness.session.prompt("Summarize the inspection.");

		// Recorded when that turn ended, not queued into the next run: one Default
		// in the transcript and one in the request that reads it.
		expect(modeBlocks().map((message) => (message as { details?: { mode?: string } }).details?.mode)).toEqual([
			"plan",
			"default",
		]);
		const request = requests.at(-1)!;
		expect(
			request
				.filter((message) => getMessageText(message).startsWith("<collaboration_mode>"))
				.map((message) => (getMessageText(message).includes("# Collaboration Mode: Default") ? "default" : "plan")),
		).toEqual(["plan", "default"]);
		expect(harness.getPendingResponseCount()).toBe(0);
	} finally {
		harness.cleanup();
	}
});

it("preserves plan and task request prefixes when plan mode starts during a tool turn", async () => {
	const harness = await createHarness({
		tools: PLAN_TOOLS.map((name) => stepTool(name)),
		extensionFactories: [
			{
				name: "step-capabilities",
				factory: createStepCapabilitiesExtension({ workflow: { enabled: false } }),
				hidden: true,
			},
		],
	});
	try {
		harness.session.setActiveToolsByName([
			...PLAN_TOOLS,
			"exit_plan_mode",
			"task_create",
			"task_update",
			"task_list",
		]);
		const requests: Message[][] = [];
		harness.setResponses([
			(context) => {
				requests.push(structuredClone(context.messages));
				return fauxAssistantMessage(
					fauxToolCall("task_create", { subject: "Inspect the parser", description: "Read its implementation" }),
					{ stopReason: "toolUse" },
				);
			},
			async (context) => {
				requests.push(structuredClone(context.messages));
				// A user command changes the live mode after before_agent_start has run.
				await harness.session.prompt("/plan on");
				return fauxAssistantMessage(fauxToolCall("task_list", {}), { stopReason: "toolUse" });
			},
			(context) => {
				requests.push(structuredClone(context.messages));
				return fauxAssistantMessage(fauxToolCall("task_update", { taskId: "1", status: "completed" }), {
					stopReason: "toolUse",
				});
			},
			(context) => {
				requests.push(structuredClone(context.messages));
				return fauxAssistantMessage(fauxToolCall("task_list", {}), { stopReason: "toolUse" });
			},
			(context) => {
				requests.push(structuredClone(context.messages));
				return fauxAssistantMessage("Inspection complete; waiting for the user's plan decision.");
			},
		]);
		await harness.session.prompt("Inspect the parser before changing it.");
		expect(requests).toHaveLength(5);
		for (let index = 1; index < requests.length; index++) {
			expectRequestContinues(requests[index - 1]!, requests[index]!, { ignore: requestScoped });
		}
		const texts = requests.at(-1)!.map(getMessageText);
		expect(texts.filter((text) => text.startsWith("<collaboration_mode>"))).toHaveLength(1);
		const snapshots = texts.filter((text) => text.startsWith("Current task state"));
		expect(snapshots).toHaveLength(2);
		expect(snapshots.at(-1)).toContain('"completed":1');
		// The same live Plan continues across user turns. Reusing its request-only
		// notice must not add an identical persisted announcement at the new tail.
		for (const prompt of ["Explain the parser's boundaries.", "Explain the remaining plan."]) {
			harness.setResponses([
				(context) => {
					requests.push(structuredClone(context.messages));
					return fauxAssistantMessage("Still planning; no changes have been made.");
				},
			]);
			await harness.session.prompt(prompt);
			const previous = requests.at(-2)!;
			const next = requests.at(-1)!;
			expectRequestContinues(previous, next, { ignore: requestScoped });
			expect(next.map(getMessageText).filter((text) => text.startsWith("<collaboration_mode>"))).toHaveLength(1);
		}
		await harness.session.prompt("/plan off");
		harness.setResponses([
			(context) => {
				requests.push(structuredClone(context.messages));
				return fauxAssistantMessage("The parser was inspected.");
			},
		]);
		await harness.session.prompt("Summarize the inspection.");
		// Leaving records the Default block where the mode ended, before the turn
		// that asked for the summary.
		expect(requests).toHaveLength(8);
		expectRequestContinues(requests[6]!, requests[7]!, { ignore: requestScoped });
		const summaryTexts = requests[7]!.map(getMessageText);
		expect(summaryTexts.filter((text) => text.includes("# Collaboration Mode: Default"))).toHaveLength(1);
		expect(summaryTexts.at(-1)).toBe("Summarize the inspection.");
		// The mode block is a transcript message now; the task snapshot stays
		// request-scoped metadata that the session never carries.
		expect(
			harness.session.messages
				.filter((message) => message.role === "custom" && message.customType === "step-plan-mode")
				.map((message) => (message as { details?: { mode?: string } }).details?.mode),
		).toEqual(["plan", "default"]);
		expect(
			harness.session.messages.some(
				(message) => message.role === "custom" && message.customType === "step-tasks-state",
			),
		).toBe(false);
		expect(harness.getPendingResponseCount()).toBe(0);
	} finally {
		harness.cleanup();
	}
});
