import type { GenerateContentParameters } from "@google/genai";
import { describe, expect, it } from "vitest";
import { streamSimple as streamSimpleGoogle } from "../src/api/google-generative-ai.ts";
import { resolveGoogleThinkingLevel } from "../src/api/google-shared.ts";
import type { Context, Model, ThinkingBudgets, ThinkingLevel, ThinkingLevelMap } from "../src/types.ts";

const context: Context = {
	messages: [{ role: "user", content: "Hello", timestamp: 0 }],
};

function googleModel(id: string, thinkingLevelMap: ThinkingLevelMap): Model<"google-generative-ai"> {
	return {
		id,
		name: id,
		api: "google-generative-ai",
		provider: "test-google",
		baseUrl: "https://example.invalid/v1beta",
		reasoning: true,
		thinkingLevelMap,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 4096,
	};
}

async function captureGooglePayload(
	model: Model<"google-generative-ai">,
	reasoning?: ThinkingLevel,
	thinkingBudgets?: ThinkingBudgets,
	maxTokens?: number,
): Promise<GenerateContentParameters> {
	let payload: GenerateContentParameters | undefined;
	const result = await streamSimpleGoogle(model, context, {
		apiKey: "test",
		reasoning,
		thinkingBudgets,
		maxTokens,
		onPayload: (request) => {
			payload = request as GenerateContentParameters;
			throw new Error("payload captured");
		},
	}).result();

	expect(result.errorMessage).toContain("payload captured");
	if (!payload) throw new Error("Google payload was not captured");
	return payload;
}

describe("Google thinking level maps", () => {
	it("exhaustively resolves supported logical levels and mapping values", () => {
		const defaultExpectations = {
			minimal: "minimal",
			low: "low",
			medium: "medium",
			high: "high",
		} as const satisfies Partial<Record<ThinkingLevel, ThinkingLevel>>;
		for (const [level, expected] of Object.entries(defaultExpectations)) {
			expect(resolveGoogleThinkingLevel(googleModel("gemini-3.7-flash", {}), level as ThinkingLevel)).toBe(expected);
		}

		const mappedExpectations = {
			minimal: "minimal",
			low: "low",
			medium: "medium",
			high: "high",
			MINIMAL: "minimal",
			LOW: "low",
			MEDIUM: "medium",
			HIGH: "high",
		} as const;
		for (const [mapped, expected] of Object.entries(mappedExpectations)) {
			const model = googleModel("gemini-3.7-flash", { high: mapped, xhigh: mapped, max: mapped });
			expect(resolveGoogleThinkingLevel(model, "high")).toBe(expected);
			expect(resolveGoogleThinkingLevel(model, "xhigh")).toBe(expected);
			expect(resolveGoogleThinkingLevel(model, "max")).toBe(expected);
		}

		const invalidModel = googleModel("gemini-3.7-flash", { xhigh: "extreme" });
		expect(() => resolveGoogleThinkingLevel(invalidModel, "xhigh")).toThrow(
			"Unsupported Google thinking level mapping for test-google/gemini-3.7-flash: xhigh -> extreme",
		);
		expect(() => resolveGoogleThinkingLevel(googleModel("gemini-3.7-flash", {}), "max")).toThrow(
			"Unsupported Google thinking level mapping for test-google/gemini-3.7-flash: max -> undefined",
		);
	});

	it("uses the lowest supported level when reasoning is omitted on always-thinking Gemini 3+ models", async () => {
		const payload = await captureGooglePayload(
			googleModel("gemini-3.8-flash", {
				off: null,
				minimal: null,
				low: "low",
				medium: "medium",
				high: "high",
				xhigh: null,
				max: null,
			}),
		);

		expect(payload.config?.thinkingConfig).toEqual({ thinkingLevel: "LOW" });
	});

	it("preserves native medium effort for Gemini 3.1 Pro", async () => {
		const payload = await captureGooglePayload(
			googleModel("gemini-3.1-pro-preview", {
				off: null,
				minimal: null,
				low: "low",
				medium: "medium",
				high: "high",
				xhigh: null,
				max: null,
			}),
			"medium",
		);

		expect(payload.config?.thinkingConfig).toEqual({ includeThoughts: true, thinkingLevel: "MEDIUM" });
	});

	it("disables Gemini 2.5 thinking when reasoning is omitted", async () => {
		const payload = await captureGooglePayload(googleModel("gemini-2.5-flash", {}));

		expect(payload.config?.thinkingConfig).toEqual({ thinkingBudget: 0 });
	});

	it("uses thinking levels for Gemini 4 and Gemma 4 models", async () => {
		const gemini4 = await captureGooglePayload(googleModel("gemini-4-argon", {}), "medium");
		expect(gemini4.config?.thinkingConfig).toEqual({ includeThoughts: true, thinkingLevel: "MEDIUM" });

		const gemma4 = await captureGooglePayload(googleModel("gemma-4-27b", {}), "low");
		expect(gemma4.config?.thinkingConfig).toEqual({ includeThoughts: true, thinkingLevel: "LOW" });
	});

	it.each(["xhigh", "max"] as const)("maps Google Generative AI %s to a supported level", async (reasoning) => {
		const payload = await captureGooglePayload(
			googleModel("gemini-3.7-flash", { xhigh: "high", max: "high" }),
			reasoning,
		);

		expect(payload).toMatchObject({ config: { thinkingConfig: { includeThoughts: true, thinkingLevel: "HIGH" } } });
	});

	it("honors uppercase provider values for standard Google Generative AI levels", async () => {
		const payload = await captureGooglePayload(googleModel("gemini-3.7-flash", { high: "LOW" }), "high");

		expect(payload).toMatchObject({ config: { thinkingConfig: { thinkingLevel: "LOW" } } });
	});

	it("uses mapped Google Generative AI levels for token budgets", async () => {
		const payload = await captureGooglePayload(googleModel("gemini-2.5-flash", { xhigh: "high" }), "xhigh", {
			high: 1234,
		});

		expect(payload).toMatchObject({ config: { thinkingConfig: { thinkingBudget: 1234 } } });
	});

	it("leaves answer room under the output ceiling when a budget is capped", async () => {
		const payload = await captureGooglePayload(
			googleModel("gemini-2.5-pro", { medium: "medium" }),
			"medium",
			{ medium: 9000 },
			4096,
		);

		// The ceiling is 4096, so 9000 would leave no room for the answer itself.
		expect(payload).toMatchObject({
			config: { maxOutputTokens: 4096, thinkingConfig: { thinkingBudget: 3072 } },
		});
	});

	it("keeps a budget that already fits the ceiling", async () => {
		const payload = await captureGooglePayload(
			googleModel("gemini-2.5-flash", { low: "low" }),
			"low",
			{ low: 2048 },
			16384,
		);

		expect(payload).toMatchObject({ config: { thinkingConfig: { thinkingBudget: 2048 } } });
	});
});
