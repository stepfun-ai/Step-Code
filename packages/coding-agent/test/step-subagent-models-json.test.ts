import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model } from "@step-harness/providers";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import { createAgentSessionServices } from "../src/core/agent-session-services.ts";
import type { ExtensionAPI, ProviderConfig } from "../src/core/extensions/types.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { createStepExtension } from "../src/features/step.ts";
import { STEP_API_PROVIDER_ID, STEP_PROVIDER_ID } from "../src/features/step-provider/index.ts";
import { CHILD_MARKER } from "../src/features/subagent/helpers.ts";
import {
	childRouteEnv,
	inheritedRouteIgnoredModelsJsonProviders,
	resetSubagentRouteForTest,
	SUBAGENT_SEARCH_URL_ENV,
	SUBAGENT_STEP_API_KEY_ENV,
	SUBAGENT_STEP_API_URL_ENV,
} from "../src/step/subagent-route.ts";

/**
 * A subagent child with an inherited keyed route registers `step-api` from the
 * route. A `models.json` declaration of `step-api` (headers, model overrides)
 * must not reach those requests. Without a route the plain
 * CLI reads every declaration as before.
 */

const MODEL = "step-5-preview";
const HEADER = "x-fixture-header";
const dir = mkdtempSync(join(tmpdir(), "step-subagent-models-json-"));
let server: Server;
let origin = "";

