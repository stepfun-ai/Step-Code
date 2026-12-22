import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import {
	client as createClientApp,
	methods,
	ndJsonStream,
	PROTOCOL_VERSION,
	type SessionUpdate,
} from "@agentclientprotocol/sdk";
import { fauxAssistantMessage } from "@step-harness/providers/compat";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSession, AgentSessionEvent } from "../src/core/agent-session.ts";
import type { AgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import { runAcpMode } from "../src/modes/acp/index.ts";
import { StepAcpSession } from "../src/modes/acp/session.ts";

const tempDirs: string[] = [];
afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("runAcpMode protocol surface", () => {
	it("answers initialize and rejects invalid workspace/session requests", async () => {
		const agentDir = await mkdtemp(path.join(tmpdir(), "step-acp-agent-"));
		tempDirs.push(agentDir);
		const c2s = new PassThrough();
		const s2c = new PassThrough();
		const serverStream = ndJsonStream(
			Writable.toWeb(s2c) as WritableStream<Uint8Array>,
			Readable.toWeb(c2s) as ReadableStream<Uint8Array>,
		);
		const clientStream = ndJsonStream(
			Writable.toWeb(c2s) as WritableStream<Uint8Array>,
			Readable.toWeb(s2c) as ReadableStream<Uint8Array>,
		);
		const logs: string[] = [];
		const runPromise = runAcpMode({
			createRuntime: async () => {
				throw new Error("runtime must not be created for invalid requests");
			},
			agentDir,
			configDirName: ".stepcode",
			stream: serverStream,
			log: (message) => logs.push(message),
		});
		const clientApp = createClientApp({ name: "acp-server-test" });
		const connection = clientApp.connect(clientStream);
		const agent = connection.agent;
		const init = await agent.request(methods.agent.initialize, {
			protocolVersion: PROTOCOL_VERSION,
			clientCapabilities: {},
		});
		expect(init).toMatchObject({
			protocolVersion: PROTOCOL_VERSION,
			agentInfo: { name: "stepcode-acp" },
			agentCapabilities: {
				promptCapabilities: { image: true, audio: false, embeddedContext: false },
				sessionCapabilities: { list: {}, resume: {}, close: {} },
			},
			authMethods: [],
		});
		await expect(agent.request(methods.agent.authenticate, { methodId: "x" })).resolves.toEqual({});

		const listed = await agent.request(methods.agent.session.list, {});
		expect(listed.sessions).toEqual([]);

		await expect(
			agent.request(methods.agent.session.new, { cwd: "relative/path", mcpServers: [] }),
		).rejects.toThrow();
		await expect(
			agent.request(methods.agent.session.new, {
				cwd: agentDir,
				additionalDirectories: [agentDir],
				mcpServers: [],
			}),
		).rejects.toThrow();
		await expect(
			agent.request(methods.agent.session.new, {
				cwd: agentDir,
				mcpServers: [{ type: "http", name: "x", url: "http://localhost:1", headers: [] }],
			}),
		).rejects.toThrow();
		await expect(
			agent.request(methods.agent.session.prompt, {
				sessionId: "missing",
				prompt: [{ type: "text", text: "hi" }],
			}),
		).rejects.toThrow(/unknown session/);
		await expect(agent.request(methods.agent.session.close, { sessionId: "missing" })).rejects.toThrow(
			/unknown session/,
		);
		await expect(
			agent.request(methods.agent.session.setConfigOption, {
				sessionId: "missing",
				configId: "model",
				value: "x",
			}),
		).rejects.toThrow(/unknown session/);
		await expect(
			agent.request(methods.agent.session.resume, { sessionId: "missing", cwd: agentDir }),
		).rejects.toThrow();
		await expect(agent.request(methods.agent.session.list, { cwd: "relative/path" })).rejects.toThrow(
			/absolute path/,
		);
		await expect(agent.request(methods.agent.session.list, { cursor: "not-base64!" })).rejects.toThrow(/cursor/);

		connection.close();
		c2s.end();
		s2c.end();
		await runPromise;
		expect(logs.join("\n")).not.toContain("failed");
	});
});

describe("StepAcpSession", () => {
	function createFakeSession() {
		const listeners = new Set<(event: AgentSessionEvent) => void>();
		const emit = (event: AgentSessionEvent) => {
			for (const listener of [...listeners]) listener(event);
		};
		let waitingForAbort: (() => void) | undefined;
		let hang = false;
		const assistant = fauxAssistantMessage([
			{ type: "thinking", thinking: "considering" },
			{ type: "text", text: "hello back" },
		]);
		const models = [
			{ provider: "p", id: "m1", name: "M1" },
			{ provider: "p", id: "m2", name: "M2" },
		];
		const session = {
			sessionId: "acp-session-1",
			sessionManager: { persistNewSessionHeader: vi.fn(() => "file") },
			messages: [] as unknown[],
			model: models[0],
			thinkingLevel: "low",
			isIdle: true,
			modelRuntime: { getAvailableSnapshot: () => models },
			getAvailableThinkingLevels: () => ["off", "low", "high"],
			subscribe(listener: (event: AgentSessionEvent) => void) {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
			async bindExtensions(bindings: unknown) {
				bindingsRef = bindings;
			},
			async waitForIdle() {},
			async abort() {
				waitingForAbort?.();
				waitingForAbort = undefined;
			},
			async prompt(text: string, options: unknown) {
				promptCalls.push({ text, options });
				if (hang) {
					await new Promise<void>((resolve) => {
						waitingForAbort = resolve;
					});
				}
				(session.messages as unknown[]).push(assistant);
				emit({ type: "message_end", message: assistant });
				emit({
					type: "tool_execution_start",
					toolCallId: "call-1",
					toolName: "read_file",
					args: { path: "a.ts" },
				});
				emit({
					type: "tool_execution_end",
					toolCallId: "call-1",
					toolName: "read_file",
					result: { content: [{ type: "text", text: "file body" }] },
					isError: false,
				});
				emit({ type: "agent_settled" });
			},
			getContextUsage: () => ({ tokens: 42, contextWindow: 1000, percent: 4.2 }),
			setThinkingLevel(level: string) {
				session.thinkingLevel = level;
				emit({ type: "thinking_level_changed", level: level as never });
			},
			async setModel(model: unknown) {
				session.model = model as (typeof models)[number];
			},
		};
		let bindingsRef: unknown;
		const promptCalls: Array<{ text: string; options: unknown }> = [];
		let disposeCalls = 0;
		const runtime = {
			get session() {
				return session;
			},
			setRebindSession: vi.fn(),
			async dispose(reason: string) {
				disposeCalls += 1;
				void reason;
			},
			async newSession() {
				return { cancelled: true };
			},
			async fork() {
				return { cancelled: true };
			},
			async switchSession() {
				return { cancelled: true };
			},
		};
		return {
			session: session as unknown as AgentSession,
			runtime: runtime as unknown as AgentSessionRuntime & { dispose: ReturnType<typeof vi.fn> },
			getBindings: () => bindingsRef,
			promptCalls,
			getDisposeCalls: () => disposeCalls,
			setHang: (value: boolean) => {
				hang = value;
			},
		};
	}

	it("projects committed updates, settles prompts, and applies config changes", async () => {
		const fake = createFakeSession();
		const updates: SessionUpdate[] = [];
		const bridge = {
			notify: vi.fn(async (_sessionId: string, update: SessionUpdate) => {
				updates.push(update);
			}),
			requestPermission: vi.fn(async () => ({ outcome: { outcome: "cancelled" as const } })),
			log: vi.fn(),
		};
		const record = new StepAcpSession("acp-session-1", fake.runtime, bridge);
		await record.start();
		expect(fake.getBindings()).toMatchObject({ mode: "rpc", planReviewSurface: false });

		const response = await record.prompt({
			sessionId: "acp-session-1",
			prompt: [{ type: "text", text: "hi" }],
		});
		expect(response).toEqual({ stopReason: "end_turn" });
		expect(fake.promptCalls[0]).toMatchObject({
			text: "hi",
			options: { source: "rpc", expandPromptTemplates: false },
		});
		expect(updates.map((update) => update.sessionUpdate)).toEqual([
			"agent_thought_chunk",
			"agent_message_chunk",
			"usage_update",
			"tool_call",
			"tool_call_update",
		]);
		expect(updates[4]).toMatchObject({
			sessionUpdate: "tool_call_update",
			toolCallId: "call-1",
			status: "completed",
		});

		const initialOptions = record.getConfigOptions();
		expect(initialOptions.map((option) => option.id)).toEqual(["model", "thinking_level"]);

		const configured = await record.setConfig("thinking_level", "high");
		expect(configured.find((option) => option.id === "thinking_level")).toMatchObject({ currentValue: "high" });
		expect(fake.session.thinkingLevel).toBe("high");
		await record.drainUpdates();
		expect(updates.some((update) => update.sessionUpdate === "config_option_update")).toBe(true);

		await expect(record.setConfig("thinking_level", "bogus")).rejects.toThrow(/unknown thinking level/);
		await expect(record.setConfig("model", JSON.stringify(["p", "m2"]))).resolves.toBeDefined();
		expect(fake.session.model?.id).toBe("m2");

		await expect(record.setConfig("missing", "x")).rejects.toThrow(/unknown session config option/);
	});

	it("rejects a second in-flight prompt and settles cancellation", async () => {
		const fake = createFakeSession();
		const updates: SessionUpdate[] = [];
		const record = new StepAcpSession("acp-session-1", fake.runtime, {
			notify: async (_id, update) => {
				updates.push(update);
			},
			requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
			log: () => {},
		});
		await record.start();
		fake.setHang(true);
		const first = record.prompt({
			sessionId: "acp-session-1",
			prompt: [{ type: "text", text: "hang" }],
		});
		await new Promise((resolve) => setTimeout(resolve, 10));
		await expect(
			record.prompt({ sessionId: "acp-session-1", prompt: [{ type: "text", text: "second" }] }),
		).rejects.toThrow(/already in flight/);
		record.cancel();
		await expect(first).resolves.toEqual({ stopReason: "cancelled" });
	});

	it("closes idempotently, cancelling active work and disposing the runtime", async () => {
		const fake = createFakeSession();
		const record = new StepAcpSession("acp-session-1", fake.runtime, {
			notify: async () => {},
			requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
			log: () => {},
		});
		await record.start();
		await Promise.all([record.close(), record.close()]);
		expect(fake.getDisposeCalls()).toBe(1);
	});
});
