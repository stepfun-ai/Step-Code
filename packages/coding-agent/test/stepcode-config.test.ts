import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { ExtensionAPI, ProviderModelConfig } from "../src/core/extensions/types.ts";
import { createStepSettingsManager } from "../src/step/settings-manager.ts";
import {
	applyStepCodeConfigDefaults,
	createStepCodeProviderInlineExtension,
	decorateStepCodeSettingsManager,
	loadStepCodeConfig,
} from "../src/step/stepcode-config.ts";

const roots: string[] = [];

afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("StepCode config compatibility", () => {
	test("loads providers, active model, tokens, and injected endpoint values", async () => {
		const root = await mkdtemp(join(tmpdir(), "stepcode-config-"));
		roots.push(root);
		const configPath = join(root, "config.json");
		await writeFile(
			configPath,
			JSON.stringify({
				providers: {
					"stepcode-anthropic": {
						api: "anthropic-messages",
						baseUrl: "https://config.example/v1",
						models: [
							{
								id: "water18",
								model: "water18-wire",
								reasoning: true,
								tokens: { maxContext: 1_000_000, maxOutput: 64_000 },
							},
						],
					},
				},
				activeModel: "water18",
			}),
		);

		const config = await loadStepCodeConfig(
			{
				STEPCODE_CONFIG_PATH: configPath,
				STEP_BASE_URL: "https://env.example/v1",
				STEP_API_KEY: "test-key",
				STEP_MAX_CONTEXT_TOKENS: "900000",
				STEP_MAX_OUTPUT_TOKENS: "32000",
			},
			root,
		);
		const provider = config?.providers[0];
		const model = provider?.config.models?.[0];
		expect(config).toMatchObject({ defaultProvider: "stepcode-anthropic", defaultModel: "water18-wire" });
		expect(provider?.id).toBe("stepcode-anthropic");
		expect(provider?.config.api).toBe("anthropic-messages");
		expect(provider?.config.apiKey).toBe("$STEP_API_KEY");
		expect(provider?.config.baseUrl).toBe("https://env.example");
		expect(model).toMatchObject({
			id: "water18-wire",
			name: "water18",
			reasoning: true,
			contextWindow: 900_000,
			maxTokens: 32_000,
			baseUrl: "https://env.example",
		});
	});

	test("supports the STEPCODE_CONFIG_PATH alias and explicit launch overrides", async () => {
		const root = await mkdtemp(join(tmpdir(), "stepcode-config-"));
		roots.push(root);
		const configPath = join(root, "config.json");
		await writeFile(
			configPath,
			JSON.stringify({
				providers: {
					proxy: {
						api: "responses",
						baseUrl: "https://proxy.example/v1",
						models: [{ id: "fast" }, { id: "disabled", reasoning: false }],
					},
				},
				activeModel: "fast",
			}),
		);
		const config = await loadStepCodeConfig({ STEPCODE_CONFIG_PATH: configPath }, root);
		expect(config).toMatchObject({ defaultProvider: "proxy", defaultModel: "fast" });
		expect(config?.providers[0]?.config.api).toBe("openai-responses");
		expect(config?.providers[0]?.config.models).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: "fast", reasoning: true }),
				expect.objectContaining({ id: "disabled", reasoning: false }),
			]),
		);
		expect(applyStepCodeConfigDefaults(["--print", "hello"], config, {})).toEqual([
			"--print",
			"hello",
			"--provider",
			"proxy",
			"--model",
			"fast",
		]);
		expect(applyStepCodeConfigDefaults(["--model", "explicit"], config, {})).toEqual(["--model", "explicit"]);
	});

	test("registers normalized providers through a hidden inline extension", async () => {
		const config = {
			path: "/tmp/stepcode-config.json",
			providers: [
				{
					id: "proxy",
					config: {
						api: "openai-responses",
						baseUrl: "https://proxy.example/v1",
						apiKey: "$STEP_API_KEY",
						models: [],
					},
				},
			],
			defaultModel: "fast",
		};
		const registerProvider = vi.fn();
		const extension = createStepCodeProviderInlineExtension(config);
		const factory = typeof extension === "function" ? extension : extension.factory;
		factory({ registerProvider } as unknown as ExtensionAPI);
		expect(typeof extension === "function" ? undefined : extension.hidden).toBe(true);
		expect(registerProvider).toHaveBeenCalledWith("proxy", config.providers[0].config);
	});

	test("supports the legacy agentModels shape", async () => {
		const root = await mkdtemp(join(tmpdir(), "stepcode-config-"));
		roots.push(root);
		const configPath = join(root, "config.json");
		await writeFile(
			configPath,
			JSON.stringify({
				model: "legacy-model",
				modelSupportApis: [{ id: "chat" }],
				agentModels: { stepcode: { model: "stepcode-model", modelSupportApis: [{ id: "claude_native" }] } },
			}),
		);
		const config = await loadStepCodeConfig(
			{ STEPCODE_CONFIG_PATH: configPath, STEP_BASE_URL: "https://proxy.example/v1" },
			root,
		);
		expect(config).toMatchObject({ defaultProvider: "stepcode", defaultModel: "stepcode-model" });
		expect(config?.providers[0]?.config.api).toBe("anthropic-messages");
	});

	test("accepts defaultProvider/defaultModel aliases", async () => {
		const root = await mkdtemp(join(tmpdir(), "stepcode-config-"));
		roots.push(root);
		const configPath = join(root, "config.json");
		await writeFile(
			configPath,
			JSON.stringify({
				providers: {
					proxy: {
						api: "chat",
						baseUrl: "https://proxy.example/v1",
						models: [{ id: "first" }, { id: "selected" }],
					},
				},
				defaultProvider: "proxy",
				defaultModel: "selected",
			}),
		);
		const config = await loadStepCodeConfig({ STEPCODE_CONFIG_PATH: configPath }, root);
		expect(config).toMatchObject({ defaultProvider: "proxy", defaultModel: "selected" });
	});

	test("reads and writes the subagent background settings in the injected config", async () => {
		const root = await mkdtemp(join(tmpdir(), "stepcode-config-subagent-"));
		roots.push(root);
		const configPath = join(root, "stepcode", "config.json");
		const agentDir = join(root, "stepcode", "agent");
		const projectDir = join(root, "project");
		await mkdir(agentDir, { recursive: true });
		await mkdir(projectDir, { recursive: true });
		await writeFile(
			configPath,
			JSON.stringify({
				providers: { p: { api: "anthropic-messages", baseUrl: "https://proxy.example/v1", models: [{ id: "m" }] } },
				activeModel: "m",
				subagent: { background: false, backgroundTimeoutSeconds: 900 },
			}),
		);
		const config = await loadStepCodeConfig({ STEPCODE_CONFIG_PATH: configPath }, root);
		const manager = decorateStepCodeSettingsManager(createStepSettingsManager(projectDir, agentDir), config!);
		expect(manager.getStepSettings()).toMatchObject({
			subagentBackground: false,
			subagentBackgroundTimeoutSeconds: 900,
		});

		manager.setEffectiveStepSettings({ ...manager.getStepSettings(), subagentBackgroundTimeoutSeconds: 1_800 });
		const saved = JSON.parse(readFileSync(configPath, "utf8")) as { subagent: Record<string, unknown> };
		expect(saved.subagent).toEqual({ background: false, backgroundTimeoutSeconds: 1_800 });
		expect(() =>
			manager.setEffectiveStepSettings({ ...manager.getStepSettings(), subagentBackgroundTimeoutSeconds: 10 }),
		).toThrow(/subagentBackgroundTimeoutSeconds/u);
	});

	test("reads and writes the subagent max_concurrency in the injected config", async () => {
		const root = await mkdtemp(join(tmpdir(), "stepcode-config-subagent-concurrency-"));
		roots.push(root);
		const configPath = join(root, "stepcode", "config.json");
		const agentDir = join(root, "stepcode", "agent");
		const projectDir = join(root, "project");
		await mkdir(agentDir, { recursive: true });
		await mkdir(projectDir, { recursive: true });
		await writeFile(
			configPath,
			JSON.stringify({
				providers: { p: { api: "anthropic-messages", baseUrl: "https://proxy.example/v1", models: [{ id: "m" }] } },
				activeModel: "m",
				subagent: { maxConcurrency: 12 },
			}),
		);
		const config = await loadStepCodeConfig({ STEPCODE_CONFIG_PATH: configPath }, root);
		const manager = decorateStepCodeSettingsManager(createStepSettingsManager(projectDir, agentDir), config!);
		expect(manager.getStepSettings()).toMatchObject({ subagentMaxConcurrency: 12 });

		manager.setEffectiveStepSettings({ ...manager.getStepSettings(), subagentMaxConcurrency: 16 });
		const saved = JSON.parse(readFileSync(configPath, "utf8")) as { subagent: Record<string, unknown> };
		expect(saved.subagent).toEqual({ maxConcurrency: 16 });
		expect(() =>
			manager.setEffectiveStepSettings({ ...manager.getStepSettings(), subagentMaxConcurrency: 0 }),
		).toThrow(/subagentMaxConcurrency/u);
	});

	test("ignores an invalid subagent max_concurrency in the injected config", async () => {
		const root = await mkdtemp(join(tmpdir(), "stepcode-config-subagent-concurrency-bad-"));
		roots.push(root);
		const configPath = join(root, "config.json");
		const agentDir = join(root, "agent");
		await mkdir(agentDir, { recursive: true });
		await writeFile(
			configPath,
			JSON.stringify({
				providers: { p: { api: "anthropic-messages", baseUrl: "https://proxy.example/v1", models: [{ id: "m" }] } },
				activeModel: "m",
				subagent: { maxConcurrency: 2.5 },
			}),
		);
		const config = await loadStepCodeConfig({ STEPCODE_CONFIG_PATH: configPath }, root);
		const manager = decorateStepCodeSettingsManager(createStepSettingsManager(root, agentDir), config!);
		expect(manager.getStepSettings().subagentMaxConcurrency).toBeUndefined();
		// The ignored value must surface as a settings warning naming the JSON key,
		// not fail silently and not point the user at the TOML key.
		const errors = manager.drainErrors();
		expect(errors.some((entry) => /subagent\.maxConcurrency/u.test(entry.error.message))).toBe(true);
		expect(errors.some((entry) => entry.path === configPath)).toBe(true);
		expect(manager.drainErrors()).toEqual([]);
	});

	test("drops stale max_concurrency warnings on reload", async () => {
		const root = await mkdtemp(join(tmpdir(), "stepcode-config-subagent-concurrency-reload-"));
		roots.push(root);
		const configPath = join(root, "config.json");
		const agentDir = join(root, "agent");
		await mkdir(agentDir, { recursive: true });
		const write = (maxConcurrency: number) =>
			writeFile(
				configPath,
				JSON.stringify({
					providers: {
						p: { api: "anthropic-messages", baseUrl: "https://proxy.example/v1", models: [{ id: "m" }] },
					},
					activeModel: "m",
					subagent: { maxConcurrency },
				}),
			);
		await write(2.5);
		const config = await loadStepCodeConfig({ STEPCODE_CONFIG_PATH: configPath }, root);
		const manager = decorateStepCodeSettingsManager(createStepSettingsManager(root, agentDir), config!);
		expect(manager.drainErrors()).toHaveLength(1);

		await write(12);
		await manager.reload();
		// The fixed value produces no new diagnostics, and the old one is gone.
		expect(manager.drainErrors()).toEqual([]);
		expect(manager.getStepSettings().subagentMaxConcurrency).toBe(12);
	});

	test("warns about an invalid subagent timeout in the injected config", async () => {
		const root = await mkdtemp(join(tmpdir(), "stepcode-config-subagent-bad-"));
		roots.push(root);
		const configPath = join(root, "config.json");
		const agentDir = join(root, "agent");
		await mkdir(agentDir, { recursive: true });
		await writeFile(
			configPath,
			JSON.stringify({
				providers: { p: { api: "anthropic-messages", baseUrl: "https://proxy.example/v1", models: [{ id: "m" }] } },
				activeModel: "m",
				subagent: { backgroundTimeoutSeconds: 5 },
			}),
		);
		const config = await loadStepCodeConfig({ STEPCODE_CONFIG_PATH: configPath }, root);
		const manager = decorateStepCodeSettingsManager(createStepSettingsManager(root, agentDir), config!);
		expect(manager.getStepSettings().subagentBackgroundTimeoutSeconds).toBeUndefined();
		// The two adjacent keys behave the same way: an ignored value is a warning.
		expect(
			manager.drainErrors().some((entry) => /subagent\.backgroundTimeoutSeconds/u.test(entry.error.message)),
		).toBe(true);
	});

	test("keeps StepCode model and permission reads and writes in the injected config", async () => {
		const root = await mkdtemp(join(tmpdir(), "stepcode-config-authority-"));
		roots.push(root);
		const configPath = join(root, "stepcode", "config.json");
		const agentDir = join(root, "stepcode", "agent");
		const projectDir = join(root, "project");
		await mkdir(join(root, "stepcode"), { recursive: true });
		await mkdir(agentDir, { recursive: true });
		await mkdir(projectDir, { recursive: true });
		await writeFile(
			join(agentDir, "settings.json"),
			JSON.stringify({ defaultProvider: "step", defaultModel: "step-3.7-flash" }),
		);
		await writeFile(
			configPath,
			JSON.stringify({
				providers: {
					"stepcode-anthropic": {
						api: "anthropic-messages",
						baseUrl: "https://proxy.example/v1",
						models: [{ id: "water18-new" }],
					},
					"stepcode-responses": {
						api: "openai-responses",
						baseUrl: "https://proxy.example/v1",
						models: [{ id: "step-responses-preview", model: "step-5-preview" }],
					},
				},
				activeModel: "water18-new",
				tools: { approval: { mode: "auto", nonInteractive: "allow", autoResume: false } },
			}),
		);

		const config = await loadStepCodeConfig({ STEPCODE_CONFIG_PATH: configPath }, root);
		const manager = decorateStepCodeSettingsManager(createStepSettingsManager(projectDir, agentDir), config!);
		expect(manager.getDefaultProvider()).toBe("stepcode-anthropic");
		expect(manager.getDefaultModel()).toBe("water18-new");
		expect(manager.getStepSettings()).toEqual({
			permissionPreset: "ask",
			approvalMode: "confirm",
			nonInteractiveApproval: "deny",
			autoResume: false,
		});

		manager.setDefaultModelAndProvider("stepcode-responses", "step-5-preview");
		manager.setEffectiveStepSettings({
			permissionPreset: "ask",
			approvalMode: "confirm",
			nonInteractiveApproval: "deny",
			autoResume: false,
		});

		const saved = JSON.parse(readFileSync(configPath, "utf8")) as {
			activeModel: string;
			tools: { approval: Record<string, unknown> };
		};
		expect(saved.activeModel).toBe("step-responses-preview");
		expect(saved.tools.approval).toMatchObject({
			preset: "ask",
			mode: "confirm",
			nonInteractive: "deny",
			autoResume: false,
		});
		expect(manager.getDefaultProvider()).toBe("stepcode-responses");
		expect(manager.getDefaultModel()).toBe("step-5-preview");
		expect(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"))).toEqual({
			defaultProvider: "step",
			defaultModel: "step-3.7-flash",
		});
		expect(existsSync(join(agentDir, "step-settings.json"))).toBe(false);

		const restartedConfig = await loadStepCodeConfig({ STEPCODE_CONFIG_PATH: configPath }, root);
		const restartedManager = decorateStepCodeSettingsManager(
			createStepSettingsManager(projectDir, agentDir),
			restartedConfig!,
		);
		expect(restartedManager.getDefaultProvider()).toBe("stepcode-responses");
		expect(restartedManager.getDefaultModel()).toBe("step-5-preview");
		expect(restartedManager.getStepSettings()).toEqual({
			permissionPreset: "ask",
			approvalMode: "confirm",
			nonInteractiveApproval: "deny",
			autoResume: false,
		});
	});

	test.each(["bypass", "autopilot", "read-only"])(
		"resets legacy %s in an injected config before a new selection",
		async (preset) => {
			const root = await mkdtemp(join(tmpdir(), "stepcode-permission-migration-"));
			roots.push(root);
			const configPath = join(root, "config.json");
			await writeFile(
				configPath,
				JSON.stringify({
					providers: {
						test: { api: "openai-completions", baseUrl: "https://example.invalid/v1", models: [{ id: "test" }] },
					},
					tools: {
						approval: {
							preset,
							mode: "auto",
							nonInteractive: "allow",
							autoResume: true,
							fullAccessAcknowledged: true,
						},
					},
				}),
			);
			const config = await loadStepCodeConfig({ STEPCODE_CONFIG_PATH: configPath }, root);
			const manager = decorateStepCodeSettingsManager(createStepSettingsManager(root, join(root, "agent")), config!);
			expect(manager.getStepSettings()).toEqual({
				permissionPreset: "ask",
				approvalMode: "confirm",
				nonInteractiveApproval: "deny",
				autoResume: false,
			});
			manager.setEffectiveStepSettings({
				permissionPreset: "full-access",
				approvalMode: "auto",
				nonInteractiveApproval: "allow",
				autoResume: true,
				fullAccessAcknowledged: true,
			});
			const reloaded = await loadStepCodeConfig({ STEPCODE_CONFIG_PATH: configPath }, root);
			const next = decorateStepCodeSettingsManager(createStepSettingsManager(root, join(root, "agent")), reloaded!);
			expect(next.getStepSettings()).toEqual({
				permissionPreset: "full-access",
				approvalMode: "auto",
				nonInteractiveApproval: "allow",
				autoResume: true,
				fullAccessAcknowledged: true,
			});
		},
	);

	test("round-trips the Full Access risk acknowledgment through the injected config", async () => {
		const root = await mkdtemp(join(tmpdir(), "stepcode-config-"));
		roots.push(root);
		const projectDir = join(root, "project");
		const agentDir = join(root, "agent");
		await Promise.all([mkdir(projectDir, { recursive: true }), mkdir(agentDir, { recursive: true })]);
		const configPath = join(root, "config.json");
		await writeFile(
			configPath,
			JSON.stringify({
				providers: {
					"stepcode-anthropic": {
						api: "anthropic-messages",
						baseUrl: "https://config.example/v1",
						models: [{ id: "water18" }],
					},
				},
				activeModel: "water18",
				tools: { approval: { preset: "full-access", fullAccessAcknowledged: true } },
			}),
		);

		const config = await loadStepCodeConfig({ STEPCODE_CONFIG_PATH: configPath }, root);
		const manager = decorateStepCodeSettingsManager(createStepSettingsManager(projectDir, agentDir), config!);
		expect(manager.getStepSettings()).toEqual({
			permissionPreset: "full-access",
			fullAccessAcknowledged: true,
		});

		manager.setEffectiveStepSettings({ fullAccessAcknowledged: false });
		const saved = JSON.parse(readFileSync(configPath, "utf8")) as {
			tools: { approval: Record<string, unknown> };
		};
		expect(saved.tools.approval).toMatchObject({ fullAccessAcknowledged: false });

		const restarted = await loadStepCodeConfig({ STEPCODE_CONFIG_PATH: configPath }, root);
		const restartedManager = decorateStepCodeSettingsManager(
			createStepSettingsManager(projectDir, agentDir),
			restarted!,
		);
		expect(restartedManager.getStepSettings().fullAccessAcknowledged).toBe(false);
	});

	test("defaults omitted vision metadata to text input and honors explicit capabilities", async () => {
		const root = await mkdtemp(join(tmpdir(), "stepcode-config-"));
		roots.push(root);
		const configPath = join(root, "config.json");
		await writeFile(
			configPath,
			JSON.stringify({
				providers: {
					"stepcode-anthropic": {
						api: "anthropic-messages",
						baseUrl: "https://config.example",
						models: [
							{ id: "omitted" },
							{ id: "opted-out", supportsVision: false },
							{ id: "declared", supportsVision: true },
							{ id: "explicit", input: ["text"] },
							{ id: "explicit-vision", input: ["text", "image"] },
							{ id: "discovered-vision", enable_vision_input: true },
							{ id: "discovered-text", enable_vision_input: false },
						],
					},
				},
			}),
		);

		const config = await loadStepCodeConfig({ STEPCODE_CONFIG_PATH: configPath }, root);
		const models = config?.providers[0]?.config.models ?? [];
		const inputOf = (id: string) => models.find((model) => model.id === id)?.input;
		expect(inputOf("omitted")).toEqual(["text"]);
		expect(inputOf("opted-out")).toEqual(["text"]);
		expect(inputOf("declared")).toEqual(["text", "image"]);
		expect(inputOf("explicit")).toEqual(["text"]);
		expect(inputOf("explicit-vision")).toEqual(["text", "image"]);
		expect(inputOf("discovered-vision")).toEqual(["text", "image"]);
		expect(inputOf("discovered-text")).toEqual(["text"]);
	});
});

