import type { Model, OAuthCredentials } from "@step-harness/providers";
import { afterEach, expect, test, vi } from "vitest";
import type { ExtensionAPI, ProviderConfig, ToolDefinition } from "../src/core/extensions/types.ts";
import { createStepExtension } from "../src/features/step.ts";
import { registerStepProvider } from "../src/features/step-provider/index.ts";
import {
	CHILD_MARKER,
	createStepSubagentExtension,
	type StepSubagentRunInput,
	type StepSubagentRunResult,
} from "../src/features/step-subagent.ts";
import {
	childRouteEnv,
	readSubagentRoute,
	resetSubagentRouteForTest,
	type StepChildRoute,
	SUBAGENT_CONTEXT_MODEL_ENV,
	SUBAGENT_CONTEXT_PROVIDER_ENV,
	SUBAGENT_CONTEXT_WINDOW_ENV,
	SUBAGENT_NO_STEP_ROUTE_ENV,
	SUBAGENT_SEARCH_URL_ENV,
	SUBAGENT_STEP_API_KEY_ENV,
	SUBAGENT_STEP_API_URL_ENV,
} from "../src/step/subagent-route.ts";

const SEARCH = "https://api.test.com/v1/search";
const ROUTE: StepChildRoute = { apiBaseUrl: "https://api.test.com/v1", searchUrl: SEARCH, apiKey: "route-key" };

afterEach(() => {
	vi.unstubAllEnvs();
	resetSubagentRouteForTest();
});

function childEnv(): NodeJS.ProcessEnv {
	return {
		[CHILD_MARKER]: "1",
		[SUBAGENT_STEP_API_URL_ENV]: ROUTE.apiBaseUrl,
		[SUBAGENT_SEARCH_URL_ENV]: SEARCH,
		[SUBAGENT_STEP_API_KEY_ENV]: "route-key",
	};
}

test("reads once, caches, and removes the variables from the environment", () => {
	const env = childEnv();
	expect(readSubagentRoute(env)).toEqual(ROUTE);
	expect(env[SUBAGENT_STEP_API_URL_ENV]).toBeUndefined();
	expect(env[SUBAGENT_SEARCH_URL_ENV]).toBeUndefined();
	expect(env[SUBAGENT_STEP_API_KEY_ENV]).toBeUndefined();
	expect(SUBAGENT_STEP_API_KEY_ENV in env).toBe(false);
	expect(readSubagentRoute(env)).toEqual(ROUTE);
});

test("returns nothing outside a child or without a base URL", () => {
	const notChild = childEnv();
	delete notChild[CHILD_MARKER];
	const notChildSnapshot = { ...notChild };
	expect(readSubagentRoute(notChild)).toBeUndefined();
	expect(notChild).toEqual(notChildSnapshot);

	// Inside a child the key variable is always removed; the rest stays untouched.
	resetSubagentRouteForTest();
	const noBase = childEnv();
	delete noBase[SUBAGENT_STEP_API_URL_ENV];
	const noBaseSnapshot = { ...noBase };
	delete noBaseSnapshot[SUBAGENT_STEP_API_KEY_ENV];
	expect(readSubagentRoute(noBase)).toBeUndefined();
	expect(noBase).toEqual(noBaseSnapshot);

	resetSubagentRouteForTest();
	const noSearch = childEnv();
	delete noSearch[SUBAGENT_SEARCH_URL_ENV];
	const noSearchSnapshot = { ...noSearch };
	delete noSearchSnapshot[SUBAGENT_STEP_API_KEY_ENV];
	expect(readSubagentRoute(noSearch)).toBeUndefined();
	expect(noSearch).toEqual(noSearchSnapshot);
});

test("a child without a URL variable still drops the key variable", () => {
	const env = childEnv();
	delete env[SUBAGENT_STEP_API_URL_ENV];
	expect(readSubagentRoute(env)).toBeUndefined();
	expect(SUBAGENT_STEP_API_KEY_ENV in env).toBe(false);
});

