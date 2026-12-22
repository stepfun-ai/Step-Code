import { beforeEach, describe, expect, it, vi } from "vitest";

const googleGenAiMock = vi.hoisted(() => ({
	constructorCalls: [] as Array<Record<string, unknown>>,
	finishReason: "MALFORMED_FUNCTION_CALL",
	includeFunctionCall: false,
	streamChunks: undefined as Array<Record<string, unknown>> | undefined,
	throwError: undefined as unknown,
	/** Stands in for an SDK that gives up when its request signal aborts. */
	abortBeforeStream: false,
}));

vi.mock("@google/genai", () => {
	class GoogleGenAI {
		constructor(config: Record<string, unknown>) {
			googleGenAiMock.constructorCalls.push(config);
		}

		models = {
			generateContentStream: async (params: Record<string, unknown>) => {
				if (googleGenAiMock.throwError !== undefined) {
					throw googleGenAiMock.throwError;
				}
				const config = params.config as { abortSignal?: AbortSignal } | undefined;
				return (async function* () {
					const signal = config?.abortSignal;
					if (googleGenAiMock.abortBeforeStream && signal) {
						// Mirrors a request that stays in flight until its signal fires.
						if (!signal.aborted) {
							await new Promise<void>((resolve) =>
								signal.addEventListener("abort", () => resolve(), { once: true }),
							);
						}
						throw signal.reason;
					}
					if (googleGenAiMock.streamChunks) {
						yield* googleGenAiMock.streamChunks;
						return;
					}
					yield {
						responseId: "google-response-id",
						candidates: [
							{
								finishReason: googleGenAiMock.finishReason,
								...(googleGenAiMock.includeFunctionCall && {
									content: {
										parts: [
											{
												functionCall: {
													id: "call-1",
													name: "echo",
													args: { value: "truncated" },
												},
											},
										],
									},
								}),
							},
						],
						usageMetadata: {
							promptTokenCount: 10,
							cachedContentTokenCount: 2,
							candidatesTokenCount: 5,
							thoughtsTokenCount: 3,
							totalTokenCount: 18,
						},
					};
				})();
			},
		};
	}

	return {
		FinishReason: {
			STOP: "STOP",
			MAX_TOKENS: "MAX_TOKENS",
			CONTINUATION: "CONTINUATION",
			BLOCKLIST: "BLOCKLIST",
			PROHIBITED_CONTENT: "PROHIBITED_CONTENT",
			SPII: "SPII",
			SAFETY: "SAFETY",
			IMAGE_SAFETY: "IMAGE_SAFETY",
			IMAGE_PROHIBITED_CONTENT: "IMAGE_PROHIBITED_CONTENT",
			IMAGE_RECITATION: "IMAGE_RECITATION",
			IMAGE_OTHER: "IMAGE_OTHER",
			RECITATION: "RECITATION",
			FINISH_REASON_UNSPECIFIED: "FINISH_REASON_UNSPECIFIED",
			OTHER: "OTHER",
			LANGUAGE: "LANGUAGE",
			MALFORMED_FUNCTION_CALL: "MALFORMED_FUNCTION_CALL",
			UNEXPECTED_TOOL_CALL: "UNEXPECTED_TOOL_CALL",
			TOO_MANY_TOOL_CALLS: "TOO_MANY_TOOL_CALLS",
			NO_IMAGE: "NO_IMAGE",
		},
		FunctionCallingConfigMode: {
			AUTO: "AUTO",
			NONE: "NONE",
			ANY: "ANY",
			VALIDATED: "VALIDATED",
		},
		GoogleGenAI,
		ThinkingLevel: {
			THINKING_LEVEL_UNSPECIFIED: "THINKING_LEVEL_UNSPECIFIED",
			MINIMAL: "MINIMAL",
			LOW: "LOW",
			MEDIUM: "MEDIUM",
			HIGH: "HIGH",
		},
	};
});

import { stream as streamGoogleGenerativeAi } from "../src/api/google-generative-ai.ts";
import type { AssistantMessageEvent, Context, Model, ProviderResponse } from "../src/types.ts";
import { getPiUserAgent } from "../src/utils/pi-user-agent.ts";

