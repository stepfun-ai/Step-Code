import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { isChildAgentSession } from "../src/core/child-session.ts";
import type { ExtensionAPI, ToolDefinition } from "../src/core/extensions/types.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { createStepCronExtension } from "../src/features/step-cron.ts";
import { createStepGoalExtension } from "../src/features/step-schedule.ts";
import {
	CHILD_MARKER,
	childSessionHeader,
	PARENT_TOOL_CALL_ID_ENV,
	type StepSubagentRunInput,
} from "../src/features/step-subagent.ts";
import type { StepAgentConfig } from "../src/features/step-subagent-agents.ts";
import { liveSubagentSessions } from "../src/features/subagent/lane-lifecycle.ts";
import {
	buildSubagentChildEnv,
	createSubagentRpcSession,
	resolveSubagentTurnIdleTimeoutMs,
} from "../src/features/subagent/rpc-adapter.ts";
import { WORKFLOW_ACL_ENV } from "../src/features/workflow/acl-extension.ts";

const agent: StepAgentConfig = {
	name: "general",
	description: "test agent",
	systemPrompt: "you are a test agent",
	source: "builtin",
};

const workspaces: string[] = [];

afterEach(async () => {
	vi.unstubAllEnvs();
	liveSubagentSessions.clear();
	await Promise.all(workspaces.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function workspace(): Promise<string> {
	const dir = await mkdtemp(path.join(tmpdir(), "step-subagent-env-"));
	workspaces.push(dir);
	return dir;
}

function runInput(overrides: Partial<StepSubagentRunInput> = {}): StepSubagentRunInput {
	return { agent, task: "do the thing", cwd: process.cwd(), ...overrides };
}

function envFor(input: StepSubagentRunInput = runInput(), command = "step"): NodeJS.ProcessEnv {
	return buildSubagentChildEnv(input, { command, args: [] });
}

// Regression: `subagent -> workflow` used to be ungated because
// STEP_DISABLE_WORKFLOW was keyed off `workflowAcl`, a permission payload rather
// than a depth marker. Subagent children carry no ACL, so they were misread as
// top-level and each fanned out another wave of workflow agents.
test("every rpc child is barred from fanning out again, with or without a workflow ACL", () => {
	vi.stubEnv("STEP_DISABLE_WORKFLOW", "");

	const plain = envFor();
	expect(plain[CHILD_MARKER]).toBe("1");
	expect(plain.STEP_DISABLE_WORKFLOW).toBe("1");

	const nested = envFor(runInput({ workflowAcl: { baseCwd: "/repo" } }));
	expect(nested[CHILD_MARKER]).toBe("1");
	expect(nested.STEP_DISABLE_WORKFLOW).toBe("1");
});

/** Minimal ExtensionAPI that records what an extension factory registers. */
function registeredTools(factory: (pi: ExtensionAPI) => void): string[] {
	const tools: string[] = [];
	factory({
		registerTool: (tool: ToolDefinition) => tools.push(tool.name),
		registerCommand: () => {},
		registerMessageRenderer: () => {},
		registerFlag: () => {},
		registerShortcut: () => {},
		on: () => {},
		sendMessage: () => {},
		sendUserMessage: () => {},
		appendEntry: () => {},
		getFlag: () => false,
	} as unknown as ExtensionAPI);
	return tools.sort();
}

// Regression: children inherited cron and goal as well. A child runs in the
// parent's cwd and inherits its project trust, so its cron extension attached to
// the same `.step-cli/cron/tasks.json`; a durable job coming due while the child
// idled was steered into the child's session and consumed under the shared lock,
// and the parent never saw it fire. Asserted through the env the child actually
// receives, so renaming a switch on either side fails here.
test("every rpc child is stripped of scheduling authority", () => {
	// Positive control: without the child env, both extensions register normally,
	// so the assertions below cannot pass for the wrong reason.
	vi.stubEnv("STEP_DISABLE_CRON", "");
	vi.stubEnv("STEP_DISABLE_GOAL", "");
	vi.stubEnv("STEP_DISABLE_SCHEDULE", "");
	expect(registeredTools(createStepCronExtension({ allowUpdate: true }))).toEqual([
		"cron_create",
		"cron_delete",
		"cron_list",
		"cron_update",
	]);
	expect(registeredTools(createStepGoalExtension()).length).toBeGreaterThan(0);

	const childEnv = envFor();
	vi.stubEnv("STEP_DISABLE_CRON", String(childEnv.STEP_DISABLE_CRON));
	vi.stubEnv("STEP_DISABLE_GOAL", String(childEnv.STEP_DISABLE_GOAL));

	expect(registeredTools(createStepCronExtension({ allowUpdate: true }))).toEqual([]);
	expect(registeredTools(createStepGoalExtension())).toEqual([]);
});

test("a child stamps its session header from the child env; a user session stays unmarked", async () => {
	const env = envFor(runInput({ parentSessionId: "parent-1" }));
	expect(childSessionHeader(env)).toEqual({ origin: "subagent", parentSessionId: "parent-1" });
	expect(childSessionHeader({})).toEqual({});

	const dir = await workspace();
	const child = SessionManager.create(dir, dir, { id: "any-id", ...childSessionHeader(env) });
	expect(child.getHeader()).toMatchObject({ origin: "subagent", parentSessionId: "parent-1" });
	// The header alone marks it, whatever the id.
	expect(isChildAgentSession({ id: "any-id", origin: child.getHeader()?.origin })).toBe(true);
	const user = SessionManager.create(dir, dir, { id: "user-id", ...childSessionHeader({}) });
	expect(user.getHeader()).not.toHaveProperty("origin");
	expect(isChildAgentSession({ id: "user-id" })).toBe(false);
	expect(isChildAgentSession({ id: "workflow-run-agent" })).toBe(true);
});

test("a child's session header names the parent tool call that spawned it", async () => {
	const env = envFor(runInput({ parentSessionId: "parent-1", parentToolCallId: "toolu_spawn" }));
	expect(env[PARENT_TOOL_CALL_ID_ENV]).toBe("toolu_spawn");
	expect(childSessionHeader(env)).toEqual({
		origin: "subagent",
		parentSessionId: "parent-1",
		parentToolCallId: "toolu_spawn",
	});
	const dir = await workspace();
	const child = SessionManager.create(dir, dir, { id: "child-id", ...childSessionHeader(env) });
	expect(child.getHeader()).toMatchObject({ parentSessionId: "parent-1", parentToolCallId: "toolu_spawn" });
	// A stale value in the parent's own environment never leaks into an unrelated child.
	vi.stubEnv(PARENT_TOOL_CALL_ID_ENV, "toolu_stale");
	expect(envFor()[PARENT_TOOL_CALL_ID_ENV]).toBeUndefined();
});

test("a workflow ACL is forwarded, and a stale inherited one is cleared", () => {
	vi.stubEnv(WORKFLOW_ACL_ENV, JSON.stringify({ baseCwd: "/inherited" }));

	const nested = envFor(runInput({ workflowAcl: { baseCwd: "/repo", readOnly: ["/repo/src"] } }));
	expect(JSON.parse(String(nested[WORKFLOW_ACL_ENV]))).toEqual({
		baseCwd: "/repo",
		readOnly: ["/repo/src"],
	});

	// Node's spawn drops undefined env values, so this clears the parent's ACL
	// instead of leaking it to a child that was not spawned by a workflow.
	expect(envFor()[WORKFLOW_ACL_ENV]).toBeUndefined();
});

test("turn idle timeout honors the env override and rejects junk", () => {
	expect(resolveSubagentTurnIdleTimeoutMs("1500")).toBe(1500);
	expect(resolveSubagentTurnIdleTimeoutMs("0")).toBe(0);
	expect(resolveSubagentTurnIdleTimeoutMs(undefined)).toBe(30 * 60_000);
	expect(resolveSubagentTurnIdleTimeoutMs("")).toBe(30 * 60_000);
	expect(resolveSubagentTurnIdleTimeoutMs("-5")).toBe(30 * 60_000);
	expect(resolveSubagentTurnIdleTimeoutMs("nonsense")).toBe(30 * 60_000);
});

/**
 * Stand in for the real `step --mode rpc` child. `currentStepInvocation` reuses
 * process.argv[1] when it is an existing js/ts file, so pointing argv[1] at this
 * script makes createSubagentRpcSession spawn it instead of a real agent.
 */
async function fakeChild(body: string): Promise<string> {
	const dir = await workspace();
	const file = path.join(dir, "fake-child.mjs");
	await writeFile(
		file,
		`let buffer = "";
process.stdin.on("data", (chunk) => {
	buffer += chunk.toString();
	const lines = buffer.split("\\n");
	buffer = lines.pop() ?? "";
	for (const line of lines) {
		if (!line.trim()) continue;
		const command = JSON.parse(line);
		if (command.type !== "prompt") continue;
		process.stdout.write(JSON.stringify({ type: "response", id: command.id, command: "prompt", success: true }) + "\\n");
		${body}
	}
});
setInterval(() => {}, 1 << 30);
`,
		"utf8",
	);
	return file;
}

test("a child that acks the prompt then goes silent settles instead of stranding the parent", async () => {
	const script = await fakeChild("/* then never speak again */");
	const originalArgv1 = process.argv[1];
	process.argv[1] = script;
	try {
		const session = await createSubagentRpcSession(runInput({ turnIdleTimeoutMs: 400 }), "idle-turn-test");
		const result = await session.runTurn(runInput({ turnIdleTimeoutMs: 400 }));
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toMatch(/produced no output/);
		// `stop` only asks the child to leave (it closes stdin). The fake child intentionally ignores
		// that, so a test that must not leak a process has to terminate it, exactly as a real host
		// does when a lane cannot settle on its own.
		session.terminate();
		await session.exited;
		liveSubagentSessions.clear();
	} finally {
		process.argv[1] = originalArgv1;
	}
}, 20_000);

test("streaming output keeps resetting the idle budget", async () => {
	// Emits well past the 400ms budget, then settles: the turn must survive.
	const script = await fakeChild(`
		let ticks = 0;
		const timer = setInterval(() => {
			ticks += 1;
			if (ticks <= 6) {
				process.stdout.write(JSON.stringify({ type: "progress-report", message: "working" }) + "\\n");
				return;
			}
			clearInterval(timer);
			process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
		}, 150);`);
	const originalArgv1 = process.argv[1];
	process.argv[1] = script;
	try {
		const session = await createSubagentRpcSession(runInput({ turnIdleTimeoutMs: 400 }), "streaming-turn-test");
		const result = await session.runTurn(runInput({ turnIdleTimeoutMs: 400 }));
		expect(result.stopReason).toBeUndefined();
		expect(result.exitCode).toBe(0);
		// Same reason as the idle test: the fake child ignores stdin EOF, so terminate it explicitly.
		session.terminate();
		await session.exited;
		liveSubagentSessions.clear();
	} finally {
		process.argv[1] = originalArgv1;
	}
}, 20_000);

test("the wall-clock limit ends a turn even while the child keeps streaming", async () => {
	const script = await fakeChild(`
		setInterval(() => {
			process.stdout.write(JSON.stringify({ type: "progress-report", message: "still busy" }) + "\\n");
		}, 100);`);
	const originalArgv1 = process.argv[1];
	process.argv[1] = script;
	try {
		const input = runInput({ turnIdleTimeoutMs: 400, turnTimeoutMs: 700, keepAlive: true });
		const session = await createSubagentRpcSession(input, "wall-clock-turn-test");
		const result = await session.runTurn(input);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toMatch(/timed out: the turn exceeded its 1s time limit/u);
		expect(result.sessionId).toBe("wall-clock-turn-test");
		// The busy child is ended, so a later reply respawns it from the transcript.
		expect(session.isAlive()).toBe(false);
		session.terminate();
		await session.exited;
	} finally {
		process.argv[1] = originalArgv1;
	}
}, 20_000);

// A child must not inherit the host's own launch mode. Desktop runs the host as
// Electron's Node, and that flag then reaches everything the child spawns — a
// shell, an editor — where it is wrong. The one exception is the child that *is*
// our Electron binary running a script, which only starts at all with the flag.
test("a child starts from a clean environment, and only our own binary asks for Node mode", () => {
	const stubElectron = (version: string | undefined): void => {
		const versions = process.versions as unknown as Record<string, string | undefined>;
		if (version === undefined) delete versions.electron;
		else versions.electron = version;
	};
	const original = process.versions.electron;
	vi.stubEnv("ELECTRON_RUN_AS_NODE", "1");
	vi.stubEnv("NODE_OPTIONS", "--require=/preload.cjs");
	try {
		stubElectron(undefined);
		// A host that inherited the flag cleans it out: a plain Node child never gets it.
		expect(envFor().ELECTRON_RUN_AS_NODE).toBeUndefined();

		stubElectron("44.7.0");
		// The `step` binary case: someone else's executable, so no flag either.
		expect(buildSubagentChildEnv(runInput(), { command: "step", args: [] }).ELECTRON_RUN_AS_NODE).toBeUndefined();
		// The Electron case: our own executable needs it, or it starts as an application.
		const electronEnv = buildSubagentChildEnv(runInput(), { command: process.execPath, args: [] });
		expect(electronEnv.ELECTRON_RUN_AS_NODE).toBe("1");
		expect(electronEnv.NODE_OPTIONS).toBe("--require=/preload.cjs");
	} finally {
		stubElectron(original);
	}
});

// A plain Node/step host that merely inherited a stray selector must not be
// mistaken for Electron. A standalone `step` is not named node/bun, so its
// invocation is execPath and would otherwise receive the flag again.
test("a stray inherited selector does not make a plain host add the flag back", () => {
	const versions = process.versions as unknown as Record<string, string | undefined>;
	const original = versions.electron;
	vi.stubEnv("ELECTRON_RUN_AS_NODE", "1");
	try {
		delete versions.electron;
		expect(
			buildSubagentChildEnv(runInput(), { command: process.execPath, args: [] }).ELECTRON_RUN_AS_NODE,
		).toBeUndefined();
	} finally {
		if (original === undefined) delete versions.electron;
		else versions.electron = original;
	}
});