test("childRouteEnv omits the key variable without an apiKey", () => {
	const env = childRouteEnv({ apiBaseUrl: ROUTE.apiBaseUrl, searchUrl: SEARCH });
	expect(env).toEqual({
		[SUBAGENT_STEP_API_URL_ENV]: ROUTE.apiBaseUrl,
		[SUBAGENT_SEARCH_URL_ENV]: SEARCH,
	});
	expect(SUBAGENT_STEP_API_KEY_ENV in env).toBe(false);
});

test("childRouteEnv rejects an empty URL", () => {
	expect(() => childRouteEnv({ ...ROUTE, apiBaseUrl: "  " })).toThrow();
	expect(() => childRouteEnv({ ...ROUTE, searchUrl: "" })).toThrow();
});

test("child routes round-trip an effective context budget and remove its variables", () => {
	const route: StepChildRoute = {
		...ROUTE,
		contextModel: { provider: "step-api", id: "large" },
		contextWindow: 500_000,
	};
	const env: NodeJS.ProcessEnv = { [CHILD_MARKER]: "1", ...childRouteEnv(route) };
	expect(readSubagentRoute(env)).toEqual(route);
	expect(env[SUBAGENT_CONTEXT_PROVIDER_ENV]).toBeUndefined();
	expect(env[SUBAGENT_CONTEXT_MODEL_ENV]).toBeUndefined();
	expect(env[SUBAGENT_CONTEXT_WINDOW_ENV]).toBeUndefined();
});

test("childRouteEnv rejects an incomplete context budget", () => {
	expect(() => childRouteEnv({ ...ROUTE, contextWindow: 500_000 })).toThrow();
	expect(() => childRouteEnv({ ...ROUTE, contextModel: { provider: "step", id: "large" } })).toThrow();
});

function okResult(): StepSubagentRunResult {
	return {
		messages: [],
		stderr: "",
		exitCode: 0,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 1 },
		stopReason: "stop",
		activeText: "done",
	};
}

