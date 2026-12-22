import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Model } from "@step-harness/providers";
import { afterEach, describe, expect, it } from "vitest";
import { resolveCompactionThinkingLevel, resolveSummaryLengthBudget } from "../src/core/compaction/index.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";

/** The model from the reported incident: adaptive thinking, 64k output cap, 1M window. */
function createOpusModel(): Model<"anthropic-messages"> {
	return {
		id: "claude-opus-5-5-working",
		name: "Claude Opus 5.5",
		api: "anthropic-messages",
		provider: "stepcode-anthropic",
		baseUrl: "https://example.invalid",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1000000,
		maxTokens: 64000,
		thinkingLevelMap: { off: "off", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
		compat: { forceAdaptiveThinking: true },
	};
}

/** A budget-thinking model with no `max` level at all. */
function createLimitedModel(): Model<"anthropic-messages"> {
	return {
		id: "limited-thinking-model",
		name: "Limited thinking model",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://example.invalid",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200000,
		maxTokens: 32000,
		thinkingLevelMap: { off: "off", low: "low", medium: "medium" },
	};
}

describe("resolveCompactionThinkingLevel", () => {
	const model = createOpusModel();

	it("caps the session level at the configured ceiling", () => {
		expect(resolveCompactionThinkingLevel(model, "max", "low")).toBe("low");
		expect(resolveCompactionThinkingLevel(model, "max", "medium")).toBe("medium");
		expect(resolveCompactionThinkingLevel(model, "xhigh", "low")).toBe("low");
	});

	it("keeps the session level when it is already below the ceiling", () => {
		expect(resolveCompactionThinkingLevel(model, "low", "max")).toBe("low");
		expect(resolveCompactionThinkingLevel(model, "medium", "high")).toBe("medium");
	});

	it("inherits the session level when unset or explicitly inherited", () => {
		expect(resolveCompactionThinkingLevel(model, "max", "inherit")).toBe("max");
		expect(resolveCompactionThinkingLevel(model, "max", undefined)).toBe("max");
	});

	it("can turn reasoning off for the summary request", () => {
		expect(resolveCompactionThinkingLevel(model, "max", "off")).toBe("off");
	});

	it("clamps to a level the model accepts instead of sending an unsupported one", () => {
		const limited = createLimitedModel();
		// `max` is not in this model's map; clamping must not send it.
		expect(resolveCompactionThinkingLevel(limited, "max", "max")).not.toBe("max");
		expect(resolveCompactionThinkingLevel(limited, "max", "low")).toBe("low");
	});

	it("never climbs above the configured ceiling when lower levels are unsupported", () => {
		// `minimal` and `low` disabled (`off`, `medium`, `high` supported):
		// ceiling `low` must fall downward to `off`, never climb to `medium`.
		const noLowModel: Model<"anthropic-messages"> = {
			...createOpusModel(),
			thinkingLevelMap: { minimal: null, low: null },
		};
		expect(resolveCompactionThinkingLevel(noLowModel, "max", "low")).toBe("off");
		expect(resolveCompactionThinkingLevel(noLowModel, "max", "medium")).toBe("medium");

		// Only `low` disabled while `minimal` is explicitly supported:
		// ceiling `low` picks the highest supported level <= `low` (`minimal`), never `medium`.
		const minimalOnlyBelowLow: Model<"anthropic-messages"> = {
			...createOpusModel(),
			thinkingLevelMap: { minimal: "minimal", low: null },
		};
		expect(resolveCompactionThinkingLevel(minimalOnlyBelowLow, "max", "low")).toBe("minimal");

		// `off` disabled (`low`, `medium`, `high` supported):
		// ceiling `off` still resolves to `off` (omitting `reasoning`), never climbing above `off`.
		const noOffModel: Model<"anthropic-messages"> = {
			...createOpusModel(),
			thinkingLevelMap: { off: null, minimal: null },
		};
		expect(resolveCompactionThinkingLevel(noOffModel, "max", "off")).toBe("off");
		expect(resolveCompactionThinkingLevel(noOffModel, "max", "low")).toBe("low");

		// `off`, `minimal`, and `low` all disabled (`medium`, `high` supported):
		// ceiling `low` (from setting or session) falls back to `off`, never climbs to `medium`.
		const noOffNoLowModel: Model<"anthropic-messages"> = {
			...createOpusModel(),
			thinkingLevelMap: { off: null, minimal: null, low: null },
		};
		expect(resolveCompactionThinkingLevel(noOffNoLowModel, "max", "low")).toBe("off");
		expect(resolveCompactionThinkingLevel(noOffNoLowModel, "low", "medium")).toBe("off");
		expect(resolveCompactionThinkingLevel(noOffNoLowModel, "max", "medium")).toBe("medium");
	});

	it("returns off for non-reasoning models when a ceiling applies", () => {
		const nonReasoning: Model<"anthropic-messages"> = { ...createOpusModel(), reasoning: false };
		expect(resolveCompactionThinkingLevel(nonReasoning, "max", "low")).toBe("off");
	});
});

describe("resolveSummaryLengthBudget", () => {
	it("targets half the output cap and distinguishes prompt ceiling from model output cap", () => {
		const opus = createOpusModel();
		const budget = resolveSummaryLengthBudget(opus, undefined);

		expect(budget.targetTokens).toBe(16000);
		expect(budget.promptCeilingTokens).toBe(32000);
		expect(budget.requestMaxTokens).toBe(32000);
		expect(budget.modelOutputCapTokens).toBe(64000);
		expect(budget.promptCeilingTokens).toBeLessThan(opus.maxTokens);
	});

	it("honors an explicit smaller target", () => {
		expect(resolveSummaryLengthBudget(createOpusModel(), 4000).targetTokens).toBe(4000);
	});

	it("caps the target at half the output cap even when configured higher", () => {
		const budget = resolveSummaryLengthBudget(createLimitedModel(), 30000);

		expect(budget.targetTokens).toBe(16000);
		expect(budget.promptCeilingTokens).toBeLessThanOrEqual(createLimitedModel().maxTokens);
	});

	it("never produces a zero or negative budget and omits modelOutputCapTokens when maxTokens is unset", () => {
		const budget = resolveSummaryLengthBudget(createLimitedModel(), 0);

		expect(budget.targetTokens).toBeGreaterThan(0);
		expect(budget.promptCeilingTokens).toBeGreaterThanOrEqual(budget.targetTokens);

		const uncapped = resolveSummaryLengthBudget({ ...createLimitedModel(), maxTokens: 0 }, 8000);
		expect(uncapped.targetTokens).toBe(8000);
		expect(uncapped.promptCeilingTokens).toBe(16000);
		expect(uncapped.requestMaxTokens).toBe(16000);
		expect(uncapped.modelOutputCapTokens).toBeUndefined();
	});
});

const settingsCleanups: Array<() => void> = [];
afterEach(() => {
	while (settingsCleanups.length > 0) settingsCleanups.pop()?.();
});

describe("compaction thinking level settings", () => {
	function createSettingsManager(): SettingsManager {
		const tempDir = mkdtempSync(join(tmpdir(), "compaction-thinking-settings-"));
		settingsCleanups.push(() => rmSync(tempDir, { recursive: true, force: true }));
		return SettingsManager.create(tempDir, tempDir);
	}

	it("defaults to a low ceiling and the default summary target", () => {
		const settings = createSettingsManager();

		expect(settings.getCompactionThinkingLevel()).toBe("low");
		expect(settings.getCompactionSummaryTargetTokens()).toBe(16000);
		expect(settings.getCompactionSettings()).toMatchObject({
			thinkingLevel: "low",
			summaryTargetTokens: 16000,
		});
	});

	it("reads an explicit ceiling and target", () => {
		const settings = createSettingsManager();
		settings.applyOverrides({ compaction: { thinkingLevel: "medium", summaryTargetTokens: 8000 } });

		expect(settings.getCompactionThinkingLevel()).toBe("medium");
		expect(settings.getCompactionSummaryTargetTokens()).toBe(8000);
	});

	it("keeps `inherit` for the previous behavior", () => {
		const settings = createSettingsManager();
		settings.applyOverrides({ compaction: { thinkingLevel: "inherit" } });

		expect(settings.getCompactionThinkingLevel()).toBe("inherit");
	});

	it.each([
		{ name: "an unknown level", thinkingLevel: "turbo" as never },
		{ name: "a non-string level", thinkingLevel: 3 as never },
	])("falls back to the default for $name", ({ thinkingLevel }) => {
		const settings = createSettingsManager();
		settings.applyOverrides({ compaction: { thinkingLevel } });

		expect(settings.getCompactionThinkingLevel()).toBe("low");
	});

	it.each([
		{ name: "zero", summaryTargetTokens: 0 },
		{ name: "a negative value", summaryTargetTokens: -5 },
		{ name: "a fraction", summaryTargetTokens: 1.5 },
	])("falls back to the default summary target for $name", ({ summaryTargetTokens }) => {
		const settings = createSettingsManager();
		settings.applyOverrides({ compaction: { summaryTargetTokens } });

		expect(settings.getCompactionSummaryTargetTokens()).toBe(16000);
	});
});
