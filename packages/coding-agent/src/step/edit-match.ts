/**
 * Controlled matching and miss diagnostics for Step's `edit_file` tool.
 *
 * `read_file` strips `\r` before showing lines and prefixes them with `N: `.
 * Literal `indexOf` on raw file bytes therefore fails on UTF-8 BOMs, mixed
 * CRLF/LF files, smart quotes, `\uXXXX` escape differences, and trailing spaces.
 * Matching runs in strict tiers (exact -> typography/escape -> trailing
 * whitespace) on an LF view, maps spans back to raw file offsets so untouched
 * regions keep their exact bytes, and builds bounded, actionable diagnostics
 * when all tiers miss.
 */

import { readFile } from "node:fs/promises";
import { type EditDiffError, type EditDiffResult, generateDiffString, normalizeToLF } from "../core/tools/edit-diff.ts";
import { resolveToCwd } from "../core/tools/path-utils.ts";
import { splitBom } from "../utils/text.ts";

export interface StepEditMatchResult {
	readonly status: "matched";
	readonly updated: string;
	readonly matchCount: number;
	readonly replacedCount: number;
	readonly firstMatchLine: number;
	readonly changed: boolean;
}

export interface StepEditAmbiguousResult {
	readonly status: "ambiguous";
	readonly matchCount: number;
}

export interface StepEditNotFoundResult {
	readonly status: "not_found";
	readonly triedUnicodeEscapes: boolean;
}

export type StepEditApplyResult = StepEditMatchResult | StepEditAmbiguousResult | StepEditNotFoundResult;

export type StepEditReadState = "current" | "stale" | "unread";

export interface StepEditMissContext {
	readonly path: string;
	readonly original: string;
	readonly search: string;
	readonly replace: string;
	readonly triedUnicodeEscapes: boolean;
	readonly readState: StepEditReadState;
}

interface TextSpan {
	readonly start: number;
	readonly end: number;
}

interface LineRecord {
	readonly start: number;
	readonly end: number;
	readonly contentEnd: number;
	readonly text: string;
	readonly hasNewline: boolean;
}

type MatchTransform = (actualLf: string, replaceLf: string) => string;

const CRLF = "\r\n";
const SMART_SINGLE_OPEN = "\u2018";
const SMART_SINGLE_CLOSE = "\u2019";
const SMART_DOUBLE_OPEN = "\u201C";
const SMART_DOUBLE_CLOSE = "\u201D";
const UNICODE_ESCAPE_RE = /\\u[0-9a-fA-F]{4}/;
const NON_ASCII_RE = /[\u0080-\uffff]/;
const MAX_ESCAPE_REGEX_LENGTH = 16_384;
const MAX_LCS_CELLS = 250_000;
const HINT_MAX_LINES = 12;
const HINT_MAX_LINE_CHARS = 200;
const READ_PREFIX_RE = /^\s*\d+(?:: |\t|\| ?)/;
const DISTINCTIVE_LINE_RE = /[\p{L}\p{N}]/u;
const IDENTIFIER_TOKEN_RE = /[\p{L}\p{N}_]{2,}/gu;

/** One-to-one typographic normalization (preserves UTF-16 offsets). */
function normalizeTypography(text: string): string {
	return text
		.replace(/[\u2018\u2019\u201A\u201B]/g, "'")
		.replace(/[\u201C\u201D\u201E\u201F]/g, '"')
		.replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, "-")
		.replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, " ");
}

function findAllExact(haystack: string, needle: string): TextSpan[] {
	if (needle.length === 0) return [];
	const spans: TextSpan[] = [];
	let offset = 0;
	while (true) {
		const index = haystack.indexOf(needle, offset);
		if (index < 0) return spans;
		spans.push({ start: index, end: index + needle.length });
		offset = index + needle.length;
	}
}

function hasBareLf(text: string): boolean {
	for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) {
		if (index === 0 || text.charCodeAt(index - 1) !== 13) return true;
	}
	return false;
}