function googleModel(overrides: Partial<Model<"google-generative-ai">> = {}): Model<"google-generative-ai"> {
	return {
		id: "gemini-2.5-flash",
		name: "Gemini 2.5 Flash",
		api: "google-generative-ai",
		provider: "google",
		baseUrl: "https://generativelanguage.googleapis.com/v1beta",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1048576,
		maxTokens: 65536,
		...overrides,
	};
}

const context: Context = {
	messages: [{ role: "user", content: "hello", timestamp: Date.now() }],
};

beforeEach(() => {
	googleGenAiMock.constructorCalls.length = 0;
	googleGenAiMock.streamChunks = undefined;
	googleGenAiMock.throwError = undefined;
	googleGenAiMock.finishReason = "MALFORMED_FUNCTION_CALL";
	googleGenAiMock.includeFunctionCall = false;
	googleGenAiMock.abortBeforeStream = false;
});

async function captureGoogleHttpOptions(options?: Parameters<typeof streamGoogleGenerativeAi>[2]): Promise<{
	headers?: Record<string, string>;
	fetch?: typeof globalThis.fetch;
	baseUrl?: string;
	apiVersion?: string;
}> {
	googleGenAiMock.finishReason = "STOP";
	await streamGoogleGenerativeAi(googleModel(), context, {
		apiKey: "test-api-key",
		...options,
	}).result();

	expect(googleGenAiMock.constructorCalls).toHaveLength(1);
	return googleGenAiMock.constructorCalls[0].httpOptions as {
		headers?: Record<string, string>;
		fetch?: typeof globalThis.fetch;
		baseUrl?: string;
		apiVersion?: string;
	};
}

