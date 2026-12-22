import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model } from "@step-harness/providers";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI, ExtensionContext } from "../src/core/extensions/types.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { InMemoryCodingAgentModelsStore } from "../src/core/models-store.ts";
import { configLiteral, resolveConfigValue } from "../src/core/resolve-config-value.ts";
import { createStepExtension } from "../src/features/step.ts";
import {
	createStepProviderConfig,
	loadStepCatalog,
	STEP_API_PROVIDER_ID,
	STEP_PROVIDER_ID,
	STEP_STATIC_REFRESH_TOKEN,
	type StepModelConfig,
} from "../src/features/step-provider/index.ts";
import { STEP_DEFAULT_MODEL } from "../src/step/defaults.ts";

const base = "https://api.example.test";

function m(id: string): StepModelConfig {
	return {
		id,
		name: id,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 16_384,
	};
}

const roots: string[] = [];

async function fixture(models?: unknown): Promise<{ authPath: string; modelsPath: string | null }> {
	const root = await mkdtemp(join(tmpdir(), "step-provider-official-"));
	roots.push(root);
	const authPath = join(root, "auth.json");
	await writeFile(
		authPath,
		JSON.stringify({
			[STEP_PROVIDER_ID]: {
				type: "oauth",
				access: "plan-key",
				refresh: STEP_STATIC_REFRESH_TOKEN,
				expires: Number.MAX_SAFE_INTEGER,
			},
		}),
	);
	if (models === undefined) return { authPath, modelsPath: null };
	const modelsPath = join(root, "models.json");
	await writeFile(modelsPath, JSON.stringify(models));
	return { authPath, modelsPath };
}

async function createRuntime(paths: { authPath: string; modelsPath: string | null }): Promise<ModelRuntime> {
	return ModelRuntime.create({
		authPath: paths.authPath,
		modelsPath: paths.modelsPath,
		modelsStore: new InMemoryCodingAgentModelsStore(),
		refreshOnCreate: false,
	});
}

function apiKeyConfig(apiKey: string) {
	return createStepProviderConfig({
		providerId: STEP_API_PROVIDER_ID,
		name: "API Key",
		apiBaseUrl: `${base}/v1`,
		apiKey,
		catalog: [m("step-x")],
		mergeModelsJson: false,
	});
}

afterEach(async () => {
	vi.restoreAllMocks();
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe("official Step providers", () => {
	it("configLiteral round-trips keys with $ and !", () => {
		for (const x of ["abc", "a$b", "!cmd", "$HOME", "a!b"]) {
			expect(resolveConfigValue(configLiteral(x))).toBe(x);
		}
	});

	it("a fixed key keys requests and discovery for a provider without a stored credential", async () => {
		const runtime = await createRuntime(await fixture());
		const config = apiKeyConfig("picked");
		runtime.registerProvider(STEP_API_PROVIDER_ID, config);

		const snapshot = runtime.getAvailableSnapshot().map((model) => `${model.provider}/${model.id}`);
		expect(snapshot).toContain("step-api/step-x");
		const model = runtime.getModel(STEP_API_PROVIDER_ID, "step-x");
		expect(model).toBeDefined();
		expect((await runtime.getAuth(model!))?.auth.apiKey).toBe("picked");
		expect(config.oauth).toBeUndefined();
		expect(config.refreshModels).toBeUndefined();
	});

	it("re-registering with another key changes the next request's key and keeps the catalog", async () => {
		const runtime = await createRuntime(await fixture());
		runtime.registerProvider(STEP_API_PROVIDER_ID, apiKeyConfig("picked"));
		const count = runtime.getModels(STEP_API_PROVIDER_ID).length;
		expect(count).toBe(1);

		runtime.registerProvider(STEP_API_PROVIDER_ID, apiKeyConfig("second"));
		const model = runtime.getModel(STEP_API_PROVIDER_ID, "step-x");
		expect((await runtime.getAuth(model!))?.auth.apiKey).toBe("second");
		expect(runtime.getModels(STEP_API_PROVIDER_ID)).toHaveLength(count);
	});

	it("mergeModelsJson false ignores a same-id models.json declaration", async () => {
		const runtime = await createRuntime(
			await fixture({
				providers: {
					[STEP_API_PROVIDER_ID]: {
						api: "openai-completions",
						baseUrl: "https://user.example.test/v1",
						apiKey: "user",
						models: [{ id: "user-model" }],
					},
				},
			}),
		);
		runtime.registerProvider(STEP_API_PROVIDER_ID, apiKeyConfig("picked"));

		const snapshot = runtime.getAvailableSnapshot().map((model) => `${model.provider}/${model.id}`);
		expect(snapshot).not.toContain("step-api/user-model");
		expect(snapshot).toContain("step-api/step-x");
		const model = runtime.getModel(STEP_API_PROVIDER_ID, "step-x");
		expect((await runtime.getAuth(model!))?.auth.apiKey).toBe("picked");
	});

	it("without the new options the config is unchanged", () => {
		const config = createStepProviderConfig({});
		expect(config.oauth).toBeDefined();
		expect(config.refreshModels).toBeDefined();
		expect(config.mergeModelsJson).toBe(true);
	});

	it("loadStepCatalog puts the product default first", async () => {
		const fetchStub = vi.fn(
			async () => new Response(JSON.stringify({ data: [{ id: "step-a" }, { id: STEP_DEFAULT_MODEL }] })),
		);
		const catalog = await loadStepCatalog({
			apiBaseUrl: base,
			apiKey: "k",
			fetch: fetchStub as unknown as typeof fetch,
		});
		expect(catalog[0]?.id).toBe(STEP_DEFAULT_MODEL);
		expect(catalog.map((model) => model.id)).toEqual([STEP_DEFAULT_MODEL, "step-a"]);
	});

	it("effort discovery also enriches step-api models", async () => {
		const on = vi.fn();
		createStepExtension({ stepProvider: () => false, permission: { env: {} } })({
			registerProvider: vi.fn(),
			registerCommand: vi.fn(),
			sendUserMessage: vi.fn(),
			on,
			setThinkingLevel: vi.fn(),
			getThinkingLevel: () => "medium",
		} as unknown as ExtensionAPI);
		const model: Model<Api> = {
			id: "step-x",
			name: "step-x",
			api: "openai-completions",
			provider: STEP_API_PROVIDER_ID,
			baseUrl: `${base}/v1`,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 16_384,
		};
		const fetchMock = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async () => new Response(JSON.stringify({ reasoning_effort_support_list: ["low"] })));
		const ctx = {
			model,
			modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "picked" }) },
		} as unknown as ExtensionContext;
		await on.mock.calls.find(([name]) => name === "model_select")![1](
			{ type: "model_select", model, source: "set" },
			ctx,
		);
		await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
		expect(String(fetchMock.mock.calls[0]?.[0])).toBe(`${base}/v1/models/step-x`);
	});
});