function dominantLineEnding(text: string, fallback: "\r\n" | "\n"): "\r\n" | "\n" {
	if (!text.includes(CRLF)) return text.includes("\n") ? "\n" : fallback;
	const crlfCount = findAllExact(text, CRLF).length;
	const totalLf = findAllExact(text, "\n").length;
	const bareLfCount = totalLf - crlfCount;
	if (crlfCount === bareLfCount) return fallback;
	return crlfCount > bareLfCount ? CRLF : "\n";
}

function countStrictlyBefore(sortedPositions: readonly number[], value: number): number {
	let low = 0;
	let high = sortedPositions.length;
	while (low < high) {
		const mid = (low + high) >> 1;
		if (sortedPositions[mid]! < value) low = mid + 1;
		else high = mid;
	}
	return low;
}

function alignLineIndices(before: readonly string[], after: readonly string[]): Array<number | undefined> {
	const width = after.length + 1;
	const table = new Uint32Array((before.length + 1) * width);
	for (let i = before.length - 1; i >= 0; i -= 1) {
		for (let j = after.length - 1; j >= 0; j -= 1) {
			table[i * width + j] =
				before[i] === after[j]
					? table[(i + 1) * width + j + 1]! + 1
					: Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!);
		}
	}
	const result: Array<number | undefined> = [];
	let gapBefore: number[] = [];
	let gapAfter: number[] = [];
	const flushGap = () => {
		for (let k = 0; k < gapAfter.length; k += 1) {
			result[gapAfter[k]!] = gapBefore[k];
		}
		gapBefore = [];
		gapAfter = [];
	};
	let i = 0;
	let j = 0;
	while (i < before.length && j < after.length) {
		if (before[i] === after[j]) {
			flushGap();
			result[j] = i;
			i += 1;
			j += 1;
			continue;
		}
		if (table[(i + 1) * width + j]! >= table[i * width + j + 1]!) {
			gapBefore.push(i);
			i += 1;
		} else {
			gapAfter.push(j);
			j += 1;
		}
	}
	while (i < before.length) {
		gapBefore.push(i);
		i += 1;
	}
	while (j < after.length) {
		gapAfter.push(j);
		j += 1;
	}
	flushGap();
	return result;
}

/**
 * Restore line endings on a replacement string using the matched region's own
 * endings, falling back to the region/file dominant ending for inserted lines.
 */
function applyRegionLineEndings(region: string, replacementLf: string, fallback: "\r\n" | "\n"): string {
	if (!replacementLf.includes("\n")) return replacementLf;
	if (!region.includes("\n")) return fallback === CRLF ? replacementLf.replaceAll("\n", CRLF) : replacementLf;
	if (fallback === "\n" && !region.includes(CRLF)) return replacementLf;
	if (fallback === CRLF && !hasBareLf(region)) return replacementLf.replaceAll("\n", CRLF);

	const beforeLines = region.split(/\r?\n/);
	const endings = [...region.matchAll(/\r?\n/g)].map((match) => match[0]);
	const afterLines = replacementLf.split("\n");
	if (beforeLines.length * afterLines.length > MAX_LCS_CELLS) {
		return fallback === CRLF ? replacementLf.replaceAll("\n", CRLF) : replacementLf;
	}
	const key = (line: string) => normalizeTypography(line.trimEnd());
	const mapped = alignLineIndices(beforeLines.map(key), afterLines.map(key));
	return afterLines
		.map((line, index) => {
			if (index === afterLines.length - 1) return line;
			const sourceIndex = mapped[index];
			const eol = sourceIndex !== undefined ? (endings[sourceIndex] ?? fallback) : fallback;
			return `${line}${eol}`;
		})
		.join("");
}

function isOpeningQuoteContext(chars: readonly string[], index: number): boolean {
	if (index === 0) return true;
	const prev = chars[index - 1];
	return (
		prev === " " ||
		prev === "\t" ||
		prev === "\n" ||
		prev === "\r" ||
		prev === "(" ||
		prev === "[" ||
		prev === "{" ||
		prev === "\u2014" ||
		prev === "\u2013"
	);
}

