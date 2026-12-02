import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createStepSettingsManager } from "../src/step/settings-manager.ts";
import { decorateStepCodeSettingsManager, loadStepCodeConfig } from "../src/step/stepcode-config.ts";

const directories: string[] = [];
afterEach(() => {
	while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true });
});

function fixture(config: Record<string, unknown>) {
	const root = mkdtempSync(join(tmpdir(), "stepcode-repeat-guard-"));
	directories.push(root);
	const path = join(root, "config.json");
	writeFileSync(
		path,
		JSON.stringify({
			activeModel: "alpha",
			providers: {
				custom: { api: "openai-completions", baseUrl: "https://example.invalid/v1", models: [{ id: "alpha" }] },
			},
			...config,
		}),
	);
	return { root, path };
}

async function settings(config: Record<string, unknown>) {
	const { root, path } = fixture(config);
	const loaded = await loadStepCodeConfig({ STEPCODE_CONFIG_PATH: path });
	const paths = { global: join(root, "global.toml"), project: join(root, "project.toml") };
	const manager = decorateStepCodeSettingsManager(createStepSettingsManager(root, undefined, { paths }), loaded!);
	return manager.getStepSettings();
}

describe("repeat call guard setting in a StepCode JSON config", () => {
	it("defaults to enabled when the file says nothing", async () => {
		expect((await settings({})).repeatToolCallGuard).toBeUndefined();
	});

	it("reads tools.repeatCallGuard", async () => {
		expect((await settings({ tools: { repeatCallGuard: false } })).repeatToolCallGuard).toBe(false);
		expect((await settings({ tools: { repeatCallGuard: true } })).repeatToolCallGuard).toBe(true);
	});

	it("keeps the approval table it shares with", async () => {
		const value = await settings({ tools: { approval: { preset: "ask" }, repeatCallGuard: false } });
		expect(value.repeatToolCallGuard).toBe(false);
		expect(value.permissionPreset).toBe("ask");
	});
});
