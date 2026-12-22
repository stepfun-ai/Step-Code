/**
 * Billing route handed from a parent session to its subagent / workflow children.
 *
 * A child is a separate `step --mode rpc` process. Without a route it reads the
 * global Plan route from `auth.json`, which is wrong when the parent web session
 * runs on another route (for example a platform API key). The parent passes its
 * route through dedicated environment variables; the child reads them once,
 * caches them in this module, and deletes them from the environment so the
 * child's own tools (`bash` inherits `process.env`) cannot print the key.
 *
 * The plain CLI never supplies a route, so nothing changes for it.
 */

import process from "node:process";
import { STEP_API_PROVIDER_ID } from "@step-harness/providers/step-provider";
import { CHILD_MARKER } from "../features/subagent/helpers.ts";

export interface StepChildRoute {
	readonly apiBaseUrl: string;
	readonly searchUrl: string;
	readonly apiKey?: string;
	/** Effective context budget inherited for one exact official provider/model. */
	readonly contextModel?: { readonly provider: string; readonly id: string };
	readonly contextWindow?: number;
}

export const SUBAGENT_STEP_API_URL_ENV = "STEPCODE_SUBAGENT_STEP_API_URL";
export const SUBAGENT_STEP_API_KEY_ENV = "STEPCODE_SUBAGENT_STEP_API_KEY";
export const SUBAGENT_SEARCH_URL_ENV = "STEPCODE_SUBAGENT_SEARCH_URL";
export const SUBAGENT_CONTEXT_PROVIDER_ENV = "STEPCODE_SUBAGENT_CONTEXT_PROVIDER";
export const SUBAGENT_CONTEXT_MODEL_ENV = "STEPCODE_SUBAGENT_CONTEXT_MODEL";
export const SUBAGENT_CONTEXT_WINDOW_ENV = "STEPCODE_SUBAGENT_CONTEXT_WINDOW";
/** "1" when the parent has no Step route at all (an embedding host without a Step Plan sign-in). */
export const SUBAGENT_NO_STEP_ROUTE_ENV = "STEPCODE_SUBAGENT_NO_STEP_ROUTE";

/**
 * What a parent hands its children: a route; `null` when the parent has no Step
 * route, so the child uses no Step credential either (no Step provider, no paid
 * search) instead of falling back to `auth.json`; undefined for no opinion
 * (the plain CLI: the child reads `auth.json` as before).
 */
export type StepChildRouteChoice = StepChildRoute | null | undefined;

/**
 * Parent side: route to environment fragment. The key variable is omitted when the route has no key; `null`
 * sets only `SUBAGENT_NO_STEP_ROUTE_ENV`.
 */
export function childRouteEnv(route: StepChildRoute | null): Record<string, string> {
	if (route === null) return { [SUBAGENT_NO_STEP_ROUTE_ENV]: "1" };
	if (!route.apiBaseUrl.trim() || !route.searchUrl.trim()) {
		throw new Error("Child route requires non-empty apiBaseUrl and searchUrl");
	}
	const hasContext = route.contextModel !== undefined || route.contextWindow !== undefined;
	if (
		hasContext &&
		(!route.contextModel?.provider.trim() ||
			!route.contextModel.id.trim() ||
			!Number.isSafeInteger(route.contextWindow) ||
			(route.contextWindow ?? 0) <= 0)
	) {
		throw new Error("Child context budget requires a provider, model id and positive token window");
	}
	return {
		[SUBAGENT_STEP_API_URL_ENV]: route.apiBaseUrl,
		[SUBAGENT_SEARCH_URL_ENV]: route.searchUrl,
		...(route.apiKey ? { [SUBAGENT_STEP_API_KEY_ENV]: route.apiKey } : {}),
		...(route.contextModel && route.contextWindow !== undefined
			? {
					[SUBAGENT_CONTEXT_PROVIDER_ENV]: route.contextModel.provider,
					[SUBAGENT_CONTEXT_MODEL_ENV]: route.contextModel.id,
					[SUBAGENT_CONTEXT_WINDOW_ENV]: String(route.contextWindow),
				}
			: {}),
	};
}

