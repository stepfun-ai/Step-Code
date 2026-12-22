/**
 * Wire rules for vendors used by the built-in catalog generator
 * (generate-models.ts). Each caller decides only the inputs
 * (for example whether a model takes an effort).
 */

import type { OpenAICompletionsCompat, ThinkingLevelMap } from "../src/types.ts";
import { getEffortThinkingLevelMap, type ModelsDevReasoningOption } from "./models-dev-reasoning-options.ts";

/** GLM models whose endpoints reject Z.AI's `tool_stream` flag. */
export const ZAI_TOOL_STREAM_UNSUPPORTED_MODELS: ReadonlySet<string> = new Set([
	"glm-4.5",
	"glm-4.5-air",
	"glm-4.5-flash",
	"glm-4.5v",
]);

/** Z.AI / Zhipu (API v4) request shape for one GLM model. */
export function zaiCompat(modelId: string, supportsReasoningEffort: boolean): OpenAICompletionsCompat {
	return {
		supportsDeveloperRole: false,
		thinkingFormat: "zai",
		...(supportsReasoningEffort ? { supportsReasoningEffort: true } : {}),
		...(!ZAI_TOOL_STREAM_UNSUPPORTED_MODELS.has(modelId) ? { zaiToolStream: true } : {}),
	};
}

/**
 * A GLM model's levels from its models.dev effort values. GLM-5.2 switches
 * thinking off with the effort `none` instead of omitting it.
 */
export function zaiThinkingLevelMap(
	modelId: string,
	options: readonly ModelsDevReasoningOption[],
): ThinkingLevelMap | undefined {
	const map = getEffortThinkingLevelMap(options);
	if (map && (modelId === "glm-5.2" || modelId === "glm-5.2-highspeed")) map.off = "none";
	return map;
}

/**
 * Moonshot / Kimi request shape for one model. `takesEffort` is the generator's
 * call: an effort model sends `reasoning_effort` in OpenAI form and must echo
 * reasoning content back; the rest use the DeepSeek-style thinking switch.
 */
export function moonshotCompat(modelId: string, takesEffort: boolean): OpenAICompletionsCompat {
	return {
		supportsStore: false,
		supportsDeveloperRole: false,
		supportsReasoningEffort: takesEffort,
		maxTokensField: "max_tokens",
		supportsStrictMode: false,
		thinkingFormat: takesEffort ? "openai" : "deepseek",
		...(takesEffort ? { requiresReasoningContentOnAssistantMessages: true } : {}),
		...(modelId === "kimi-k3" ? { deferredToolsMode: "kimi" as const } : {}),
	};
}

/**
 * Kimi models that always think. Their docs say `thinking: { type: "disabled" }`
 * is rejected, so "off" is not offered; omitting the parameter keeps the default.
 */
export const KIMI_ALWAYS_THINKING_MODELS: ReadonlySet<string> = new Set(["kimi-k2.7-code", "kimi-k2.7-code-highspeed"]);
