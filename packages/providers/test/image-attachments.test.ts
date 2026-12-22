import { afterEach, describe, expect, it, vi } from "vitest";
import { streamSimple } from "../src/compat.ts";
import type { Context, ImageContent } from "../src/types.ts";
import {
	requireImageData,
	resolveContextImages,
	setImageAttachmentResolver,
	UnresolvedImageError,
} from "../src/utils/image-attachments.ts";
import { stepModel } from "./helpers/step-fixtures.ts";

const mockState = vi.hoisted(() => ({ lastParams: undefined as unknown }));

vi.mock("openai", () => {
	class FakeOpenAI {
		chat = {
			completions: {
				create: (params: unknown) => {
					mockState.lastParams = params;
					const stream = {
						async *[Symbol.asyncIterator]() {
							yield {
								choices: [{ delta: {}, finish_reason: "stop" }],
								usage: { prompt_tokens: 1, completion_tokens: 1 },
							};
						},
					};
					const promise = Promise.resolve(stream) as Promise<typeof stream> & {
						withResponse: () => Promise<{ data: typeof stream; response: { status: number; headers: Headers } }>;
					};
					promise.withResponse = async () => ({ data: stream, response: { status: 200, headers: new Headers() } });
					return promise;
				},
			},
		};
	}
	return { default: FakeOpenAI };
});

const attached = (occurrence: string): ImageContent => ({
	type: "image",
	mimeType: "image/png",
	attachment: { id: "sha256:aa", bytes: 3, occurrence },
});

function context(): Context {
	return {
		messages: [
			{ role: "user", content: [{ type: "text", text: "look" }, attached("one")], timestamp: 1 },
			{
				role: "toolResult",
				toolCallId: "call",
				toolName: "read_file",
				content: [attached("two"), { type: "image", data: "aW5saW5l", mimeType: "image/png" }],
				isError: false,
				timestamp: 2,
			},
		],
	};
}

let restore: (() => void) | undefined;
afterEach(() => {
	restore?.();
	restore = undefined;
	mockState.lastParams = undefined;
});

describe("attachment images", () => {
	it("resolves a request-local copy, reading each stored image once, and leaves the source unchanged", async () => {
		const reads: string[] = [];
		restore = setImageAttachmentResolver((image) => {
			reads.push(image.attachment.occurrence);
			return "Ynl0ZXM=";
		});
		const source = context();
		const resolved = await resolveContextImages(source);
		expect(reads).toHaveLength(1);
		const images = resolved.messages.flatMap((message) =>
			Array.isArray(message.content) ? message.content.filter((block) => block.type === "image") : [],
		) as ImageContent[];
		expect(images.map((image) => image.data)).toEqual(["Ynl0ZXM=", "Ynl0ZXM=", "aW5saW5l"]);
		// History keeps references: the source context is not touched.
		const sourceImage = (source.messages[0]!.content as ImageContent[])[1]!;
		expect(sourceImage.data).toBeUndefined();
		// Nothing to read: the same object comes back.
		expect(await resolveContextImages(resolved)).toBe(resolved);
	});

	it("does not read attachment bytes when the request projects images out", async () => {
		const read = vi.fn(() => {
			throw new Error("text-only requests must not read image attachments");
		});
		restore = setImageAttachmentResolver(read);
		const source = context();

		expect(await resolveContextImages(source, { includeImages: false })).toBe(source);
		expect(read).not.toHaveBeenCalled();
	});

	it("never serializes an unresolved attachment", () => {
		expect(() => requireImageData(attached("one"))).toThrow(UnresolvedImageError);
		expect(requireImageData({ type: "image", data: "eA==", mimeType: "image/png" })).toBe("eA==");
	});

	it("reads attachment bytes before a built-in API builds its request", async () => {
		restore = setImageAttachmentResolver(() => "Ynl0ZXM=");
		const model = stepModel({ input: ["text", "image"] });
		await streamSimple(model, context(), { apiKey: "test" }).result();
		const sent = JSON.stringify(mockState.lastParams);
		expect(sent).toContain("data:image/png;base64,Ynl0ZXM=");
		expect(sent).not.toContain("undefined");
	});

	it("projects attachment images out before reading them for a text-only model", async () => {
		const read = vi.fn(() => {
			throw new Error("text-only requests must not read image attachments");
		});
		restore = setImageAttachmentResolver(read);
		const onRequestDiagnostics = vi.fn();
		const model = stepModel({ input: ["text"] });

		const result = await streamSimple(model, context(), { apiKey: "test", onRequestDiagnostics }).result();

		expect(result.stopReason).toBe("stop");
		expect(read).not.toHaveBeenCalled();
		expect(onRequestDiagnostics).toHaveBeenCalledTimes(1);
		const sent = JSON.stringify(mockState.lastParams);
		expect(sent).toContain("(image omitted: model does not support images)");
		expect(sent).not.toContain("image_url");
	});

	it("fails the request, not the wire, when no resolver can read an attachment", async () => {
		const model = stepModel({ input: ["text", "image"] });
		const result = await streamSimple(model, context(), { apiKey: "test" }).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toMatch(/image attachment resolver/);
		expect(mockState.lastParams).toBeUndefined();
	});
});