/** ExtensionAPI stub that accepts every registration and records tools and providers. */
function stubApi(): {
	api: ExtensionAPI;
	tools: Map<string, ToolDefinition>;
	providers: Array<{ id: string; config: ProviderConfig }>;
} {
	const tools = new Map<string, ToolDefinition>();
	const providers: Array<{ id: string; config: ProviderConfig }> = [];
	const noop = (): undefined => undefined;
	const known: Record<string, unknown> = {
		registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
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
	return { api, tools, providers };
}

test("the subagent extension forwards childRoute to its runner", async () => {
	vi.stubEnv(CHILD_MARKER, "");
	const inputs: StepSubagentRunInput[] = [];
	const { api, tools } = stubApi();
	createStepSubagentExtension({
		agentDir: "/tmp/step-agent-test",
		runner: async (input) => {
			inputs.push(input);
			return okResult();
		},
		childRoute: () => ROUTE,
	})(api);
	const tool = tools.get("subagent");
	if (!tool) throw new Error("subagent tool not registered");
	await tool.execute("call-1", { agent: "general", task: "inspect" }, undefined, undefined, {
		mode: "print",
		hasUI: false,
		cwd: "/tmp",
		model: undefined,
		thinkingLevel: "high",
		isIdle: () => true,
		isProjectTrusted: () => true,
		sessionManager: { getEntries: () => [], getSessionDir: () => "/tmp" },
	} as unknown as Parameters<ToolDefinition["execute"]>[4]);
	expect(inputs).toHaveLength(1);
	expect(inputs[0]?.childRoute).toEqual(ROUTE);
});

const credentials = { access: "stored-access", refresh: "r", expires: Date.now() + 60_000 } as OAuthCredentials;

test("the Step extension registers the provider with the child route", async () => {
	for (const [name, value] of Object.entries(childEnv())) vi.stubEnv(name, value ?? "");
	const routed = stubApi();
	createStepExtension()(routed.api);
	expect(routed.providers).toHaveLength(2);
	const config = routed.providers[0]!.config;
	expect(config.baseUrl).toBe("https://api.test.com/v1");
	expect(await config.oauth?.getApiKey(credentials)).toBe("route-key");
	const apiProvider = routed.providers[1]!;
	expect(apiProvider.id).toBe("step-api");
	expect(apiProvider.config.baseUrl).toBe("https://api.test.com/v1");
	expect(apiProvider.config.oauth).toBeUndefined();

	// Without a child route the registration matches plain `registerStepProvider(pi)`.
	vi.unstubAllEnvs();
	resetSubagentRouteForTest();
	vi.stubEnv(CHILD_MARKER, "");
	const plain = stubApi();
	createStepExtension()(plain.api);
	const expected = stubApi();
	registerStepProvider(expected.api);
	expect(plain.providers).toHaveLength(1);
	const actual = plain.providers[0]!;
	const reference = expected.providers[0]!;
	expect(actual.id).toBe(reference.id);
	expect(actual.config.baseUrl).toBe(reference.config.baseUrl);
	expect(actual.config.apiKey).toBe(reference.config.apiKey);
	expect(actual.config.models).toEqual(reference.config.models);
	expect(await actual.config.oauth?.getApiKey(credentials)).toBe(await reference.config.oauth?.getApiKey(credentials));
	expect(await actual.config.oauth?.getApiKey(credentials)).toBe("stored-access");
});

test("the child API Key provider applies the inherited window only to the exact model", () => {
	const route: StepChildRoute = {
		...ROUTE,
		contextModel: { provider: "step-api", id: "large" },
		contextWindow: 500_000,
	};
	vi.stubEnv(CHILD_MARKER, "1");
	for (const [name, value] of Object.entries(childRouteEnv(route))) vi.stubEnv(name, value ?? "");
	const { api, providers } = stubApi();
	createStepExtension()(api);
	const config = providers.find((provider) => provider.id === "step-api")?.config;
	const finalize = config?.finalizeModels;
	if (!finalize) throw new Error("step-api finalizeModels missing");
	const model = (provider: string, id: string): Model<"openai-completions"> => ({
		provider,
		id,
		name: id,
		api: "openai-completions",
		baseUrl: ROUTE.apiBaseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 128_000,
	});
	const normalized = finalize([model("step-api", "large"), model("step-api", "other"), model("step", "large")]);
	expect(normalized.map((entry) => entry.contextWindow)).toEqual([500_000, 1_048_576, 1_048_576]);
});

test("stepProvider false skips registration", () => {
	const { api, providers } = stubApi();
	createStepExtension({ stepProvider: () => false })(api);
	expect(providers).toHaveLength(0);
});

test("a parent without a Step route hands its child null", () => {
	expect(childRouteEnv(null)).toEqual({ [SUBAGENT_NO_STEP_ROUTE_ENV]: "1" });
	const env: NodeJS.ProcessEnv = { [CHILD_MARKER]: "1", [SUBAGENT_NO_STEP_ROUTE_ENV]: "1" };
	expect(readSubagentRoute(env)).toBeNull();
	expect(SUBAGENT_NO_STEP_ROUTE_ENV in env).toBe(false);
	// Cached: a later read in the same child still says "no Step route".
	expect(readSubagentRoute({})).toBeNull();
});

test("a child told it has no Step route registers no Step provider", () => {
	vi.stubEnv(CHILD_MARKER, "1");
	vi.stubEnv(SUBAGENT_NO_STEP_ROUTE_ENV, "1");
	const { api, providers } = stubApi();
	createStepExtension()(api);
	expect(providers).toHaveLength(0);
});

test("a null childRoute reaches the runner", async () => {
	vi.stubEnv(CHILD_MARKER, "");
	const inputs: StepSubagentRunInput[] = [];
	const { api, tools } = stubApi();
	createStepSubagentExtension({
		agentDir: "/tmp/step-agent-test",
		runner: async (input) => {
			inputs.push(input);
			return okResult();
		},
		childRoute: () => null,
	})(api);
	const tool = tools.get("subagent");
	if (!tool) throw new Error("subagent tool not registered");
	await tool.execute("call-1", { agent: "general", task: "inspect" }, undefined, undefined, {
		mode: "print",
		hasUI: false,
		cwd: "/tmp",
		model: undefined,
		thinkingLevel: "high",
		isIdle: () => true,
		isProjectTrusted: () => true,
		sessionManager: { getEntries: () => [], getSessionDir: () => "/tmp" },
	} as unknown as Parameters<ToolDefinition["execute"]>[4]);
	expect(inputs).toHaveLength(1);
	expect(inputs[0]?.childRoute).toBeNull();
});
