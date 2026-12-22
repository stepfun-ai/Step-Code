import { describe, expect, it } from "vitest";
import { promptCacheTtlMs } from "../src/api/simple-options.ts";
import type { Model } from "../src/types.ts";
import { anthropicModel, responsesModel } from "./helpers/step-fixtures.ts";

const MINUTE = 60_000;

function completionsModel(overrides: Partial<Model<"openai-completions">> = {}): Model<"openai-completions"> {
	return {
		id: "completions-model",
		name: "Completions model",
		api: "openai-completions",
		provider: "stepfun",
		baseUrl: "https://api.test.com/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 },
		contextWindow: 100_000,
		maxTokens: 8_192,
		...overrides,
	};
}

describe("promptCacheTtlMs", () => {
	it("uses Anthropic's five-minute cache unless long retention is requested", () => {
		expect(promptCacheTtlMs(anthropicModel())).toBe(5 * MINUTE);
		expect(promptCacheTtlMs(anthropicModel(), { cacheRetention: "short" })).toBe(5 * MINUTE);
	});

	it("follows the one-hour Anthropic cache when the model asks for it", () => {
		expect(promptCacheTtlMs(anthropicModel({ cacheRetention: "long" }))).toBe(60 * MINUTE);
		expect(promptCacheTtlMs(anthropicModel(), { cacheRetention: "long" })).toBe(60 * MINUTE);
	});

	it("keeps the short lifetime when the provider cannot hold an hour", () => {
		// Sending `ttl: "1h"` to a gateway that does not support it would be ignored, so the entry it
		// actually keeps is the ephemeral one.
		const model = anthropicModel({
			cacheRetention: "long",
			compat: { supportsLongCacheRetention: false },
		});
		expect(promptCacheTtlMs(model)).toBe(5 * MINUTE);
	});

	it("uses the twenty-four-hour retention the OpenAI-compatible APIs accept", () => {
		expect(promptCacheTtlMs(responsesModel({ cacheRetention: "long" }))).toBe(24 * 60 * MINUTE);
		expect(promptCacheTtlMs(completionsModel({ cacheRetention: "long" }))).toBe(24 * 60 * MINUTE);
	});

	it("assumes a server-managed cache when the request names no lifetime", () => {
		// StepFun keeps an automatic prefix cache and documents LRU eviction rather than a TTL, so
		// this is an assumption stated once, not a provider fact.
		expect(promptCacheTtlMs(completionsModel())).toBe(30 * MINUTE);
		expect(promptCacheTtlMs(responsesModel())).toBe(30 * MINUTE);
	});

	it("reports no cache at all when retention is none", () => {
		expect(promptCacheTtlMs(completionsModel({ cacheRetention: "none" }))).toBe(0);
		expect(promptCacheTtlMs(anthropicModel({ cacheRetention: "none" }))).toBe(0);
		expect(promptCacheTtlMs(anthropicModel(), { cacheRetention: "none" })).toBe(0);
	});
});
