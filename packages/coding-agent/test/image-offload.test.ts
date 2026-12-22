import { rmSync } from "node:fs";
import { join } from "node:path";
import type { AgentTool } from "@step-harness/agent-core";
import {
	type Context,
	fauxAssistantMessage,
	fauxToolCall,
	type ImageContent,
	type Message,
} from "@step-harness/providers";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { imageAttachmentStore } from "../src/core/attachments/image-store.ts";
import {
	IMAGE_OFFLOAD_ENTRY,
	offloadedImageOccurrences,
	offloadedImageText,
	projectOffloadedImages,
	selectImageOffload,
} from "../src/core/image-offload.ts";
import { createHarness, type Harness } from "./suite/harness.ts";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

function attached(occurrence: string, bytes = 100): ImageContent {
	return { type: "image", mimeType: "image/png", attachment: { id: `sha256:${"a".repeat(64)}`, bytes, occurrence } };
}

function toolResult(...content: ImageContent[]): Message {
	return { role: "toolResult", toolCallId: "c", toolName: "screenshot", content, isError: false, timestamp: 1 };
}

const budget = { maxImages: 4, maxBytes: 1000, keepFraction: 0.5 };

describe("selectImageOffload", () => {
	it("chooses nothing within budget, and over it the oldest down to the keep share", () => {
		const four = [toolResult(attached("1"), attached("2")), toolResult(attached("3"), attached("4"))];
		expect(selectImageOffload(four, new Set(), budget)).toEqual([]);
		const six = [...four, toolResult(attached("5"), attached("6"))];
		expect(selectImageOffload(six, new Set(), budget)).toEqual(["1", "2", "3", "4"]);
		// What is already offloaded no longer counts.
		expect(selectImageOffload(six, new Set(["1", "2", "3"]), budget)).toEqual([]);
	});

	it("counts bytes too, keeps the newest image, and skips inline images it cannot record", () => {
		const big = [toolResult(attached("1", 600)), toolResult(attached("2", 600))];
		expect(selectImageOffload(big, new Set(), budget)).toEqual(["1"]);
		const inline: ImageContent = { type: "image", data: "A".repeat(2000), mimeType: "image/png" };
		expect(selectImageOffload([toolResult(inline), toolResult(attached("2", 10))], new Set(), budget)).toEqual([]);
	});
});

describe("projectOffloadedImages", () => {
	it("replaces only offloaded occurrences with a note naming the file", () => {
		const messages = [toolResult(attached("1"), attached("2"))];
		const projected = projectOffloadedImages(messages, new Set(["1"]), () => "/store/a.png");
		const content = projected[0]!.content as Array<{ type: string; text?: string }>;
		expect(content[0]).toEqual({ type: "text", text: offloadedImageText(attached("1"), "/store/a.png") });
		expect(content[0]!.text).toContain("read_file");
		expect(content[1]!.type).toBe("image");
		expect(projectOffloadedImages(messages, new Set(), () => undefined)).toBe(messages);
	});
});

describe("AgentSession image offload", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length) harnesses.pop()?.cleanup();
	});

	// 60 images in one result: over the default 50-image budget.
	const gallery: AgentTool = {
		name: "gallery",
		label: "Gallery",
		description: "Return many screenshots",
		parameters: Type.Object({}),
		execute: async () => ({
			content: Array.from({ length: 60 }, () => ({ type: "image" as const, data: PNG, mimeType: "image/png" })),
			details: {},
		}),
	};

	const imagesIn = (context: Context) =>
		context.messages.flatMap((message) =>
			message.role === "toolResult" ? message.content.filter((block) => block.type === "image") : [],
		);
	const notesIn = (context: Context) =>
		context.messages.flatMap((message) =>
			message.role === "toolResult"
				? message.content.filter((block) => block.type === "text" && block.text.startsWith("[Image omitted"))
				: [],
		);

	it("records one batch, sends notes for it, and keeps the same choice on later requests", async () => {
		const harness = await createHarness({ tools: [gallery], settings: { images: { autoResize: false } } });
		harnesses.push(harness);
		harness.sessionManager.setImageAttachmentStore(imageAttachmentStore(join(harness.tempDir, "attachments")));
		const sent: Context[] = [];
		const record = (text: string) => (context: Context) => {
			sent.push(context);
			return fauxAssistantMessage(text);
		};
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("gallery", {})], { stopReason: "toolUse" }),
			record("seen"),
			record("again"),
		]);

		await harness.session.prompt("show me");
		await harness.session.prompt("and now?");

		// The default budget keeps half of 50 images: 35 of 60 leave, the newest 25 stay.
		expect(imagesIn(sent[0]!)).toHaveLength(25);
		expect(notesIn(sent[0]!)).toHaveLength(35);
		expect(imagesIn(sent[1]!)).toHaveLength(25);
		const batches = harness.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "custom" && entry.customType === IMAGE_OFFLOAD_ENTRY);
		expect(batches).toHaveLength(1);
		expect(offloadedImageOccurrences(harness.sessionManager.getBranch()).size).toBe(35);
		// The transcript still holds all 60 images.
		const stored = harness.sessionManager
			.getEntries()
			.flatMap((entry) =>
				entry.type === "message" && entry.message.role === "toolResult"
					? entry.message.content.filter((block) => block.type === "image")
					: [],
			);
		expect(stored).toHaveLength(60);
	});

	it("sends a note for a stored image whose file is gone instead of failing the request", async () => {
		const shot: AgentTool = {
			...gallery,
			name: "shot",
			execute: async () => ({ content: [{ type: "image", data: PNG, mimeType: "image/png" }], details: {} }),
		};
		const harness = await createHarness({ tools: [shot], settings: { images: { autoResize: false } } });
		harnesses.push(harness);
		const root = join(harness.tempDir, "attachments");
		harness.sessionManager.setImageAttachmentStore(imageAttachmentStore(root));
		const sent: Context[] = [];
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("shot", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("seen"),
			(context) => {
				sent.push(context);
				return fauxAssistantMessage("still fine");
			},
		]);
		await harness.session.prompt("take one");
		rmSync(root, { recursive: true, force: true });
		await harness.session.prompt("again");
		expect(sent).toHaveLength(1);
		expect(imagesIn(sent[0]!)).toHaveLength(0);
		const notes = sent[0]!.messages.flatMap((message) =>
			message.role === "toolResult" ? message.content.filter((block) => block.type === "text") : [],
		);
		expect(JSON.stringify(notes)).toContain("Image unavailable");
		// Nothing was recorded: a missing file is not an offload decision.
		expect(offloadedImageOccurrences(harness.sessionManager.getBranch()).size).toBe(0);
	});
});
