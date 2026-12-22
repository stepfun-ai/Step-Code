/**
 * Summarization request policy shared by compaction and branch summaries.
 *
 * A summarization request shares the model's output cap with its own reasoning
 * tokens. Inheriting the session's thinking level lets reasoning consume most of
 * that budget (observed 40k-47k of a 64k cap), which truncates the summary body.
 * {@link resolveCompactionThinkingLevel} caps it, and
 * {@link resolveSummaryLengthBudget} gives the prompt an explicit target and
 * bounds the request's output cap.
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

/**
 * Share of the output cap a summary targets. Reasoning must fit in the rest, so a
 * target above half the cap truncates whenever the model thinks at its default
 * effort.
 */
const SUMMARY_TARGET_FRACTION = 0.5;

/** Upper prompt-guideline share of the model's output cap, also used as the HTTP summary cap. */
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
 * Prompt-level token guidance handed to the summary prompt, plus the HTTP output
 * cap derived from that guidance. The prompt values also mark oversized accepted
 * checkpoints; `requestMaxTokens` is the cap actually sent to the provider.
 */
export interface SummaryLengthBudget {
	/** Prompt target the summary should stay under. */
	targetTokens: number;
	/**
	 * Upper prompt-length guideline. Complete summaries above this guideline are
	 * still accepted when the provider permits them and flagged via
	 * `summaryOverBudget`; the same value also seeds `requestMaxTokens`.
	 */
	promptCeilingTokens: number;
	/** Model's declared output cap shared between reasoning and summary text, if finite. */
	modelOutputCapTokens?: number;
	/** HTTP output cap for the summary request, including reasoning tokens. */
	requestMaxTokens: number;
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
		requestMaxTokens: Math.min(modelOutputCapTokens ?? Number.POSITIVE_INFINITY, promptCeilingTokens),
		...(modelOutputCapTokens !== undefined ? { modelOutputCapTokens } : {}),
	};
}
