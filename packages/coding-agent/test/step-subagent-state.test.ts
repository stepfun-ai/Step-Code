import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import {
	builtinStepAgents,
	discoverStepAgents,
	type StepAgentConfig,
	serializeStepAgentMarkdown,
} from "../src/features/step-subagent-agents.ts";
import {
	readStepSubagentState,
	STEP_SUBAGENT_STATE_FILE,
	setStepSubagentEnabled,
	stepSubagentStateId,
} from "../src/features/step-subagent-state.ts";
import { buildSubagentCliArgs } from "../src/features/subagent/rpc-adapter.ts";

const CONFIG_DIR_NAME = ".stepcode";

function agentMarkdown(name: string, description: string, extra = ""): string {
	return `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}${extra ? `\n${extra}` : ""}\n---\n\nPrompt.\n`;
}

test("disabled user-scope agents are omitted from runtime discovery and kept for settings", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "step-subagent-state-"));
	try {
		const agentDir = path.join(root, "agent");
		const projectDir = path.join(root, CONFIG_DIR_NAME, "agents");
		await mkdir(path.join(agentDir, "agents"), { recursive: true });
		await mkdir(projectDir, { recursive: true });
		await writeFile(
			path.join(agentDir, "agents", "finance-search.md"),
			agentMarkdown("finance-search", "Analyze stocks"),
		);
		await writeFile(path.join(projectDir, "repo-helper.md"), agentMarkdown("repo-helper", "Review repository"));

		const id = stepSubagentStateId({ name: "finance-search", source: "user", scope: "user" });
		expect(id).toBe("user:user:finance-search");
		await setStepSubagentEnabled(agentDir, id, false);
		expect(await readStepSubagentState(agentDir)).toEqual({ disabledAgentIds: [id] });
		expect(JSON.parse(await readFile(path.join(agentDir, STEP_SUBAGENT_STATE_FILE), "utf8"))).toEqual({
			disabledAgentIds: [id],
		});

		const runtime = await discoverStepAgents(root, {
			agentDir,
			configDirName: CONFIG_DIR_NAME,
			scope: "both",
			includeBuiltin: false,
		});
		expect(runtime.agents.map((agent) => `${agent.source}:${agent.name}`)).toEqual(["project:repo-helper"]);

		const settings = await discoverStepAgents(root, {
			agentDir,
			configDirName: CONFIG_DIR_NAME,
			scope: "user",
			includeBuiltin: false,
			includeDisabled: true,
		});
		expect(settings.agents[0]).toMatchObject({ name: "finance-search", enabled: false });

		await setStepSubagentEnabled(agentDir, id, true);
		const enabled = await discoverStepAgents(root, {
			agentDir,
			configDirName: CONFIG_DIR_NAME,
			scope: "user",
			includeBuiltin: false,
		});
		expect(enabled.agents[0]).toMatchObject({ name: "finance-search", enabled: true });
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("disabling a user override reveals the built-in role with the same name", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "step-subagent-state-override-"));
	try {
		const agentDir = path.join(root, "agent");
		await mkdir(path.join(agentDir, "agents"), { recursive: true });
		await writeFile(path.join(agentDir, "agents", "explore.md"), agentMarkdown("explore", "Custom explore"));
		const agentDirContext = {
			agentDir,
			configDirName: CONFIG_DIR_NAME,
			scope: "user" as const,
			includeBuiltin: true,
		};
		const before = await discoverStepAgents(root, agentDirContext);
		expect(before.agents.find((agent) => agent.name === "explore")?.source).toBe("user");
		await setStepSubagentEnabled(
			agentDir,
			stepSubagentStateId({ name: "explore", source: "user", scope: "user" }),
			false,
		);
		const after = await discoverStepAgents(root, agentDirContext);
		expect(after.agents.find((agent) => agent.name === "explore")?.source).toBe("builtin");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("built-in AGENTS.md defaults and custom frontmatter serialization", async () => {
	const byName = new Map(builtinStepAgents.map((agent) => [agent.name, agent]));
	expect(byName.get("general")?.injectAgentsMd).toBe(true);
	for (const name of ["explore", "review", "planner"]) {
		expect(byName.get(name)?.injectAgentsMd).toBe(false);
	}
	const content = serializeStepAgentMarkdown({
		name: "finance-search",
		description: "Analyze stocks",
		injectAgentsMd: false,
		systemPrompt: "Use fundamentals.",
	});
	expect(content).toContain("injectAgentsMd: false\n");
	const root = await mkdtemp(path.join(tmpdir(), "step-subagent-state-fields-"));
	try {
		const agentDir = path.join(root, "agent");
		await mkdir(path.join(agentDir, "agents"), { recursive: true });
		await writeFile(path.join(agentDir, "agents", "finance-search.md"), content);
		const discovery = await discoverStepAgents(root, {
			agentDir,
			configDirName: CONFIG_DIR_NAME,
			scope: "user",
			includeBuiltin: false,
		});
		expect(discovery.agents[0]?.injectAgentsMd).toBe(false);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("the subagent CLI gets --no-context-files only when injectAgentsMd is false", () => {
	const base: StepAgentConfig = {
		name: "agent",
		description: "Test",
		systemPrompt: "",
		source: "user",
	};
	expect(buildSubagentCliArgs({ agent: base }, "child-1")).not.toContain("--no-context-files");
	expect(buildSubagentCliArgs({ agent: { ...base, injectAgentsMd: true } }, "child-1")).not.toContain(
		"--no-context-files",
	);
	expect(buildSubagentCliArgs({ agent: { ...base, injectAgentsMd: false } }, "child-1")).toContain(
		"--no-context-files",
	);
});
