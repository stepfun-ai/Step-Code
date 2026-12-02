import { arch, platform, release } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { streamSimple as streamAnthropic } from "../src/api/anthropic-messages.ts";
import { streamSimple as streamOpenAICompletions } from "../src/api/openai-completions.ts";
import { streamSimple as streamOpenAIResponses } from "../src/api/openai-responses.ts";
import { createModels, createProvider } from "../src/models.ts";
import type { Api, Context, FetchFunction, Model } from "../src/types.ts";
import { AssistantMessageEventStream } from "../src/utils/event-stream.ts";
import { getPiUserAgent, type UserAgentClient } from "../src/utils/pi-user-agent.ts";

const context: Context = {
	messages: [{ role: "user", content: "hello", timestamp: 1 }],
};

const client: UserAgentClient = { name: "stepcode-cli", version: "1.4.2" };

function runtimeToken(): string {
	return `stepcode (${platform()} ${release()}; ${arch()})`;
}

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

function completedStream(requestModel: Model<Api>): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	queueMicrotask(() => {
		stream.end({
			role: "assistant",
			content: [],
			api: requestModel.api,
			provider: requestModel.provider,
			model: requestModel.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 0,
		});
	});
	return stream;
}

function readHeader(headers: unknown, name: string): string | undefined {
	if (headers === undefined || headers === null) return undefined;
	if (headers instanceof Headers) return headers.get(name) ?? undefined;
	const entries: Array<readonly [string, string]> = Array.isArray(headers)
		? (headers as Array<readonly [string, string]>)
		: Object.entries(headers as Record<string, string>);
	return entries.find(([headerName]) => headerName.toLowerCase() === name)?.[1];
}

/** Captures the `User-Agent` each adapter sends on the wire. */
function captureUserAgents() {
	const userAgents: Array<string | undefined> = [];
	const fetch = vi.fn<FetchFunction>(async (_input, init) => {
		userAgents.push(readHeader(init?.headers, "user-agent"));
		return new Response(JSON.stringify({ error: { message: "upstream rejected request" } }), {
			status: 401,
			headers: { "content-type": "application/json" },
		});
	});
	return { fetch, userAgents };
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("getPiUserAgent", () => {
	it("reports only the runtime when no client identity is supplied", () => {
		expect(getPiUserAgent()).toBe(runtimeToken());
	});

	it("appends the client product and version", () => {
		expect(getPiUserAgent(client)).toBe(`${runtimeToken()} stepcode-cli/1.4.2`);
	});

	it("drops a malformed client token instead of rewriting the runtime token", () => {
		const malformed: UserAgentClient[] = [
			{ name: "stepcode cli", version: "1.4.2" },
			{ name: "stepcode-cli", version: "" },
			{ name: "", version: "1.4.2" },
			{ name: "step/code", version: "1.4.2" },
			{ name: "stépcode", version: "1.4.2" },
			{ name: "stepcode-cli", version: "1.4.2 (beta)" },
		];
		for (const candidate of malformed) {
			expect(getPiUserAgent(candidate)).toBe(runtimeToken());
		}
	});
});

describe("provider User-Agent", () => {
	it("sends the client identity with every adapter", async () => {
		const { fetch, userAgents } = captureUserAgents();
		const runs = [
			() =>
				streamAnthropic(createModel("anthropic-messages"), context, {
					apiKey: "test-key",
					fetch,
					maxRetries: 0,
					userAgent: client,
				}).result(),
			() =>
				streamOpenAICompletions(createModel("openai-completions"), context, {
					apiKey: "test-key",
					fetch,
					maxRetries: 0,
					userAgent: client,
				}).result(),
			() =>
				streamOpenAIResponses(createModel("openai-responses"), context, {
					apiKey: "test-key",
					fetch,
					maxRetries: 0,
					userAgent: client,
				}).result(),
		];
		for (const run of runs) {
			await expect(run()).resolves.toBeDefined();
		}

		expect(userAgents).toEqual([
			`${runtimeToken()} stepcode-cli/1.4.2`,
			`${runtimeToken()} stepcode-cli/1.4.2`,
			`${runtimeToken()} stepcode-cli/1.4.2`,
		]);
	});

	it("dispatches the collection identity, letting a request override it", async () => {
		const observed: Array<UserAgentClient | undefined> = [];
		const model = createModel("user-agent-test");
		const provider = createProvider({
			id: model.provider,
			auth: { apiKey: { name: "Test", resolve: async () => ({ auth: {} }) } },
			models: [model],
			api: {
				stream: (requestModel, _context, options) => {
					observed.push(options?.userAgent);
					return completedStream(requestModel);
				},
				streamSimple: (requestModel, _context, options) => {
					observed.push(options?.userAgent);
					return completedStream(requestModel);
				},
			},
		});
		const models = createModels({ userAgent: { name: "stepcode-desktop", version: "0.9.0" } });
		models.setProvider(provider);

		await models.streamSimple(model, context).result();
		await models.streamSimple(model, context, { userAgent: client }).result();

		expect(observed).toEqual([{ name: "stepcode-desktop", version: "0.9.0" }, client]);
	});
});
