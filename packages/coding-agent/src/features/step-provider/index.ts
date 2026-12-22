import type { Api, Model } from "@step-harness/providers";
import {
	type FetchStepModelCatalogInput,
	fetchStepModelCatalog,
	fetchStepModels,
	getStepOAuthApiKey,
	loginStepOAuth,
	normalizeStepModel,
	normalizeStepModelConfig,
	type ResolvedStepProviderOptions,
	refreshStepOAuth,
	resolveStepProviderOptions,
	STEP_API_PROVIDER_ID,
	STEP_PROVIDER_ID,
	type StepModelConfig,
	type StepProviderOptions,
	stepOpenAiBaseUrl,
} from "@step-harness/providers/step-provider";
import type { ExtensionAPI, InlineExtension, ProviderConfig } from "../../core/extensions/types.ts";
import { configLiteral } from "../../core/resolve-config-value.ts";
import { STEP_DEFAULT_MODEL } from "../../step/defaults.ts";

// The Step provider's identity / OAuth / model-catalog core now lives in the providers
// layer (packages/providers/src/step-provider). Re-export it here so existing importers
// of this path keep working unchanged. The extension-registration glue below stays in the
// product package because it consumes coding-agent's ExtensionAPI / ProviderConfig, which
// belong to the extension system, not the neutral providers layer (§10.4 C8 split).
export * from "@step-harness/providers/step-provider";

/** Step provider options plus coding-agent-only hooks. */
export interface StepProviderConfigOptions extends StepProviderOptions {
	/** Called on every request; a returned value wins over the stored auth.json access. Undefined keeps today's behaviour. */
	readonly apiKeyOverride?: () => string | undefined;
	/** Fixed key: written as this provider's literal apiKey (in memory only); the config carries no oauth block. */
	readonly apiKey?: string;
	/** Fixed model list: the config's models are exactly this list, with no refreshModels (no network discovery). */
	readonly catalog?: readonly StepModelConfig[];
	/** Defaults to true; false ignores a same-id provider declaration in models.json. */
	readonly mergeModelsJson?: boolean;
	/** Host policy applied after models.json overrides. */
	readonly finalizeModels?: (models: Model<Api>[]) => Model<Api>[];
}

/** Build the legacy provider config accepted by `pi.registerProvider()`. */
export function createStepProviderConfig(options: StepProviderConfigOptions = {}): ProviderConfig {
	const resolved = resolveStepProviderOptions(options);
	return createStepProviderConfigFromResolved(resolved, options);
}

function createStepProviderConfigFromResolved(
	resolved: ResolvedStepProviderOptions,
	options: StepProviderConfigOptions,
): ProviderConfig {
	// All Step profile URLs speak OpenAI Chat Completions; discovery and chat
	// both use the `.../v1` base for the active profile.
	const openaiBaseUrl = stepOpenAiBaseUrl(resolved.apiBaseUrl);
	const { apiKey, catalog, apiKeyOverride } = options;
	const config: ProviderConfig = {
		name: resolved.name,
		baseUrl: openaiBaseUrl,
		// A fixed key is escaped so a "$" or leading "!" is never read as an env
		// reference or shell command.
		apiKey: apiKey ? configLiteral(apiKey) : `$${resolved.apiKeyEnv}`,
		api: "openai-completions",
		// The built-in catalog is an offline/pre-login baseline; keep custom models
		// migrated from the legacy StepCode layout (and later user additions).
		mergeModelsJson: options.mergeModelsJson ?? true,
		// models.json is user-owned and can outlive the provider defaults. Normalize
		// the final composed list as a last line of defense for embedded hosts that
		// do not run Step's startup migration first.
		normalizeModels: (models) => models.map((model) => normalizeStepModel(model, openaiBaseUrl)),
		...(options.finalizeModels ? { finalizeModels: options.finalizeModels } : {}),
		models: (catalog ?? resolved.models).map((model) => normalizeStepModelConfig(model)),
	};
	// After login, replace the baseline with the account's real usable models
	// discovered from `{base}/v1/models`. A fixed catalog is never refreshed.
	if (!catalog) {
		config.refreshModels = async (context) => withProductDefaultFirst(await fetchStepModels(context, resolved));
	}
	// A fixed key replaces the Step Plan login entirely.
	if (!apiKey) {
		config.oauth = {
			name: "Step Plan",
			isSubscription: true,
			login: (callbacks) => loginStepOAuth(callbacks, resolved),
			refreshToken: refreshStepOAuth,
			getApiKey: (credentials) => apiKeyOverride?.()?.trim() || getStepOAuthApiKey(credentials),
		};
	}
	return config;
}

