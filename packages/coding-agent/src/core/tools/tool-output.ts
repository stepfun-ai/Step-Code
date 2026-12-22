import { randomBytes } from "node:crypto";
import { lstat, mkdir, open, opendir, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { ImageContent, TextContent } from "@step-harness/providers";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateHead } from "./truncate.ts";

type Content = (TextContent | ImageContent)[];
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const CLEANUP_SCAN_LIMIT = 100;
const OWNED_FILE = /^tool-[0-9a-f]{32}\.txt$/u;
// Built-in tools truncate to the same limits, then append a notice and, for
// bash, an exit status. Leave room for that trailer so a tail they kept on
// purpose is not cut by a second, head-only pass.
const PRODUCER_TRAILER_LINES = 8;
const PRODUCER_TRAILER_BYTES = 1024;

/** Save a complete diagnostic snapshot in the same owned namespace as tool output. */
export async function retainToolOutputText(text: string, directory: string, signal?: AbortSignal): Promise<string> {
	signal?.throwIfAborted();
	const outputDirectory = resolve(directory);
	await mkdir(outputDirectory, { recursive: true, mode: 0o700 });
	const path = join(outputDirectory, `tool-${randomBytes(16).toString("hex")}.txt`);
	const file = await open(path, "wx", 0o600);
	let written = false;
	try {
		await file.writeFile(text, { encoding: "utf8", signal });
		written = true;
	} finally {
		await file.close();
		if (!written) await unlink(path).catch(() => undefined);
	}
	await cleanupExpiredOutput(outputDirectory, signal);
	return path;
}

/** Bound final model-visible text while keeping the full textual view available on disk. */
export async function boundToolResultContent(
	content: Content,
	directory: string,
	signal?: AbortSignal,
): Promise<Content> {
	const text = content
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("\n");
	const original = truncateHead(text, {
		maxLines: DEFAULT_MAX_LINES + PRODUCER_TRAILER_LINES,
		maxBytes: DEFAULT_MAX_BYTES + PRODUCER_TRAILER_BYTES,
	});
	if (!original.truncated) return content;

	const path = await retainToolOutputText(text, directory, signal);

	const marker = (lines: number) =>
		`[Showing first ${lines} of ${original.totalLines} lines (${original.totalBytes} bytes total). Full output: ${JSON.stringify(path)}]`;
	const preview = truncateHead(text, {
		maxLines: DEFAULT_MAX_LINES - 2,
		maxBytes: DEFAULT_MAX_BYTES - Buffer.byteLength(marker(DEFAULT_MAX_LINES), "utf8") - 2,
	});
	const bounded: Content = [];
	let offset = 0;
	let seenText = false;
	let marked = false;
	for (const part of content) {
		if (part.type !== "text") {
			bounded.push(part);
			continue;
		}
		const start = offset + (seenText ? 1 : 0);
		offset = start + part.text.length;
		seenText = true;
		if (marked) continue;
		// Include empty blocks at an exact boundary: they represent the final
		// newline in a retained prefix, and dropping one misreports shown lines.
		if (preview.outputLines > 0 && start <= preview.content.length) {
			const kept = part.text.slice(0, preview.content.length - start);
			bounded.push(kept === part.text ? part : { ...part, text: kept });
			if (offset <= preview.content.length) continue;
		}
		bounded.push({ type: "text", text: marker(preview.outputLines) });
		marked = true;
	}
	if (!marked) bounded.push({ type: "text", text: marker(preview.outputLines) });

	return bounded;
}

/** Upper bound on one tool result's `details`, in characters of its JSON form. */
export const MAX_TOOL_DETAILS_CHARS = 1_000_000;

/**
 * Detail fields hosts rebuild state from (turn revert and replay read the
 * recorded `patch` and the replaced file's `previous` line ending). Their
 * producers bound them, and dropping one would silently disable an undo.
 */
const PROTECTED_DETAIL_KEYS: ReadonlySet<string> = new Set(["patch", "previous"]);

/** What {@link boundToolResultDetails} left out of a payload, recorded in `details.detailsOmitted`. */
export interface OmittedToolDetails {
	/** The cap the payload exceeded. */
	readonly maxChars: number;
	/** Top-level fields that were dropped, largest first, with their measured size (capped at `maxChars + 1`). */
	readonly fields?: readonly { readonly key: string; readonly chars: number }[];
	/** Measured size of a non-object payload that was replaced as a whole (capped at `maxChars + 1`). */
	readonly chars?: number;
}

