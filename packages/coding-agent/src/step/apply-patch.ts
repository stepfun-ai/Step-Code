/**
 * The patch text Step's `apply_patch` tool accepts: parsing it and applying an
 * update to a file's text. Pure: no file system access.
 *
 * The envelope is the one Codex and DSH use, so a model that knows either
 * writes it unchanged:
 *
 *     *** Begin Patch
 *     *** Add File: notes/new.md
 *     +first line
 *     *** Update File: src/app.ts
 *     *** Move to: src/main.ts
 *     @@ function greet()
 *      const name = "world";
 *     -console.log("hi");
 *     +console.log(`hello ${name}`);
 *     *** Delete File: obsolete.txt
 *     *** End Patch
 *
 * Two rules are stricter than those implementations, because a wrong edit that
 * succeeds costs more than a refused one:
 * - A hunk without an `@@` line must match exactly one place at or after the
 *   previous hunk. They take the first match.
 * - Unchanged (` `) lines keep the file's own bytes. They are matched leniently
 *   (trailing whitespace, then indentation), and rewriting them from the patch
 *   would silently change lines the patch calls unchanged.
 */

import { detectLineEnding } from "../core/tools/edit-diff.ts";
import { splitBom } from "../utils/text.ts";

export type PatchLineMarker = " " | "-" | "+";

export interface PatchHunkLine {
	marker: PatchLineMarker;
	text: string;
}

export interface PatchHunk {
	/** 1-based line of the patch text where the hunk starts. */
	lineNumber: number;
	/** Text of the `@@` lines above the hunk, outermost first. Each narrows where the hunk is looked for. */
	headers: string[];
	lines: PatchHunkLine[];
	/** `*** End of File` follows the hunk: its old lines are the last lines of the file. */
	endOfFile: boolean;
}

export type PatchOperation =
	| { kind: "add"; path: string; lineNumber: number; content: string }
	| { kind: "delete"; path: string; lineNumber: number }
	| { kind: "update"; path: string; moveTo?: string; lineNumber: number; hunks: PatchHunk[] };

/** The patch text is not a well-formed patch. `lineNumber` is 1-based in that text. */
export class PatchParseError extends Error {
	readonly lineNumber: number;

	constructor(lineNumber: number, message: string) {
		super(`Invalid patch (line ${lineNumber}): ${message}`);
		this.name = "PatchParseError";
		this.lineNumber = lineNumber;
	}
}

const BEGIN = "*** Begin Patch";
const END = "*** End Patch";
const END_OF_FILE = "*** End of File";
const ADD = "*** Add File: ";
const DELETE = "*** Delete File: ";
const UPDATE = "*** Update File: ";
const MOVE = "*** Move to: ";

/** `@@ -12,5 +12,6 @@`: a unified-diff range, which names line numbers and not a line of the file. */
const UNIFIED_DIFF_RANGE = /^-\d+(?:,\d+)? \+\d+(?:,\d+)? @@/u;

/**
 * Parse a complete patch into its file operations, in patch order.
 *
 * A patch that does not end with `*** End Patch` is refused: that is what a
 * tool argument cut off in transit looks like, and applying the part that
 * arrived would leave the change half made.
 */
