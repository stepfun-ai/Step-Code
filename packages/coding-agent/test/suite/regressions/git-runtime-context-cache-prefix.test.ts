import { spawnSync } from "node:child_process";
import { fauxAssistantMessage, fauxToolCall } from "@step-harness/providers";
import { Type } from "typebox";
import { expect, it, vi } from "vitest";
import type { SystemPromptProduct } from "../../../src/core/system-prompt.ts";
import { createStepRuntimeContextExtension } from "../../../src/features/step-runtime-context.ts";
import { buildStepSystemPromptAppendix, STEP_APP_SYSTEM_PROMPT_PRODUCT } from "../../../src/step/system-prompt.ts";
import { createHarness, getMessageText } from "../harness.ts";

/** The Step operating contract, layered on the prompt the way the CLI composes it. */
const STEP_PRODUCT: SystemPromptProduct = {
	name: "StepCode",
	includeDocumentation: false,
	runtimeDateContext: true,
	promptAppendix: buildStepSystemPromptAppendix,
};

/**
 * The git branch used to sit in the Step system prompt's <env> block. A
 * checkout did nothing until an unrelated rebuild (an MCP catalog refresh, a
 * tool registration) re-read git and rewrote the system prompt, which the
 * provider caches right after the tool block, so the whole conversation was
 * re-billed as cache writes. The branch now rides an appended runtime-context
 * snapshot; the system prompt and tools stay byte-identical.
 */

const hasGit = spawnSync("git", ["--version"], { encoding: "utf8" }).status === 0;

function git(cwd: string, ...args: string[]): void {
	const result = spawnSync("git", args, { cwd, encoding: "utf8" });
	expect(result.status, result.stderr).toBe(0);
}

