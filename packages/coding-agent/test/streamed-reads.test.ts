import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { scanLines } from "../src/core/tools/line-scan.ts";
import { createReadToolDefinition } from "../src/core/tools/read.ts";
import { DEFAULT_MAX_BYTES, formatSize, truncateHead } from "../src/core/tools/truncate.ts";
import { createStepToolProfile } from "../src/step/tool-profile.ts";

// The streamed readers must produce exactly what the whole-file readers they
// replace produced. These oracles are those readers, kept verbatim.

function legacyStepRead(raw: string, args: { start_line?: number; end_line?: number; max_chars: number }) {
	const lines = raw.split(/\r?\n/u);
	if (lines.length > 1 && lines.at(-1) === "") lines.pop();
	const start = (args.start_line ?? 1) - 1;
	if (start >= lines.length) {
		throw new Error(`Offset ${args.start_line ?? 1} is beyond end of file (${lines.length} lines total)`);
	}
	const requestedEnd = args.end_line;
	const startLine = start + 1;
	if (requestedEnd !== undefined && requestedEnd < startLine) {
		throw new Error(`end_line (${requestedEnd}) must be greater than or equal to start_line (${startLine})`);
	}
	const end = requestedEnd === undefined ? lines.length : Math.min(lines.length, requestedEnd);
	let output = lines
		.slice(start, end)
		.map((line, index) => `${startLine + index}: ${line}`)
		.join("\n");
	const rangeWarning =
		requestedEnd !== undefined && requestedEnd > lines.length
			? `WARNING: requested end_line ${requestedEnd} exceeds the file's ${lines.length} lines; clamped to ${lines.length}.`
			: undefined;
	if (rangeWarning) output = `${rangeWarning}\n${output}`;
	const truncated = output.length > args.max_chars;
	const text = truncated
		? `${output.slice(0, args.max_chars)}\n\n[Output truncated to ${args.max_chars} characters.]`
		: output;
	return {
		text,
		details: {
			startLine,
			endLine: end,
			totalLines: lines.length,
			requestedEndLine: requestedEnd,
			rangeAdjusted: requestedEnd !== undefined && requestedEnd > lines.length,
			...(rangeWarning ? { warning: rangeWarning } : {}),
			stepTruncated: truncated,
		},
	};
}

function legacyNativeRead(raw: string, path: string, offset?: number, limit?: number) {
	const allLines = raw.split("\n");
	const totalFileLines = allLines.length;
	const startLine = offset ? Math.max(0, offset - 1) : 0;
	const startLineDisplay = startLine + 1;
	if (startLine >= allLines.length) {
		throw new Error(`Offset ${offset} is beyond end of file (${allLines.length} lines total)`);
	}
	let selectedContent: string;
	let userLimitedLines: number | undefined;
	if (limit !== undefined) {
		const endLine = Math.min(startLine + limit, allLines.length);
		selectedContent = allLines.slice(startLine, endLine).join("\n");
		userLimitedLines = endLine - startLine;
	} else {
		selectedContent = allLines.slice(startLine).join("\n");
	}
	const truncation = truncateHead(selectedContent);
	let outputText: string;
	let details: { truncation: typeof truncation } | undefined;
	if (truncation.firstLineExceedsLimit) {
		const firstLineSize = formatSize(Buffer.byteLength(allLines[startLine], "utf-8"));
		outputText = `[Line ${startLineDisplay} is ${firstLineSize}, exceeds ${formatSize(DEFAULT_MAX_BYTES)} limit. Use bash: sed -n '${startLineDisplay}p' ${path} | head -c ${DEFAULT_MAX_BYTES}]`;
		details = { truncation };
	} else if (truncation.truncated) {
		const endLineDisplay = startLineDisplay + truncation.outputLines - 1;
		const nextOffset = endLineDisplay + 1;
		outputText = truncation.content;
		if (truncation.truncatedBy === "lines") {
			outputText += `\n\n[Showing lines ${startLineDisplay}-${endLineDisplay} of ${totalFileLines}. Use offset=${nextOffset} to continue.]`;
		} else {
			outputText += `\n\n[Showing lines ${startLineDisplay}-${endLineDisplay} of ${totalFileLines} (${formatSize(DEFAULT_MAX_BYTES)} limit). Use offset=${nextOffset} to continue.]`;
		}
		details = { truncation };
	} else if (userLimitedLines !== undefined && startLine + userLimitedLines < allLines.length) {
		const remaining = allLines.length - (startLine + userLimitedLines);
		const nextOffset = startLine + userLimitedLines + 1;
		outputText = `${truncation.content}\n\n[${remaining} more lines in file. Use offset=${nextOffset} to continue.]`;
	} else {
		outputText = truncation.content;
	}
	return { text: outputText, details };
}

/** Deterministic PRNG so a failure reproduces. */
function random(seed: number) {
	let state = seed >>> 0;
	return () => {
		state = (state * 1664525 + 1013904223) >>> 0;
		return state / 2 ** 32;
	};
}

const PIECES = ["a", "word ", "中文", "🙂", "\t", " ", "x".repeat(37), "ü"];

function generatedFile(next: () => number): string {
	const lineCount = Math.floor(next() * 40);
	const lines: string[] = [];
	for (let index = 0; index < lineCount; index++) {
		const shape = next();
		let line = "";
		if (shape < 0.15) line = "";
		else if (shape < 0.2)
			line = "L".repeat(20_000 + Math.floor(next() * 50_000)); // past the 50 KB / max_chars caps
		else
			for (let part = Math.floor(next() * 12); part > 0; part--) line += PIECES[Math.floor(next() * PIECES.length)];
		if (next() < 0.1) line += "\r"; // CRLF ending, or a stray CR at end of file
		if (next() < 0.05) line = `${line.slice(0, 3)}\r${line.slice(3)}`; // a lone CR inside a line
		lines.push(line);
	}
	const ending = next();
	return lines.join("\n") + (ending < 0.4 ? "\n" : ending < 0.5 ? "\r\n" : "");
}

