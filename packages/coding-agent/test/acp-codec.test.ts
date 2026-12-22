import type { SessionConfigOption } from "@agentclientprotocol/sdk";
import { fauxAssistantMessage } from "@step-harness/providers/compat";
import { describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../src/core/agent-session.ts";
import {
	acpToolKind,
	admitPromptContent,
	assistantStopReasonToAcp,
	decodeSessionListCursor,
	encodeSessionListCursor,
	isAfterSessionListCursor,
} from "../src/modes/acp/codec.ts";
import { buildConfigOptions } from "../src/modes/acp/config-control.ts";
import { assistantMessageUpdates, toolCallUpdate, toolResultUpdate } from "../src/modes/acp/updates.ts";

describe("ACP codec", () => {
	it("admits text, image, and resource_link prompt blocks in order", () => {
		const admitted = admitPromptContent([
			{ type: "text", text: "first" },
			{ type: "image", mimeType: "image/png", data: "AAAA" },
			{ type: "resource_link", name: "docs", uri: "file:///tmp/docs.md" },
			{ type: "text", text: "last" },
		]);
		expect(admitted.text).toBe('first\n[resource_link name="docs" uri="file:///tmp/docs.md"]\nlast');
		expect(admitted.images).toEqual([{ type: "image", mimeType: "image/png", data: "AAAA" }]);
	});

	it("rejects unsupported or empty prompts with invalidParams", () => {
		expect(() => admitPromptContent([])).toThrow(/text or an image/);
		expect(() => admitPromptContent([{ type: "audio", mimeType: "audio/wav", data: "AAAA" }])).toThrow(
			/audio content is not supported/,
		);
		expect(() => admitPromptContent([{ type: "image", mimeType: "text/plain", data: "AAAA" }])).toThrow(/image/);
		expect(() =>
			admitPromptContent([
				{
					type: "resource",
					resource: { uri: "file:///a", text: "a" },
				},
			]),
		).toThrow(/embedded resource/);
	});

	it("maps tool names to ACP tool kinds", () => {
		expect(acpToolKind("read_file")).toBe("read");
		expect(acpToolKind("apply_patch")).toBe("edit");
		expect(acpToolKind("search_files")).toBe("search");
		expect(acpToolKind("run_command")).toBe("execute");
		expect(acpToolKind("search_web")).toBe("fetch");
		expect(acpToolKind("subagent")).toBe("other");
	});

	it("maps stop reasons", () => {
		expect(assistantStopReasonToAcp("stop")).toBe("end_turn");
		expect(assistantStopReasonToAcp("length")).toBe("max_tokens");
		expect(assistantStopReasonToAcp("aborted")).toBe("cancelled");
	});

	it("round-trips and validates canonical session/list cursors", () => {
		const cursor = { modifiedMs: 1_700_000_000_000, sessionId: "session-a" };
		const encoded = encodeSessionListCursor(cursor);
		expect(decodeSessionListCursor(encoded)).toEqual(cursor);
		expect(decodeSessionListCursor(undefined)).toBeUndefined();
		expect(() => decodeSessionListCursor("not-base64!")).toThrow(/invalid/);
		expect(() => decodeSessionListCursor(`${encoded}=`)).toThrow(/invalid/);
		const other = { modifiedMs: cursor.modifiedMs, sessionId: "session-b" };
		expect(isAfterSessionListCursor(other, cursor)).toBe(true);
		expect(isAfterSessionListCursor(cursor, other)).toBe(false);
		expect(isAfterSessionListCursor({ modifiedMs: cursor.modifiedMs - 1, sessionId: "z" }, cursor)).toBe(true);
	});
});

describe("ACP update projection", () => {
	it("projects committed assistant blocks and context usage", () => {
		const message = fauxAssistantMessage([
			{ type: "thinking", thinking: "plan" },
			{ type: "text", text: "answer" },
			{ type: "toolCall", id: "call-1", name: "read_file", arguments: { path: "/a" } },
		]);
		const updates = assistantMessageUpdates(message, { tokens: 120, contextWindow: 1000, percent: 12 });
		expect(updates.map((update) => update.sessionUpdate)).toEqual([
			"agent_thought_chunk",
			"agent_message_chunk",
			"usage_update",
		]);
		expect(updates[0]).toMatchObject({
			sessionUpdate: "agent_thought_chunk",
			content: { type: "text", text: "plan" },
		});
		expect(updates[1]).toMatchObject({
			sessionUpdate: "agent_message_chunk",
			content: { type: "text", text: "answer" },
		});
		expect(updates[2]).toMatchObject({ sessionUpdate: "usage_update", used: 120, size: 1000 });
	});

	it("omits usage when unknown and projects tool lifecycle updates", () => {
		const message = fauxAssistantMessage("hello");
		expect(assistantMessageUpdates(message, { tokens: null, contextWindow: 1000, percent: null })).toHaveLength(1);
		const started = toolCallUpdate({ toolCallId: "c1", toolName: "run_command", args: { command: "ls" } });
		expect(started).toMatchObject({
			sessionUpdate: "tool_call",
			toolCallId: "c1",
			title: "run_command",
			kind: "execute",
			status: "in_progress",
			rawInput: { command: "ls" },
		});
		const done = toolResultUpdate({
			toolCallId: "c1",
			isError: false,
			result: { content: [{ type: "text", text: "ok" }] },
		});
		expect(done).toMatchObject({
			sessionUpdate: "tool_call_update",
			toolCallId: "c1",
			status: "completed",
			content: [{ type: "content", content: { type: "text", text: "ok" } }],
		});
		const failed = toolResultUpdate({ toolCallId: "c1", isError: true, result: { content: [] } });
		expect(failed).toMatchObject({ status: "failed", content: [] });
	});
});

describe("ACP config control", () => {
	function fakeSession(): {
		session: AgentSession;
		setModel: ReturnType<typeof vi.fn>;
		setThinkingLevel: ReturnType<typeof vi.fn>;
	} {
		const models = [
			{ provider: "p", id: "m1", name: "Model 1" },
			{ provider: "p", id: "m2", name: "Model 2" },
		];
		const state = { model: models[0], thinkingLevel: "low" };
		const setModel = vi.fn(async (model: (typeof models)[number]) => {
			state.model = model;
		});
		const setThinkingLevel = vi.fn((level: string) => {
			state.thinkingLevel = level;
		});
		const session = {
			get model() {
				return state.model;
			},
			get thinkingLevel() {
				return state.thinkingLevel;
			},
			modelRuntime: { getAvailableSnapshot: () => models },
			getAvailableThinkingLevels: () => ["off", "low", "high"],
			setModel,
			setThinkingLevel,
		} as unknown as AgentSession;
		return { session, setModel, setThinkingLevel };
	}

	it("builds model groups and thinking levels from the live session", () => {
		const { session } = fakeSession();
		const options = buildConfigOptions(session) as SessionConfigOption[];
		expect(options.map((option) => option.id)).toEqual(["model", "thinking_level"]);
		const model = options[0] as SessionConfigOption & { currentValue: string; options: unknown[] };
		expect(model.currentValue).toBe(JSON.stringify(["p", "m1"]));
		expect(model.options).toEqual([
			{
				group: "p",
				name: "p",
				options: [
					{ value: JSON.stringify(["p", "m1"]), name: "Model 1" },
					{ value: JSON.stringify(["p", "m2"]), name: "Model 2" },
				],
			},
		]);
		expect(options[1]).toMatchObject({
			id: "thinking_level",
			category: "thought_level",
			currentValue: "low",
			options: [
				{ value: "off", name: "off" },
				{ value: "low", name: "low" },
				{ value: "high", name: "high" },
			],
		});
	});
});
