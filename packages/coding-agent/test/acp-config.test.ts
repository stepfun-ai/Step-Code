import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { discoverStepAgents, resolveStepAgent } from "../src/features/step-subagent-agents.ts";
import { normalizeAcpAgents } from "../src/step/acp-agents.ts";
import { createStepSettingsManager } from "../src/step/settings-manager.ts";

const roots: string[] = [];
afterEach(async () => {
	await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("acp_agents configuration", () => {
	it("normalizes valid entries and reports invalid siblings", () => {
		const parsed = normalizeAcpAgents({
			opencode: {
				command: "/opt/opencode",
				args: ["acp"],
				permission: "allow",
				description: "OpenCode",
				env: { OPENCODE_KEY: "x" },
			},
			broken: { command: "" },
			badPermission: { command: "dsh", permission: "sometimes" },
		});
		expect(parsed?.agents).toEqual({
			opencode: {
				command: "/opt/opencode",
				args: ["acp"],
				permission: "allow",
				description: "OpenCode",
				env: { OPENCODE_KEY: "x" },
			},
		});
		expect(parsed?.errors).toHaveLength(2);
	});

	it("loads global [acp_agents] and merges trusted project overrides only", async () => {
		const home = await mkdtemp(path.join(tmpdir(), "step-acp-settings-"));
		roots.push(home);
		const cwd = path.join(home, "work");
		const agentDir = path.join(home, "agent");
		await mkdir(path.join(cwd, ".stepcode"), { recursive: true });
		await mkdir(agentDir, { recursive: true });
		await writeFile(
			path.join(home, "config.toml"),
			[
				"[acp_agents.opencode]",
				'command = "/opt/opencode"',
				'args = ["acp"]',
				'permission = "allow"',
				"",
				"[acp_agents.dsh]",
				'command = "/opt/dsh"',
				'args = ["--profile", "acp"]',
				"",
			].join("\n"),
		);
		await writeFile(
			path.join(cwd, ".stepcode", "config.toml"),
			[
				"[acp_agents.dsh]",
				'command = "/project/dsh"',
				'permission = "allow"',
				"",
				"[acp_agents.local]",
				'command = "/project/local"',
				"",
			].join("\n"),
		);

		const untrusted = createStepSettingsManager(cwd, agentDir, {
			configDirName: ".stepcode",
			projectTrusted: false,
		});
		expect(untrusted.getStepSettings().acpAgents).toEqual({
			opencode: { command: "/opt/opencode", args: ["acp"], permission: "allow" },
			dsh: { command: "/opt/dsh", args: ["--profile", "acp"] },
		});

		const trusted = createStepSettingsManager(cwd, agentDir, {
			configDirName: ".stepcode",
			projectTrusted: true,
		});
		expect(trusted.getStepSettings().acpAgents).toEqual({
			opencode: { command: "/opt/opencode", args: ["acp"], permission: "allow" },
			dsh: { command: "/project/dsh", permission: "allow" },
			local: { command: "/project/local" },
		});
	});

	it("publishes configured ACP agents to subagent discovery", async () => {
		const dir = await mkdtemp(path.join(tmpdir(), "step-acp-discover-"));
		roots.push(dir);
		const discovery = await discoverStepAgents(dir, {
			agentDir: path.join(dir, "agent"),
			configDirName: ".stepcode",
			acpAgents: {
				opencode: {
					description: "External OpenCode",
					command: "/opt/opencode",
					args: ["acp"],
				},
			},
		});
		const agent = resolveStepAgent(discovery.agents, "opencode");
		expect(agent).toMatchObject({
			name: "opencode",
			description: "External OpenCode",
			source: "user",
			backend: "acp",
			acp: { command: "/opt/opencode", args: ["acp"] },
		});
	});
});
