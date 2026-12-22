/**
 * Content-addressed storage for image bytes, so session history and memory
 * keep a small {@link ImageAttachmentRef} instead of base64.
 *
 * Layout: `<root>/v1/<first two hex>/<sha256 hex>.<ext>`, one immutable file per
 * distinct image. The file holds the decoded bytes. A session's images live in
 * the store of its agent directory (`<agentDir>/attachments`).
 */

import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	existsSync,
	fstatSync,
	mkdirSync,
	openSync,
	readSync,
	renameSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
	type ImageAttachmentRef,
	type ImageContent,
	setImageAttachmentResolver,
	type TextContent,
} from "@step-harness/providers";
import { getAgentDir } from "../../config.ts";
import { readImageDimensions } from "../../utils/image-dimensions.ts";

const STORE_VERSION = "v1";
const ID_PREFIX = "sha256:";
const HEX_ID = /^sha256:([0-9a-f]{64})$/u;

const EXTENSIONS: Readonly<Record<string, string>> = {
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/jpg": "jpg",
	"image/gif": "gif",
	"image/webp": "webp",
	"image/bmp": "bmp",
	"image/svg+xml": "svg",
};

function extensionFor(mimeType: string): string {
	return EXTENSIONS[mimeType.toLowerCase()] ?? "bin";
}

function hexOf(id: string): string {
	const match = HEX_ID.exec(id);
	if (!match?.[1]) throw new Error(`Not an image attachment id: ${id}`);
	return match[1];
}

/** An image block that names its bytes by attachment. */
export type AttachedImageContent = ImageContent & { attachment: ImageAttachmentRef };

/** Whether an image block names its bytes by attachment instead of carrying them. */
export function isAttachedImage(block: { type: string }): block is AttachedImageContent {
	return block.type === "image" && (block as ImageContent).attachment !== undefined;
}

/** Whether an image block still carries inline base64 and no attachment. */
export function isInlineImage(block: { type: string }): block is ImageContent & { data: string } {
	return (
		block.type === "image" &&
		typeof (block as ImageContent).data === "string" &&
		(block as ImageContent).attachment === undefined
	);
}

/** A fresh occurrence identity for an image entering history now. */
export function newImageOccurrence(): string {
	return randomUUID().replaceAll("-", "").slice(0, 16);
}

export class ImageAttachmentStore {
	/** Directory holding `v1/`. */
	readonly root: string;

	constructor(root: string) {
		this.root = root;
	}

	/** Absolute path of an attachment's file (it exists once {@link save} returned for it). */
	path(image: Pick<AttachedImageContent, "attachment" | "mimeType">): string {
		const hex = hexOf(image.attachment.id);
		return join(this.root, STORE_VERSION, hex.slice(0, 2), `${hex}.${extensionFor(image.mimeType)}`);
	}

	/**
	 * Write an image's bytes, once per distinct content, and return its
	 * reference block. The write is atomic (temporary file, then rename), so a
	 * reader never sees a partial file under the final name.
	 */
	save(data: string, mimeType: string, occurrence: string = newImageOccurrence()): AttachedImageContent {
		const bytes = Buffer.from(data, "base64");
		const hex = createHash("sha256").update(bytes).digest("hex");
		const size = readImageDimensions(bytes);
		const image: AttachedImageContent = {
			type: "image",
			mimeType,
			attachment: {
				id: `${ID_PREFIX}${hex}`,
				bytes: bytes.length,
				occurrence,
				...(size ? { width: size.width, height: size.height } : {}),
			},
		};
		const path = this.path(image);
		if (!existsSync(path)) {
			mkdirSync(dirname(path), { recursive: true });
			const temporary = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
			writeFileSync(temporary, bytes, { mode: 0o600 });
			renameSync(temporary, path);
		}
		return image;
	}

	/** Whether this store holds an attachment's bytes. */
	has(image: Pick<AttachedImageContent, "attachment" | "mimeType">): boolean {
		try {
			return statSync(this.path(image)).size === image.attachment.bytes;
		} catch {
			return false;
		}
	}

	/** The attachment's bytes as base64; rejects when this store does not hold it intact. */
	async read(
		image: Pick<AttachedImageContent, "attachment" | "mimeType">,
		maxBytes = Number.POSITIVE_INFINITY,
	): Promise<string> {
		if (maxBytes < image.attachment.bytes) throw new Error("Image attachment exceeds the read byte limit");
		const handle = await open(this.path(image), "r");
		try {
			const stats = await handle.stat();
			if (!stats.isFile() || stats.size !== image.attachment.bytes || stats.size > maxBytes) {
				throw new Error("Image attachment is not an intact bounded regular file");
			}
			const bytes = Buffer.alloc(stats.size);
			let offset = 0;
			while (offset < bytes.length) {
				const result = await handle.read(bytes, offset, bytes.length - offset, offset);
				if (result.bytesRead === 0) break;
				offset += result.bytesRead;
			}
			if (offset !== bytes.length) throw new Error("Image attachment was truncated while reading");
			const extra = Buffer.alloc(1);
			if ((await handle.read(extra, 0, 1, offset)).bytesRead !== 0)
				throw new Error("Image attachment grew while reading");
			return checked(image, bytes);
		} finally {
			await handle.close();
		}
	}