it.skipIf(!hasGit)("announces a branch switch in history while the cached prefix stays byte-identical", async () => {
	const harness = await createHarness({
		systemPromptProduct: STEP_PRODUCT,
		// The session starts inside a repository, as a real one does.
		setupWorkspace: (directory) => {
			git(directory, "init", "-q", "-b", "feat/log-ctx-gate");
			git(
				directory,
				"-c",
				"user.email=t@example.com",
				"-c",
				"user.name=t",
				"commit",
				"-q",
				"--allow-empty",
				"-m",
				"x",
			);
		},
		tools: [
			{
				name: "read_file",
				label: "read_file",
				description: "read_file tool",
				parameters: Type.Object({ path: Type.Optional(Type.String()) }),
				execute: async () => ({ content: [{ type: "text" as const, text: "ok" }], details: {} }),
			},
		],
		extensionFactories: [
			{ name: "step-runtime-context", factory: createStepRuntimeContextExtension(), hidden: true },
		],
	});

	try {
		const captured: Array<{ systemPrompt: string; tools: string; messages: string[] }> = [];
		const respond =
			(label: string) => (context: { systemPrompt?: string; tools?: unknown[]; messages: unknown[] }) => {
				captured.push({
					systemPrompt: context.systemPrompt ?? "",
					tools: JSON.stringify(context.tools ?? []),
					messages: context.messages.map((message) => getMessageText(message)),
				});
				return fauxAssistantMessage(label);
			};
		harness.setResponses([respond("one"), respond("two"), respond("three"), respond("four")]);

		await harness.session.prompt("first");
		await harness.session.prompt("second");

		git(harness.tempDir, "checkout", "-q", "-b", "dev");
		// An unrelated rebuild, as an MCP catalog refresh does, must not change
		// the system prompt now that git state is not part of it.
		harness.session.setActiveToolsByName(harness.session.getActiveToolNames());

		await harness.session.prompt("third");
		await harness.session.prompt("fourth");

		expect(captured).toHaveLength(4);
		expect(captured[0]!.systemPrompt).toContain("# StepCode operating contract");
		expect(captured[0]!.systemPrompt).not.toContain("Git branch:");
		expect(captured[0]!.systemPrompt).not.toContain("Today's date:");
		for (const request of captured.slice(1)) {
			expect(request.systemPrompt).toBe(captured[0]!.systemPrompt);
			expect(request.tools).toBe(captured[0]!.tools);
		}

		const snapshots = (request: (typeof captured)[number]) =>
			request.messages.filter((text) => text.includes("Current runtime context."));
		// The first prompt announces the starting branch; an unchanged prompt adds nothing.
		expect(snapshots(captured[0]!)).toEqual([expect.stringContaining("Git branch: feat/log-ctx-gate")]);
		expect(snapshots(captured[0]!)[0]).toMatch(/Today's date: \d{4}-\d{2}-\d{2}/u);
		expect(snapshots(captured[1]!)).toHaveLength(1);
		// After the checkout the next prompt appends one snapshot after the unchanged history.
		expect(captured[2]!.messages.slice(0, captured[1]!.messages.length + 1)).toEqual([
			...captured[1]!.messages,
			"two",
		]);
		expect(snapshots(captured[2]!)).toHaveLength(2);
		expect(snapshots(captured[2]!)[1]).toContain("Git branch: dev");
		expect(snapshots(captured[3]!)).toHaveLength(2);
		expect(harness.getPendingResponseCount()).toBe(0);
	} finally {
		harness.cleanup();
	}
});

it("keeps the system-prompt date when the product does not opt into runtime date context", async () => {
	const harness = await createHarness({
		systemPromptProduct: {
			name: "Generic",
			includeDocumentation: false,
			promptAppendix: buildStepSystemPromptAppendix,
		},
	});

	try {
		let systemPrompt = "";
		harness.setResponses([
			(context) => {
				systemPrompt = context.systemPrompt ?? "";
				return fauxAssistantMessage("done");
			},
		]);
		await harness.session.prompt("hello");
		expect(systemPrompt).toContain("Today's date:");
	} finally {
		harness.cleanup();
	}
});

it.skipIf(!hasGit).each([STEP_PRODUCT, STEP_APP_SYSTEM_PROMPT_PRODUCT])(
	"keeps legacy session prompts stable across midnight and rebuilds (%#)",
	async (product) => {
		vi.useFakeTimers({ toFake: ["Date"] });
		let harness: Awaited<ReturnType<typeof createHarness>> | undefined;
		try {
			vi.setSystemTime(new Date(2026, 11, 7, 10, 0, 0));
			harness = await createHarness({
				systemPromptProduct: product,
				legacyDateContext: true,
				setupWorkspace: (directory) => {
					git(directory, "init", "-q", "-b", "legacy");
				},
				extensionFactories: [
					{ name: "step-runtime-context", factory: createStepRuntimeContextExtension(), hidden: true },
				],
			});

			const captured: Array<{ systemPrompt: string; messages: string[] }> = [];
			const respond = (label: string) => (context: { systemPrompt?: string; messages: unknown[] }) => {
				captured.push({
					systemPrompt: context.systemPrompt ?? "",
					messages: context.messages.map((message) => getMessageText(message)),
				});
				return fauxAssistantMessage(label);
			};
			harness.setResponses([respond("one"), respond("two")]);

			await harness.session.prompt("first");
			vi.setSystemTime(new Date(2026, 11, 8, 10, 0, 0));
			harness.session.setActiveToolsByName(harness.session.getActiveToolNames());
			await harness.session.prompt("second");

			expect(captured).toHaveLength(2);
			expect(captured[0]!.systemPrompt).toContain("Today's date: 2026-12-07");
			expect(captured[1]!.systemPrompt).toBe(captured[0]!.systemPrompt);
			const firstSnapshots = captured[0]!.messages.filter((text) => text.includes("Current runtime context."));
			expect(firstSnapshots).toHaveLength(1);
			expect(firstSnapshots[0]).toContain("Git branch: legacy");
			expect(firstSnapshots[0]).toContain("Today's date: 2026-12-07");
			expect(firstSnapshots[0]).toContain("over any earlier date in the system prompt");
			const secondSnapshots = captured[1]!.messages.filter((text) => text.includes("Current runtime context."));
			expect(secondSnapshots).toHaveLength(2);
			expect(secondSnapshots[1]).toContain("Today's date: 2026-12-08");
		} finally {
			harness?.cleanup();
			vi.useRealTimers();
		}
	},
);

it("keeps the app prefix date-free while runtime dates advance across midnight", async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	let harness: Awaited<ReturnType<typeof createHarness>> | undefined;
	try {
		vi.setSystemTime(new Date(2026, 11, 7, 10, 0, 0));
		harness = await createHarness({
			systemPromptProduct: STEP_APP_SYSTEM_PROMPT_PRODUCT,
			extensionFactories: [
				{ name: "step-runtime-context", factory: createStepRuntimeContextExtension(), hidden: true },
			],
		});
		expect(harness.session.sessionManager.getHeader()?.dateContext).toBe("runtime");
		const captured: Array<{ systemPrompt: string; messages: string[] }> = [];
		const respond = (context: { systemPrompt?: string; messages: unknown[] }) => {
			captured.push({
				systemPrompt: context.systemPrompt ?? "",
				messages: context.messages.map((message) => getMessageText(message)),
			});
			return fauxAssistantMessage("done");
		};
		harness.setResponses([respond, respond]);
		await harness.session.prompt("first");
		vi.setSystemTime(new Date(2026, 11, 8, 10, 0, 0));
		harness.session.setActiveToolsByName(harness.session.getActiveToolNames());
		await harness.session.prompt("second");
		expect(captured).toHaveLength(2);
		expect(captured[0]!.systemPrompt).not.toContain("Today's date:");
		expect(captured[1]!.systemPrompt).toBe(captured[0]!.systemPrompt);
		const snapshots = captured.map((request) =>
			request.messages.filter((text) => text.includes("Current runtime context.")),
		);
		expect(snapshots[0]).toHaveLength(1);
		expect(snapshots[0]![0]).toContain("Today's date: 2026-12-07");
		expect(snapshots[1]).toHaveLength(2);
		expect(snapshots[1]![1]).toContain("Today's date: 2026-12-08");
	} finally {
		harness?.cleanup();
		vi.useRealTimers();
	}
});

