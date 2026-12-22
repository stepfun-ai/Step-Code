import { describe, expect, it } from "vitest";
import { fetchStepModelCatalog, isStepProviderId, StepModelCatalogError } from "../src/step-provider/index.ts";

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("fetchStepModelCatalog", () => {
	it("lists usable models from {base}/v1/models with the bearer key", async () => {
		const calls: { url: string; headers: Record<string, string> }[] = [];
		const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
			calls.push({ url: String(input), headers: init?.headers as Record<string, string> });
			return jsonResponse({
				data: [
					{ id: "step-llm", model_type: "大语言模型", max_input_tokens: 128000 },
					{ id: "step-embed", model_type: "embedding" },
				],
			});
		}) as typeof fetch;

		const models = await fetchStepModelCatalog({
			apiBaseUrl: "https://api.test.com/step_plan",
			apiKey: "k",
			fetch: fetchFn,
		});

		expect(calls).toHaveLength(1);
		expect(calls[0].url).toBe("https://api.test.com/step_plan/v1/models");
		expect(calls[0].headers.authorization).toBe("Bearer k");
		expect(models.map((model) => model.id)).toEqual(["step-llm"]);
		expect(models[0].contextWindow).toBe(128000);
	});

	it("reads the output limit from max_output_tokens when the endpoint reports one", async () => {
		const fetchFn = (async () =>
			jsonResponse({
				data: [
					{ id: "step-limited", model_type: "大语言模型", max_input_tokens: 1024000, max_output_tokens: 64000 },
					{ id: "step-unlimited", model_type: "大语言模型", max_input_tokens: 262144 },
				],
			})) as typeof fetch;

		const models = await fetchStepModelCatalog({
			apiBaseUrl: "https://api.test.com/step_plan",
			apiKey: "k",
			fetch: fetchFn,
		});

		expect(models.map(({ id, contextWindow, maxTokens }) => ({ id, contextWindow, maxTokens }))).toEqual([
			{ id: "step-limited", contextWindow: 1024000, maxTokens: 64000 },
			{ id: "step-unlimited", contextWindow: 262144, maxTokens: 262144 },
		]);
	});

	it("throws on network failure, non-2xx and an empty list", async () => {
		const base = { apiBaseUrl: "https://api.test.com/step_plan", apiKey: "k" };
		const networkFailure = (async () => {
			throw new Error("offline");
		}) as typeof fetch;
		await expect(fetchStepModelCatalog({ ...base, fetch: networkFailure })).rejects.toBeInstanceOf(
			StepModelCatalogError,
		);

		const notFound = (async () => jsonResponse({}, 404)) as typeof fetch;
		const error = await fetchStepModelCatalog({ ...base, fetch: notFound }).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(StepModelCatalogError);
		expect((error as StepModelCatalogError).httpStatus).toBe(404);

		const empty = (async () => jsonResponse({ data: [] })) as typeof fetch;
		await expect(fetchStepModelCatalog({ ...base, fetch: empty })).rejects.toBeInstanceOf(StepModelCatalogError);
	});

	it("reports a 200 non-JSON body as unreadable", async () => {
		const garbage = (async () => new Response("<html>not json</html>", { status: 200 })) as typeof fetch;
		const error = await fetchStepModelCatalog({
			apiBaseUrl: "https://api.test.com/step_plan",
			apiKey: "k",
			fetch: garbage,
		}).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(StepModelCatalogError);
		expect((error as StepModelCatalogError).message).toMatch(/unreadable/);
	});
});

describe("isStepProviderId", () => {
	it("accepts step and step-api only", () => {
		expect(isStepProviderId("step")).toBe(true);
		expect(isStepProviderId("step-api")).toBe(true);
		expect(isStepProviderId("stepfun")).toBe(false);
		expect(isStepProviderId(undefined)).toBe(false);
	});
});
