import { afterEach, expect, test, vi } from "vitest";
import type { ExtensionAPI, ProviderConfig } from "../src/core/extensions/types.ts";
import { resolveConfigValue } from "../src/core/resolve-config-value.ts";
import { createStepExtension } from "../src/features/step.ts";
import {
	refreshStepCatalogs,
	registerStepProvider,
	STEP_API_PROVIDER_ID,
	STEP_PROVIDER_ID,
	stepCatalogProviderIds,
} from "../src/features/step-provider/index.ts";
import { CHILD_MARKER } from "../src/features/subagent/helpers.ts";
import {
	resetSubagentRouteForTest,
	SUBAGENT_SEARCH_URL_ENV,
	SUBAGENT_STEP_API_KEY_ENV,
	SUBAGENT_STEP_API_URL_ENV,
} from "../src/step/subagent-route.ts";

const API_URL = "https://api.example.test/v1";
const SEARCH_URL = "https://api.example.test/v1/search";

afterEach(() => {
	vi.unstubAllEnvs();
	resetSubagentRouteForTest();
});

/** Minimal ExtensionAPI stub that records registerProvider calls; other members are no-ops. */
function piStub(): { api: ExtensionAPI; providers: Array<{ id: string; config: ProviderConfig }> } {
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
	return { api, providers };
}

function stubChildEnv(withKey: boolean): void {
	resetSubagentRouteForTest();
	vi.stubEnv(CHILD_MARKER, "1");
	vi.stubEnv(SUBAGENT_STEP_API_URL_ENV, API_URL);
	vi.stubEnv(SUBAGENT_SEARCH_URL_ENV, SEARCH_URL);
	if (withKey) vi.stubEnv(SUBAGENT_STEP_API_KEY_ENV, "route-key");
}

test("a child with a keyed route registers step and step-api on the route", () => {
	stubChildEnv(true);
	const { api, providers } = piStub();
	createStepExtension()(api);
	expect(providers.map((p) => p.id)).toEqual([STEP_PROVIDER_ID, STEP_API_PROVIDER_ID]);
	const stepApi = providers[1]!.config;
	expect(stepApi.name).toBe("API Key");
	expect(stepApi.baseUrl).toBe(API_URL);
	expect(resolveConfigValue(stepApi.apiKey ?? "")).toBe("route-key");
	expect(stepApi.oauth).toBeUndefined();
	expect(stepApi.mergeModelsJson).toBe(false);
	// The child discovers step-api's catalog over the network like step.
	expect(stepApi.refreshModels).toBeTypeOf("function");
	expect(process.env[SUBAGENT_STEP_API_URL_ENV]).toBeUndefined();
	expect(process.env[SUBAGENT_SEARCH_URL_ENV]).toBeUndefined();
	expect(process.env[SUBAGENT_STEP_API_KEY_ENV]).toBeUndefined();
});

test("a child route without a key registers only step", () => {
	stubChildEnv(false);
	const { api, providers } = piStub();
	createStepExtension()(api);
	expect(providers.map((p) => p.id)).toEqual([STEP_PROVIDER_ID]);
});

test("outside a child nothing extra is registered", () => {
	resetSubagentRouteForTest();
	vi.stubEnv(CHILD_MARKER, "");
	const actual = piStub();
	createStepExtension()(actual.api);
	const expected = piStub();
	registerStepProvider(expected.api);
	expect(actual.providers).toHaveLength(1);
	const [got] = actual.providers;
	const [want] = expected.providers;
	expect(got!.id).toBe(want!.id);
	expect(got!.config.baseUrl).toBe(want!.config.baseUrl);
	expect(got!.config.apiKey).toBe(want!.config.apiKey);
	expect(got!.config.models).toEqual(want!.config.models);
});

test("stepCatalogProviderIds adds step-api only when registered", () => {
	expect(stepCatalogProviderIds({ getRegisteredProviderIds: () => [STEP_PROVIDER_ID] })).toEqual(["step"]);
	expect(
		stepCatalogProviderIds({ getRegisteredProviderIds: () => [STEP_PROVIDER_ID, STEP_API_PROVIDER_ID, "openai"] }),
	).toEqual(["step", "step-api"]);
});

/** A recording stand-in for the model runtime `refreshStepCatalogs` drives. */
function refreshTarget(registered: readonly string[], configured: readonly string[]) {
	const calls: Array<{ allowNetwork?: boolean; providers?: string[] }> = [];
	return {
		calls,
		target: {
			getRegisteredProviderIds: () => registered,
			getProviderAuthStatus: (id: string) => ({ configured: configured.includes(id) }),
			refresh: async (options: { allowNetwork?: boolean; providers?: string[] }) => {
				calls.push({ allowNetwork: options.allowNetwork, providers: options.providers });
			},
		},
	};
}

test("refreshStepCatalogs: the plain CLI makes the one network refresh of step", async () => {
	const { calls, target } = refreshTarget([STEP_PROVIDER_ID], [STEP_PROVIDER_ID]);
	await refreshStepCatalogs(target);
	expect(calls).toEqual([{ allowNetwork: true, providers: ["step"] }]);
});

test("refreshStepCatalogs: a keyed child settles the cache-only refresh before the network one", async () => {
	const { calls, target } = refreshTarget([STEP_PROVIDER_ID, STEP_API_PROVIDER_ID], [STEP_API_PROVIDER_ID]);
	await refreshStepCatalogs(target);
	expect(calls).toEqual([
		{ allowNetwork: false, providers: undefined },
		{ allowNetwork: true, providers: ["step", "step-api"] },
	]);
});

test("refreshStepCatalogs: nothing without a configured Step credential", async () => {
	const { calls, target } = refreshTarget([STEP_PROVIDER_ID, STEP_API_PROVIDER_ID], []);
	await refreshStepCatalogs(target);
	expect(calls).toEqual([]);
});
