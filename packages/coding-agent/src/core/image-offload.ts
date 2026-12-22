/**
 * Request-time image offload: keep the images a request carries within a
 * budget by replacing the oldest with a text note naming the stored file.
 *
 * The choice is durable. A `step.image-offload` custom entry lists the
 * occurrences taken out, and every later request on the branch (after a
 * resume, a model change or a fork from a later entry) leaves them out too, so
 * history the model saw does not reappear and the provider's prompt prefix
 * changes only when a new batch is taken. A batch takes enough of the oldest
 * images to fall to `keepFraction` of the budget, not just under it, so that
 * happens rarely. The transcript keeps every image; only requests change.
 *
 * Only attachment images (see `attachments/image-store.ts`) can be offloaded:
 * an occurrence id is what the entry records. Inline images still count
 * against the budget.
 */

import type { ImageContent, Message } from "@step-harness/providers";
import type { SessionEntry } from "./session-manager.ts";

export const IMAGE_OFFLOAD_ENTRY = "step.image-offload";

export interface ImageOffloadBudget {
	/** Most images one request carries. */
	readonly maxImages: number;
	/** Most decoded image bytes one request carries. */
	readonly maxBytes: number;
	/** Share of each limit a batch reduces the request to once it is exceeded (0-1). */
	readonly keepFraction: number;
}

/**
 * Within common provider limits (Anthropic: 100 images and 32 MB per request;
 * OpenAI: 50 MB per request) with room for the rest of the context.
 */
export const DEFAULT_IMAGE_OFFLOAD_BUDGET: ImageOffloadBudget = {
	maxImages: 50,
	maxBytes: 20 * 1024 * 1024,
	keepFraction: 0.5,
};

/** Data of one `step.image-offload` entry. */
export interface ImageOffloadData {
	readonly version: 1;
	/** Attachment occurrence ids taken out of requests, oldest first. */
	readonly occurrences: readonly string[];
}

interface ImageOccurrence {
	readonly key: string | undefined;
	readonly bytes: number;
}

function isOffloadData(value: unknown): value is ImageOffloadData {
	if (!value || typeof value !== "object") return false;
	const data = value as { version?: unknown; occurrences?: unknown };
	return (
		data.version === 1 &&
		Array.isArray(data.occurrences) &&
		data.occurrences.every((item) => typeof item === "string")
	);
}

/** The occurrences a branch's offload entries took out of requests. */
export function offloadedImageOccurrences(branch: readonly SessionEntry[]): Set<string> {
	const offloaded = new Set<string>();
	for (const entry of branch) {
		if (entry.type !== "custom" || entry.customType !== IMAGE_OFFLOAD_ENTRY || !isOffloadData(entry.data)) continue;
		for (const occurrence of entry.data.occurrences) offloaded.add(occurrence);
	}
	return offloaded;
}

function imageBytes(image: ImageContent): number {
	if (image.attachment) return image.attachment.bytes;
	return typeof image.data === "string" ? Math.floor((image.data.length * 3) / 4) : 0;
}

/** Images a request would carry, oldest first, leaving out what is already offloaded. */
function retainedImages(messages: readonly Message[], offloaded: ReadonlySet<string>): ImageOccurrence[] {
	const images: ImageOccurrence[] = [];
	for (const message of messages) {
		if ((message.role !== "user" && message.role !== "toolResult") || typeof message.content === "string") continue;
		for (const block of message.content) {
			if (block.type !== "image") continue;
			const key = block.attachment?.occurrence;
			if (key !== undefined && offloaded.has(key)) continue;
			images.push({ key, bytes: imageBytes(block) });
		}
	}
	return images;
}

/**
 * The occurrences to offload now, oldest first; empty while the request is
 * within budget. Over budget, enough of the oldest offloadable images are
 * chosen to bring both count and bytes to `keepFraction` of the limits, or as
 * close as offloadable images allow. The newest image is never chosen: it is
 * what the model is looking at.
 */
export function selectImageOffload(
	messages: readonly Message[],
	offloaded: ReadonlySet<string>,
	budget: ImageOffloadBudget = DEFAULT_IMAGE_OFFLOAD_BUDGET,
): string[] {
	const images = retainedImages(messages, offloaded);
	let count = images.length;
	let bytes = images.reduce((sum, image) => sum + image.bytes, 0);
	if (count <= budget.maxImages && bytes <= budget.maxBytes) return [];
	const targetCount = Math.floor(budget.maxImages * budget.keepFraction);
	const targetBytes = Math.floor(budget.maxBytes * budget.keepFraction);
	const chosen: string[] = [];
	for (const image of images.slice(0, -1)) {
		if (count <= targetCount && bytes <= targetBytes) break;
		if (image.key === undefined) continue;
		chosen.push(image.key);
		count -= 1;
		bytes -= image.bytes;
	}
	return chosen;
}

/**
 * Text a request carries in place of an offloaded image, or of a stored image
 * whose file is gone (`path` undefined).
 */
export function offloadedImageText(image: ImageContent, path: string | undefined): string {
	const size = `${Math.max(1, Math.round(imageBytes(image) / 1024))} KB`;
	if (!path) return `[Image unavailable: its stored file is missing (${image.mimeType}, ${size}).]`;
	return `[Image omitted to keep this request small: ${image.mimeType}, ${size}, saved at ${path}. Use read_file on that path to look at it again.]`;
}

/** Attachment occurrences in `messages` whose stored file cannot be found (`path` undefined). */
export function missingImageOccurrences(
	messages: readonly Message[],
	skip: ReadonlySet<string>,
	path: (image: ImageContent) => string | undefined,
): Set<string> {
	const missing = new Set<string>();
	for (const message of messages) {
		if ((message.role !== "user" && message.role !== "toolResult") || typeof message.content === "string") continue;
		for (const block of message.content) {
			if (block.type !== "image" || !block.attachment || skip.has(block.attachment.occurrence)) continue;
			if (path(block) === undefined) missing.add(block.attachment.occurrence);
		}
	}
	return missing;
}

/**
 * `messages` with every offloaded image replaced by its note; the same array
 * when none is offloaded. `path` names a stored image's file for the note.
 */
export function projectOffloadedImages(
	messages: readonly Message[],
	offloaded: ReadonlySet<string>,
	path: (image: ImageContent) => string | undefined,
): Message[] {
	if (offloaded.size === 0) return messages as Message[];
	let changed = false;
	const projected = messages.map((message): Message => {
		if ((message.role !== "user" && message.role !== "toolResult") || typeof message.content === "string")
			return message;
		if (
			!message.content.some(
				(block) => block.type === "image" && block.attachment && offloaded.has(block.attachment.occurrence),
			)
		)
			return message;
		changed = true;
		const content = message.content.map((block) =>
			block.type === "image" && block.attachment && offloaded.has(block.attachment.occurrence)
				? { type: "text" as const, text: offloadedImageText(block, path(block)) }
				: block,
		);
		return { ...message, content } as Message;
	});
	return changed ? projected : (messages as Message[]);
}