/** {@link fetchStepModelCatalog} with the product default moved first; failures still throw. */
export async function loadStepCatalog(input: FetchStepModelCatalogInput): Promise<StepModelConfig[]> {
	return withProductDefaultFirst(await fetchStepModelCatalog(input));
}

/**
 * Move the product default model to the front of a discovered catalog, keeping
 * the endpoint's order for the rest. The endpoint lists it last, and catalog
 * order is both what model pickers show and what model resolution falls back
 * to ("first available") when a saved default cannot be resolved, e.g. a
 * provider that only exists in another host's `models.json`.
 */
export function withProductDefaultFirst<T extends { id: string }>(models: readonly T[]): T[] {
	const index = models.findIndex((model) => model.id === STEP_DEFAULT_MODEL);
	if (index <= 0) return [...models];
	return [models[index] as T, ...models.slice(0, index), ...models.slice(index + 1)];
}

/** Official providers whose catalog startup refreshes: `step`, plus `step-api` when it is registered. */
export function stepCatalogProviderIds(runtime: { getRegisteredProviderIds(): readonly string[] }): string[] {
	return runtime.getRegisteredProviderIds().includes(STEP_API_PROVIDER_ID)
		? [STEP_PROVIDER_ID, STEP_API_PROVIDER_ID]
		: [STEP_PROVIDER_ID];
}

/** The model-runtime calls `refreshStepCatalogs` makes. */
export interface StepCatalogRefreshTarget {
	getRegisteredProviderIds(): readonly string[];
	getProviderAuthStatus(providerId: string): { readonly configured: boolean };
	refresh(options: {
		allowNetwork?: boolean;
		force?: boolean;
		providers?: string[];
		signal?: AbortSignal;
	}): Promise<unknown>;
}

/**
 * Startup refresh of the official Step catalogs from the network, when one of
 * them has a configured credential. Best-effort: failures leave the cached list.
 *
 * A subagent child with an inherited keyed route also registers `step-api`;
 * that registration scheduled a cache-only refresh which, finishing after the
 * network one, would reset the catalog and leave `step-api/<id>` unresolvable.
 * So that child settles a cache-only pass first. The plain CLI (only `step`)
 * makes exactly the one network refresh it always made.
 */
export async function refreshStepCatalogs(runtime: StepCatalogRefreshTarget, timeoutMs = 15_000): Promise<void> {
	const providers = stepCatalogProviderIds(runtime);
	if (!providers.some((id) => runtime.getProviderAuthStatus(id).configured)) return;
	if (providers.includes(STEP_API_PROVIDER_ID)) await runtime.refresh({ allowNetwork: false }).catch(() => {});
	await runtime
		.refresh({ allowNetwork: true, force: true, providers, signal: AbortSignal.timeout(timeoutMs) })
		.catch(() => {});
}

/** Register Step with pi's extension provider registry. */
export function registerStepProvider(
	pi: Pick<ExtensionAPI, "registerProvider">,
	options: StepProviderConfigOptions = {},
): void {
	const resolved = resolveStepProviderOptions(options);
	pi.registerProvider(resolved.providerId, createStepProviderConfigFromResolved(resolved, options));
}

/** Default extension entry point, loadable with `pi -e`. */
export default function stepProviderExtension(pi: ExtensionAPI): void {
	registerStepProvider(pi);
}

/** Inline extension descriptor for applications that assemble pi's built-ins. */
export const stepProviderInlineExtension: InlineExtension = {
	name: "Step provider",
	factory: stepProviderExtension,
	hidden: true,
};

/** Create an inline extension with explicit provider settings (useful in tests/hosts). */
export function createStepProviderInlineExtension(options: StepProviderOptions = {}): InlineExtension {
	return {
		name: options.name ?? "Step provider",
		factory: (pi) => registerStepProvider(pi, options),
		hidden: true,
	};
}
