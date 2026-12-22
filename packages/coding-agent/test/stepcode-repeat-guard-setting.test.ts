import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

async function loadManager(config: Record<string, unknown>) {
	const { root, path } = fixture(config);
	const loaded = await loadStepCodeConfig({ STEPCODE_CONFIG_PATH: path });
	const paths = { global: join(root, "global.toml"), project: join(root, "project.toml") };
	return {
		manager: decorateStepCodeSettingsManager(createStepSettingsManager(root, undefined, { paths }), loaded!),
		path,
	};
}

async function settings(config: Record<string, unknown>) {
	return (await loadManager(config)).manager.getStepSettings();
}

describe("repeat guard settings in a StepCode JSON config", () => {
	it("leaves all three guards enabled by default when the file says nothing", async () => {
		const value = await settings({});
		expect(value.repeatToolCallGuard).toBeUndefined();
		expect(value.repeatReasoningGuard).toBeUndefined();
		expect(value.repeatSingleTurnGuard).toBeUndefined();
	});

	it.each([
		["repeatCallGuard", "repeatToolCallGuard"],
		["repeatReasoningGuard", "repeatReasoningGuard"],
		["repeatSingleTurnGuard", "repeatSingleTurnGuard"],
	] as const)("reads tools.%s independently", async (jsonKey, settingKey) => {
		expect((await settings({ tools: { [jsonKey]: false } }))[settingKey]).toBe(false);
		expect((await settings({ tools: { [jsonKey]: true } }))[settingKey]).toBe(true);
	});

	it("does not disable the other guards when tools.repeatCallGuard is false", async () => {
		const value = await settings({
			tools: { repeatCallGuard: false, repeatReasoningGuard: true, repeatSingleTurnGuard: true },
		});
		expect(value).toMatchObject({
			repeatToolCallGuard: false,
			repeatReasoningGuard: true,
			repeatSingleTurnGuard: true,
		});
	});

	it("keeps the approval table and sibling guard settings it shares with", async () => {
		const value = await settings({
			tools: {
				approval: { preset: "ask" },
				repeatCallGuard: false,
				repeatReasoningGuard: false,
				repeatSingleTurnGuard: false,
			},
		});
		expect(value).toMatchObject({
			permissionPreset: "ask",
			repeatToolCallGuard: false,
			repeatReasoningGuard: false,
			repeatSingleTurnGuard: false,
		});
	});

	it("round-trips all three guards and clears them independently", async () => {
		const { manager, path } = await loadManager({
			tools: { repeatCallGuard: false, repeatReasoningGuard: false, repeatSingleTurnGuard: false },
		});
		manager.setEffectiveStepSettings({ repeatReasoningGuard: true });
		expect(JSON.parse(readFileSync(path, "utf8")).tools).toMatchObject({
			repeatCallGuard: false,
			repeatReasoningGuard: true,
			repeatSingleTurnGuard: false,
		});

		manager.setEffectiveStepSettings({ repeatSingleTurnGuard: undefined });
		const savedTools = JSON.parse(readFileSync(path, "utf8")).tools;
		expect(savedTools).toMatchObject({ repeatCallGuard: false, repeatReasoningGuard: true });
		expect(savedTools).not.toHaveProperty("repeatSingleTurnGuard");
		expect(manager.getStepSettings()).toMatchObject({
			repeatToolCallGuard: false,
			repeatReasoningGuard: true,
		});
		expect(manager.getStepSettings().repeatSingleTurnGuard).toBeUndefined();
	});

	it("ignores non-boolean guard values while loading", async () => {
		const value = await settings({
			tools: { repeatCallGuard: "false", repeatReasoningGuard: 0, repeatSingleTurnGuard: null },
		});
		expect(value.repeatToolCallGuard).toBeUndefined();
		expect(value.repeatReasoningGuard).toBeUndefined();
		expect(value.repeatSingleTurnGuard).toBeUndefined();
	});

	it.each(["repeatToolCallGuard", "repeatReasoningGuard", "repeatSingleTurnGuard"] as const)(
		"rejects a non-boolean %s patch",
		async (key) => {
			const { manager } = await loadManager({});
			expect(() => manager.setEffectiveStepSettings({ [key]: "false" } as never)).toThrow(key);
		},
	);
});