/** Split text into chunks without cutting a surrogate pair, as the UTF-8 decoder never does. */
function chunked(text: string, next: () => number): string[] {
	const chunks: string[] = [];
	let start = 0;
	while (start < text.length) {
		let end = Math.min(text.length, start + 1 + Math.floor(next() * 9));
		const code = text.charCodeAt(end - 1);
		if (code >= 0xd800 && code <= 0xdbff && end < text.length) end += 1;
		chunks.push(text.slice(start, end));
		start = end;
	}
	return chunks;
}

describe("scanLines", () => {
	it("numbers and measures lines exactly like the splits it replaces, across any chunking", async () => {
		const next = random(7);
		for (let round = 0; round < 400; round++) {
			const text = generatedFile(next).slice(0, 2_000);
			for (const numbering of ["raw", "text"] as const) {
				const expected = numbering === "raw" ? text.split("\n") : text.split(/\r?\n/u);
				if (numbering === "text" && expected.length > 1 && expected.at(-1) === "") expected.pop();
				const seen: { number: number; text: string; length: number; bytes: number }[] = [];
				const keep = Math.floor(next() * 12);
				const total = await scanLines(chunked(text, next), {
					numbering,
					countBytes: true,
					keep: () => keep,
					onLine: (line) => seen.push({ ...line }),
				});
				expect(total).toBe(expected.length);
				expect(seen.map((line) => line.number)).toEqual(expected.map((_, index) => index + 1));
				expect(seen.map((line) => line.length)).toEqual(expected.map((line) => line.length));
				expect(seen.map((line) => line.bytes)).toEqual(expected.map((line) => Buffer.byteLength(line, "utf8")));
				expect(seen.map((line) => line.text)).toEqual(expected.map((line) => line.slice(0, keep)));
			}
		}
	});
});

describe("streamed file reads match the whole-file readers", () => {
	let root: string;
	const files: { path: string; raw: string }[] = [];

	beforeAll(async () => {
		root = await mkdtemp(join(tmpdir(), "streamed-reads-"));
		const next = random(11);
		for (let index = 0; index < 60; index++) {
			const generated = index === 0 ? "" : index === 1 ? "\n" : index === 2 ? "only\r" : generatedFile(next);
			const path = join(root, `file-${index}.txt`);
			await writeFile(path, generated);
			// What the whole-file readers saw: the bytes decoded (a split surrogate pair becomes U+FFFD).
			files.push({ path, raw: (await readFile(path)).toString("utf8") });
		}
		// One file longer than a stream chunk (64 KB) with lines straddling the boundaries.
		const big = Array.from({ length: 30_000 }, (_, line) => `line ${line} ${"中".repeat(line % 7)}\r`).join("\n");
		await writeFile(join(root, "big.txt"), big);
		files.push({ path: join(root, "big.txt"), raw: big });
	});
	afterAll(async () => {
		await rm(root, { recursive: true, force: true });
	});

	const outcome = async (run: () => Promise<{ text: string; details: unknown }>) => {
		try {
			return await run();
		} catch (error) {
			return { error: (error as Error).message };
		}
	};
	const textOf = (result: { content: Array<{ type: string; text?: string }>; details?: unknown }) => ({
		text: result.content.map((part) => part.text ?? "").join(""),
		details: result.details,
	});

	it("Step read_file", async () => {
		const next = random(23);
		const readFile = createStepToolProfile(root).find((tool) => tool.name === "read_file")!;
		for (const { path, raw } of files) {
			const lineCount = raw.split("\n").length;
			for (let round = 0; round < 12; round++) {
				const args: { path: string; start_line?: number; end_line?: number; max_chars: number } = {
					path,
					max_chars: [200, 500, 24_000, 120_000][Math.floor(next() * 4)],
				};
				if (next() < 0.7) args.start_line = 1 + Math.floor(next() * (lineCount + 2));
				if (next() < 0.6) args.end_line = 1 + Math.floor(next() * (lineCount + 4));
				const expected = await outcome(async () => legacyStepRead(raw, args));
				const actual = await outcome(async () =>
					textOf(await readFile.execute("read", args, undefined, undefined, undefined as never)),
				);
				expect(actual, JSON.stringify({ path, args })).toEqual(expected);
			}
		}
	});

	it("native read", async () => {
		const next = random(31);
		const read = createReadToolDefinition(root);
		for (const { path, raw } of files) {
			const lineCount = raw.split("\n").length;
			for (let round = 0; round < 12; round++) {
				const offset = next() < 0.6 ? Math.floor(next() * (lineCount + 2)) : undefined;
				const limit = next() < 0.5 ? Math.floor(next() * (lineCount + 3)) : undefined;
				const expected = await outcome(async () => legacyNativeRead(raw, path, offset, limit));
				const actual = await outcome(async () =>
					textOf(await read.execute("read", { path, offset, limit }, undefined, undefined, undefined as never)),
				);
				expect(actual, JSON.stringify({ path, offset, limit })).toEqual(expected);
			}
		}
	});

	it("native read refuses offsets and limits it cannot place without the whole file", async () => {
		const read = createReadToolDefinition(root);
		const { path } = files[3];
		for (const args of [{ limit: -3 }, { offset: 2.5 }, { limit: 1.5 }]) {
			await expect(
				read.execute("read", { path, ...args }, undefined, undefined, undefined as never),
			).rejects.toThrow("offset must be an integer and limit a non-negative integer");
		}
	});
});
