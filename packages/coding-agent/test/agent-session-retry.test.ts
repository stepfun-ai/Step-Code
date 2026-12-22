import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, type AgentEvent, type AgentTool } from "@step-harness/agent-core";
import { type AssistantMessage, type AssistantMessageEvent, EventStream } from "@step-harness/providers/compat";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentSession } from "../src/core/agent-session.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { createModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";
import { createTestResourceLoader, stepModel } from "./utilities.ts";

class MockAssistantStream extends EventStream<AssistantMessageEvent, AssistantMessage> {
	constructor() {
		super(
			(event) => event.type === "done" || event.type === "error",
			(event) => {
				if (event.type === "done") return event.message;
				if (event.type === "error") return event.error;
				throw new Error("Unexpected event type");
			},
		);
	}
}

const THROTTLED = { errorMessage: "429 concurrency reached", errorKind: "rate_limit" } as const;

function createAssistantMessage(text: string, overrides?: Partial<AssistantMessage>): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "mock",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
		...overrides,
	};
}

type SessionWithExtensionEmitHook = {
	_emitExtensionEvent: (event: AgentEvent) => Promise<void>;
};

describe("AgentSession retry", () => {
	let session: AgentSession;
	let tempDir: string;

	beforeEach(async () => {
		tempDir = join(tmpdir(), `pi-retry-test-${Date.now()}`);
		mkdirSync(tempDir, { recursive: true });
	});

	afterEach(() => {
		if (session) {
			session.dispose();
		}
		if (tempDir && existsSync(tempDir)) {
			rmSync(tempDir, { recursive: true });
		}
	});

	async function createSession(options?: {
		failCount?: number;
		maxRetries?: number;
		rateLimitMaxRetries?: number;
		/** Elapsed-time budget for the run; `0` (default here) keeps the attempt counts as the only limit. */
		maxElapsedMs?: number;
		/** Backoff base; 1ms by default so a case does not sleep. */
		baseDelayMs?: number;
		errors?: Array<string | Pick<AssistantMessage, "errorMessage" | "errorKind">>;
		toolBeforeFailure?: boolean;
		delayAssistantMessageEndMs?: number;
	}) {
		const failCount = options?.failCount ?? 1;
		const maxRetries = options?.maxRetries ?? 3;
		const delayAssistantMessageEndMs = options?.delayAssistantMessageEndMs ?? 0;
		let callCount = 0;
		let toolExecutions = 0;
		const tool: AgentTool = {
			name: "write_once",
			label: "Write",
			description: "Record a side effect",
			parameters: Type.Object({}),
			execute: async () => {
				toolExecutions++;
				return { content: [{ type: "text", text: "written" }], details: null };
			},
		};

		const model = stepModel();
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: "Test", tools: options?.toolBeforeFailure ? [tool] : [] },
			streamFn: () => {
				callCount++;
				const stream = new MockAssistantStream();
				queueMicrotask(() => {
					if (options?.toolBeforeFailure && callCount === 1) {
						const message = createAssistantMessage("", {
							content: [{ type: "toolCall", id: "write-1", name: "write_once", arguments: {} }],
							stopReason: "toolUse",
						});
						stream.push({ type: "done", reason: "toolUse", message });
						return;
					}
					const failureIndex = callCount - (options?.toolBeforeFailure ? 1 : 0);
					if (options?.errors ? failureIndex <= options.errors.length : failureIndex <= failCount) {
						const failure = options?.errors?.[failureIndex - 1] ?? "overloaded_error";
						const msg = createAssistantMessage("", {
							stopReason: "error",
							...(typeof failure === "string" ? { errorMessage: failure } : failure),
							retryAfterMs: 0,
						});
						stream.push({ type: "start", partial: msg });
						stream.push({ type: "error", reason: "error", error: msg });
					} else {
						const msg = createAssistantMessage("Success");
						stream.push({ type: "start", partial: msg });
						stream.push({ type: "done", reason: "stop", message: msg });
					}
				});
				return stream;
			},
		});

		const sessionManager = SessionManager.inMemory();
		const settingsManager = SettingsManager.create(tempDir, tempDir);
		const authStorage = AuthStorage.create(join(tempDir, "auth.json"));
		const modelRegistry = await createModelRegistry(authStorage, tempDir);
		await authStorage.modify("step", async () => ({ type: "api_key", key: "test-key" }));
		settingsManager.applyOverrides({
			// These cases are about the attempt counts; the elapsed-time budget they
			// now share a run with is disabled so a case does not sit for minutes.
			retry: {
				enabled: true,
				maxRetries,
				rateLimitMaxRetries: options?.rateLimitMaxRetries,
				baseDelayMs: options?.baseDelayMs ?? 1,
				maxElapsedMs: options?.maxElapsedMs ?? 0,
			},
		});

		session = new AgentSession({
			agent,
			sessionManager,
			settingsManager,
			cwd: tempDir,
			modelRuntime: getModelRuntime(modelRegistry),
			resourceLoader: createTestResourceLoader(),
			...(options?.toolBeforeFailure ? { baseToolsOverride: { write_once: tool } } : {}),
		});

		if (delayAssistantMessageEndMs > 0) {
			const sessionWithHook = session as unknown as SessionWithExtensionEmitHook;
			const original = sessionWithHook._emitExtensionEvent.bind(sessionWithHook);
			sessionWithHook._emitExtensionEvent = async (event: AgentEvent) => {
				if (event.type === "message_end" && event.message.role === "assistant") {
					await new Promise((resolve) => setTimeout(resolve, delayAssistantMessageEndMs));
				}
				await original(event);
			};
		}

		return { session, getCallCount: () => callCount, getToolExecutions: () => toolExecutions };
	}

	it("retries after a transient error and succeeds", async () => {
		const created = await createSession({ failCount: 1 });
		const events: string[] = [];
		created.session.subscribe((event) => {
			if (event.type === "auto_retry_start") events.push(`start:${event.attempt}`);
			if (event.type === "auto_retry_end") events.push(`end:success=${event.success}`);
		});

		await created.session.prompt("Test");

		expect(created.getCallCount()).toBe(2);
		expect(events).toEqual(["start:1", "end:success=true"]);
		expect(created.session.isRetrying).toBe(false);
	});

	it("retries past the attempt cap while an elapsed-time budget is set", async () => {
		// Five consecutive failures: the configured count (3) would end the run, and
		// an elapsed-time budget is what carries it through an outage.
		const created = await createSession({
			maxRetries: 3,
			maxElapsedMs: 10 * 60_000,
			errors: [
				"Connection error.",
				"Connection error.",
				"Connection error.",
				"Connection error.",
				"Connection error.",
			],
		});
		const retries: Array<{ attempt: number; maxAttempts: number }> = [];
		created.session.subscribe((event) => {
			if (event.type === "auto_retry_start")
				retries.push({ attempt: event.attempt, maxAttempts: event.maxAttempts });
		});

		await created.session.prompt("Test");

		expect(created.getCallCount()).toBe(6);
		// `maxAttempts: 0` tells the page the series is bounded by time, not count.
		expect(retries).toHaveLength(5);
		expect(retries.every((retry) => retry.maxAttempts === 0)).toBe(true);
	});

	it("ends the run once the elapsed-time budget is spent", async () => {
		// The window starts at the first retryable failure, so a 1 ms budget is
		// already gone by the time the first backoff ends: exactly one retry runs.
		const created = await createSession({ maxRetries: 10, maxElapsedMs: 1, failCount: 5 });
		await created.session.prompt("Test");
		expect(created.getCallCount()).toBe(2);
	});

	it("applies the configured budget with no goal and no owner asking for it", async () => {
		// No goal, no Autopilot, no setRetryElapsedBudgetMs call: the setting alone
		// keeps an ordinary run retrying past its attempt cap.
		const created = await createSession({
			maxRetries: 1,
			maxElapsedMs: 10 * 60_000,
			errors: ["terminated", "terminated", "terminated"],
		});
		await created.session.prompt("Test");
		expect(created.getCallCount()).toBe(4);
	});

	it("uses independent rate-limit and transient retry budgets, resetting after success", async () => {
		const created = await createSession({
			maxRetries: 1,
			rateLimitMaxRetries: 2,
			errors: [
				"503 overloaded_error",
				{ errorMessage: "429 concurrency reached, current: 9, limit: 8", errorKind: "rate_limit" },
				{ errorMessage: "opaque gateway text", errorKind: "rate_limit" },
			],
		});
		const retries: unknown[] = [];
		created.session.subscribe((event) => {
			if (event.type === "auto_retry_start") retries.push(event);
		});
		await created.session.prompt("Test");
		expect(created.getCallCount()).toBe(4);
		expect(retries).toMatchObject([
			{ attempt: 1, maxAttempts: 1 },
			{ attempt: 1, maxAttempts: 2, reason: "rate_limit", delayMs: 0 },
			{ attempt: 2, maxAttempts: 2, reason: "rate_limit", delayMs: 0 },
		]);
		expect(created.session.retryAttempt).toBe(0);
	});

	it("extends a throttle past its attempt cap under a time budget too", async () => {
		// The budget's ladder is 2s/4s/8s/16s/32s/60s…, roughly eight requests in ten
		// minutes. That pace does not worsen a token or request limit, and a throttled
		// run that gives up cannot finish its work either, so the clock governs every
		// failure kind once a budget is set.
		const created = await createSession({
			maxRetries: 1,
			rateLimitMaxRetries: 2,
			maxElapsedMs: 10 * 60_000,
			errors: [THROTTLED, THROTTLED, THROTTLED, THROTTLED, THROTTLED],
		});
		await created.session.prompt("Test");
		// Every one of the five failures is retried, so the run makes six calls: the
		// cap of 2 no longer ends it while the clock still has room.
		expect(created.getCallCount()).toBe(6);
	});

	it("an attempt limit of 0 turns that kind of retry off even under a time budget", async () => {
		// Reported in review: with the default ten-minute budget the counts were ignored entirely, so a
		// person who set `maxRetries = 0` still got ten minutes of retries.
		const transport = await createSession({ maxRetries: 0, maxElapsedMs: 10 * 60_000, errors: ["terminated"] });
		await transport.session.prompt("Test");
		expect(transport.getCallCount()).toBe(1);
		transport.session.dispose();

		const throttled = await createSession({
			maxRetries: 3,
			rateLimitMaxRetries: 0,
			maxElapsedMs: 10 * 60_000,
			errors: [THROTTLED],
		});
		await throttled.session.prompt("Test");
		expect(throttled.getCallCount()).toBe(1);
	});

	it("under a budget, a throttle with Retry-After 0 still waits the budget's backoff", async () => {
		// Reported in review: `Retry-After: 0` gave no wait at all, so a budgeted run resent a throttled
		// request back to back for ten minutes. The wait is now at least the budget's own backoff.
		const budgeted = await createSession({
			rateLimitMaxRetries: 2,
			maxElapsedMs: 10 * 60_000,
			baseDelayMs: 40,
			errors: [THROTTLED, THROTTLED],
		});
		const delays: number[] = [];
		budgeted.session.subscribe((event) => {
			if (event.type === "auto_retry_start") delays.push(event.delayMs);
		});
		await budgeted.session.prompt("Test");
		expect(delays).toHaveLength(2);
		// 40ms then 80ms, each with up to 25% jitter either way.
		expect(delays[0]).toBeGreaterThanOrEqual(30);
		expect(delays[1]).toBeGreaterThanOrEqual(60);
		budgeted.session.dispose();

		// Without a budget the provider's hint is taken as given, as before.
		const counted = await createSession({ rateLimitMaxRetries: 2, baseDelayMs: 40, errors: [THROTTLED, THROTTLED] });
		const counts: number[] = [];
		counted.session.subscribe((event) => {
			if (event.type === "auto_retry_start") counts.push(event.delayMs);
		});
		await counted.session.prompt("Test");
		expect(counts).toEqual([0, 0]);
	});

	it("stops rate-limit retries at their own limit", async () => {
		const created = await createSession({
			maxRetries: 10,
			rateLimitMaxRetries: 1,
			errors: [THROTTLED, THROTTLED, THROTTLED],
		});
		await created.session.prompt("Test");
		expect(created.getCallCount()).toBe(2);
	});

	it.each(["429 insufficient_quota", '429: {"type":"FreeUsageLimitError"}', "503 service unavailable"])(
		"does not retry a provider-classified quota error even when its text reads %s",
		async (errorMessage) => {
			const created = await createSession({ errors: [{ errorMessage, errorKind: "quota" }] });
			await created.session.prompt("Test");
			expect(created.getCallCount()).toBe(1);
		},
	);

	it("cancels a scheduled 429 retry without making another request", async () => {
		const created = await createSession({ errors: [THROTTLED] });
		created.session.subscribe((event) => {
			if (event.type === "auto_retry_start") created.session.abortRetry();
		});
		await created.session.prompt("Test");
		expect(created.getCallCount()).toBe(1);
		expect(created.session.retryAttempt).toBe(0);
	});

	it("retries only the failed model request after a completed side effect", async () => {
		const created = await createSession({ toolBeforeFailure: true, errors: [THROTTLED] });
		await created.session.prompt("Write then summarize");
		expect(created.getCallCount()).toBe(3);
		expect(created.getToolExecutions()).toBe(1);
		expect(created.session.messages.filter((message) => message.role === "toolResult")).toHaveLength(1);
	});

	it("exhausts max retries and emits failure", async () => {
		const created = await createSession({ failCount: 99, maxRetries: 2 });
		const events: string[] = [];
		created.session.subscribe((event) => {
			if (event.type === "auto_retry_start") events.push(`start:${event.attempt}`);
			if (event.type === "auto_retry_end") events.push(`end:success=${event.success}`);
		});

		await created.session.prompt("Test");

		expect(created.getCallCount()).toBe(3);
		expect(events).toContain("start:1");
		expect(events).toContain("start:2");
		expect(events).toContain("end:success=false");
		expect(created.session.isRetrying).toBe(false);
	});

	it("prompt waits for retry completion even when assistant message_end handling is delayed", async () => {
		const created = await createSession({ failCount: 1, delayAssistantMessageEndMs: 40 });

		await created.session.prompt("Test");

		expect(created.getCallCount()).toBe(2);
		expect(created.session.isRetrying).toBe(false);
	});

	it("retries provider network_error failures", async () => {
		const created = await createSession({ failCount: 0 });
		let callCount = 0;
		const streamFn = () => {
			callCount++;
			const stream = new MockAssistantStream();
			queueMicrotask(() => {
				if (callCount === 1) {
					const msg = createAssistantMessage("", {
						stopReason: "error",
						errorMessage: "Provider finish_reason: network_error",
					});
					stream.push({ type: "start", partial: msg });
					stream.push({ type: "error", reason: "error", error: msg });
					return;
				}

				const msg = createAssistantMessage("Recovered after retry");
				stream.push({ type: "start", partial: msg });
				stream.push({ type: "done", reason: "stop", message: msg });
			});
			return stream;
		};
		created.session.dispose();

		const model = stepModel();
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: "Test", tools: [] },
			streamFn: streamFn,
		});
		const sessionManager = SessionManager.inMemory();
		const settingsManager = SettingsManager.create(tempDir, tempDir);
		const authStorage = AuthStorage.create(join(tempDir, "auth.json"));
		const modelRegistry = await createModelRegistry(authStorage, tempDir);
		await authStorage.modify("step", async () => ({ type: "api_key", key: "test-key" }));
		settingsManager.applyOverrides({ retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } });
		session = new AgentSession({
			agent,
			sessionManager,
			settingsManager,
			cwd: tempDir,
			modelRuntime: getModelRuntime(modelRegistry),
			resourceLoader: createTestResourceLoader(),
		});

		const events: string[] = [];
		session.subscribe((event) => {
			if (event.type === "auto_retry_start") events.push(`start:${event.attempt}`);
			if (event.type === "auto_retry_end") events.push(`end:success=${event.success}`);
		});

		await session.prompt("Test");

		expect(callCount).toBe(2);
		expect(events).toEqual(["start:1", "end:success=true"]);
	});

	it("prompt waits for full agent loop when retry produces tool calls", async () => {
		// Regression: when auto-retry fires and the retry response includes tool_use,
		// session.prompt() must wait for the entire tool loop to finish before returning.
		// Previously, _resolveRetry() on the first successful message_end would unblock
		// waitForRetry() while the agent was still executing tools.
		let callCount = 0;
		const toolExecuted = { value: false };

		const echoTool: AgentTool = {
			name: "echo",
			label: "Echo",
			description: "Echo text back",
			parameters: Type.Object({ text: Type.String() }),
			execute: async () => {
				toolExecuted.value = true;
				return { content: [{ type: "text", text: "echoed" }], details: undefined };
			},
		};

		const model = stepModel();
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: "Test", tools: [] },
			streamFn: () => {
				callCount++;
				const stream = new MockAssistantStream();
				queueMicrotask(() => {
					if (callCount === 1) {
						// First call: overloaded error
						const msg = createAssistantMessage("", {
							stopReason: "error",
							errorMessage: "overloaded_error",
						});
						stream.push({ type: "start", partial: msg });
						stream.push({ type: "error", reason: "error", error: msg });
					} else if (callCount === 2) {
						// Second call (retry): text + tool_use
						const msg: AssistantMessage = {
							...createAssistantMessage("Looking that up now."),
							stopReason: "toolUse",
							content: [
								{ type: "text", text: "Looking that up now." },
								{ type: "toolCall", id: "call_1", name: "echo", arguments: { text: "hello" } },
							],
						};
						stream.push({ type: "start", partial: msg });
						stream.push({ type: "done", reason: "toolUse", message: msg });
					} else {
						// Third call (after tool result): final response
						const msg = createAssistantMessage("Final answer.");
						stream.push({ type: "start", partial: msg });
						stream.push({ type: "done", reason: "stop", message: msg });
					}
				});
				return stream;
			},
		});

		const sessionManager = SessionManager.inMemory();
		const settingsManager = SettingsManager.create(tempDir, tempDir);
		const authStorage = AuthStorage.create(join(tempDir, "auth.json"));
		const modelRegistry = await createModelRegistry(authStorage, tempDir);
		await authStorage.modify("step", async () => ({ type: "api_key", key: "test-key" }));
		settingsManager.applyOverrides({ retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } });

		session = new AgentSession({
			agent,
			sessionManager,
			settingsManager,
			cwd: tempDir,
			modelRuntime: getModelRuntime(modelRegistry),
			resourceLoader: createTestResourceLoader(),
			baseToolsOverride: { echo: echoTool },
		});

		await session.prompt("Test");

		// All three LLM calls must have completed
		expect(callCount).toBe(3);
		// Tool must have been executed
		expect(toolExecuted.value).toBe(true);
		// Agent must not be streaming after prompt returns
		expect(session.isStreaming).toBe(false);
		// A follow-up prompt must work (no "Agent is already processing" error)
		await session.prompt("Follow-up");
		expect(callCount).toBe(4);
	});

	it("clears the retry counter when a retry continuation throws", async () => {
		const created = await createSession({ failCount: 1 });

		// The first call fails with a retryable error, so _prepareRetry bumps the
		// counter to 1 and the run continues via agent.continue(). Make that
		// continuation throw: it escapes the retry state machine's three normal
		// exits, which is the only way a non-zero count can outlive the run.
		created.session.agent.continue = async () => {
			throw new Error("continuation exploded");
		};

		await expect(created.session.prompt("Test")).rejects.toThrow("continuation exploded");

		// A stale count here would make the next prompt skip its working-tracker
		// reset and show the previous run's elapsed/token totals.
		expect(created.session.retryAttempt).toBe(0);
	});
});
