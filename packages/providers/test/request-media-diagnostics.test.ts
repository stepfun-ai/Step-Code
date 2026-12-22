import { describe, expect, it, vi } from "vitest";
import { streamSimple as streamAnthropic } from "../src/api/anthropic-messages.ts";
import { streamSimple as streamOpenAICompletions } from "../src/api/openai-completions.ts";
import { streamSimple as streamOpenAIResponses } from "../src/api/openai-responses.ts";
import { reportRequestDiagnostics } from "../src/api/request-diagnostics.ts";
import type {
	Api,
	AssistantMessageEventStream,
	Context,
	FetchFunction,
	Model,
	RequestDiagnostic,
	SimpleStreamOptions,
} from "../src/types.ts";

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

const context: Context = {
	messages: [
		{
			role: "user",
			content: [
				{ type: "text", text: "look" },
				{ type: "image", data: "Zml4dHVyZQ==", mimeType: "image/png" },
			],
			timestamp: 1,
		},
	],
};

type AdapterRun = (model: Model<Api>, context: Context, options: SimpleStreamOptions) => AssistantMessageEventStream;

const adapters: Array<{ name: string; run: AdapterRun; api: Api }> = [
	{ name: "anthropic", run: streamAnthropic as AdapterRun, api: "anthropic-messages" },
	{ name: "openai-completions", run: streamOpenAICompletions as AdapterRun, api: "openai-completions" },
	{ name: "openai-responses", run: streamOpenAIResponses as AdapterRun, api: "openai-responses" },
];

describe("request media diagnostics", () => {
	it("isolates asynchronous observer rejection", async () => {
		const onRequestDiagnostics = async () => {
			throw new Error("observer failed");
		};
		expect(() =>
			reportRequestDiagnostics(
				{ onRequestDiagnostics },
				[
					{
						type: "media_omitted",
						mediaType: "image",
						reason: "unsupported_input",
						messageIndex: 0,
						messageRole: "user",
						count: 1,
					},
				],
				createModel("openai-completions"),
			),
		).not.toThrow();
		await Promise.resolve();
	});

	for (const adapter of adapters) {
		it(`${adapter.name} reports omissions before dispatch and isolates callback failures`, async () => {
			const order: string[] = [];
			const diagnostics: RequestDiagnostic[][] = [];
			const fetchFn = vi.fn<FetchFunction>(async () => {
				order.push("fetch");
				return new Response(JSON.stringify({ error: { message: "stop after dispatch" } }), {
					status: 401,
					headers: { "content-type": "application/json" },
				});
			});
			const onRequestDiagnostics = vi.fn((items: readonly RequestDiagnostic[]) => {
				order.push("diagnostics");
				diagnostics.push([...items]);
				throw new Error("observer failed");
			});

			await adapter
				.run(createModel(adapter.api), context, {
					apiKey: "test-key",
					fetch: fetchFn,
					maxRetries: 0,
					onRequestDiagnostics,
				})
				.result();

			expect(order).toEqual(["diagnostics", "fetch"]);
			expect(onRequestDiagnostics).toHaveBeenCalledTimes(1);
			expect(diagnostics[0]).toEqual([
				{
					type: "media_omitted",
					mediaType: "image",
					reason: "unsupported_input",
					messageIndex: 0,
					messageRole: "user",
					count: 1,
				},
			]);
		});
	}

	it("reports once when the provider transport retries the same payload", async () => {
		let fetches = 0;
		const onRequestDiagnostics = vi.fn();
		const fetchFn = vi.fn<FetchFunction>(async () => {
			fetches += 1;
			return new Response(JSON.stringify({ error: { message: "retry" } }), {
				status: fetches === 1 ? 500 : 401,
				headers: { "content-type": "application/json" },
			});
		});

		await streamOpenAICompletions(createModel("openai-completions"), context, {
			apiKey: "test-key",
			fetch: fetchFn,
			maxRetries: 1,
			onRequestDiagnostics,
		}).result();

		expect(fetches).toBe(2);
		expect(onRequestDiagnostics).toHaveBeenCalledTimes(1);
	});
});