function toSmartDoubleQuotes(text: string): string {
	const chars = Array.from(text);
	return chars
		.map((char, index) =>
			char === '"' ? (isOpeningQuoteContext(chars, index) ? SMART_DOUBLE_OPEN : SMART_DOUBLE_CLOSE) : char,
		)
		.join("");
}

function toSmartSingleQuotes(text: string): string {
	const chars = Array.from(text);
	return chars
		.map((char, index) => {
			if (char !== "'") return char;
			const prev = index > 0 ? chars[index - 1] : undefined;
			const next = index < chars.length - 1 ? chars[index + 1] : undefined;
			const isContraction = prev !== undefined && /\p{L}/u.test(prev) && next !== undefined && /\p{L}/u.test(next);
			if (isContraction) return SMART_SINGLE_CLOSE;
			return isOpeningQuoteContext(chars, index) ? SMART_SINGLE_OPEN : SMART_SINGLE_CLOSE;
		})
		.join("");
}

/**
 * When a search matched only after normalizing curly quotes to straight quotes,
 * preserve the file's curly-quote style in the replacement without touching
 * quote kinds that already appear as straight quotes in the matched region.
 */
function adaptSmartQuotes(searchLf: string, actualLf: string, replaceLf: string): string {
	if (searchLf === actualLf) return replaceLf;
	let adapted = replaceLf;
	const actualHasCurlyDouble = actualLf.includes(SMART_DOUBLE_OPEN) || actualLf.includes(SMART_DOUBLE_CLOSE);
	const searchHasCurlyDouble = searchLf.includes(SMART_DOUBLE_OPEN) || searchLf.includes(SMART_DOUBLE_CLOSE);
	if (actualHasCurlyDouble && !actualLf.includes('"') && !searchHasCurlyDouble) {
		adapted = toSmartDoubleQuotes(adapted);
	}
	const actualHasCurlySingle = actualLf.includes(SMART_SINGLE_OPEN) || actualLf.includes(SMART_SINGLE_CLOSE);
	const searchHasCurlySingle = searchLf.includes(SMART_SINGLE_OPEN) || searchLf.includes(SMART_SINGLE_CLOSE);
	if (actualHasCurlySingle && !actualLf.includes("'") && !searchHasCurlySingle) {
		adapted = toSmartSingleQuotes(adapted);
	}
	return adapted;
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function unescapeUnicodeEscapes(text: string): string {
	return text.replace(
		/(\\\\)|\\u([0-9a-fA-F]{4})/g,
		(match, escapedSlash: string | undefined, hex: string | undefined) => {
			if (escapedSlash !== undefined || hex === undefined) return match;
			return String.fromCharCode(Number.parseInt(hex, 16));
		},
	);
}

function buildUnicodeEscapePattern(literalText: string): RegExp {
	let pattern = "";
	for (let index = 0; index < literalText.length; index += 1) {
		const code = literalText.charCodeAt(index);
		if (code >= 128) {
			pattern += "\\\\u";
			for (const digit of code.toString(16).padStart(4, "0")) {
				pattern += digit >= "a" ? `[${digit}${digit.toUpperCase()}]` : digit;
			}
		} else {
			pattern += escapeRegExp(literalText[index]!);
		}
	}
	return new RegExp(pattern, "g");
}

function reapplyUnicodeEscapes(searchLf: string, actualLf: string, replaceLf: string): string {
	const knownEscapes = new Map<number, string>();
	let upperHexCount = 0;
	let lowerHexCount = 0;
	for (let sIdx = 0, aIdx = 0; sIdx < searchLf.length; sIdx += 1) {
		const code = searchLf.charCodeAt(sIdx);
		if (code >= 128) {
			const hex = actualLf.slice(aIdx + 2, aIdx + 6);
			knownEscapes.set(code, hex);
			for (const ch of hex) {
				if (ch >= "A" && ch <= "F") upperHexCount += 1;
				else if (ch >= "a" && ch <= "f") lowerHexCount += 1;
			}
			aIdx += 6;
		} else {
			aIdx += 1;
		}
	}
	const preferUpper = upperHexCount > lowerHexCount;
	return replaceLf.replace(/[\u0080-\uffff]/g, (char) => {
		const code = char.charCodeAt(0);
		const existing = knownEscapes.get(code);
		if (existing !== undefined) return `\\u${existing}`;
		const hex = code.toString(16).padStart(4, "0");
		return `\\u${preferUpper ? hex.toUpperCase() : hex}`;
	});
}

function splitLfLines(lfView: string): LineRecord[] {
	const records: LineRecord[] = [];
	let start = 0;
	while (start < lfView.length) {
		const newlineIndex = lfView.indexOf("\n", start);
		if (newlineIndex < 0) {
			records.push({
				start,
				end: lfView.length,
				contentEnd: lfView.length,
				text: lfView.slice(start),
				hasNewline: false,
			});
			break;
		}
		records.push({
			start,
			end: newlineIndex + 1,
			contentEnd: newlineIndex,
			text: lfView.slice(start, newlineIndex),
			hasNewline: true,
		});
		start = newlineIndex + 1;
	}
	return records;
}

function findLineTrimEndMatches(lfView: string, searchLf: string): TextSpan[] {
	const trailingNewline = searchLf.endsWith("\n");
	const expected = (trailingNewline ? searchLf.slice(0, -1) : searchLf).split("\n");
	if (expected.length === 0) return [];
	const expectedKeys = expected.map((line) => normalizeTypography(line.trimEnd()));
	const fileLines = splitLfLines(lfView);
	if (fileLines.length < expectedKeys.length) return [];

	const spans: TextSpan[] = [];
	let lastEnd = -1;
	for (let i = 0; i <= fileLines.length - expectedKeys.length; i += 1) {
		let matched = true;
		for (let offset = 0; offset < expectedKeys.length; offset += 1) {
			if (normalizeTypography(fileLines[i + offset]!.text.trimEnd()) !== expectedKeys[offset]) {
				matched = false;
				break;
			}
		}
		if (!matched) continue;
		const first = fileLines[i]!;
		const last = fileLines[i + expectedKeys.length - 1]!;
		if (trailingNewline && !last.hasNewline) continue;
		const span: TextSpan = { start: first.start, end: trailingNewline ? last.end : last.contentEnd };
		if (span.start < lastEnd) continue;
		spans.push(span);
		lastEnd = span.end;
	}
	return spans;
}

function findMatchesInLfView(
	lfView: string,
	searchLf: string,
): { spans: TextSpan[]; transform: MatchTransform; triedUnicodeEscapes: boolean } {
	// Tier 1: exact literal match on the LF view.
	const exact = findAllExact(lfView, searchLf);
	if (exact.length > 0) {
		return { spans: exact, transform: (_actual, replace) => replace, triedUnicodeEscapes: false };
	}

	// Tier 2a: one-to-one typographic normalization (smart quotes, dashes, Unicode spaces).
	const normalizedView = normalizeTypography(lfView);
	const normalizedSearch = normalizeTypography(searchLf);
	if (normalizedSearch !== searchLf || normalizedView !== lfView) {
		const typographic = findAllExact(normalizedView, normalizedSearch);
		if (typographic.length > 0) {
			return {
				spans: typographic,
				transform: (actualLf, replaceLf) => adaptSmartQuotes(searchLf, actualLf, replaceLf),
				triedUnicodeEscapes: false,
			};
		}
	}

	// Tier 2b: \uXXXX escape <-> literal non-ASCII swap.
	const hasUnicodeEscapes = UNICODE_ESCAPE_RE.test(searchLf);
	const hasNonAscii = NON_ASCII_RE.test(searchLf);
	const triedUnicodeEscapes = hasUnicodeEscapes || hasNonAscii;
	if (hasUnicodeEscapes) {
		const unescaped = unescapeUnicodeEscapes(searchLf);
		if (unescaped !== searchLf) {
			const unescapedMatches = findAllExact(lfView, unescaped);
			if (unescapedMatches.length > 0) {
				return {
					spans: unescapedMatches,
					transform: (_actualLf, replaceLf) => unescapeUnicodeEscapes(replaceLf),
					triedUnicodeEscapes,
				};
			}
		}
	}
	if (hasNonAscii && searchLf.length <= MAX_ESCAPE_REGEX_LENGTH) {
		const regex = buildUnicodeEscapePattern(searchLf);
		const escapeMatches: TextSpan[] = [];
		for (const match of lfView.matchAll(regex)) {
			if (match.index === undefined) continue;
			escapeMatches.push({ start: match.index, end: match.index + match[0].length });
		}
		if (escapeMatches.length > 0) {
			return {
				spans: escapeMatches,
				transform: (actualLf, replaceLf) => reapplyUnicodeEscapes(searchLf, actualLf, replaceLf),
				triedUnicodeEscapes,
			};
		}
	}

	// Tier 3: line-level trailing-whitespace tolerance (indentation remains strict).
	const trimmedEnd = findLineTrimEndMatches(lfView, searchLf);
	if (trimmedEnd.length > 0) {
		return {
			spans: trimmedEnd,
			transform: (actualLf, replaceLf) => adaptSmartQuotes(searchLf, actualLf, replaceLf),
			triedUnicodeEscapes,
		};
	}

	return { spans: [], transform: (_actual, replace) => replace, triedUnicodeEscapes };
}

/**
 * Apply Step's `edit_file` search/replace with BOM preservation, LF-view CRLF/mixed-EOL
 * mapping, and controlled progressive fallback matching.
 */
export function applyStepEditMatch(
	original: string,
	search: string,
	replace: string,
	replaceAll: boolean,
): StepEditApplyResult {
	const preserveLeadingBom = original.startsWith("\uFEFF") && !search.startsWith("\uFEFF");
	const { bom, text: body } = preserveLeadingBom ? splitBom(original) : { bom: "", text: original };

	// Explicit line-ending edits (differing only in `\r`) match raw bytes directly.
	const isEolOnlyEdit = search !== replace && search.replaceAll("\r", "") === replace.replaceAll("\r", "");
	if (isEolOnlyEdit) {
		const rawSpans = findAllExact(body, search);
		if (rawSpans.length === 0) return { status: "not_found", triedUnicodeEscapes: false };
		if (!replaceAll && rawSpans.length > 1) return { status: "ambiguous", matchCount: rawSpans.length };
		const selected = replaceAll ? rawSpans : rawSpans.slice(0, 1);
		const replacedBody = spliceSpans(body, selected, () => replace);
		const updated = `${bom}${replacedBody}`;
		const firstMatchLine = body.slice(0, selected[0]!.start).split("\n").length;
		return {
			status: "matched",
			updated,
			matchCount: rawSpans.length,
			replacedCount: selected.length,
			firstMatchLine,
			changed: updated !== original,
		};
	}

	const hasCrlf = body.includes(CRLF);
	const lfView = hasCrlf ? body.replaceAll(CRLF, "\n") : body;
	const searchLf = search.replaceAll(CRLF, "\n");
	const replaceLf = replace.replaceAll(CRLF, "\n");

	const { spans: lfSpans, transform, triedUnicodeEscapes } = findMatchesInLfView(lfView, searchLf);
	if (lfSpans.length === 0) {
		return { status: "not_found", triedUnicodeEscapes };
	}
	if (!replaceAll && lfSpans.length > 1) {
		return { status: "ambiguous", matchCount: lfSpans.length };
	}

	const selectedLf = replaceAll ? lfSpans : lfSpans.slice(0, 1);
	let removedCrAtLfIndex: number[] = [];
	if (hasCrlf) {
		removedCrAtLfIndex = [];
		let crCount = 0;
		for (let index = body.indexOf(CRLF); index !== -1; index = body.indexOf(CRLF, index + 2)) {
			removedCrAtLfIndex.push(index - crCount);
			crCount += 1;
		}
	}
	const mapOffset = (lfOffset: number) =>
		hasCrlf ? lfOffset + countStrictlyBefore(removedCrAtLfIndex, lfOffset) : lfOffset;

	const selectedRaw = selectedLf.map((span) => ({
		start: mapOffset(span.start),
		end: mapOffset(span.end),
		actualLf: lfView.slice(span.start, span.end),
	}));
	const fileEol = dominantLineEnding(body, "\n");
	const replacedBody = spliceSpans(body, selectedRaw, (span) => {
		const adaptedLf = transform(span.actualLf, replaceLf);
		if (!hasCrlf) return adaptedLf;
		const region = body.slice(span.start, span.end);
		return applyRegionLineEndings(region, adaptedLf, dominantLineEnding(region, fileEol));
	});

	const updated = `${bom}${replacedBody}`;
	const firstMatchLine = body.slice(0, selectedRaw[0]!.start).split("\n").length;
	return {
		status: "matched",
		updated,
		matchCount: lfSpans.length,
		replacedCount: selectedRaw.length,
		firstMatchLine,
		changed: updated !== original,
	};
}

function spliceSpans<T extends TextSpan>(
	source: string,
	spans: readonly T[],
	replacementFor: (span: T) => string,
): string {
	let result = "";
	let cursor = 0;
	for (const span of spans) {
		result += source.slice(cursor, span.start);
		result += replacementFor(span);
		cursor = span.end;
	}
	result += source.slice(cursor);
	return result;
}

function formatLineSnippet(lines: readonly string[], fromIndex: number, toExclusive: number): string {
	const clampedEnd = Math.min(toExclusive, fromIndex + HINT_MAX_LINES, lines.length);
	const rows: string[] = [];
	for (let index = fromIndex; index < clampedEnd; index += 1) {
		const raw = lines[index] ?? "";
		const clipped = raw.length > HINT_MAX_LINE_CHARS ? `${raw.slice(0, HINT_MAX_LINE_CHARS)}…` : raw;
		rows.push(`${index + 1}: ${clipped}`);
	}
	return rows.join("\n");
}

function detectLineNumberPrefixMiss(lfView: string, searchLf: string): boolean {
	const searchLines = searchLf.split("\n");
	const nonEmpty = searchLines.filter((line) => line.trim().length > 0);
	if (nonEmpty.length === 0 || !nonEmpty.every((line) => READ_PREFIX_RE.test(line))) {
		return false;
	}
	const stripped = searchLines.map((line) => line.replace(READ_PREFIX_RE, "")).join("\n");
	if (stripped === searchLf || stripped.trim().length === 0) return false;
	return findMatchesInLfView(lfView, stripped).spans.length > 0;
}

function findReplacementAlreadyLine(lfView: string, replaceLf: string): number | undefined {
	const trimmedLen = replaceLf.trim().length;
	const longEnough = trimmedLen >= 16 || (replaceLf.includes("\n") && trimmedLen >= 8);
	if (!longEnough) return undefined;
	const exactIndex = lfView.indexOf(replaceLf);
	if (exactIndex >= 0) return lfView.slice(0, exactIndex).split("\n").length;
	const normalizedIndex = normalizeTypography(lfView).indexOf(normalizeTypography(replaceLf));
	if (normalizedIndex >= 0) return lfView.slice(0, normalizedIndex).split("\n").length;
	return undefined;
}

function findTrimmedIndentMatch(
	fileLines: readonly string[],
	searchLines: readonly string[],
): { startIndex: number; endIndex: number; tabMismatch: boolean } | undefined {
	if (searchLines.length === 0 || fileLines.length < searchLines.length) return undefined;
	const expected = searchLines.map((line) => normalizeTypography(line).trim());
	if (!expected.some((line) => DISTINCTIVE_LINE_RE.test(line))) return undefined;

	for (let start = 0; start <= fileLines.length - expected.length; start += 1) {
		let matched = true;
		for (let offset = 0; offset < expected.length; offset += 1) {
			if (normalizeTypography(fileLines[start + offset]!).trim() !== expected[offset]) {
				matched = false;
				break;
			}
		}
		if (!matched) continue;
		const searchHasTab = searchLines.some((line) => line.startsWith("\t"));
		const actualHasTab = fileLines.slice(start, start + expected.length).some((line) => line.startsWith("\t"));
		return { startIndex: start, endIndex: start + expected.length, tabMismatch: searchHasTab !== actualHasTab };
	}
	return undefined;
}

function findClosestLineWindow(
	fileLines: readonly string[],
	searchLines: readonly string[],
): { fromIndex: number; toExclusive: number } | undefined {
	const collapse = (line: string) => normalizeTypography(line).replace(/\s+/g, " ").trim();
	const positions = new Map<string, number[]>();
	for (let index = 0; index < fileLines.length; index += 1) {
		const key = collapse(fileLines[index]!);
		if (!DISTINCTIVE_LINE_RE.test(key)) continue;
		const existing = positions.get(key);
		if (existing) existing.push(index);
		else positions.set(key, [index]);
	}

	const votes = new Map<number, number>();
	let wanted = 0;
	for (let offset = 0; offset < searchLines.length; offset += 1) {
		const key = collapse(searchLines[offset]!);
		if (!DISTINCTIVE_LINE_RE.test(key)) continue;
		wanted += 1;
		for (const fileIndex of positions.get(key) ?? []) {
			const candidateStart = fileIndex - offset;
			votes.set(candidateStart, (votes.get(candidateStart) ?? 0) + 1);
		}
	}

	let bestStart = 0;
	let bestVotes = 0;
	for (const [candidateStart, count] of votes) {
		if (count > bestVotes) {
			bestStart = candidateStart;
			bestVotes = count;
		}
	}
	if (bestVotes > 0 && bestVotes * 2 >= wanted) {
		const matchedIndices: number[] = [];
		for (let offset = 0; offset < searchLines.length; offset += 1) {
			const key = collapse(searchLines[offset]!);
			const fileIndex = bestStart + offset;
			if (key !== "" && fileIndex >= 0 && fileIndex < fileLines.length && collapse(fileLines[fileIndex]!) === key) {
				matchedIndices.push(fileIndex);
			}
		}
		if (matchedIndices.length > 0) {
			const fromIndex = Math.max(0, Math.min(bestStart, matchedIndices[0]!));
			const toExclusive = Math.min(
				fileLines.length,
				Math.max(matchedIndices.at(-1)! + 1, fromIndex + searchLines.length),
			);
			return { fromIndex, toExclusive };
		}
	}

	// Fallback for short searches where one word/token on the line changed: match identifier tokens.
	if (searchLines.length > 6) return undefined;
	let bestQueryTokens: Set<string> | undefined;
	for (const line of searchLines) {
		const tokens = new Set(normalizeTypography(line).match(IDENTIFIER_TOKEN_RE) ?? []);
		if (tokens.size >= 2 && (!bestQueryTokens || tokens.size > bestQueryTokens.size)) {
			bestQueryTokens = tokens;
		}
	}
	if (!bestQueryTokens) return undefined;

	let bestLine = -1;
	let bestScore = 0;
	let bestOverlap = 0;
	for (let index = 0; index < fileLines.length; index += 1) {
		const lineTokens = new Set(normalizeTypography(fileLines[index]!).match(IDENTIFIER_TOKEN_RE) ?? []);
		if (lineTokens.size === 0) continue;
		let overlap = 0;
		for (const token of bestQueryTokens) {
			if (lineTokens.has(token)) overlap += 1;
		}
		const score = overlap / bestQueryTokens.size;
		if (overlap >= 2 && score >= 0.6 && (score > bestScore || (score === bestScore && overlap > bestOverlap))) {
			bestLine = index;
			bestScore = score;
			bestOverlap = overlap;
		}
	}
	if (bestLine < 0) return undefined;
	const fromIndex = Math.max(0, bestLine - 2);
	const toExclusive = Math.min(fileLines.length, bestLine + Math.max(3, searchLines.length + 1));
	return { fromIndex, toExclusive };
}

/**
 * Build a bounded, actionable error message when `edit_file` finds zero matches.
 * Keeps `No matches for search string in <path>` on line 1 for compatibility.
 */
export function buildStepEditMissMessage(context: StepEditMissContext): string {
	const { text: body } = splitBom(context.original);
	const lfView = body.replaceAll(CRLF, "\n");
	const searchLf = context.search.replaceAll(CRLF, "\n");
	const replaceLf = context.replace.replaceAll(CRLF, "\n");

	const parts: string[] = [`No matches for search string in ${context.path}.`];

	if (context.readState === "stale") {
		parts.push(
			"The file changed on disk since this session last read or edited it (another session, command, or editor may have modified it). Call read_file to inspect the current content before retrying.",
		);
	} else if (context.readState === "unread") {
		parts.push(
			`This session has not read ${context.path} yet. Call read_file to inspect its current content before retrying.`,
		);
	}

	const hasPrefixMiss = detectLineNumberPrefixMiss(lfView, searchLf);
	if (hasPrefixMiss) {
		parts.push(
			'Your search string appears to include line-number prefixes (such as "12: ") from read_file output. Strip the line-number prefixes and pass only the file content.',
		);
	}

	const alreadyAtLine = findReplacementAlreadyLine(lfView, replaceLf);
	if (alreadyAtLine !== undefined) {
		parts.push(
			`The replacement text already appears in ${context.path} at line ${alreadyAtLine}; this edit may already have been applied.`,
		);
	}

	if (context.triedUnicodeEscapes) {
		parts.push(
			"Note: edit_file also tried matching \\uXXXX escapes and literal Unicode characters; neither form matched.",
		);
	}

	if (!hasPrefixMiss) {
		const fileLines = lfView.split("\n");
		const searchLines = (searchLf.endsWith("\n") ? searchLf.slice(0, -1) : searchLf).split("\n");
		const indentMatch = findTrimmedIndentMatch(fileLines, searchLines);
		if (indentMatch) {
			const startLine = indentMatch.startIndex + 1;
			const endLine = indentMatch.endIndex;
			const range = endLine > startLine ? `lines ${startLine}-${endLine}` : `line ${startLine}`;
			const tabNote = indentMatch.tabMismatch ? " (check tabs vs spaces)" : "";
			parts.push(
				`Found matching text at ${range} with different indentation or whitespace${tabNote}:\n${formatLineSnippet(fileLines, indentMatch.startIndex, indentMatch.endIndex)}`,
			);
		} else {
			const closest = findClosestLineWindow(fileLines, searchLines);
			if (closest) {
				parts.push(
					`Closest lines in ${context.path}:\n${formatLineSnippet(fileLines, closest.fromIndex, closest.toExclusive)}`,
				);
			}
		}
	}

	return parts.join("\n\n");
}

/**
 * Compute a pre-execution TUI preview using Step's `edit_file` matcher so
 * pending/approval previews match `executeStepEdit` (including `replace_all`,
 * BOM, mixed CRLF/LF, typography/escape fallbacks, and trailing whitespace).
 */
export async function computeStepEditPreview(
	rawPath: string,
	search: string,
	replace: string,
	replaceAll: boolean,
	cwd: string,
): Promise<EditDiffResult | EditDiffError> {
	if (search.length === 0) return { error: "search must not be empty" };
	const absolutePath = resolveToCwd(rawPath, cwd);
	let original: string;
	try {
		original = await readFile(absolutePath, "utf8");
	} catch (error: unknown) {
		const detail = error instanceof Error && "code" in error ? `Error code: ${error.code}` : String(error);
		return { error: `Could not edit file: ${rawPath}. ${detail}.` };
	}

	const applied = applyStepEditMatch(original, search, replace, replaceAll);
	if (applied.status === "not_found") {
		return { error: `No matches for search string in ${rawPath}.` };
	}
	if (applied.status === "ambiguous") {
		return {
			error: `Search string occurs ${applied.matchCount} times in ${rawPath}; provide a unique search string or set replace_all=true`,
		};
	}
	if (!applied.changed) {
		return {
			error: `No change made: ${rawPath} already contains the replacement text at line ${applied.firstMatchLine} (${applied.matchCount} match${applied.matchCount === 1 ? "" : "es"}).`,
		};
	}
	return generateDiffString(normalizeToLF(original), normalizeToLF(applied.updated));
}