describe("Google Generative AI streaming and error contracts", () => {
	it("preserves raw Gemini finish reasons for errors", async () => {
		const message = await streamGoogleGenerativeAi(googleModel(), context, {
			apiKey: "test-api-key",
		}).result();

		expect(message.stopReason).toBe("error");
		expect(message.rawStopReason).toBe("MALFORMED_FUNCTION_CALL");
		expect(message.errorMessage).toBe("Provider stopped with: MALFORMED_FUNCTION_CALL");
	});

	it("preserves MAX_TOKENS and CONTINUATION with a tool call as length", async () => {
		for (const finishReason of ["MAX_TOKENS", "CONTINUATION"]) {
			googleGenAiMock.finishReason = finishReason;
			googleGenAiMock.includeFunctionCall = true;

			const message = await streamGoogleGenerativeAi(googleModel(), context, {
				apiKey: "test-api-key",
			}).result();

			expect(message.stopReason).toBe("length");
			expect(message.rawStopReason).toBe(finishReason);
			expect(message.content.some((block) => block.type === "toolCall")).toBe(true);
		}
	});

	it("maps STOP with a tool call to toolUse and accounts for thoughts and cached tokens", async () => {
		googleGenAiMock.finishReason = "STOP";
		googleGenAiMock.includeFunctionCall = true;

		const message = await streamGoogleGenerativeAi(googleModel(), context, {
			apiKey: "test-api-key",
		}).result();

		expect(message.stopReason).toBe("toolUse");
		expect(message.rawStopReason).toBe("STOP");
		expect(message.responseId).toBe("google-response-id");
		expect(message.usage.input).toBe(8);
		expect(message.usage.cacheRead).toBe(2);
		expect(message.usage.output).toBe(8);
		expect(message.usage.reasoning).toBe(3);
		expect(message.usage.totalTokens).toBe(18);
	});

	it("emits an unaliased empty start snapshot before mutating content", async () => {
		googleGenAiMock.streamChunks = [
			{
				responseId: "resp_google",
				candidates: [{ content: { parts: [{ text: "hello" }] } }],
			},
			{
				candidates: [{ finishReason: "STOP" }],
				usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1, totalTokenCount: 3 },
			},
		];

		const s = streamGoogleGenerativeAi(googleModel(), context, { apiKey: "test-api-key" });
		const events: AssistantMessageEvent[] = [];
		for await (const event of s) events.push(event);
		const final = await s.result();

		const startEvent = events.find((e) => e.type === "start");
		expect(startEvent?.type).toBe("start");
		if (startEvent?.type === "start") {
			expect(startEvent.partial.content).toEqual([]);
		}
		expect(final.content).toEqual([{ type: "text", text: "hello" }]);
	});

	it("classifies HTTP status errors and notifies onErrorResponse", async () => {
		const error = Object.assign(new Error("Too Many Requests"), { status: 429 });
		googleGenAiMock.throwError = error;
		const errorResponses: ProviderResponse[] = [];

		const message = await streamGoogleGenerativeAi(googleModel(), context, {
			apiKey: "test-api-key",
			maxRetries: 0,
			onErrorResponse: (response) => {
				errorResponses.push(response);
			},
		}).result();

		expect(message.stopReason).toBe("error");
		expect(message.errorKind).toBe("rate_limit");
		expect(errorResponses).toEqual([{ status: 429, headers: {} }]);
	});

	it("surfaces promptFeedback block reasons when no candidate finishReason arrives", async () => {
		googleGenAiMock.streamChunks = [
			{
				promptFeedback: {
					blockReason: "SAFETY",
					blockReasonMessage: "Blocked by safety filter",
					safetyRatings: [{ category: "HARM_CATEGORY_DANGEROUS_CONTENT", probability: "HIGH" }],
				},
			},
		];

		const message = await streamGoogleGenerativeAi(googleModel(), context, {
			apiKey: "test-api-key",
		}).result();

		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toBe(
			"Google prompt blocked: SAFETY. Blocked by safety filter. Safety rating: HARM_CATEGORY_DANGEROUS_CONTENT (HIGH)",
		);
	});

	it("ends the stream with a timeout error instead of hanging when the deadline fires", async () => {
		googleGenAiMock.abortBeforeStream = true;

		const message = await streamGoogleGenerativeAi(googleModel(), context, {
			apiKey: "test-api-key",
			timeoutMs: 5,
		}).result();

		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toMatch(/abort/i);
		expect(message.retryAfterMs).toBeUndefined();
	});

	it("sends no deadline when the host asks for none", async () => {
		googleGenAiMock.streamChunks = [{ candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] }];

		for (const timeoutMs of [undefined, 0, -1]) {
			const message = await streamGoogleGenerativeAi(googleModel(), context, {
				apiKey: "test-api-key",
				timeoutMs,
			}).result();
			expect(message.stopReason).toBe("stop");
		}
	});

	it("reports a caller abort as aborting rather than timing out", async () => {
		googleGenAiMock.abortBeforeStream = true;
		const controller = new AbortController();
		controller.abort();

		const message = await streamGoogleGenerativeAi(googleModel(), context, {
			apiKey: "test-api-key",
			signal: controller.signal,
			timeoutMs: 60_000,
		}).result();

		expect(message.stopReason).toBe("aborted");
	});

	it("never reports negative input tokens when caching exceeds the prompt count", async () => {
		googleGenAiMock.streamChunks = [
			{
				candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }],
				usageMetadata: { promptTokenCount: 2, cachedContentTokenCount: 9, totalTokenCount: 11 },
			},
		];

		const message = await streamGoogleGenerativeAi(googleModel(), context, { apiKey: "test-api-key" }).result();

		expect(message.usage.input).toBe(0);
		expect(message.usage.cacheRead).toBe(9);
	});

	it("configures User-Agent case-insensitively, delegates custom fetch, and sets empty apiVersion", async () => {
		const defaultHttp = await captureGoogleHttpOptions();
		expect(defaultHttp.headers?.["User-Agent"]).toBe(getPiUserAgent());
		expect(typeof defaultHttp.fetch).toBe("function");
		expect(defaultHttp.baseUrl).toBe("https://generativelanguage.googleapis.com/v1beta");
		expect(defaultHttp.apiVersion).toBe("");

		googleGenAiMock.constructorCalls.length = 0;
		const customFetch = vi.fn(async () => new Response("ok", { status: 200 })) as unknown as typeof globalThis.fetch;
		const customHttp = await captureGoogleHttpOptions({
			headers: { "user-agent": "custom-agent" },
			fetch: customFetch,
		});
		expect(customHttp.headers).toEqual({ "user-agent": "custom-agent" });
		await customHttp.fetch?.("https://example.invalid", {});
		expect(customFetch).toHaveBeenCalledTimes(1);

		googleGenAiMock.constructorCalls.length = 0;
		const clientHttp = await captureGoogleHttpOptions({
			userAgent: { name: "custom-client", version: "1.0.0" },
		});
		expect(clientHttp.headers?.["User-Agent"]).toBe(getPiUserAgent({ name: "custom-client", version: "1.0.0" }));
	});
});