export function parsePatch(input: string): PatchOperation[] {
	const lines = input.replace(/\r\n?/gu, "\n").split("\n");
	let first = 0;
	while (first < lines.length && lines[first]!.trim() === "") first++;
	let last = lines.length - 1;
	while (last > first && lines[last]!.trim() === "") last--;
	if (first >= lines.length || lines[first]!.trim() !== BEGIN) {
		throw new PatchParseError(Math.min(first, lines.length - 1) + 1, `the patch must start with '${BEGIN}'`);
	}
	if (last === first || lines[last]!.trim() !== END) {
		throw new PatchParseError(last + 1, `the patch must end with '${END}'; the text may have been cut off`);
	}

	const operations: PatchOperation[] = [];
	let operation: PatchOperation | undefined;
	let hunk: PatchHunk | undefined;
	// Blank lines with no marker. Before a `***` line they only separate sections;
	// inside an update hunk they are unchanged empty lines whose leading space was dropped.
	let pendingBlankLines: number[] = [];

	const closeHunk = (): void => {
		if (!hunk) return;
		if (hunk.lines.length === 0) throw new PatchParseError(hunk.lineNumber, "this hunk has no lines");
		hunk = undefined;
	};
	const closeOperation = (): void => {
		pendingBlankLines = [];
		closeHunk();
		if (operation?.kind === "update" && operation.hunks.length === 0 && operation.moveTo === undefined) {
			throw new PatchParseError(operation.lineNumber, `'${UPDATE.trim()}' section has no changes`);
		}
		operation = undefined;
	};
	const pathAfter = (header: string, prefix: string, lineNumber: number): string => {
		const path = header.slice(prefix.length).trim();
		if (!path) throw new PatchParseError(lineNumber, `'${prefix.trim()}' needs a path`);
		return path;
	};

	for (let index = first + 1; index < last; index++) {
		const line = lines[index]!;
		const lineNumber = index + 1;

		if (line.startsWith("*** ")) {
			const header = line.trimEnd();
			if (header === END_OF_FILE) {
				if (!hunk || hunk.lines.length === 0) {
					throw new PatchParseError(lineNumber, `'${END_OF_FILE}' must follow the lines of a hunk`);
				}
				pendingBlankLines = [];
				hunk.endOfFile = true;
				closeHunk();
				continue;
			}
			if (header.startsWith(MOVE)) {
				if (operation?.kind !== "update" || operation.hunks.length > 0 || operation.moveTo !== undefined) {
					throw new PatchParseError(lineNumber, `'${MOVE.trim()}' must directly follow '${UPDATE.trim()}'`);
				}
				operation.moveTo = pathAfter(header, MOVE, lineNumber);
				continue;
			}
			closeOperation();
			if (header.startsWith(ADD)) {
				operation = { kind: "add", path: pathAfter(header, ADD, lineNumber), lineNumber, content: "" };
			} else if (header.startsWith(DELETE)) {
				operation = { kind: "delete", path: pathAfter(header, DELETE, lineNumber), lineNumber };
			} else if (header.startsWith(UPDATE)) {
				operation = { kind: "update", path: pathAfter(header, UPDATE, lineNumber), lineNumber, hunks: [] };
			} else {
				throw new PatchParseError(lineNumber, `unknown patch header '${header}'`);
			}
			operations.push(operation);
			continue;
		}

		if (line === "") {
			pendingBlankLines.push(lineNumber);
			continue;
		}
		if (!operation) {
			throw new PatchParseError(lineNumber, `expected '${ADD.trim()}', '${UPDATE.trim()}' or '${DELETE.trim()}'`);
		}
		if (operation.kind === "delete") {
			throw new PatchParseError(lineNumber, `'${DELETE.trim()}' takes no content`);
		}
		if (operation.kind === "add") {
			if (!line.startsWith("+")) {
				throw new PatchParseError(lineNumber, "every line of an added file must start with '+'");
			}
			// A blank line between two '+' lines can only be an empty line whose '+' was dropped.
			operation.content += `${"\n".repeat(pendingBlankLines.length)}${line.slice(1)}\n`;
			pendingBlankLines = [];
			continue;
		}

		if (line.startsWith("@@")) {
			const text = line.slice(2).trim();
			const header = UNIFIED_DIFF_RANGE.test(text) ? "" : text;
			if (!hunk || hunk.lines.length > 0) {
				pendingBlankLines = [];
				closeHunk();
				hunk = { lineNumber, headers: [], lines: [], endOfFile: false };
				operation.hunks.push(hunk);
			}
			if (header) hunk.headers.push(header);
			continue;
		}
		const marker = line[0];
		if (marker !== " " && marker !== "+" && marker !== "-") {
			throw new PatchParseError(lineNumber, "a hunk line must start with ' ', '+' or '-'");
		}
		if (!hunk) {
			// Blank lines between a file header and its first hunk separate them; they are not part of the hunk.
			pendingBlankLines = [];
			hunk = { lineNumber, headers: [], lines: [], endOfFile: false };
			operation.hunks.push(hunk);
		}
		hunk.lines.push(...pendingBlankLines.map((): PatchHunkLine => ({ marker: " ", text: "" })));
		pendingBlankLines = [];
		hunk.lines.push({ marker, text: line.slice(1) });
	}
	closeOperation();

	if (operations.length === 0) throw new PatchParseError(first + 1, "the patch contains no file operations");
	return operations;
}

