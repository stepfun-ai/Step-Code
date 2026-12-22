import type { Context, ImageContent, Message, ToolResultMessage, UserMessage } from "../types.ts";

/**
 * Reads the base64 bytes an {@link ImageContent} attachment names. Set by the
 * host that owns the store; providers perform no file I/O of their own.
 */
export type ImageAttachmentResolver = (
	image: ImageContent & { attachment: NonNullable<ImageContent["attachment"]> },
) => Promise<string> | string;

let resolver: ImageAttachmentResolver | undefined;

/** Register the reader for attachment-backed images; returns a function restoring the previous one. */
export function setImageAttachmentResolver(next: ImageAttachmentResolver | undefined): () => void {
	const previous = resolver;
	resolver = next;
	return () => {
		if (resolver === next) resolver = previous;
	};
}

/** The registered attachment reader, if any. */
export function getImageAttachmentResolver(): ImageAttachmentResolver | undefined {
	return resolver;
}

/** Raised when a request reaches a serializer with an image whose bytes were never read. */
export class UnresolvedImageError extends Error {
	constructor(image: ImageContent) {
		super(
			`Image ${image.attachment?.id ?? "(no attachment)"} has no data: resolve attachment images before serializing a request.`,
		);
		this.name = "UnresolvedImageError";
	}
}

/**
 * The base64 bytes of an image about to be serialized. Serializers use this
 * instead of `image.data` so an unresolved attachment fails the request
 * instead of being sent as the text "undefined".
 */
export function requireImageData(image: ImageContent): string {
	if (typeof image.data === "string") return image.data;
	throw new UnresolvedImageError(image);
}

function needsData(
	image: ImageContent,
): image is ImageContent & { attachment: NonNullable<ImageContent["attachment"]> } {
	return typeof image.data !== "string" && image.attachment !== undefined;
}

function contentNeedsData(content: UserMessage["content"] | ToolResultMessage["content"]): boolean {
	return typeof content !== "string" && content.some((block) => block.type === "image" && needsData(block));
}

/** Whether any message in `context` names an image by attachment only. */
export function contextHasUnresolvedImages(context: Pick<Context, "messages">): boolean {
	return context.messages.some(
		(message) => (message.role === "user" || message.role === "toolResult") && contentNeedsData(message.content),
	);
}

/**
 * A copy of `context` whose attachment images carry their bytes, read through
 * the registered resolver; the same object when none needs reading. The copy
 * is request-local: it is meant to be serialized and dropped, so history and
 * session state keep only references. Each stored image is read once per call
 * even when several occurrences name it. `includeImages: false` leaves the
 * context untouched so a later capability projection can replace image blocks
 * before serialization.
 */
export async function resolveContextImages<T extends Pick<Context, "messages">>(
	context: T,
	options?: { includeImages?: boolean },
): Promise<T> {
	if (options?.includeImages === false || !contextHasUnresolvedImages(context)) return context;
	const read = resolver;
	if (!read) throw new Error("Attachment images need an image attachment resolver (setImageAttachmentResolver).");
	const bytes = new Map<string, Promise<string>>();
	const resolveImage = async (image: ImageContent): Promise<ImageContent> => {
		if (!needsData(image)) return image;
		let data = bytes.get(image.attachment.id);
		if (!data) {
			data = Promise.resolve(read(image));
			bytes.set(image.attachment.id, data);
		}
		return { ...image, data: await data };
	};
	const messages = await Promise.all(
		context.messages.map(async (message): Promise<Message> => {
			if ((message.role !== "user" && message.role !== "toolResult") || !contentNeedsData(message.content))
				return message;
			const content = await Promise.all(
				(message.content as Exclude<UserMessage["content"], string>).map((block) =>
					block.type === "image" ? resolveImage(block) : block,
				),
			);
			return { ...message, content } as Message;
		}),
	);
	return { ...context, messages };
}
