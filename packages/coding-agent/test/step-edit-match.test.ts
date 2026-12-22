import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { applyStepEditMatch, buildStepEditMissMessage, computeStepEditPreview } from "../src/step/edit-match.ts";

describe("applyStepEditMatch", () => {
	it("strips a leading UTF-8 BOM for line-1 matching and preserves it on output", () => {
		const original = "\uFEFFconst a = 1;\nconst b = 2;\n";
		const result = applyStepEditMatch(original, "const a = 1;", "const a = 42;", false);
		expect(result).toEqual({
			status: "matched",
			updated: "\uFEFFconst a = 42;\nconst b = 2;\n",
			matchCount: 1,
			replacedCount: 1,
			firstMatchLine: 1,
			changed: true,
		});
	});

	it("allows explicit BOM removal when search itself starts with the BOM", () => {
		const original = "\uFEFFhello\n";
		const result = applyStepEditMatch(original, "\uFEFFhello", "hello", false);
		expect(result).toMatchObject({ status: "matched", updated: "hello\n", changed: true });
	});

	it("matches LF search against mixed CRLF/LF files without altering untouched line endings", () => {
		const original = "header\r\nkeep crlf\r\ntarget one\r\ntarget two\nfooter\r\n";
		const result = applyStepEditMatch(original, "target one\ntarget two", "target one\ntarget TWO", false);
		expect(result).toMatchObject({
			status: "matched",
			updated: "header\r\nkeep crlf\r\ntarget one\r\ntarget TWO\nfooter\r\n",
			firstMatchLine: 3,
			changed: true,
		});
	});

	it("matches CRLF search against pure LF files and preserves LF output", () => {
		const original = "one\ntwo\nthree\n";
		const result = applyStepEditMatch(original, "one\r\ntwo", "one\r\nTWO", false);
		expect(result).toMatchObject({
			status: "matched",
			updated: "one\nTWO\nthree\n",
			changed: true,
		});
	});

	it("supports explicit line-ending-only edits directly on raw bytes", () => {
		const original = "a\r\nb\r\n";
		const result = applyStepEditMatch(original, "a\r\nb", "a\nb", false);
		expect(result).toMatchObject({
			status: "matched",
			updated: "a\nb\r\n",
			changed: true,
		});
	});

	it("normalizes smart quotes, dashes, and NBSP while preserving file curly-quote style", () => {
		const original = "Say \u201chello\u201d \u2014 it\u2019s\u00a0ready.\n";
		const result = applyStepEditMatch(original, 'Say "hello" - it\'s ready.', 'Say "goodbye" - it\'s done.', false);
		expect(result).toMatchObject({
			status: "matched",
			updated: "Say \u201cgoodbye\u201d - it\u2019s done.\n",
			changed: true,
		});
	});

	it("does not convert straight code quotes into curly quotes when matched text already has straight quotes", () => {
		const original = 'const msg = "say \u201chi\u201d";\n';
		const result = applyStepEditMatch(original, 'const msg = "say "hi"";', 'const msg = "bye";', false);
		expect(result).toMatchObject({
			status: "matched",
			updated: 'const msg = "bye";\n',
			changed: true,
		});
	});

	it("matches literal Unicode search against \\uXXXX escapes and preserves escape style and hex case", () => {
		const original = 'const label = "\\u4E2D\\u6587";\n';
		const result = applyStepEditMatch(original, 'const label = "中文";', 'const label = "中文字";', false);
		expect(result).toMatchObject({
			status: "matched",
			updated: 'const label = "\\u4E2D\\u6587\\u5B57";\n',
			changed: true,
		});
	});

	it("matches \\uXXXX escape search against literal Unicode file content", () => {
		const original = 'const dash = "a—b";\n';
		const result = applyStepEditMatch(original, 'const dash = "a\\u2014b";', 'const dash = "a\\u2013b";', false);
		expect(result).toMatchObject({
			status: "matched",
			updated: 'const dash = "a–b";\n',
			changed: true,
		});
	});

	it("tolerates trailing whitespace on lines but still rejects indentation mismatches", () => {
		const original = "function f() {   \n  return 1;  \n}\n";
		const trailingOk = applyStepEditMatch(
			original,
			"function f() {\n  return 1;\n}",
			"function f() {\n  return 2;\n}",
			false,
		);
		expect(trailingOk).toMatchObject({
			status: "matched",
			updated: "function f() {\n  return 2;\n}\n",
			changed: true,
		});

		const indentMiss = applyStepEditMatch(
			original,
			"function f() {\n    return 1;\n}",
			"function f() {\n    return 2;\n}",
			false,
		);
		expect(indentMiss).toEqual({ status: "not_found", triedUnicodeEscapes: false });
	});

	it("still reports ambiguity on fallback tiers unless replaceAll is true", () => {
		const original = "item  \nitem   \n";
		expect(applyStepEditMatch(original, "item", "ITEM", false)).toEqual({
			status: "ambiguous",
			matchCount: 2,
		});
		expect(applyStepEditMatch(original, "item", "ITEM", true)).toMatchObject({
			status: "matched",
			updated: "ITEM  \nITEM   \n",
			replacedCount: 2,
			changed: true,
		});
	});
});

