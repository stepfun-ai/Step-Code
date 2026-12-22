import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTool } from "@step-harness/agent-core";
import { type Context, fauxAssistantMessage, fauxToolCall, type ImageContent } from "@step-harness/providers";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { imageAttachmentStore, isAttachedImage } from "../src/core/attachments/image-store.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { getTextOutput } from "../src/core/tools/render-utils.ts";
import { createStepSessionManager, openStepSession } from "../src/step/session.ts";
import { createHarness, type Harness } from "./suite/harness.ts";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

const roots: string[] = [];
const harnesses: Harness[] = [];

afterEach(() => {
	while (harnesses.length) harnesses.pop()?.cleanup();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
	const root = join(tmpdir(), `step-images-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	mkdirSync(root, { recursive: true });
	roots.push(root);
	return root;
}

function images(content: unknown): ImageContent[] {
	return Array.isArray(content) ? (content as ImageContent[]).filter((block) => block.type === "image") : [];
}

function toolResult(text: string) {
	return {
		role: "toolResult" as const,
		toolCallId: "call-1",
		toolName: "screenshot",
		content: [
			{ type: "text" as const, text },
			{ type: "image" as const, data: PNG, mimeType: "image/png" },
		],
		isError: false,
		timestamp: 1,
	};
}

describe("image attachment store", () => {
	it("stores each distinct image once and reads it back intact", () => {
		const store = imageAttachmentStore(join(tempRoot(), "attachments"));
		const first = store.save(PNG, "image/png");
		const second = store.save(PNG, "image/png");
		expect(first.attachment.id).toMatch(/^sha256:[0-9a-f]{64}$/);
		expect(second.attachment.id).toBe(first.attachment.id);
		expect(second.attachment.occurrence).not.toBe(first.attachment.occurrence);
		expect(first.attachment.bytes).toBe(Buffer.from(PNG, "base64").length);
		expect(store.path(first)).toMatch(/\.png$/);
		// The size travels with the reference, so a text-only terminal can describe the image unread.
		expect([first.attachment.width, first.attachment.height]).toEqual([1, 1]);
		expect(getTextOutput({ content: [first] }, false)).toContain("[image/png] 1x1");
		expect(store.readSync(first)).toBe(PNG);
	});
});

describe("SessionManager image attachments", () => {
	it("writes references instead of base64 and reads them back on open", () => {
		const root = tempRoot();
		const agentDir = join(root, "agent");
		const manager = createStepSessionManager(join(root, "work"), { agentDir });
		manager.appendMessage({ role: "user", content: "take a screenshot", timestamp: 1 });
		manager.appendMessage(toolResult("captured"));
		const file = manager.getSessionFile()!;
		const jsonl = readFileSync(file, "utf8");
		expect(jsonl).not.toContain(PNG);
		expect(jsonl).toContain('"attachment":{"id":"sha256:');

		const reopened = openStepSession(file, { agentDir });
		const stored = reopened
			.getEntries()
			.flatMap((entry) =>
				entry.type === "message" ? images((entry.message as { content?: unknown }).content) : [],
			);
		expect(stored).toHaveLength(1);
		expect(isAttachedImage(stored[0]!)).toBe(true);
		expect(stored[0]!.data).toBeUndefined();
		expect(manager.getImageAttachmentStore()!.readSync(stored[0] as never)).toBe(PNG);
	});

	it("reads an old session with inline images as references, without rewriting its file", () => {
		const root = tempRoot();
		const agentDir = join(root, "agent");
		// Written the way builds before attachments wrote it: base64 inside the tool result.
		const legacy = SessionManager.create(join(root, "work"), join(agentDir, "sessions", "legacy"));
		legacy.appendMessage({ role: "user", content: "take a screenshot", timestamp: 1 });
		legacy.appendMessage(toolResult("captured"));
		const file = legacy.getSessionFile()!;
		const before = readFileSync(file, "utf8");
		expect(before).toContain(PNG);

		const load = () =>
			openStepSession(file, { agentDir })
				.getEntries()
				.flatMap((entry) =>
					entry.type === "message"
						? images((entry.message as { content?: unknown }).content).map((image) => ({
								entry: entry.id,
								image,
							}))
						: [],
				);
		const first = load();
		const second = load();
		expect(first).toHaveLength(1);
		expect(first[0]!.image.data).toBeUndefined();
		// Named by entry and index, so every load (and a persisted offload decision) sees the same occurrence.
		expect(first[0]!.image.attachment?.occurrence).toBe(`${first[0]!.entry}:1`);
		expect(second[0]!.image.attachment).toEqual(first[0]!.image.attachment);
		expect(readFileSync(file, "utf8")).toBe(before);
	});

	it("keeps images inline for a manager without a store", () => {
		const manager = SessionManager.inMemory("/tmp/work");
		const id = manager.appendMessage(toolResult("captured"));
		const entry = manager.getEntry(id);
		expect(entry?.type === "message" && images((entry.message as { content?: unknown }).content)[0]?.data).toBe(PNG);
	});

	it("moves images a tool result's details copy (an MCP result), on append and on load", () => {
		const root = tempRoot();
		const agentDir = join(root, "agent");
		const mcpResult = {
			...toolResult("captured"),
			details: { content: [{ type: "image", data: PNG, mimeType: "image/png" }] },
		};
		const legacy = SessionManager.create(join(root, "work"), join(agentDir, "sessions", "legacy"));
		legacy.appendMessage({ role: "user", content: "shot", timestamp: 1 });
		legacy.appendMessage(mcpResult);
		const loaded = openStepSession(legacy.getSessionFile()!, { agentDir }).getEntries();
		const appended = createStepSessionManager(join(root, "work"), { agentDir });
		appended.appendMessage({ role: "user", content: "shot", timestamp: 1 });
		appended.appendMessage(mcpResult);
		for (const entries of [loaded, appended.getEntries()]) {
			const result = entries.find((entry) => entry.type === "message" && entry.message.role === "toolResult");
			expect(JSON.stringify(result)).not.toContain(PNG);
		}
		expect(readFileSync(appended.getSessionFile()!, "utf8")).not.toContain(PNG);
	});

	it("moves custom message images too", () => {
		const root = tempRoot();
		const manager = createStepSessionManager(join(root, "work"), { agentDir: join(root, "agent") });
		const id = manager.appendCustomMessageEntry("note", [{ type: "image", data: PNG, mimeType: "image/png" }], true);
		const entry = manager.getEntry(id);
		expect(entry?.type === "custom_message" && isAttachedImage(images(entry.content)[0]!)).toBe(true);
	});

	it("leaves a hand-written file readable when the store has no such image", () => {
		const root = tempRoot();
		const agentDir = join(root, "agent");
		const manager = createStepSessionManager(join(root, "work"), { agentDir });
		manager.appendMessage({ role: "user", content: "hi", timestamp: 1 });
		const file = manager.getSessionFile()!;
		const missing = {
			type: "image",
			mimeType: "image/png",
			attachment: { id: `sha256:${"0".repeat(64)}`, bytes: 3, occurrence: "x" },
		};
		writeFileSync(
			file,
			`${readFileSync(file, "utf8")}${JSON.stringify({ type: "message", id: "m9", parentId: null, timestamp: new Date().toISOString(), message: { ...toolResult("x"), content: [missing] } })}\n`,
		);
		expect(() => openStepSession(file, { agentDir })).not.toThrow();
	});

	// Regression: a message entry without `message` used to throw
	// "Cannot read properties of undefined (reading 'content')" here.
	it("attaches images of a session file holding malformed entries without throwing", () => {
		const root = tempRoot();
		const agentDir = join(root, "agent");
		const manager = SessionManager.create(join(root, "work"), join(agentDir, "sessions", "corrupt"));
		manager.appendMessage({ role: "user", content: "hi", timestamp: 1 });
		manager.appendMessage(toolResult("captured"));
		const file = manager.getSessionFile()!;
		const timestamp = new Date().toISOString();
		writeFileSync(
			file,
			`${readFileSync(file, "utf8")}${[
				{ type: "message", id: "broken", parentId: null, timestamp },
				{ type: "message", id: "null-message", parentId: null, timestamp, message: null },
				{ type: "custom_message", id: "bad-custom", parentId: null, timestamp, customType: "x", content: 5 },
			]
				.map((entry) => JSON.stringify(entry))
				.join("\n")}\n`,
		);

		const plain = SessionManager.open(file);
		expect(() => plain.setImageAttachmentStore(imageAttachmentStore(join(agentDir, "attachments")))).not.toThrow();
		expect(plain.getLoadDiagnostics()).toEqual({ skippedLines: 3 });

		const opened = openStepSession(file, { agentDir });
		const result = opened
			.getEntries()
			.find((entry) => entry.type === "message" && entry.message.role === "toolResult");
		expect(JSON.stringify(result)).not.toContain(PNG);
		expect(opened.buildSessionContext().messages).toHaveLength(2);
	});
});

describe("AgentSession image attachments", () => {
	const screenshotTool: AgentTool = {
		name: "screenshot",
		label: "Screenshot",
		description: "Return a screenshot",
		parameters: Type.Object({}),
		execute: async () => ({
			content: [
				{ type: "text", text: "captured" },
				{ type: "image", data: PNG, mimeType: "image/png" },
			],
			details: {},
		}),
	};

	it("keeps only a reference in history and state, and sends the bytes to the model", async () => {
		const harness = await createHarness({ tools: [screenshotTool], settings: { images: { autoResize: false } } });
		harnesses.push(harness);
		harness.sessionManager.setImageAttachmentStore(imageAttachmentStore(join(harness.tempDir, "attachments")));
		const sent: Context[] = [];
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("screenshot", {})], { stopReason: "toolUse" }),
			(context) => {
				sent.push(context);
				return fauxAssistantMessage("done");
			},
		]);

		await harness.session.prompt("take a screenshot");

		// The model got the pixels.
		const request = sent[0]!.messages.find((message) => message.role === "toolResult");
		expect(images(request?.content)[0]?.data).toBe(PNG);
		// History, agent state and the tool event hold the reference only.
		const stateImages = harness.session.agent.state.messages.flatMap((message) =>
			"content" in message ? images(message.content) : [],
		);
		expect(stateImages).toHaveLength(1);
		expect(stateImages[0]!.data).toBeUndefined();
		const entryImages = harness.sessionManager
			.getEntries()
			.flatMap((entry) =>
				entry.type === "message" ? images((entry.message as { content?: unknown }).content) : [],
			);
		expect(entryImages.map((image) => image.data)).toEqual([undefined]);
		const ended = harness.eventsOfType("tool_execution_end")[0];
		expect(images((ended?.result as { content?: unknown }).content)[0]?.data).toBeUndefined();
	});

	it("moves prompt images out of state once the user message is recorded", async () => {
		const harness = await createHarness({});
		harnesses.push(harness);
		harness.sessionManager.setImageAttachmentStore(imageAttachmentStore(join(harness.tempDir, "attachments")));
		const sent: Context[] = [];
		harness.setResponses([
			(context) => {
				sent.push(context);
				return fauxAssistantMessage("a picture");
			},
		]);

		await harness.session.prompt("what is this", { images: [{ type: "image", data: PNG, mimeType: "image/png" }] });

		expect(images(sent[0]!.messages.find((message) => message.role === "user")?.content)[0]?.data).toBe(PNG);
		const user = harness.session.agent.state.messages.find((message) => message.role === "user");
		expect(images(user && "content" in user ? user.content : undefined)[0]?.data).toBeUndefined();
	});
});