	/** {@link read}, synchronously, for renderers that cannot await. */
	readSync(image: Pick<AttachedImageContent, "attachment" | "mimeType">, maxBytes = Number.POSITIVE_INFINITY): string {
		if (maxBytes < image.attachment.bytes) throw new Error("Image attachment exceeds the read byte limit");
		const descriptor = openSync(this.path(image), "r");
		try {
			const stats = fstatSync(descriptor);
			if (!stats.isFile() || stats.size !== image.attachment.bytes || stats.size > maxBytes) {
				throw new Error("Image attachment is not an intact bounded regular file");
			}
			const bytes = Buffer.alloc(stats.size);
			let offset = 0;
			while (offset < bytes.length) {
				const count = readSync(descriptor, bytes, offset, bytes.length - offset, offset);
				if (count === 0) break;
				offset += count;
			}
			if (offset !== bytes.length) throw new Error("Image attachment was truncated while reading");
			const extra = Buffer.alloc(1);
			if (readSync(descriptor, extra, 0, 1, offset) !== 0) throw new Error("Image attachment grew while reading");
			return checked(image, bytes);
		} finally {
			closeSync(descriptor);
		}
	}

	/**
	 * Replace the inline images of one content list with attachment references.
	 * Returns the same array when it holds none. `occurrence` names the
	 * occurrence of the image at a content index; omitted, each gets a fresh one.
	 */
	attachContent<T extends TextContent | ImageContent>(
		content: readonly T[],
		occurrence?: (index: number) => string,
	): T[] {
		if (!content.some(isInlineImage)) return content as T[];
		return content.map((block, index) =>
			isInlineImage(block) ? (this.save(block.data, block.mimeType, occurrence?.(index)) as unknown as T) : block,
		);
	}

	/**
	 * Tool details that copy the tool's content (an MCP result keeps its raw
	 * `content`, images included) with those images moved here too; the same
	 * value when there are none. Only a top-level `content` array is looked at.
	 */
	attachDetails<T>(details: T, occurrence?: (index: number) => string): T {
		if (!details || typeof details !== "object" || Array.isArray(details)) return details;
		const content = (details as { content?: unknown }).content;
		if (
			!Array.isArray(content) ||
			!content.some((block) => block && typeof block === "object" && isInlineImage(block))
		)
			return details;
		const attached = content.map((block, index) =>
			block && typeof block === "object" && isInlineImage(block)
				? this.save(block.data, block.mimeType, occurrence?.(index))
				: block,
		);
		return { ...details, content: attached };
	}
}

function checked(image: Pick<AttachedImageContent, "attachment">, bytes: Buffer): string {
	if (bytes.length !== image.attachment.bytes) {
		throw new Error(
			`Image attachment ${image.attachment.id} is ${bytes.length} bytes on disk, expected ${image.attachment.bytes}.`,
		);
	}
	return bytes.toString("base64");
}

/** Stores the provider-side resolver may read from, most recently registered first. */
const stores = new Map<string, ImageAttachmentStore>();
let resolverInstalled = false;

/**
 * The store for a root, registered so requests can read its attachments. One
 * process may hold several (tests, explicit agent directories); attachments are
 * content-addressed, so any store holding an id has the same bytes.
 */
export function imageAttachmentStore(root: string): ImageAttachmentStore {
	let store = stores.get(root);
	if (!store) {
		store = new ImageAttachmentStore(root);
		stores.set(root, store);
	}
	if (!resolverInstalled) {
		resolverInstalled = true;
		setImageAttachmentResolver((image) => readImageAttachment(image));
	}
	return store;
}

/** The store under an agent directory. */
export function imageAttachmentStoreForAgentDir(agentDir: string): ImageAttachmentStore {
	return imageAttachmentStore(join(agentDir, "attachments"));
}

function holder(image: Pick<AttachedImageContent, "attachment" | "mimeType">): ImageAttachmentStore {
	// A process that never opened a Step session (an export, a one-off reader) still reads the default store.
	imageAttachmentStoreForAgentDir(getAgentDir());
	const all = [...stores.values()].reverse();
	const store = all.find((candidate) => candidate.has(image));
	if (!store) throw new Error(`Image attachment ${image.attachment.id} is missing from every attachment store.`);
	return store;
}

/** Read an attachment's base64 bytes from whichever registered store holds it. */
export function readImageAttachment(image: Pick<AttachedImageContent, "attachment" | "mimeType">): Promise<string> {
	return holder(image).read(image);
}

/** {@link readImageAttachment}, synchronously. */
export function readImageAttachmentSync(
	image: Pick<AttachedImageContent, "attachment" | "mimeType">,
	maxBytes = Number.POSITIVE_INFINITY,
): string {
	return holder(image).readSync(image, maxBytes);
}

/** Absolute path of an attachment's file in the registered store that holds it, if any. */
export function imageAttachmentPath(image: Pick<AttachedImageContent, "attachment" | "mimeType">): string | undefined {
	try {
		return holder(image).path(image);
	} catch {
		return undefined;
	}
}

/**
 * The base64 of any image block: its inline data, or its attachment read from
 * a registered store. Undefined when an attachment cannot be read, so a
 * renderer shows a placeholder instead of failing.
 */
export function imageDataSync(image: ImageContent, maxBytes = Number.POSITIVE_INFINITY): string | undefined {
	if (typeof image.data === "string") return image.data;
	if (!image.attachment) return undefined;
	try {
		return readImageAttachmentSync(image as AttachedImageContent, maxBytes);
	} catch {
		return undefined;
	}
}

/** {@link imageDataSync}, asynchronously. */
export async function imageData(image: ImageContent): Promise<string | undefined> {
	if (typeof image.data === "string") return image.data;
	if (!image.attachment) return undefined;
	try {
		return await readImageAttachment(image as AttachedImageContent);
	} catch {
		return undefined;
	}
}