/**
 * Every path a patch creates, changes, deletes or moves to, in patch order and
 * as the patch names them. `undefined` when `input` is not a patch that parses.
 *
 * Permission gates read a call's targets from here. The executor parses the
 * same text with the same parser and writes nothing when it does not parse, so
 * a gate that sees no targets is looking at a call that changes no file.
 */
export function patchTargetPaths(input: unknown): string[] | undefined {
	if (typeof input !== "string") return undefined;
	let operations: PatchOperation[];
	try {
		operations = parsePatch(input);
	} catch {
		return undefined;
	}
	return operations.flatMap((operation) =>
		operation.kind === "update" && operation.moveTo !== undefined
			? [operation.path, operation.moveTo]
			: [operation.path],
	);
}

/**
 * The paths named by the file headers present in patch text that may still be
 * arriving. For display only: it does not validate the patch.
 */
export function patchHeaderPaths(input: unknown): string[] {
	if (typeof input !== "string") return [];
	return [...input.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+?)\s*$/gmu)].map((match) => match[1]!);
}

interface FileLine {
	text: string;
	/** The line's own terminator; empty for an unterminated last line. */
	eol: string;
}

function splitFileLines(content: string): FileLine[] {
	const lines: FileLine[] = [];
	let start = 0;
	for (const match of content.matchAll(/\r\n|\n|\r/gu)) {
		lines.push({ text: content.slice(start, match.index), eol: match[0] });
		start = match.index + match[0].length;
	}
	if (start < content.length) lines.push({ text: content.slice(start), eol: "" });
	return lines;
}

/** Exact text first; then ignoring trailing whitespace; then ignoring indentation as well. */
const MATCH_PASSES: readonly ((text: string) => string)[] = [
	(text) => text,
	(text) => text.trimEnd(),
	(text) => text.trim(),
];

interface PatternMatch {
	index: number;
	/** How many places matched in the pass that found `index`, counted up to two. */
	count: number;
}

/** Where `pattern` occurs in `lines` at or after `from`; only as the last lines when `tailOnly`. */
function findPattern(
	lines: readonly FileLine[],
	pattern: readonly string[],
	from: number,
	tailOnly: boolean,
): PatternMatch | undefined {
	const lastStart = lines.length - pattern.length;
	const firstStart = tailOnly ? Math.max(from, lastStart) : from;
	if (lastStart < firstStart) return undefined;
	for (const normalize of MATCH_PASSES) {
		const expected = pattern.map(normalize);
		let index = -1;
		let count = 0;
		for (let start = firstStart; start <= lastStart && count < 2; start++) {
			let matches = true;
			for (let offset = 0; offset < expected.length; offset++) {
				if (normalize(lines[start + offset]!.text) !== expected[offset]) {
					matches = false;
					break;
				}
			}
			if (!matches) continue;
			if (count === 0) index = start;
			count++;
		}
		if (count > 0) return { index, count };
	}
	return undefined;
}

function quoted(text: string): string {
	const clipped = text.length > 80 ? `${text.slice(0, 77)}...` : text;
	return JSON.stringify(clipped);
}

export type PatchApplyResult =
	| { ok: true; content: string }
	| {
			ok: false;
			/** 1-based line of the patch text where the hunk that could not be placed starts. */
			lineNumber: number;
			reason: string;
	  };

