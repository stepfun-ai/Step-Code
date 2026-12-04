/**
 * Summarization request policy shared by compaction and branch summaries.
 *
 * A summarization request shares the model's output cap with its own reasoning
 * tokens. Inheriting the session's thinking level lets reasoning consume most of
 * that budget (observed 40k-47k of a 64k cap), which truncates the summary body.
 * {@link resolveCompactionThinkingLevel} caps it, and
 * {@link resolveSummaryLengthBudget} gives the prompt an explicit target.
 *
 * @module summary-policy
 */

import { getSupportedThinkingLevels, type Model, type ModelThinkingLevel } from "@step-harness/providers";

/** `"inherit"` keeps the session level; any other value is a ceiling on it. */
export type CompactionThinkingLevelSetting = ModelThinkingLevel | "inherit";

/** Summaries aim for this many tokens unless the model's output cap is smaller. */
export const DEFAULT_COMPACTION_SUMMARY_TARGET_TOKENS = 16_000;

/** Default ceiling for summarization requests. */
export const DEFAULT_COMPACTION_THINKING_LEVEL: CompactionThinkingLevelSetting = "low";

/** Schema default / floor for `compaction.keepRecentTokens`. */
export const DEFAULT_COMPACTION_KEEP_RECENT_TOKENS = 20_000;

/**
 * Share of the context window retained verbatim after compaction when
 * `compaction.keepRecentTokens` is not explicitly configured.
 */
export const DEFAULT_COMPACTION_KEEP_RECENT_RATIO = 0.12;

/** Upper bound for window-scaled automatic `keepRecentTokens`. */
export const MAX_AUTO_COMPACTION_KEEP_RECENT_TOKENS = 80_000;

/**
 * Resolve the effective `keepRecentTokens` budget for a compaction.
 *
 * Explicit settings are always respected verbatim. When unset, larger context
 * windows scale retained tail history up to 12% of the window (floored at the
 * configured default and capped at `min(80k, maxAutoTokens)`) so recent tool
 * evidence survives compaction without ever growing past a tighter configured
 * trigger ceiling such as `tokenLimit`.
 */
export function resolveEffectiveKeepRecentTokens(
	configured: number,
	contextWindow: number | undefined,
	isExplicit: boolean,
	maxAutoTokens?: number,
): number {
	if (isExplicit || !contextWindow || !Number.isFinite(contextWindow) || contextWindow <= 0) {
		return configured;
	}
	const ceiling =
		maxAutoTokens !== undefined && Number.isFinite(maxAutoTokens) && maxAutoTokens >= 0
			? Math.min(MAX_AUTO_COMPACTION_KEEP_RECENT_TOKENS, Math.floor(maxAutoTokens))
			: MAX_AUTO_COMPACTION_KEEP_RECENT_TOKENS;
	const scaled = Math.min(ceiling, Math.floor(contextWindow * DEFAULT_COMPACTION_KEEP_RECENT_RATIO));
	return Math.max(configured, scaled);
}

/**
 * Share of the output cap a summary targets. Reasoning must fit in the rest, so a
 * target above half the cap truncates whenever the model thinks at its default
 * effort.
 */
const SUMMARY_TARGET_FRACTION = 0.5;

/** Upper prompt-guideline share of the model's output cap (never sent as HTTP max_tokens). */
const SUMMARY_PROMPT_CEILING_FRACTION = 0.75;

/** Thinking levels ordered from cheapest to most expensive. */
const THINKING_LEVEL_ORDER: ModelThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

const COMPACTION_THINKING_LEVEL_SETTINGS: ReadonlySet<string> = new Set<CompactionThinkingLevelSetting>([
	...THINKING_LEVEL_ORDER,
	"inherit",
]);

/** Whether a value is a valid `compaction.thinkingLevel`, for settings that skipped schema validation. */
export function isCompactionThinkingLevelSetting(value: unknown): value is CompactionThinkingLevelSetting {
	return typeof value === "string" && COMPACTION_THINKING_LEVEL_SETTINGS.has(value);
}

/**
 * Resolve the thinking level a summarization request uses.
 *
 * The session level is an upper bound: a session on `low` keeps `low` even when
 * the setting asks for more, and `"inherit"` preserves the previous behavior.
 * When a ceiling applies, only supported levels at or below that ceiling are
 * considered — never climbing above it — falling back to `"off"` (which omits
 * `reasoning` from the request) when no supported level fits.
 *
 * @param model - model that will receive the summarization request
 * @param sessionLevel - level the session is currently using
 * @param setting - `compaction.thinkingLevel`; `"inherit"` means the session level
 */
export function resolveCompactionThinkingLevel(
	model: Model<any>,
	sessionLevel: ModelThinkingLevel,
	setting: CompactionThinkingLevelSetting | undefined,
): ModelThinkingLevel {
	if (setting === undefined || setting === "inherit") return sessionLevel;
	const sessionIndex = THINKING_LEVEL_ORDER.indexOf(sessionLevel);
	const settingIndex = THINKING_LEVEL_ORDER.indexOf(setting);
	const ceilingIndex =
		sessionIndex >= 0 && settingIndex >= 0
			? Math.min(sessionIndex, settingIndex)
			: settingIndex >= 0
				? settingIndex
				: sessionIndex;
	if (ceilingIndex < 0) return "off";

	const supported = new Set(getSupportedThinkingLevels(model));
	for (let i = ceilingIndex; i >= 0; i--) {
		const candidate = THINKING_LEVEL_ORDER[i];
		if (candidate && supported.has(candidate)) return candidate;
	}
	// Never climb above the ceiling when lower levels (or `off`) are disabled on
	// the model; `"off"` omits `reasoning` instead of raising effort.
	return "off";
}

/**
 * Prompt-level token guidance handed to the summary prompt.
 *
 * Distinct from the provider's HTTP output cap (`modelOutputCapTokens`): these
 * values only guide the prompt and mark oversized accepted checkpoints.
 */
export interface SummaryLengthBudget {
	/** Prompt target the summary should stay under. */
	targetTokens: number;
	/**
	 * Upper prompt-length guideline (not an HTTP `max_tokens` cap). Complete
	 * summaries above this guideline are still accepted and flagged via
	 * `summaryOverBudget`.
	 */
	promptCeilingTokens: number;
	/** Model's declared output cap shared between reasoning and summary text, if finite. */
	modelOutputCapTokens?: number;
}

/**
 * Resolve the prompt-level summary length budget from the model's output cap.
 *
 * @param model - model that will receive the summarization request
 * @param setting - `compaction.summaryTargetTokens`; the default applies when unset
 */
export function resolveSummaryLengthBudget(model: Model<any>, setting: number | undefined): SummaryLengthBudget {
	const modelOutputCapTokens = model.maxTokens > 0 ? model.maxTokens : undefined;
	const outputCap = modelOutputCapTokens ?? Number.POSITIVE_INFINITY;
	const requested = setting ?? DEFAULT_COMPACTION_SUMMARY_TARGET_TOKENS;
	const targetTokens = Math.max(1, Math.min(requested, Math.floor(outputCap * SUMMARY_TARGET_FRACTION)));
	const promptCeilingTokens = Math.max(
		targetTokens,
		Math.min(Math.floor(outputCap * SUMMARY_PROMPT_CEILING_FRACTION), targetTokens * 2),
	);
	return {
		targetTokens,
		promptCeilingTokens,
		...(modelOutputCapTokens !== undefined ? { modelOutputCapTokens } : {}),
	};
}