describe("buildStepEditMissMessage", () => {
	it("attributes stale and unread ledger states while preserving the No matches prefix", () => {
		const staleMsg = buildStepEditMissMessage({
			path: "src/app.ts",
			original: "const x = 2;\n",
			search: "const x = 1;",
			replace: "const x = 3;",
			triedUnicodeEscapes: false,
			readState: "stale",
		});
		expect(staleMsg).toContain("No matches for search string in src/app.ts.");
		expect(staleMsg).toContain("changed on disk since this session last read or edited it");

		const unreadMsg = buildStepEditMissMessage({
			path: "src/app.ts",
			original: "const x = 2;\n",
			search: "const x = 1;",
			replace: "const x = 3;",
			triedUnicodeEscapes: false,
			readState: "unread",
		});
		expect(unreadMsg).toContain("This session has not read src/app.ts yet");
	});

	it("detects read_file line-number prefixes accidentally included in search", () => {
		const msg = buildStepEditMissMessage({
			path: "src/app.ts",
			original: "const a = 1;\nconst b = 2;\n",
			search: "1: const a = 1;\n2: const b = 2;",
			replace: "1: const a = 10;\n2: const b = 2;",
			triedUnicodeEscapes: false,
			readState: "current",
		});
		expect(msg).toContain("line-number prefixes");
	});

	it("notes when replacement text already exists in the file", () => {
		const msg = buildStepEditMissMessage({
			path: "src/app.ts",
			original: "line1\nexport const enabled = true;\nline3\n",
			search: "export const enabled = false;",
			replace: "export const enabled = true;",
			triedUnicodeEscapes: false,
			readState: "current",
		});
		expect(msg).toContain("replacement text already appears in src/app.ts at line 2");
	});

	it("pinpoints indentation and tabs-vs-spaces mismatches with actual numbered lines", () => {
		const msg = buildStepEditMissMessage({
			path: "src/app.ts",
			original: "function run() {\n\tconst total = count + 1;\n\treturn total;\n}\n",
			search: "  const total = count + 1;\n  return total;",
			replace: "  const total = count + 2;\n  return total;",
			triedUnicodeEscapes: false,
			readState: "current",
		});
		expect(msg).toContain(
			"Found matching text at lines 2-3 with different indentation or whitespace (check tabs vs spaces)",
		);
		expect(msg).toContain("2: \tconst total = count + 1;");
		expect(msg).toContain("3: \treturn total;");
	});

	it("shows closest lines via line voting and token-overlap fallback", () => {
		const multi = buildStepEditMissMessage({
			path: "src/calc.ts",
			original: "function calc(a, b) {\n  const sum = a + b;\n  const scaled = sum * 3;\n  return scaled;\n}\n",
			search: "  const sum = a + b;\n  const scaled = sum * 2;\n  return scaled;",
			replace: "  const sum = a + b;\n  const scaled = sum * 4;\n  return scaled;",
			triedUnicodeEscapes: false,
			readState: "current",
		});
		expect(multi).toContain("Closest lines in src/calc.ts:");
		expect(multi).toContain("3:   const scaled = sum * 3;");

		const single = buildStepEditMissMessage({
			path: "src/calc.ts",
			original: "const header = 1;\nconst retryTimeoutMs = 5000;\nconst footer = 2;\n",
			search: "const retryTimeoutMs = 3000;",
			replace: "const retryTimeoutMs = 8000;",
			triedUnicodeEscapes: false,
			readState: "current",
		});
		expect(single).toContain("Closest lines in src/calc.ts:");
		expect(single).toContain("2: const retryTimeoutMs = 5000;");
	});
});

describe("computeStepEditPreview", () => {
	it("previews replace_all and BOM/mixed-EOL edits using Step's matcher", async () => {
		const root = await mkdtemp(join(tmpdir(), "step-edit-preview-"));
		try {
			const filePath = join(root, "sample.ts");
			await writeFile(filePath, "\uFEFFconst a = 1;\r\nconst b = 1;\n", "utf8");

			const replaceAllPreview = await computeStepEditPreview("sample.ts", "= 1;", "= 2;", true, root);
			expect("error" in replaceAllPreview).toBe(false);
			if (!("error" in replaceAllPreview)) {
				expect(replaceAllPreview.diff).toContain("-1");
				expect(replaceAllPreview.diff).toContain("+1");
				expect(replaceAllPreview.diff).toContain("-2");
				expect(replaceAllPreview.diff).toContain("+2");
			}

			const missPreview = await computeStepEditPreview("sample.ts", "does not exist", "x", false, root);
			expect(missPreview).toEqual({ error: "No matches for search string in sample.ts." });
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});