/**
 * Characters of `value`'s JSON form, counting stops once `limit` is passed.
 * String escapes are not counted, so it can undercount; it never walks more of
 * a large payload than the budget needs.
 */
function jsonChars(value: unknown, limit: number, ancestors: Set<object> = new Set()): number {
	if (value === null) return 4;
	switch (typeof value) {
		case "string":
			return value.length + 2;
		case "number":
		case "bigint":
			return String(value).length;
		case "boolean":
			return value ? 4 : 5;
		case "object":
			break;
		default:
			// undefined, functions and symbols are omitted (or become null in arrays).
			return 4;
	}
	const object = value as object;
	if (ancestors.has(object)) return 0;
	const toJSON = (object as { toJSON?: unknown }).toJSON;
	if (typeof toJSON === "function") return jsonChars(toJSON.call(object), limit, ancestors);
	ancestors.add(object);
	let total = 2;
	try {
		if (Array.isArray(object)) {
			for (const item of object) {
				total += jsonChars(item, limit - total, ancestors) + 1;
				if (total > limit) break;
			}
		} else {
			for (const [key, item] of Object.entries(object)) {
				if (item === undefined || typeof item === "function" || typeof item === "symbol") continue;
				total += key.length + 3 + jsonChars(item, limit - total, ancestors) + 1;
				if (total > limit) break;
			}
		}
	} finally {
		ancestors.delete(object);
	}
	return total;
}

/**
 * Keep a final result's `details` within {@link MAX_TOOL_DETAILS_CHARS}.
 * Details are never sent to the model but are persisted with the session and
 * re-read by hosts, so a producer that copied raw data into them (a search
 * keeping every matched line in full) must not grow a session by hundreds of
 * megabytes. Over the cap, the largest top-level fields are dropped until the
 * rest fits and listed in `detailsOmitted`; {@link PROTECTED_DETAIL_KEYS} are
 * kept even when the rest still does not fit. A non-object payload over the
 * cap becomes `{ detailsOmitted }`. Payloads within the cap are returned as is.
 */
export function boundToolResultDetails(details: unknown, maxChars: number = MAX_TOOL_DETAILS_CHARS): unknown {
	if (details === undefined) return details;
	const measure = (value: unknown) => Math.min(jsonChars(value, maxChars + 1), maxChars + 1);
	const total = measure(details);
	if (total <= maxChars) return details;
	const record =
		typeof details === "object" &&
		details !== null &&
		!Array.isArray(details) &&
		typeof (details as { toJSON?: unknown }).toJSON !== "function"
			? (details as Record<string, unknown>)
			: undefined;
	if (!record) {
		const omitted: OmittedToolDetails = { maxChars, chars: total };
		return { detailsOmitted: omitted };
	}
	const sizes = Object.entries(record).map(([key, value]) => ({ key, chars: measure(value) }));
	let remaining = 2 + sizes.reduce((sum, field) => sum + field.key.length + 4 + field.chars, 0);
	const fields: { key: string; chars: number }[] = [];
	for (const field of sizes
		.filter((candidate) => !PROTECTED_DETAIL_KEYS.has(candidate.key))
		.sort((left, right) => right.chars - left.chars)) {
		if (remaining <= maxChars) break;
		fields.push(field);
		remaining -= field.key.length + 4 + field.chars;
	}
	// Only protected fields are large: keep the payload whole rather than mark nothing as omitted.
	if (fields.length === 0) return details;
	const dropped = new Set(fields.map((field) => field.key));
	const kept = Object.fromEntries(Object.entries(record).filter(([key]) => !dropped.has(key)));
	const omitted: OmittedToolDetails = { maxChars, fields };
	return { ...kept, detailsOmitted: omitted };
}

/** Inspect a bounded part of this module's own namespace; cleanup never fails the tool. */
async function cleanupExpiredOutput(directory: string, signal?: AbortSignal): Promise<void> {
	try {
		const entries = await opendir(directory);
		let inspected = 0;
		for await (const entry of entries) {
			if (signal?.aborted || inspected++ >= CLEANUP_SCAN_LIMIT) break;
			if (!entry.isFile() || !OWNED_FILE.test(entry.name)) continue;
			const path = join(directory, entry.name);
			const stats = await lstat(path).catch(() => undefined);
			if (stats?.isFile() && stats.mtimeMs < Date.now() - RETENTION_MS) {
				await unlink(path).catch(() => undefined);
			}
		}
	} catch {
		// Retention remains useful if a concurrent cleanup or filesystem error prevents a sweep.
	}
}