/**
 * Apply an update's hunks to a file's text.
 *
 * Hunks are placed in order, each after the lines the previous one matched,
 * against the text as it was: an earlier hunk never changes what a later one
 * matches. A hunk with no unchanged or removed lines is an insertion: after its
 * `@@` line when it has one, else at the end of the file. A hunk of only
 * unchanged lines still matches and moves where later hunks are looked for,
 * without changing the file.
 * Untouched lines keep their bytes, including each line's own terminator, so a
 * file with mixed line endings stays as it was outside the change. Added lines
 * take the file's line ending. Whether the file ends with a newline is kept.
 */
export function applyPatchHunks(original: string, hunks: readonly PatchHunk[]): PatchApplyResult {
	const { bom, text } = splitBom(original);
	const lines = splitFileLines(text);
	const eol = detectLineEnding(text);
	const replacements: { start: number; deleteCount: number; insert: FileLine[] }[] = [];
	let cursor = 0;

	for (const hunk of hunks) {
		for (const header of hunk.headers) {
			const found = findPattern(lines, [header], cursor, false);
			if (!found) {
				return {
					ok: false,
					lineNumber: hunk.lineNumber,
					reason:
						findPattern(lines, [header], 0, false) === undefined
							? `no line of the file matches the '@@' line ${quoted(header)}`
							: `the '@@' line ${quoted(header)} only matches before the previous hunk; hunks must be in file order`,
				};
			}
			cursor = found.index + 1;
		}

		const old = hunk.lines.filter((line) => line.marker !== "+").map((line) => line.text);
		let start: number;
		if (old.length === 0) {
			// Nothing to match: insert after the `@@` line when there is one, else at the end of the file.
			start = hunk.headers.length > 0 && !hunk.endOfFile ? cursor : lines.length;
		} else {
			const found = findPattern(lines, old, cursor, hunk.endOfFile);
			if (!found) {
				const elsewhere = findPattern(lines, old, 0, false) !== undefined;
				return {
					ok: false,
					lineNumber: hunk.lineNumber,
					reason: hunk.endOfFile
						? `its lines are not the last lines of the file (first line: ${quoted(old[0]!)})`
						: elsewhere && cursor > 0
							? `its lines only match before the previous hunk; hunks must be in file order (first line: ${quoted(old[0]!)})`
							: `its unchanged and removed lines do not match the file (first line: ${quoted(old[0]!)})`,
				};
			}
			if (found.count > 1 && hunk.headers.length === 0 && !hunk.endOfFile) {
				return {
					ok: false,
					lineNumber: hunk.lineNumber,
					reason: `its lines match more than one place; add more unchanged lines around the change, or an '@@' line naming the enclosing function or class (first line: ${quoted(old[0]!)})`,
				};
			}
			start = found.index;
		}

		const insert: FileLine[] = [];
		let offset = 0;
		for (const line of hunk.lines) {
			if (line.marker === "+") insert.push({ text: line.text, eol });
			else if (line.marker === " ") insert.push(lines[start + offset++]!);
			else offset++;
		}
		replacements.push({ start, deleteCount: old.length, insert });
		// An insertion matched nothing, so it does not move the place later hunks are looked for from.
		if (old.length > 0) cursor = start + old.length;
	}
	// Insertions at the end of the file may precede hunks placed earlier in it. The sort is stable,
	// so an insertion stays ahead of a replacement that starts at the same line.
	replacements.sort((left, right) => left.start - right.start);

	const result: FileLine[] = [];
	let position = 0;
	for (const replacement of replacements) {
		for (let index = position; index < replacement.start; index++) result.push(lines[index]!);
		for (const line of replacement.insert) result.push(line);
		position = replacement.start + replacement.deleteCount;
	}
	for (let index = position; index < lines.length; index++) result.push(lines[index]!);

	const endsWithNewline = lines.length === 0 || lines[lines.length - 1]!.eol !== "";
	let content = bom;
	for (let index = 0; index < result.length; index++) {
		const line = result[index]!;
		const isLast = index === result.length - 1;
		content += line.text + (isLast ? (endsWithNewline ? line.eol || eol : "") : line.eol || eol);
	}
	return { ok: true, content };
}