let cached: StepChildRoute | undefined;
/** The child was told its parent has no Step route (`SUBAGENT_NO_STEP_ROUTE_ENV`). */
let noStepRoute = false;

/**
 * Child side: on the first call that finds a route, read the route and context
 * variables, cache the route and remove the variables from `env`. Returns a route only
 * when `CHILD_MARKER` is "1" and both URL variables are set. Inside a child the
 * key variable is always removed, even when no route is returned; outside a
 * child `env` is left untouched. `null` (cached too) when the parent said it has
 * no Step route: the child must not use a Step credential.
 */
export function readSubagentRoute(env: NodeJS.ProcessEnv = process.env): StepChildRoute | null | undefined {
	if (cached) return cached;
	if (noStepRoute) return null;
	if (env[CHILD_MARKER] !== "1") return undefined;
	const apiBaseUrl = env[SUBAGENT_STEP_API_URL_ENV]?.trim();
	const searchUrl = env[SUBAGENT_SEARCH_URL_ENV]?.trim();
	const apiKey = env[SUBAGENT_STEP_API_KEY_ENV]?.trim();
	const contextProvider = env[SUBAGENT_CONTEXT_PROVIDER_ENV]?.trim();
	const contextModel = env[SUBAGENT_CONTEXT_MODEL_ENV]?.trim();
	const contextWindowValue = env[SUBAGENT_CONTEXT_WINDOW_ENV];
	const contextWindow = Number(contextWindowValue);
	// A plaintext key must never stay visible to the child's tools.
	delete env[SUBAGENT_STEP_API_KEY_ENV];
	delete env[SUBAGENT_CONTEXT_PROVIDER_ENV];
	delete env[SUBAGENT_CONTEXT_MODEL_ENV];
	delete env[SUBAGENT_CONTEXT_WINDOW_ENV];
	if (env[SUBAGENT_NO_STEP_ROUTE_ENV] === "1") {
		delete env[SUBAGENT_NO_STEP_ROUTE_ENV];
		delete env[SUBAGENT_STEP_API_URL_ENV];
		delete env[SUBAGENT_SEARCH_URL_ENV];
		noStepRoute = true;
		return null;
	}
	if (!apiBaseUrl || !searchUrl) return undefined;
	delete env[SUBAGENT_STEP_API_URL_ENV];
	delete env[SUBAGENT_SEARCH_URL_ENV];
	const hasContext = contextProvider !== undefined && contextModel !== undefined && contextWindowValue !== undefined;
	const validContext = Boolean(
		hasContext && contextProvider && contextModel && Number.isSafeInteger(contextWindow) && contextWindow > 0,
	);
	const route: StepChildRoute = {
		apiBaseUrl,
		searchUrl,
		...(apiKey ? { apiKey } : {}),
		...(validContext && contextProvider && contextModel
			? { contextModel: { provider: contextProvider, id: contextModel }, contextWindow }
			: {}),
	};
	cached = route;
	return route;
}

/**
 * Child side: the `models.json` provider ids a child's model runtime must
 * ignore. With an inherited route the parent owns `step-api` (the child
 * registers it from the route), so a same-id `models.json` declaration must not
 * add its headers or model overrides to the child's requests, matching the Web
 * host. Undefined without a route: the plain CLI reads every declaration.
 */
export function inheritedRouteIgnoredModelsJsonProviders(
	env: NodeJS.ProcessEnv = process.env,
): readonly string[] | undefined {
	return readSubagentRoute(env) ? [STEP_API_PROVIDER_ID] : undefined;
}

/** Test only: forget the cached route. */
export function resetSubagentRouteForTest(): void {
	cached = undefined;
	noStepRoute = false;
}
