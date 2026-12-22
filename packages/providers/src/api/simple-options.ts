import type {
	Api,
	CacheRetention,
	Context,
	Model,
	SimpleStreamOptions,
	StreamOptions,
	ThinkingBudgets,
	ThinkingLevel,
} from "../types.ts";
import { estimateContextTokens } from "../utils/estimate.ts";

/**
 * Tokens left unused when a request's `max_tokens` is clamped to the remaining context.
 * Callers that choose when to shrink context (for example, automatic compaction) must
 * account for it: output room is `contextWindow - input - CONTEXT_SAFETY_TOKENS`.
 */
export const CONTEXT_SAFETY_TOKENS = 4096;
const MIN_MAX_TOKENS = 1;

export function clampMaxTokensToContext(model: Model<Api>, context: Context, maxTokens: number): number {
	if (model.contextWindow <= 0) return Math.max(MIN_MAX_TOKENS, maxTokens);
	const available = model.contextWindow - estimateContextTokens(context).tokens - CONTEXT_SAFETY_TOKENS;
	return Math.min(maxTokens, Math.max(MIN_MAX_TOKENS, available));
}

/** Request retention wins over the model default; adapters fall back to short-lived caching. */
export function resolveCacheRetention(
	model: Pick<Model<Api>, "cacheRetention">,
	options?: Pick<StreamOptions, "cacheRetention">,
): CacheRetention {
	return options?.cacheRetention ?? model.cacheRetention ?? "short";
}

/** Anthropic's cache without a `ttl` is documented as five minutes. */
const EPHEMERAL_CACHE_TTL_MS = 5 * 60_000;
/** `cache_control.ttl: "1h"`. */
const ANTHROPIC_LONG_CACHE_TTL_MS = 60 * 60_000;
/** `prompt_cache_retention: "24h"`. */
const OPENAI_LONG_CACHE_TTL_MS = 24 * 60 * 60_000;
/**
 * Lifetime assumed for a server-managed prefix cache. The OpenAI-compatible APIs accept no lifetime
 * unless long retention is asked for: OpenAI clears an unused entry somewhere between five minutes
 * and an hour, and StepFun documents LRU eviction under load instead of a TTL at all.
 */
const SERVER_MANAGED_CACHE_TTL_MS = 30 * 60_000;

/**
 * How long a provider is expected to keep the prompt-cache entry a request with these options
 * writes, in milliseconds. `0` means the request writes none.
 *
 * Callers that decide whether replaying a prefix is still cheaper than sending the serialized form
 * (compaction summaries) use this instead of assuming one cache lifetime for every provider.
 */
export function promptCacheTtlMs(model: Model<Api>, options?: Pick<StreamOptions, "cacheRetention">): number {
	const retention = resolveCacheRetention(model, options);
	if (retention === "none") return 0;
	const long = retention === "long" && (model.compat?.supportsLongCacheRetention ?? true);
	if (model.api === "anthropic-messages") return long ? ANTHROPIC_LONG_CACHE_TTL_MS : EPHEMERAL_CACHE_TTL_MS;
	return long ? OPENAI_LONG_CACHE_TTL_MS : SERVER_MANAGED_CACHE_TTL_MS;
}

export function buildBaseOptions(
	model: Model<Api>,
	context: Context,
	options?: SimpleStreamOptions,
	apiKey?: string,
): StreamOptions {
	const samplingParams =
		model.samplingParams || options?.samplingParams
			? { ...model.samplingParams, ...options?.samplingParams }
			: undefined;
	return {
		temperature: options?.temperature,
		samplingParams,
		maxTokens: clampMaxTokensToContext(model, context, options?.maxTokens ?? model.maxTokens),
		signal: options?.signal,
		telemetryContext: options?.telemetryContext,
		apiKey: apiKey || options?.apiKey,
		fetch: options?.fetch,
		transport: options?.transport,
		cacheRetention: options?.cacheRetention,
		sessionId: options?.sessionId,
		headers: options?.headers,
		onPayload: options?.onPayload,
		onRequestDiagnostics: options?.onRequestDiagnostics,
		onResponse: options?.onResponse,
		onErrorResponse: options?.onErrorResponse,
		timeoutMs: options?.timeoutMs,
		websocketConnectTimeoutMs: options?.websocketConnectTimeoutMs,
		maxRetries: options?.maxRetries,
		maxRetryDelayMs: options?.maxRetryDelayMs,
		metadata: options?.metadata,
		env: options?.env,
		userAgent: options?.userAgent,
	};
}

/** Tokens always left for the answer when a thinking budget shares the response ceiling. */
export const MIN_ANSWER_TOKENS = 1024;

export const DEFAULT_THINKING_BUDGETS: ThinkingBudgets = {
	minimal: 1024,
	low: 2048,
	medium: 8192,
	high: 16384,
};

export function clampReasoning(effort: ThinkingLevel | undefined): Exclude<ThinkingLevel, "xhigh" | "max"> | undefined {
	return effort === "xhigh" || effort === "max" ? "high" : effort;
}

export function thinkingBudgetForLevel(reasoningLevel: ThinkingLevel, customBudgets?: ThinkingBudgets): number {
	const budgets = { ...DEFAULT_THINKING_BUDGETS, ...customBudgets };
	const level = clampReasoning(reasoningLevel)!;
	return budgets[level]!;
}

/** Cap a thinking budget so at least MIN_ANSWER_TOKENS remain under a shared response ceiling. */
export function clampThinkingBudgetToAnswerRoom(thinkingBudget: number, ceiling: number): number {
	return Math.min(thinkingBudget, Math.max(0, ceiling - MIN_ANSWER_TOKENS));
}

export function adjustMaxTokensForThinking(
	// Undefined means no explicit caller cap. Use the model cap and fit thinking inside it.
	baseMaxTokens: number | undefined,
	modelMaxTokens: number,
	reasoningLevel: ThinkingLevel,
	customBudgets?: ThinkingBudgets,
): { maxTokens: number; thinkingBudget: number } {
	let thinkingBudget = thinkingBudgetForLevel(reasoningLevel, customBudgets);
	const maxTokens =
		baseMaxTokens === undefined ? modelMaxTokens : Math.min(baseMaxTokens + thinkingBudget, modelMaxTokens);

	if (maxTokens <= thinkingBudget) {
		thinkingBudget = clampThinkingBudgetToAnswerRoom(thinkingBudget, maxTokens);
	}

	return { maxTokens, thinkingBudget };
}
