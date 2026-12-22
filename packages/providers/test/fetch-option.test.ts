import { afterEach, describe, expect, it, vi } from "vitest";
import { streamSimple as streamAnthropic } from "../src/api/anthropic-messages.ts";
import { streamSimple as streamGoogle } from "../src/api/google-generative-ai.ts";
import { streamSimple as streamOpenAICompletions } from "../src/api/openai-completions.ts";
import { streamSimple as streamOpenAIResponses } from "../src/api/openai-responses.ts";
import type { Api, Context, FetchFunction, Model, ProviderResponse } from "../src/types.ts";

const context: Context = {
	messages: [{ role: "user", content: "hello", timestamp: 1 }],
};

function createModel<TApi extends Api>(api: TApi): Model<TApi> {
	return {
		id: "test-model",
		name: "Test Model",
		api,
		provider: "test-provider",
		baseUrl: "https://upstream.test/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 10_000,
		maxTokens: 1_000,
	};
}

function mockFetches() {
	const fallback = vi.fn<FetchFunction>(async () => {
		throw new Error("ambient fetch must not be called");
	});
	const custom = vi.fn<FetchFunction>(
		async () =>
			new Response(JSON.stringify({ error: { message: "upstream rejected request" } }), {
				status: 401,
				headers: { "content-type": "application/json" },
			}),
	);
	vi.stubGlobal("fetch", fallback);
	return { custom, fallback };
}

function expectOnlyCustomFetch(
	custom: ReturnType<typeof vi.fn<FetchFunction>>,
	fallback: ReturnType<typeof vi.fn<FetchFunction>>,
) {
	expect(custom).toHaveBeenCalled();
	expect(fallback).not.toHaveBeenCalled();
	expect(globalThis.fetch).toBe(fallback);
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("fetch stream option", () => {
	it("passes fetch through streamSimple to the Anthropic SDK", async () => {
		const { custom, fallback } = mockFetches();
		await streamAnthropic(createModel("anthropic-messages"), context, {
			apiKey: "test-key",
			fetch: custom,
			maxRetries: 0,
		}).result();
		expectOnlyCustomFetch(custom, fallback);
	});

	it("passes fetch through streamSimple to OpenAI SDK adapters", async () => {
		const { custom, fallback } = mockFetches();
		const adapters = [
			() =>
				streamOpenAICompletions(createModel("openai-completions"), context, {
					apiKey: "test-key",
					fetch: custom,
					maxRetries: 0,
				}).result(),
			() =>
				streamOpenAIResponses(createModel("openai-responses"), context, {
					apiKey: "test-key",
					fetch: custom,
					maxRetries: 0,
				}).result(),
		];
		for (const run of adapters) {
			await run();
		}
		expect(custom).toHaveBeenCalledTimes(adapters.length);
		expect(fallback).not.toHaveBeenCalled();
		expect(globalThis.fetch).toBe(fallback);
	});

	it("passes fetch through streamSimple to the Google GenAI SDK and reports headers on success and 429 errors", async () => {
		const fallback = vi.fn<FetchFunction>(async () => {
			throw new Error("ambient fetch must not be called");
		});
		vi.stubGlobal("fetch", fallback);

		const okFetch = vi.fn<FetchFunction>(
			async () =>
				new Response(
					`data: ${JSON.stringify({
						responseId: "resp-1",
						candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }],
						usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
					})}\n\n`,
					{
						status: 200,
						headers: { "content-type": "text/event-stream", "x-goog-request-id": "req-ok" },
					},
				),
		);
		const responses: ProviderResponse[] = [];
		const okMsg = await streamGoogle(createModel("google-generative-ai"), context, {
			apiKey: "test-key",
			fetch: okFetch,
			maxRetries: 0,
			onResponse: (response) => {
				responses.push(response);
			},
		}).result();
		expectOnlyCustomFetch(okFetch, fallback);
		expect(okMsg.stopReason).toBe("stop");
		expect(responses).toEqual([
			{ status: 200, headers: { "content-type": "text/event-stream", "x-goog-request-id": "req-ok" } },
		]);

		const rateLimitFetch = vi.fn<FetchFunction>(
			async () =>
				new Response(JSON.stringify({ error: { code: 429, message: "quota hit", status: "RESOURCE_EXHAUSTED" } }), {
					status: 429,
					headers: { "content-type": "application/json", "retry-after": "12", "x-request-id": "req-429" },
				}),
		);
		const errorResponses: ProviderResponse[] = [];
		const errMsg = await streamGoogle(createModel("google-generative-ai"), context, {
			apiKey: "test-key",
			fetch: rateLimitFetch,
			maxRetries: 0,
			onErrorResponse: (response) => {
				errorResponses.push(response);
			},
		}).result();
		expectOnlyCustomFetch(rateLimitFetch, fallback);
		expect(errMsg.stopReason).toBe("error");
		expect(errMsg.errorKind).toBe("rate_limit");
		expect(errMsg.retryAfterMs).toBe(12_000);
		expect(errorResponses).toEqual([
			{
				status: 429,
				headers: { "content-type": "application/json", "retry-after": "12", "x-request-id": "req-429" },
			},
		]);
	});
});