it("removes the stale app date once when an existing runtime-mode session adopts the corrected product", async () => {
	const harness = await createHarness({
		systemPromptProduct: { ...STEP_APP_SYSTEM_PROMPT_PRODUCT, runtimeDateContext: false },
		sessionPersistence: true,
		extensionFactories: [
			{ name: "step-runtime-context", factory: createStepRuntimeContextExtension(), hidden: true },
		],
	});
	try {
		expect(harness.session.sessionManager.getHeader()?.dateContext).toBe("runtime");
		const captured: string[] = [];
		harness.setResponses([
			(context) => {
				captured.push(context.systemPrompt ?? "");
				return fauxAssistantMessage("done");
			},
		]);
		await harness.session.prompt("before the product correction");
		expect(captured[0]).toContain("Today's date:");
		const header = { ...harness.session.sessionManager.getHeader()! };
		const sessionFile = harness.sessionManager.getSessionFile()!;
		harness.session.dispose();
		// Read the original file through the session manager, then rebuild with the corrected product.
		const corrected = await createHarness({
			systemPromptProduct: STEP_APP_SYSTEM_PROMPT_PRODUCT,
			extensionFactories: [
				{ name: "step-runtime-context", factory: createStepRuntimeContextExtension(), hidden: true },
			],
		});
		try {
			corrected.sessionManager.setSessionFile(sessionFile);
			corrected.session.agent.state.messages = corrected.sessionManager.buildSessionContext().messages;
			corrected.session.setActiveToolsByName(corrected.session.getActiveToolNames());
			corrected.setResponses([
				(context) => {
					expect(context.systemPrompt).not.toContain("Today's date:");
					expect(context.messages.map((message) => getMessageText(message))).toContain(
						"before the product correction",
					);
					expect(context.messages.map((message) => getMessageText(message))).toContain("done");
					expect(context.messages.some((m) => getMessageText(m).includes("Today's date:"))).toBe(true);
					return fauxAssistantMessage("done");
				},
			]);
			await corrected.session.prompt("after the product correction");
			expect(corrected.session.sessionManager.getHeader()).toEqual(header);
		} finally {
			corrected.cleanup();
		}
	} finally {
		harness.cleanup();
	}
});

it.skipIf(!hasGit)(
	"shows a checkout the agent made mid-run on its next request without touching the prefix",
	async () => {
		const harness = await createHarness({
			systemPromptProduct: STEP_PRODUCT,
			setupWorkspace: (directory) => {
				git(directory, "init", "-q", "-b", "feat/log-ctx-gate");
				git(
					directory,
					"-c",
					"user.email=t@example.com",
					"-c",
					"user.name=t",
					"commit",
					"-q",
					"--allow-empty",
					"-m",
					"x",
				);
			},
			tools: [
				{
					name: "run_command",
					label: "run_command",
					description: "run_command tool",
					parameters: Type.Object({ branch: Type.String() }),
					execute: async (_id: string, params: unknown) => {
						git(harness.tempDir, "checkout", "-q", "-b", (params as { branch: string }).branch);
						return { content: [{ type: "text" as const, text: "switched" }], details: {} };
					},
				},
			],
			extensionFactories: [
				{ name: "step-runtime-context", factory: createStepRuntimeContextExtension(), hidden: true },
			],
		});

		try {
			const captured: Array<{ systemPrompt: string; tools: string; messages: string[] }> = [];
			const capture = (context: { systemPrompt?: string; tools?: unknown[]; messages: unknown[] }) => {
				captured.push({
					systemPrompt: context.systemPrompt ?? "",
					tools: JSON.stringify(context.tools ?? []),
					messages: context.messages.map((message) => getMessageText(message)),
				});
			};
			harness.setResponses([
				(context) => {
					capture(context);
					return fauxAssistantMessage(fauxToolCall("run_command", { branch: "dev" }), { stopReason: "toolUse" });
				},
				(context) => {
					capture(context);
					return fauxAssistantMessage("done");
				},
			]);

			// One user prompt; the agent checks out a new branch inside the same run.
			await harness.session.prompt("switch to dev");

			expect(captured).toHaveLength(2);
			expect(captured[1]!.systemPrompt).toBe(captured[0]!.systemPrompt);
			expect(captured[1]!.tools).toBe(captured[0]!.tools);
			// The second request keeps the first one's messages and shows the new branch at its tail.
			expect(captured[1]!.messages.slice(0, captured[0]!.messages.length)).toEqual(captured[0]!.messages);
			expect(captured[1]!.messages.at(-1)).toContain("Git branch: dev");
			expect(harness.getPendingResponseCount()).toBe(0);
		} finally {
			harness.cleanup();
		}
	},
);
