/**
 * Read a text file's lines once, in order, without holding the file.
 *
 * A tool that shows a window of a file (a line range, the first 50 KB) used to
 * read the whole file, decode it into one string and split it into an array
 * of every line, so one call on a 100 MB log cost gigabytes of heap. The
 * scanner walks decoded chunks instead: each line is reported with its exact
 * length and size, but only the leading characters the caller asks for are
 * kept, so memory follows the window, not the file. Every line is still
 * counted, so totals and "beyond end of file" checks stay exact.
 */

import { createReadStream } from "node:fs";

/** One line of a scanned file. */
export interface ScannedLine {
	/** 1-based line number. */
	readonly number: number;
	/** The line's leading characters, at most the `keep` asked for when the line began. */
	readonly text: string;
	/** Characters in the whole line (UTF-16 code units, as `string.length` counts them). */
	readonly length: number;
	/** UTF-8 bytes in the whole line; 0 unless `countBytes` was set. */
	readonly bytes: number;
}

/**
 * How lines are numbered, matching the whole-string splits the scanner replaces:
 * - `raw`: `text.split("\n")`. A `\r` stays in its line, and a final newline
 *   starts one more, empty, line.
 * - `text`: `text.split(/\r?\n/)` without the empty entry a final newline
 *   leaves (when there is more than one line). One `\r` before each `\n` is not
 *   part of the line; a `\r` at the end of an unterminated last line is.
 */
export type LineNumbering = "raw" | "text";

export interface LineScanOptions {
	readonly numbering: LineNumbering;
	/** Characters of line `number` to keep (0 keeps none). Asked once, when the line begins. */
	keep(number: number): number;
	/** Called with each line, in order. */
	onLine(line: ScannedLine): void;
	/** Also report each line's UTF-8 size. */
	readonly countBytes?: boolean;
}

/**
 * Scan decoded text `chunks`, whose boundaries carry no meaning, and return the
 * number of lines. Every line, the last one included, is passed to `onLine`.
 */
export async function scanLines(
	chunks: AsyncIterable<string> | Iterable<string>,
	options: LineScanOptions,
): Promise<number> {
	const { numbering, countBytes = false } = options;
	let number = 1;
	let keep = options.keep(number);
	let kept = "";
	let length = 0;
	let bytes = 0;
	let endsWithCarriageReturn = false;

	const append = (chunk: string, start: number, end: number) => {
		if (kept.length < keep) kept += chunk.slice(start, Math.min(end, start + keep - kept.length));
		length += end - start;
		if (countBytes) bytes += Buffer.byteLength(chunk.slice(start, end), "utf8");
		endsWithCarriageReturn = chunk.charCodeAt(end - 1) === 13;
	};
	const emit = (terminated: boolean) => {
		let text = kept;
		let lineLength = length;
		let lineBytes = bytes;
		if (numbering === "text" && terminated && endsWithCarriageReturn) {
			if (text.length === lineLength) text = text.slice(0, -1);
			lineLength -= 1;
			if (countBytes) lineBytes -= 1;
		}
		options.onLine({ number, text, length: lineLength, bytes: lineBytes });
	};

	for await (const chunk of chunks) {
		let start = 0;
		for (;;) {
			const newline = chunk.indexOf("\n", start);
			const end = newline < 0 ? chunk.length : newline;
			if (end > start) append(chunk, start, end);
			if (newline < 0) break;
			emit(true);
			number += 1;
			keep = options.keep(number);
			kept = "";
			length = 0;
			bytes = 0;
			endsWithCarriageReturn = false;
			start = newline + 1;
		}
	}
	// `text` numbering: a final newline ends the last line instead of starting an empty one.
	if (numbering === "text" && length === 0 && number > 1) return number - 1;
	emit(false);
	return number;
}

/** A local file's text as UTF-8 chunks (the decoder keeps multi-byte characters whole across reads). */
export function fileTextChunks(path: string, signal?: AbortSignal): AsyncIterable<string> {
	return createReadStream(path, { encoding: "utf8", signal }) as AsyncIterable<string>;
}
