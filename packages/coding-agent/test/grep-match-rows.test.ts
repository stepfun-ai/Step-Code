import { describe, expect, it } from "vitest";
import { createGrepToolDefinition, type GrepToolDetails } from "../src/core/tools/grep.ts";
import { GREP_MAX_LINE_LENGTH } from "../src/core/tools/truncate.ts";

// A base64 blob in a vendored font file: one matched line of almost a megabyte.
const longLine = `FONT=${"A".repeat(900_000)}`;
const content = `before\n${longLine}\nafter\n`;

async function search(context: number): Promise<GrepToolDetails | undefined> {
	const definition = createGrepToolDefinition("/workspace", {
		operations: {
			isDirectory: () => true,
			readFile: () => content,
			search: ({ searchPath }) => ({
				matches: [{ filePath: `${searchPath}/ImageFont.py`, lineNumber: 2, lineText: `${longLine}\n` }],
				matchLimitReached: false,
			}),
		},
	});
	const result = await definition.execute("grep", { pattern: "FONT", context }, undefined, undefined, {} as never);
	return result.details;
}

describe("grep match rows", () => {
	it.each([0, 2])("bounds the persisted row text like the rendered line (context %i)", async (context) => {
		// Regression: with context the row kept the raw line, and a search over such
		// files persisted 188 MB of details in one session entry.
		const rows = (await search(context))?.matchRows;
		expect(rows).toHaveLength(1);
		expect(rows?.[0]).toMatchObject({ path: "ImageFont.py", line: 2 });
		expect(rows?.[0]?.text).toBe(`${longLine.slice(0, GREP_MAX_LINE_LENGTH)}... [truncated]`);
	});
});
