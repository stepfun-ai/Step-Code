import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createExtensionRuntime } from "../src/core/extensions/loader.ts";
import type { ResourceLoader } from "../src/core/resource-loader.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { loadSkills } from "../src/core/skills.ts";
import {
	discoverStepPluginResourcePaths,
	ensureBuiltinPluginsInstalled,
	uninstallPlugin,
} from "../src/step/plugins.ts";

let root: string;
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "step-creator-skills-"));
	vi.stubEnv("HOME", root);
	vi.stubEnv("STEP_CODING_AGENT_DIR", join(root, "agent"));
	vi.stubEnv("STEPCODE_STORAGE_ROOT_DIR", root);
});
afterEach(async () => {
	vi.unstubAllEnvs();
	await rm(root, { recursive: true, force: true });
});

it("materializes both creator skills and expands their native skill references without a model request", async () => {
	const pluginsDir = join(root, "plugins"),
		marketplacesDir = join(root, "marketplaces");
	await ensureBuiltinPluginsInstalled({ pluginsDir, marketplacesDir });
	const paths = await discoverStepPluginResourcePaths({ userDir: pluginsDir });
	const loaded = loadSkills({
		cwd: root,
		agentDir: join(root, "agent"),
		skillPaths: paths.skillPaths,
		includeDefaults: false,
	});
	expect(loaded.diagnostics).toEqual([]);
	expect(loaded.skills.map((skill) => skill.name).sort()).toEqual([
		"stepcode-plugin-creator",
		"stepcode-skill-creator",
		"steppage-site",
	]);
	const resourceLoader: ResourceLoader = {
		getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
		getSkills: () => loaded,
		getPrompts: () => ({ prompts: [], diagnostics: [] }),
		getThemes: () => ({ themes: [], diagnostics: [] }),
		getAgentsFiles: () => ({ agentsFiles: [] }),
		getSystemPrompt: () => undefined,
		getSystemPromptSource: () => undefined,
		getAppendSystemPrompt: () => [],
		getAppendSystemPromptSources: () => [],
		extendResources: () => {},
		reload: async () => {},
	};
	const { session } = await createAgentSession({
		cwd: root,
		agentDir: join(root, "agent"),
		sessionManager: SessionManager.inMemory(),
		resourceLoader,
	});
	try {
		for (const skill of loaded.skills.filter((skill) => skill.name !== "steppage-site")) {
			const body = await readFile(skill.filePath, "utf8");
			expect(body).not.toMatch(/zcode|\.zcode/iu);
			for (const reference of body.matchAll(/\[[^\]]+\]\(([^)]+)\)/gu)) {
				expect(await readFile(resolve(skill.baseDir, reference[1]), "utf8")).not.toBe("");
			}
			await session.followUp(`/skill:${skill.name} Create a fixture`);
			expect(session.getFollowUpMessages().at(-1)).toContain("Create a fixture");
			expect(session.getFollowUpMessages().at(-1)).toContain(skill.filePath);
			expect(session.getFollowUpMessages().at(-1)).toContain(
				skill.name === "stepcode-plugin-creator" ? "Define the outcome" : "Capture intent",
			);
		}
		expect(session.isStreaming).toBe(false);
	} finally {
		await session.dispose();
	}
});

it("preserves disabled creators while keeping them discoverable for management", async () => {
	const pluginsDir = join(root, "plugins"),
		marketplacesDir = join(root, "marketplaces");
	await ensureBuiltinPluginsInstalled({ pluginsDir, marketplacesDir });
	const config = "[plugins.extension-creators]\nenabled = false\n";
	await writeFile(join(root, "config.toml"), config);
	expect((await discoverStepPluginResourcePaths({ userDir: pluginsDir })).skillPaths).toEqual([
		join(pluginsDir, "steppage", "skills"),
	]);
	expect(
		(await discoverStepPluginResourcePaths({ userDir: pluginsDir, includeDisabled: true })).skillPaths,
	).toHaveLength(2);
	await ensureBuiltinPluginsInstalled({ pluginsDir, marketplacesDir });
	expect(await readFile(join(root, "config.toml"), "utf8")).toBe(config);
});

it.each([{ id: "extension-creators" }, { id: "extension-creators", name: "My creators", skills: [] }])(
	"startup preserves an unmarked same-ID custom creator plugin: %j",
	async (manifest) => {
		const pluginsDir = join(root, "plugins"),
			marketplacesDir = join(root, "marketplaces"),
			plugin = join(pluginsDir, "extension-creators");
		await mkdir(plugin, { recursive: true });
		const original = `${JSON.stringify(manifest)}\n`;
		await writeFile(join(plugin, "step.plugin.json"), original);
		for (let launch = 0; launch < 2; launch++) {
			const result = await ensureBuiltinPluginsInstalled({ pluginsDir, marketplacesDir });
			expect(result.refreshed).not.toContain("extension-creators");
			expect(result.installed.map((entry) => entry.name)).not.toContain("extension-creators");
			expect(await readFile(join(plugin, "step.plugin.json"), "utf8")).toBe(original);
			expect(await readdir(plugin)).toEqual(["step.plugin.json"]);
		}
	},
);

it("does not resurrect creator skills after the user uninstalls their built-in plugin", async () => {
	const pluginsDir = join(root, "plugins"),
		marketplacesDir = join(root, "marketplaces");
	await ensureBuiltinPluginsInstalled({ pluginsDir, marketplacesDir });
	await uninstallPlugin(pluginsDir, "extension-creators");
	const next = await ensureBuiltinPluginsInstalled({ pluginsDir, marketplacesDir });
	expect(next.installed).toEqual([]);
	const discovered = await discoverStepPluginResourcePaths({ userDir: pluginsDir });
	expect(discovered.skillPaths).toEqual([join(pluginsDir, "steppage", "skills")]);
});