describe("StepCode config anthropic-messages thinking contract", () => {
	async function loadAnthropicModels(models: unknown[]): Promise<Record<string, ProviderModelConfig>> {
		const root = await mkdtemp(join(tmpdir(), "stepcode-builtin-"));
		roots.push(root);
		const configPath = join(root, "config.json");
		await writeFile(
			configPath,
			JSON.stringify({
				baseUrl: "https://models-proxy.example/v1",
				providers: { "stepcode-anthropic": { api: "anthropic-messages", models } },
			}),
		);
		const config = await loadStepCodeConfig({ STEPCODE_CONFIG_PATH: configPath }, root);
		const byId = new Map<string, ProviderModelConfig>();
		for (const model of config?.providers[0]?.config.models ?? []) {
			byId.set(model.id, model);
		}
		return Object.fromEntries(byId);
	}

	// The Step-only build has no built-in catalog to inherit from; an
	// anthropic-messages entry that needs adaptive thinking must declare its own
	// `compat.forceAdaptiveThinking` and `thinkingLevelMap`.
	test("an entry without a declared contract inherits nothing", async () => {
		const models = await loadAnthropicModels([{ id: "step-5-preview" }]);
		expect(models["step-5-preview"]).not.toHaveProperty("compat");
		expect(models["step-5-preview"]).not.toHaveProperty("thinkingLevelMap");
	});

	test("preserves a declared forceAdaptiveThinking flag", async () => {
		const models = await loadAnthropicModels([{ id: "step-5-preview", compat: { forceAdaptiveThinking: true } }]);
		expect(models["step-5-preview"]).toMatchObject({ compat: { forceAdaptiveThinking: true } });
	});

	test("preserves a declared thinking level map", async () => {
		const models = await loadAnthropicModels([
			{ id: "step-5-preview", thinkingLevelMap: { off: "none", medium: "medium" } },
		]);
		expect(models["step-5-preview"]).toMatchObject({ thinkingLevelMap: { off: "none", medium: "medium" } });
	});

	test("reads no compat for a non-anthropic wire dialect", async () => {
		const models = await loadAnthropicModels([
			{ id: "step-5-preview", api: "openai-completions", compat: { forceAdaptiveThinking: true } },
		]);
		expect(models["step-5-preview"]).not.toHaveProperty("compat");
	});

	test("keeps sibling compat keys", async () => {
		const models = await loadAnthropicModels([
			{
				id: "step-5-preview",
				compat: { forceAdaptiveThinking: true, allowEmptySignature: true, supportsTemperature: false },
			},
		]);
		expect(models["step-5-preview"]?.compat).toEqual({
			forceAdaptiveThinking: true,
			allowEmptySignature: true,
			supportsTemperature: false,
		});
	});

	test("ignores a non-boolean compat flag", async () => {
		const models = await loadAnthropicModels([{ id: "step-5-preview", compat: { forceAdaptiveThinking: "yes" } }]);
		expect(models["step-5-preview"]).not.toHaveProperty("compat");
	});

	test("drops non-flag compat keys such as `allowedFallbackModels`", async () => {
		const models = await loadAnthropicModels([
			{
				id: "step-5-preview",
				compat: {
					allowedFallbackModels: [{ provider: "step", model: "step-5-preview", cost: { input: 5, output: 25 } }],
				},
			},
		]);
		expect(models["step-5-preview"]).not.toHaveProperty("compat");
	});
});