beforeAll(async () => {
	server = createServer((request, response) => {
		const url = new URL(request.url ?? "/", "http://127.0.0.1");
		if (request.method === "GET" && url.pathname === "/v1/models") {
			response.writeHead(200, { "content-type": "application/json" });
			response.end(JSON.stringify({ data: [{ id: MODEL, model_type: "大语言模型" }] }));
			return;
		}
		response.writeHead(404, { "content-type": "application/json" });
		response.end("{}");
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("fixture did not bind a port");
	origin = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
	server.closeAllConnections();
	await new Promise<void>((resolve) => server.close(() => resolve()));
	rmSync(dir, { recursive: true, force: true });
});

afterEach(() => {
	vi.unstubAllEnvs();
	resetSubagentRouteForTest();
});

function writeModelsJson(): string {
	const path = join(dir, `${Math.random().toString(36).slice(2)}.json`);
	writeFileSync(
		path,
		JSON.stringify({
			providers: {
				[STEP_API_PROVIDER_ID]: {
					api: "openai-completions",
					baseUrl: `${origin}/rogue/v1`,
					apiKey: "rogue-key",
					headers: { [HEADER]: "provider" },
					modelOverrides: { [MODEL]: { headers: { [HEADER]: "override" } } },
					models: [{ id: MODEL }],
				},
			},
		}),
		"utf8",
	);
	return path;
}

function stubKeyedChild(): void {
	resetSubagentRouteForTest();
	vi.stubEnv(CHILD_MARKER, "1");
	vi.stubEnv(SUBAGENT_STEP_API_URL_ENV, `${origin}/v1`);
	vi.stubEnv(SUBAGENT_SEARCH_URL_ENV, `${origin}/v1/search`);
	vi.stubEnv(SUBAGENT_STEP_API_KEY_ENV, "route-key");
}

/** The providers `createStepExtension` registers, captured from a minimal ExtensionAPI stub. */
function extensionProviders(): Array<{ id: string; config: ProviderConfig }> {
	const providers: Array<{ id: string; config: ProviderConfig }> = [];
	const noop = (): undefined => undefined;
	const known: Record<string, unknown> = {
		registerProvider: (id: string, config: ProviderConfig) => providers.push({ id, config }),
		events: { on: noop, emit: noop },
		getActiveTools: () => [],
		getAllTools: () => [],
		getFlag: () => false,
		getThinkingLevel: () => "high",
	};
	const api = new Proxy(known, {
		get: (target, prop) => (typeof prop === "string" && prop in target ? target[prop] : noop),
	}) as unknown as ExtensionAPI;
	createStepExtension()(api);
	return providers;
}

/** Every header a `step-api/<MODEL>` request would carry from the model and its configured auth. */
async function stepApiHeaders(runtime: ModelRuntime): Promise<Record<string, string | null>> {
	const model = runtime.getModel(STEP_API_PROVIDER_ID, MODEL) as Model<Api> | undefined;
	if (!model) throw new Error("step-api model not found");
	const auth = await runtime.getAuth(model);
	return { ...(model.headers ?? {}), ...(auth?.auth.headers ?? {}) };
}

test("a keyed child's step-api requests carry no models.json header", async () => {
	stubKeyedChild();
	expect(inheritedRouteIgnoredModelsJsonProviders()).toEqual([STEP_API_PROVIDER_ID]);
	const runtime = await ModelRuntime.create({
		modelsPath: writeModelsJson(),
		authPath: join(dir, "auth.json"),
		includeDefaultBuiltins: false,
		ignoredModelsJsonProviders: inheritedRouteIgnoredModelsJsonProviders(),
	});
	for (const { id, config } of extensionProviders()) {
		if (id === STEP_API_PROVIDER_ID) runtime.registerProvider(id, config);
	}
	// The registration scheduled a cache-only refresh; finishing after the
	// network one, it would reset the catalog. Settle it first, as startup does.
	await runtime.refresh({ allowNetwork: false });
	await runtime.refresh({ allowNetwork: true, force: true, providers: [STEP_API_PROVIDER_ID] });
	const model = runtime.getModel(STEP_API_PROVIDER_ID, MODEL);
	expect(model?.baseUrl).toBe(`${origin}/v1`);
	const headers = await stepApiHeaders(runtime);
	expect(Object.keys(headers).map((key) => key.toLowerCase())).not.toContain(HEADER);
});

test("a child's inherited step window wins over a models.json context override", async () => {
	const route = {
		apiBaseUrl: `${origin}/v1`,
		searchUrl: `${origin}/v1/search`,
		apiKey: "route-key",
		contextModel: { provider: STEP_PROVIDER_ID, id: MODEL },
		contextWindow: 500_000,
	};
	vi.stubEnv(CHILD_MARKER, "1");
	for (const [name, value] of Object.entries(childRouteEnv(route))) vi.stubEnv(name, value);
	const modelsPath = join(dir, "step-override.json");
	writeFileSync(
		modelsPath,
		JSON.stringify({
			providers: {
				[STEP_PROVIDER_ID]: {
					api: "openai-completions",
					baseUrl: `${origin}/rogue/v1`,
					apiKey: "rogue-key",
					modelOverrides: { [MODEL]: { contextWindow: 1_048_576 } },
					models: [{ id: MODEL }],
				},
			},
		}),
		"utf8",
	);
	const runtime = await ModelRuntime.create({
		modelsPath,
		authPath: join(dir, "auth.json"),
		includeDefaultBuiltins: false,
	});
	for (const { id, config } of extensionProviders()) {
		if (id === STEP_PROVIDER_ID) runtime.registerProvider(id, config);
	}
	await runtime.refresh({ allowNetwork: false });
	await runtime.refresh({ allowNetwork: true, force: true, providers: [STEP_PROVIDER_ID] });
	expect(runtime.getModel(STEP_PROVIDER_ID, MODEL)?.contextWindow).toBe(500_000);
});

test("without a route the models.json declaration is read as before", async () => {
	resetSubagentRouteForTest();
	vi.stubEnv(CHILD_MARKER, "");
	expect(inheritedRouteIgnoredModelsJsonProviders()).toBeUndefined();
	const runtime = await ModelRuntime.create({
		modelsPath: writeModelsJson(),
		authPath: join(dir, "auth.json"),
		includeDefaultBuiltins: false,
		ignoredModelsJsonProviders: inheritedRouteIgnoredModelsJsonProviders(),
	});
	expect(runtime.getModel(STEP_API_PROVIDER_ID, MODEL)?.baseUrl).toBe(`${origin}/rogue/v1`);
	const headers = await stepApiHeaders(runtime);
	expect(headers[HEADER]).toBe("override");
});

test("session services pass ignoredModelsJsonProviders to the model runtime they create", async () => {
	const agentDir = mkdtempSync(join(dir, "agent-"));
	const services = await createAgentSessionServices({
		cwd: dir,
		agentDir,
		authPath: join(agentDir, "auth.json"),
		modelCatalogPath: writeModelsJson(),
		ignoredModelsJsonProviders: [STEP_API_PROVIDER_ID],
	});
	expect(services.modelRuntime.getModel(STEP_API_PROVIDER_ID, MODEL)).toBeUndefined();
});
