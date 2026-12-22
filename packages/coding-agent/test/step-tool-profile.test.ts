import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { createGrepToolDefinition } from "../src/core/tools/grep.ts";
import { createWriteToolDefinition, MAX_WRITE_PATCH_BYTES } from "../src/core/tools/write.ts";
import { createStepToolProfile, stepToolNames } from "../src/step/tool-profile.ts";
import { stepModel } from "./utilities.ts";

function text(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content
		.filter((block) => block.type === "text")
		.map((block) => block.text ?? "")
		.join("\n");
}

describe("Step tool profile", () => {
	it("publishes the legacy Step tool names and schemas", () => {
		const tools = createStepToolProfile(process.cwd());
		expect(tools.map((tool) => tool.name)).toEqual([...stepToolNames]);
		expect(tools.map((tool) => tool.name)).not.toContain("read");
		expect(tools.map((tool) => tool.name)).not.toContain("bash");

		const read = tools.find((tool) => tool.name === "read_file")!;
		const readSchema = read.parameters as { required?: string[]; properties: Record<string, unknown> };
		expect(readSchema.required).toEqual(["path"]);
		expect(Object.keys(readSchema.properties)).toEqual(["path", "start_line", "end_line", "max_chars"]);

		const edit = tools.find((tool) => tool.name === "edit_file")!;
		const editSchema = edit.parameters as { required?: string[]; properties: Record<string, unknown> };
		expect(editSchema.required).toEqual(["path", "search", "replace"]);
		expect(Object.keys(editSchema.properties)).toEqual(["path", "search", "replace", "replace_all", "then_run"]);
	});

	it("states every numeric bound in the description the model reads, not only in the schema", () => {
		// The schema rejects an out-of-range value; only the description can stop the
		// model from guessing one. A bound the model cannot see costs a rejected call
		// and a retry, which recorded sessions show happening for context_lines <= 10.
		const tools = createStepToolProfile(process.cwd());
		const bounded: string[] = [];
		for (const tool of tools) {
			const properties = (tool.parameters as { properties?: Record<string, Record<string, unknown>> }).properties;
			for (const [name, schema] of Object.entries(properties ?? {})) {
				const minimum = schema.minimum;
				const maximum = schema.maximum;
				if (typeof minimum !== "number" || typeof maximum !== "number") continue;
				const description = String(schema.description ?? "");
				expect(description, `${tool.name}.${name} names its minimum`).toContain(String(minimum));
				expect(description, `${tool.name}.${name} names its maximum`).toContain(String(maximum));
				bounded.push(`${tool.name}.${name}`);
			}
		}
		// The rule is only meaningful if it actually covered the tunable fields.
		expect(bounded).toEqual(
			expect.arrayContaining([
				"search_files.context_lines",
				"search_files.max_results",
				"read_file.max_chars",
				"run_command.timeout_ms",
				"run_command.max_output_chars",
			]),
		);
	});

	it("keeps the legacy model-facing descriptions byte-for-byte compatible", () => {
		const tools = createStepToolProfile(process.cwd());
		const expected: Record<string, { description: string; promptSnippet: string }> = {
			list_directory: {
				description: "List one directory with directories first. Prefer this before recursive shell listing.",
				promptSnippet: "List one directory with directories first",
			},
			find_files: {
				description:
					"Find files by glob pattern, sorted by modification time (newest first). Prefer this over shell find or recursive ls.",
				promptSnippet: "Find files by glob pattern",
			},
			search_files: {
				description:
					"Search file contents with a regular expression. Returns matching file paths, line numbers, and matched lines. Prefer this over shell grep.",
				promptSnippet: "Search file contents with a regular expression",
			},
			search_web: {
				description:
					"Search the web when the answer depends on current or external information: recent news, fresh documentation, live data, or anything outside built-in knowledge.\n\nThe tool returns compact structured results with markdown links.\n\nIf this tool informs the answer, end the response with a Sources: section containing the relevant result URLs as markdown links.",
				promptSnippet: "Search the web for current or external information",
			},
			read_file: {
				description:
					"Read a text file with optional line range; each text line is prefixed with `<line>: ` (line number, colon, single space) followed by verbatim file content. Image files (PNG/JPEG/GIF/WebP) are returned as attached images. Prefer this over shell cat for token efficiency.",
				promptSnippet: "Read a file with an optional line range",
			},
			write_file: {
				description:
					"Write full content to a file, creating parent directories if missing. Overwrites existing content — for existing files prefer edit_file.",
				promptSnippet: "Write full content to a file",
			},
			edit_file: {
				description:
					"Edit one file by search/replace. Read the file with read_file first when you are not sure of its current text. 'search' must match the current file content and appear once unless replace_all is true. When copying from read_file output, omit the leading `<line>: ` prefix (line number, colon, and single space) and preserve exact indentation (tabs or spaces) after it.",
				promptSnippet: "Make a precise literal search/replace edit",
			},
			apply_patch: {
				description:
					"Change several files in one call with a patch. Prefer it over edit_file when a change spans files or separate regions of one file. The patch is checked as a whole first: if any file or hunk does not match, nothing is written.",
				promptSnippet: "Change several files in one call with a patch",
			},
			run_command: {
				description:
					"Run a non-interactive shell command from the initial working directory by default. Use for tests, builds, formatters, git, and project scripts; prefer dedicated file/search tools for reading and searching.",
				promptSnippet: "Run a non-interactive shell command",
			},
			bash_list: {
				description:
					"List the background commands this session started, with pid, status, and log path. A completion message already reports each exit, so read this only when you need the current set — do not poll it. Background commands keep running across a session switch and stop when the session is deleted or the app exits.",
				promptSnippet: "List this session's background commands",
			},
			bash_kill: {
				description:
					"Stop background commands this session started. Accepts one pid or `all`. Sends SIGTERM, then SIGKILL after a short grace period. Only the caller's own session's commands can be stopped.",
				promptSnippet: "Stop a background command started by this session",
			},
			find_tools: {
				description:
					"Search registered tools by natural-language intent, tool name, description, and parameter names.",
				promptSnippet: "Find a tool by describing the operation you need",
			},
		};

		for (const toolName of stepToolNames) {
			const tool = tools.find((candidate) => candidate.name === toolName);
			expect(tool, toolName).toBeDefined();
			expect(tool).toMatchObject(expected[toolName]);
		}

		const properties = (toolName: string): Record<string, { description?: string }> => {
			const tool = tools.find((candidate) => candidate.name === toolName)!;
			return (tool.parameters as { properties: Record<string, { description?: string }> }).properties;
		};
		expect(properties("run_command").cwd?.description).toBe(
			"Working directory. Relative paths resolve from the initial working directory; absolute paths and ~/ home paths are accepted.",
		);
		expect(properties("read_file").path?.description).toBe(
			"File path. Relative paths resolve from the initial working directory; absolute paths and ~/ home paths are accepted.",
		);
	});

	it("run_command run_in_background returns immediately with a pid and a streaming log", async () => {
		const tools = createStepToolProfile(process.cwd());
		const run = tools.find((tool) => tool.name === "run_command")!;
		const startedAt = Date.now();
		const result = await run.execute(
			"bg-1",
			{ command: "echo started; echo diagnostic >&2; sleep 0.4; echo finished", run_in_background: true },
			undefined,
			undefined,
			undefined as never,
		);
		const details = result.details as { background: boolean; pid: number | null; logPath: string };
		try {
			// The tool call returns long before the command does.
			expect(Date.now() - startedAt).toBeLessThan(2_000);
			expect(details.background).toBe(true);
			expect(details.pid).toBeGreaterThan(0);
			expect(text(result)).toContain(`pid ${details.pid}`);
			expect(text(result)).toContain(details.logPath);
			// Stop advice must target the whole process group, not just the wrapper (a bare
			// `kill <pid>` would orphan the real process). Unix uses `kill -TERM -<pid>`.
			const expectedStop =
				process.platform === "win32" ? `taskkill /F /T /PID ${details.pid}` : `kill -TERM -${details.pid}`;
			expect(text(result)).toContain(expectedStop);
			await expect
				.poll(async () => readFile(details.logPath, "utf8").catch(() => ""), { timeout: 5_000 })
				.toContain("finished");
			expect(await readFile(details.logPath, "utf8")).toContain("diagnostic");
		} finally {
			await rm(details.logPath, { force: true });
		}
	});

	it("can replace Pi's default active tools without changing the agent loop", async () => {
		const root = await mkdtemp(join(tmpdir(), "step-tool-profile-"));
		try {
			const session = (
				await createAgentSession({
					cwd: root,
					model: stepModel(),
					settingsManager: SettingsManager.inMemory(),
					sessionManager: SessionManager.inMemory(root),
					customTools: createStepToolProfile(root),
					noTools: "builtin",
				})
			).session;
			expect(session.getActiveToolNames()).toEqual([...stepToolNames]);
			expect(session.systemPrompt).toContain("- read_file:");
			expect(session.systemPrompt).toContain("- run_command:");
			expect(session.systemPrompt).not.toContain("- read:");
			session.dispose();
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("lists directories using Step hidden filtering and directory-first ordering", async () => {
		const root = await mkdtemp(join(tmpdir(), "step-tool-profile-"));
		try {
			await mkdir(join(root, "z-dir"));
			await mkdir(join(root, "a-dir"));
			await writeFile(join(root, ".hidden"), "hidden");
			await writeFile(join(root, "b-file"), "file");
			const list = createStepToolProfile(root).find((tool) => tool.name === "list_directory")!;

			const hidden = await list.execute(
				"list",
				{ path: ".", max_entries: 20, include_hidden: false },
				undefined,
				undefined,
				undefined as never,
			);
			expect(text(hidden)).toContain("dir a-dir/");
			expect(text(hidden)).toContain("dir z-dir/");
			expect(text(hidden)).toContain("file b-file");
			expect(text(hidden)).not.toContain(".hidden");
			expect(text(hidden).indexOf("dir a-dir/")).toBeLessThan(text(hidden).indexOf("file b-file"));

			const all = await list.execute(
				"list",
				{ path: ".", include_hidden: true },
				undefined,
				undefined,
				undefined as never,
			);
			expect(text(all)).toContain("file .hidden");
			expect(all.details).toMatchObject({
				path: ".",
				returnedEntries: 4,
				totalEntries: 4,
				directories: 2,
				files: 2,
				truncated: false,
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("preserves CRLF and reports no-op writes", async () => {
		const root = await mkdtemp(join(tmpdir(), "step-tool-profile-"));
		try {
			const filePath = join(root, "nested", "sample.txt");
			await mkdir(join(root, "nested"));
			await writeFile(filePath, "one\r\ntwo\r\n", "utf8");
			const write = createStepToolProfile(root).find((tool) => tool.name === "write_file")!;

			const noOp = await write.execute(
				"write-noop",
				{ path: "nested/sample.txt", content: "one\ntwo\n" },
				undefined,
				undefined,
				undefined as never,
			);
			expect(noOp.details).toMatchObject({ changed: false, bytesWritten: 0 });
			expect(await readFile(filePath, "utf8")).toBe("one\r\ntwo\r\n");

			const changed = await write.execute(
				"write-change",
				{ path: "nested/sample.txt", content: "one\ntwo\nthree\n" },
				undefined,
				undefined,
				undefined as never,
			);
			expect(changed.details).toMatchObject({ changed: true, charsWritten: 17 });
			expect(await readFile(filePath, "utf8")).toBe("one\r\ntwo\r\nthree\r\n");
			// Recorded like `write`: an LF patch, plus the overwritten file's line ending.
			expect(changed.details).toMatchObject({
				patch: expect.stringContaining("+three"),
				previous: { lineEnding: "\r\n", bom: false },
			});
			expect((changed.details as { created?: boolean }).created).toBeUndefined();
			expect((noOp.details as { patch?: string }).patch).toBeUndefined();
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("records write_file changes like write: created files, patches and untracked reasons", async () => {
		const root = await mkdtemp(join(tmpdir(), "step-tool-profile-"));
		try {
			const write = createStepToolProfile(root).find((tool) => tool.name === "write_file")!;
			const run = (id: string, path: string, content: string) =>
				write.execute(id, { path, content }, undefined, undefined, undefined as never);

			const created = await run("create", "demo.html", "<p>hi</p>\n");
			expect(created.details).toMatchObject({
				changed: true,
				created: true,
				patch: expect.stringMatching(/@@ -0,0 \+1(,1)? @@\n\+<p>hi<\/p>/),
			});
			await mkdir(join(root, "native"));
			const native = await createWriteToolDefinition(join(root, "native")).execute(
				"native",
				{ path: "demo.html", content: "<p>hi</p>\n" },
				undefined,
				undefined,
				undefined as never,
			);
			// One change format for both tools, so clients diff and undo them alike.
			expect((created.details as { patch?: string }).patch).toBe((native.details as { patch?: string }).patch);

			await writeFile(join(root, "blob.bin"), Buffer.from([1, 0, 2]));
			expect((await run("binary", "blob.bin", "text\n")).details).toMatchObject({
				changed: true,
				untracked: "binary",
			});
			expect((await run("large", "large.txt", "x".repeat(MAX_WRITE_PATCH_BYTES + 1))).details).toMatchObject({
				changed: true,
				untracked: "too_large",
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("honors read_file line ranges and max_chars", async () => {
		const root = await mkdtemp(join(tmpdir(), "step-tool-profile-"));
		try {
			await writeFile(join(root, "sample.txt"), `${"x".repeat(250)}\nline two\nline three\n`);
			const read = createStepToolProfile(root).find((tool) => tool.name === "read_file")!;
			const result = await read.execute(
				"read",
				{ path: "sample.txt", start_line: 1, end_line: 3, max_chars: 200 },
				undefined,
				undefined,
				undefined as never,
			);
			expect(text(result)).toContain("[Output truncated to 200 characters.]");
			expect(text(result).length).toBeGreaterThan(200);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("keeps Step line numbers and explicit EOF warnings", async () => {
		const root = await mkdtemp(join(tmpdir(), "step-tool-profile-"));
		try {
			await writeFile(join(root, "sample.txt"), "one\ntwo\nthree\n");
			const read = createStepToolProfile(root).find((tool) => tool.name === "read_file")!;
			const result = await read.execute(
				"read",
				{ path: "sample.txt", start_line: 2, end_line: 99 },
				undefined,
				undefined,
				undefined as never,
			);
			expect(text(result)).toContain("2: two");
			expect(text(result)).toContain("3: three");
			expect(text(result)).toContain("WARNING: requested end_line 99");
			expect((result.details as { rangeAdjusted?: boolean; warning?: string }).rangeAdjusted).toBe(true);
			expect((result.details as { warning?: string }).warning).toContain("clamped");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("sorts find_files by modification time after native discovery", async () => {
		const root = await mkdtemp(join(tmpdir(), "step-tool-profile-"));
		try {
			await writeFile(join(root, "old.ts"), "old");
			await writeFile(join(root, "new.ts"), "new");
			await utimes(join(root, "old.ts"), 1_000, 1_000);
			await utimes(join(root, "new.ts"), 2_000, 2_000);
			const find = createStepToolProfile(root).find((tool) => tool.name === "find_files")!;
			const result = await find.execute(
				"find",
				{ pattern: "*.ts", max_results: 10 },
				undefined,
				undefined,
				undefined as never,
			);
			expect(text(result).split("\n").slice(0, 2)).toEqual(["new.ts", "old.ts"]);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("keeps bracket-prefixed paths in find_files when the search is narrowed", async () => {
		// A narrowed search returns paths relative to the search root, so a route
		// directory such as "[id]" lands in the first position of the line — the
		// same position a native notice block uses.
		const root = await mkdtemp(join(tmpdir(), "step-tool-profile-"));
		try {
			for (const route of ["[id]", "[...slug]", "[[...slug]]", "static"]) {
				await mkdir(join(root, "routes", route), { recursive: true });
				await writeFile(join(root, "routes", route, "page.tsx"), "export default 1;\n");
			}
			const find = createStepToolProfile(root).find((tool) => tool.name === "find_files")!;
			const result = await find.execute(
				"find",
				{ pattern: "*.tsx", path: "routes", max_results: 10 },
				undefined,
				undefined,
				undefined as never,
			);
			expect(text(result).split("\n").sort()).toEqual([
				"[...slug]/page.tsx",
				"[[...slug]]/page.tsx",
				"[id]/page.tsx",
				"static/page.tsx",
			]);
			expect(result.details).toMatchObject({ matchedFiles: 4, returnedFiles: 4 });
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("keeps paths that start with a notice keyword in find_files", async () => {
		// "WARNING:" is only usable in a filename off Windows; the stripping this
		// guards against was prefix-based, so the case is platform-bound.
		if (process.platform === "win32") return;
		const root = await mkdtemp(join(tmpdir(), "step-tool-profile-"));
		try {
			await writeFile(join(root, "WARNING: read me.ts"), "export default 1;\n");
			await writeFile(join(root, "plain.ts"), "export default 1;\n");
			const find = createStepToolProfile(root).find((tool) => tool.name === "find_files")!;
			const result = await find.execute(
				"find",
				{ pattern: "*.ts", max_results: 10 },
				undefined,
				undefined,
				undefined as never,
			);
			expect(text(result).split("\n").sort()).toEqual(["WARNING: read me.ts", "plain.ts"]);
			expect(result.details).toMatchObject({ matchedFiles: 2, returnedFiles: 2 });
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("maps search_files context into native grep output", async () => {
		const root = await mkdtemp(join(tmpdir(), "step-tool-profile-"));
		try {
			await writeFile(join(root, "sample.txt"), "before\ntarget\nafter\n");
			const search = createStepToolProfile(root).find((tool) => tool.name === "search_files")!;
			const result = await search.execute(
				"search",
				{ pattern: "target", path: ".", context_lines: 1 },
				undefined,
				undefined,
				undefined as never,
			);
			expect(text(result)).toContain("sample.txt:2: target");
			expect(text(result)).toContain("sample.txt:1-");
			expect(text(result)).toContain("sample.txt:3-");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("keeps search_files details bounded when matched lines are huge", async () => {
		// Regression: a session persisted 188 MB in one search_files result because
		// details.matchRows kept every matched line in full (base64 font data) while
		// the model saw 1.2 KB.
		const root = await mkdtemp(join(tmpdir(), "step-tool-profile-"));
		try {
			const blob = `FONT_DATA = "${"A".repeat(200_000)}"`;
			const lines = ["header", blob, "middle", "FONT_NAME = 'Sans'", "footer"];
			await writeFile(join(root, "ImageFont.py"), `${lines.join("\n")}\n`);
			const search = createStepToolProfile(root).find((tool) => tool.name === "search_files")!;
			const result = await search.execute(
				"search-huge-lines",
				{ pattern: "FONT_", path: ".", context_lines: 1 },
				undefined,
				undefined,
				undefined as never,
			);
			// The blob line is skipped as before, but now said so; the short match keeps its context.
			expect(text(result)).toBe(
				[
					"ImageFont.py:3- middle",
					"ImageFont.py:4: FONT_NAME = 'Sans'",
					"ImageFont.py:5- footer",
					"",
					"[Skipped 1 match on a line longer than 8192 characters (minified, generated or encoded data), not shown above: ImageFont.py:2 (200014 chars). To inspect one, call read_file with start_line and end_line set to that line and a small max_chars.]",
				].join("\n"),
			);
			expect(result.details).toMatchObject({ matches: 1, skippedLongLines: 1 });
			expect(result.details).not.toHaveProperty("matchRows");
			expect(JSON.stringify(result.details).length).toBeLessThan(1_000);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("tells the model when a search_files line was cut and how long it was", async () => {
		const root = await mkdtemp(join(tmpdir(), "step-tool-profile-"));
		try {
			// A bare "..." read like source text (spread syntax, prose), so a cut went unnoticed.
			const banner = `BANNER = "${"=".repeat(600)} bmk"`;
			const data = `DATA = [...items, "${"y".repeat(3_000)}"]`;
			await writeFile(
				join(root, "config.py"),
				["# settings", "spread = [...rest]  # BMK", banner, data, ""].join("\n"),
			);
			const search = createStepToolProfile(root).find((tool) => tool.name === "search_files")!;
			const result = await search.execute(
				"search-cut-lines",
				{ pattern: "BMK|bmk", path: ".", context_lines: 1 },
				undefined,
				undefined,
				undefined as never,
			);
			expect(text(result).split("\n")).toEqual([
				"config.py:1- # settings",
				"config.py:2: spread = [...rest]  # BMK",
				// A match inside the previous match's context is still marked as a match.
				`config.py:3: ${banner.slice(0, 400)}... [line truncated: ${banner.length} chars, first 400 shown]`,
				`config.py:4- ${data.slice(0, 400)}... [line truncated: ${data.length} chars, first 400 shown]`,
			]);
			expect(result.details).not.toHaveProperty("skippedLongLines");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("reports matches it only found on overlong lines instead of claiming there are none", async () => {
		// Regression: matches only in minified/base64 lines read as "(no matches)", and the
		// model told the user there were no other matches.
		const root = await mkdtemp(join(tmpdir(), "step-tool-profile-"));
		try {
			const lines = Array.from({ length: 7 }, (_, index) => `_${index} = b"${"QUJD".repeat(2_500)}bmk"`);
			await writeFile(join(root, "font.py"), `${lines.join("\n")}\n`);
			const search = createStepToolProfile(root).find((tool) => tool.name === "search_files")!;
			const result = await search.execute(
				"search-only-overlong",
				{ pattern: "bmk", path: "." },
				undefined,
				undefined,
				undefined as never,
			);
			const length = lines[0].length;
			expect(text(result)).toBe(
				`[Skipped 7 matches on lines longer than 8192 characters (minified, generated or encoded data), not shown above: ${[1, 2, 3, 4, 5].map((line) => `font.py:${line} (${length} chars)`).join(", ")}, and 2 more. To inspect one, call read_file with start_line and end_line set to that line and a small max_chars.]`,
			);
			expect(result.details).toMatchObject({ matches: 0, filesMatched: 0, skippedLongLines: 7 });
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("marks a cut remote search_files row without claiming a length it does not know", async () => {
		const root = await mkdtemp(join(tmpdir(), "step-tool-profile-"));
		try {
			const long = `const token = "${"z".repeat(700)}"; // TODO`;
			const search = createStepToolProfile(root, {
				grep: {
					operations: {
						isDirectory: () => true,
						readFile: () => long,
						search: ({ searchPath }) => ({
							matches: [{ filePath: join(searchPath, "remote.ts"), lineNumber: 9, lineText: long }],
							matchLimitReached: false,
						}),
					},
				},
			}).find((tool) => tool.name === "search_files")!;
			const result = await search.execute(
				"search-remote-cut",
				{ pattern: "TODO" },
				undefined,
				undefined,
				undefined as never,
			);
			expect(text(result)).toBe(`remote.ts:9: ${long.slice(0, 400)}... [line truncated]`);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("numbers search_files context lines like the file's own line breaks", async () => {
		const root = await mkdtemp(join(tmpdir(), "step-tool-profile-"));
		try {
			// CRLF endings, a final newline (no empty last line) and a lone CR inside a line.
			await writeFile(join(root, "crlf.txt"), "first\r\nsecond\rhalf\r\ntarget\r\n");
			await writeFile(join(root, "tail.txt"), "alpha\ntarget");
			const search = createStepToolProfile(root).find((tool) => tool.name === "search_files")!;
			const result = await search.execute(
				"search-line-breaks",
				{ pattern: "target", path: ".", context_lines: 2 },
				undefined,
				undefined,
				undefined as never,
			);
			const blocks = text(result).split("\n--\n").sort();
			expect(blocks).toEqual([
				["crlf.txt:1- first", "crlf.txt:2- second\rhalf", "crlf.txt:3: target"].join("\n"),
				["tail.txt:1- alpha", "tail.txt:2: target"].join("\n"),
			]);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("keeps the real line number when the *path* contains a :<digits>: shape", async () => {
		// The mirror case: a file literally named with a ":<digits>:" sequence.
		// Windows forbids ":" in filenames, so this only runs where it can exist.
		if (process.platform === "win32") return;
		const root = await mkdtemp(join(tmpdir(), "step-tool-profile-"));
		try {
			// Make this a work tree so the git backend stays available as the
			// fallback when ripgrep is not installed: its NUL output carries the
			// path boundary, while a platform grep without -Z would not.
			execFileSync("git", ["init", "-q"], { cwd: root, stdio: "ignore" });
			const lines = Array.from({ length: 10 }, (_, index) => `line ${index + 1}`);
			lines[2] = "MISMATCH_TARGET";
			await writeFile(join(root, "report:7:notes.txt"), `${lines.join("\n")}\n`);
			const search = createStepToolProfile(root).find((tool) => tool.name === "search_files")!;
			const result = await search.execute(
				"search-colon-path",
				{ pattern: "MISMATCH_TARGET", path: "." },
				undefined,
				undefined,
				undefined as never,
			);
			// Line 3 is the match. Reading 7 as the line number would surface line 7.
			expect(text(result)).toContain("report:7:notes.txt:3: MISMATCH_TARGET");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("resolves rows from native grep's structured rows and keeps them out of the recorded result", async () => {
		const root = await mkdtemp(join(tmpdir(), "step-tool-profile-"));
		try {
			const lines = Array.from({ length: 45 }, (_, index) => `filler line ${index + 1}`);
			lines[0] = "src/example.ts:42: build failed";
			await writeFile(join(root, "many.log"), `${lines.join("\n")}\n`);
			// The handoff: native grep reports the rows it resolved, so search_files never re-parses text.
			const native = await createGrepToolDefinition(root).execute(
				"grep-structured",
				{ pattern: "build failed", path: "many.log" },
				undefined,
				undefined,
				undefined as never,
			);
			expect(native.details?.matchRows).toEqual([
				{ path: "many.log", line: 1, text: "src/example.ts:42: build failed" },
			]);
			const search = createStepToolProfile(root).find((tool) => tool.name === "search_files")!;
			const result = await search.execute(
				"search-structured",
				{ pattern: "build failed", path: "many.log" },
				undefined,
				undefined,
				undefined as never,
			);
			expect(text(result)).toBe("many.log:1: src/example.ts:42: build failed");
			// Rows are read during the call only; nothing reads them from a recorded result.
			expect(result.details).not.toHaveProperty("matchRows");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("records native truncation flags without repeating the discarded native text", async () => {
		const root = await mkdtemp(join(tmpdir(), "step-tool-profile-"));
		try {
			// 200 matches of ~1 KB make native grep's own text pass its 50 KB cap.
			const lines = Array.from({ length: 200 }, (_, index) => `TOKEN_${index} ${"x".repeat(1_000)}`);
			await writeFile(join(root, "tokens.txt"), `${lines.join("\n")}\n`);
			const search = createStepToolProfile(root).find((tool) => tool.name === "search_files")!;
			const result = await search.execute(
				"search-native-truncation",
				{ pattern: "TOKEN_", path: ".", max_results: 300 },
				undefined,
				undefined,
				undefined as never,
			);
			const details = result.details as { truncation?: Record<string, unknown>; truncated?: boolean };
			expect(details.truncation).toMatchObject({ truncated: true, maxBytes: expect.any(Number) });
			expect(details.truncation).not.toHaveProperty("content");
			expect(details.truncated).toBe(true);
			expect(text(result)).toContain("tokens.txt:1: TOKEN_0 ");
			expect(JSON.stringify(result.details).length).toBeLessThan(1_000);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("keeps the real line number when matched text contains a :<digits>: shape", async () => {
		const root = await mkdtemp(join(tmpdir(), "step-tool-profile-"));
		try {
			// Line 1 carries a ":42:" shape (a compiler error echoed into a log) and
			// line 42 is unrelated filler. A greedy row parse reads 42 as the line
			// number and reloads line 42 instead of line 1.
			const lines = Array.from({ length: 45 }, (_, index) => `filler line ${index + 1}`);
			lines[0] = "src/example.ts:42: build failed";
			lines[41] = "UNRELATED_LINE_42";
			await writeFile(join(root, "many.log"), `${lines.join("\n")}\n`);
			const search = createStepToolProfile(root).find((tool) => tool.name === "search_files")!;
			const result = await search.execute(
				"search-colon-shape",
				{ pattern: "build failed", path: "many.log" },
				undefined,
				undefined,
				undefined as never,
			);
			expect(text(result)).toContain("many.log:1: src/example.ts:42: build failed");
			expect(text(result)).not.toContain("UNRELATED_LINE_42");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each(
		["[slug]", "[...slug]", "[[...slug]]"].flatMap((route) =>
			[undefined, "routes"].flatMap((searchPath) =>
				[0, 1].map((contextLines) => ({ route, searchPath, contextLines })),
			),
		),
	)(
		"preserves $route matches from $searchPath with context $contextLines",
		async ({ route, searchPath, contextLines }) => {
			const root = await mkdtemp(join(tmpdir(), "step-tool-profile-"));
			try {
				const searchRoot = searchPath ? join(root, searchPath) : root;
				await mkdir(join(searchRoot, route), { recursive: true });
				await mkdir(join(searchRoot, "static"), { recursive: true });
				await writeFile(join(searchRoot, route, "page.tsx"), "before\n// TODO dynamic route\nafter\n");
				await writeFile(join(searchRoot, "static", "page.tsx"), "// TODO static route\n");
				const search = createStepToolProfile(root).find((tool) => tool.name === "search_files")!;

				const result = await search.execute(
					"search-routes",
					{
						pattern: "TODO",
						...(searchPath ? { path: searchPath } : {}),
						...(contextLines ? { context_lines: contextLines } : {}),
					},
					undefined,
					undefined,
					undefined as never,
				);
				expect(text(result)).toContain(`${route}/page.tsx:2: // TODO dynamic route`);
				expect(text(result)).toContain("static/page.tsx:1: // TODO static route");
				if (contextLines > 0) {
					expect(text(result)).toContain(`${route}/page.tsx:1- before`);
					expect(text(result)).toContain(`${route}/page.tsx:3- after`);
				}
				expect(result.details).toMatchObject({
					matches: 2,
					filesMatched: 2,
					truncated: false,
					timedOut: false,
					stepTruncated: false,
				});
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("keeps bracket-prefixed matches without counting native limit notices", async () => {
		const root = await mkdtemp(join(tmpdir(), "step-tool-profile-"));
		try {
			await mkdir(join(root, "[slug]"));
			await writeFile(join(root, "[slug]", "page.tsx"), "TODO first\nTODO second\n");
			const search = createStepToolProfile(root).find((tool) => tool.name === "search_files")!;
			const result = await search.execute(
				"search-limited-route",
				{ pattern: "TODO", max_results: 1 },
				undefined,
				undefined,
				undefined as never,
			);
			// The native "[1 matches limit reached…]" notice is not read as a row; Step states the limit itself.
			expect(text(result)).toBe(
				"[slug]/page.tsx:1: TODO first\n\n[Stopped at the match limit (1); there may be more matches. Narrow the pattern, path or glob, or raise max_results (up to 500).]",
			);
			expect(result.details).toMatchObject({
				matchLimitReached: 1,
				matches: 1,
				filesMatched: 1,
				truncated: true,
				timedOut: false,
				stepTruncated: false,
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("keeps remote match paths that start with warning text", async () => {
		const root = await mkdtemp(join(tmpdir(), "step-tool-profile-"));
		try {
			// A remote backend can return names that the local filesystem does not support.
			const content = "// TODO warning-prefixed file\n";
			const search = createStepToolProfile(root, {
				grep: {
					operations: {
						isDirectory: () => true,
						readFile: () => content,
						search: ({ searchPath }) => ({
							matches: [{ filePath: join(searchPath, "WARNING:notes.ts"), lineNumber: 1, lineText: content }],
							matchLimitReached: false,
						}),
					},
				},
			}).find((tool) => tool.name === "search_files")!;
			const result = await search.execute(
				"search-warning-path",
				{ pattern: "TODO" },
				undefined,
				undefined,
				undefined as never,
			);
			expect(text(result)).toBe("WARNING:notes.ts:1: // TODO warning-prefixed file");
			expect(result.details).toMatchObject({ backend: "custom", matches: 1, filesMatched: 1, truncated: false });
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("normalizes common edit_file parameter aliases via prepareArguments without dropping unknown fields", () => {
		const edit = createStepToolProfile(process.cwd()).find((tool) => tool.name === "edit_file")!;
		expect(edit.prepareArguments).toBeTypeOf("function");

		const claudeStyle = {
			file_path: "src/app.ts",
			old_string: "before",
			new_string: "after",
			replaceAll: true,
		};
		expect(edit.prepareArguments!(claudeStyle)).toEqual({
			path: "src/app.ts",
			search: "before",
			replace: "after",
			replace_all: true,
		});
		// Does not mutate caller input.
		expect(claudeStyle).toEqual({
			file_path: "src/app.ts",
			old_string: "before",
			new_string: "after",
			replaceAll: true,
		});

		expect(edit.prepareArguments!({ path: "src/app.ts", oldText: "a", newText: "b", extraField: 123 })).toEqual({
			path: "src/app.ts",
			search: "a",
			replace: "b",
			extraField: 123,
		});

		expect(edit.prepareArguments!({ path: "keep.ts", file_path: "ignored.ts", search: "x", replace: "y" })).toEqual({
			path: "keep.ts",
			file_path: "ignored.ts",
			search: "x",
			replace: "y",
		});

		expect(edit.prepareArguments!(null)).toBe(null);
		expect(edit.prepareArguments!("raw")).toBe("raw");
	});

	it("implements edit_file replace_all while preserving the native edit path", async () => {
		const root = await mkdtemp(join(tmpdir(), "step-tool-profile-"));
		try {
			const path = join(root, "sample.txt");
			await writeFile(path, "old\nold\nkeep\n");
			const edit = createStepToolProfile(root).find((tool) => tool.name === "edit_file")!;
			const result = await edit.execute(
				"edit",
				{ path: "sample.txt", search: "old", replace: "new", replace_all: true },
				undefined,
				undefined,
				undefined as never,
			);
			expect(text(result)).toContain("2 occurrence(s)");
			expect(await readFile(path, "utf8")).toBe("new\nnew\nkeep\n");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("refuses an edit that would replace text with itself, and says where the text already is", async () => {
		const root = await mkdtemp(join(tmpdir(), "step-tool-profile-"));
		try {
			const path = join(root, "sample.txt");
			await writeFile(path, "keep\nold\ntail\n");
			const edit = createStepToolProfile(root).find((tool) => tool.name === "edit_file")!;

			// A success here ("no textual changes needed") reads as "did my edit apply?":
			// the model cannot tell it from a failed write, so it re-sends the same edit.
			await expect(
				edit.execute(
					"edit-noop",
					{ path: "sample.txt", search: "old", replace: "old" },
					undefined,
					undefined,
					undefined as never,
				),
			).rejects.toThrow("already contains the replacement text at line 2");

			// Nothing was written, and the refusal carries the same facts as a mutation result.
			expect(await readFile(path, "utf8")).toBe("keep\nold\ntail\n");

			// edit_file's then_run follows a real change only, which its description says.
			const withCheck = await edit
				.execute(
					"edit-noop-check",
					{ path: "sample.txt", search: "old", replace: "old", then_run: "echo ran >> marker.txt" },
					undefined,
					undefined,
					undefined as never,
				)
				.catch((error: unknown) => error as { result?: { details?: { thenRun?: unknown } } });
			expect(withCheck).toBeInstanceOf(Error);
			expect(
				(withCheck as { result?: { details?: { changed?: boolean; thenRun?: unknown } } }).result?.details,
			).toMatchObject({ changed: false });
			expect(
				(withCheck as { result?: { details?: { thenRun?: unknown } } }).result?.details?.thenRun,
			).toBeUndefined();
			await expect(readFile(join(root, "marker.txt"), "utf8")).rejects.toThrow();
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("treats $-patterns in the replacement as literal text for a single edit", async () => {
		const root = await mkdtemp(join(tmpdir(), "step-tool-profile-"));
		try {
			const path = join(root, "sample.ts");
			const edit = createStepToolProfile(root).find((tool) => tool.name === "edit_file")!;

			// `$&` would expand to the whole match under String.prototype.replace,
			// rewriting the file to identical bytes (a silent no-op).
			await writeFile(path, 'const example = "TARGET";\n');
			const ampersand = await edit.execute(
				"edit",
				{ path: "sample.ts", search: "TARGET", replace: "$&" },
				undefined,
				undefined,
				undefined as never,
			);
			expect(text(ampersand)).toContain("1 occurrence(s)");
			expect(ampersand.details as { changed?: boolean; replacedCount?: number }).toMatchObject({
				changed: true,
				replacedCount: 1,
			});
			expect(await readFile(path, "utf8")).toBe('const example = "$&";\n');

			// `$\`` would expand to everything before the match, injecting stray code.
			await writeFile(path, 'const example = "TARGET";\n');
			const backtick = await edit.execute(
				"edit",
				{ path: "sample.ts", search: "TARGET", replace: "$`" },
				undefined,
				undefined,
				undefined as never,
			);
			expect(text(backtick)).toContain("1 occurrence(s)");
			expect(await readFile(path, "utf8")).toBe('const example = "$`";\n');
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("maps find_tools queries onto the Step profile without exposing Pi names", async () => {
		const findTools = createStepToolProfile(process.cwd()).find((tool) => tool.name === "find_tools")!;
		const result = await findTools.execute(
			"find",
			{ query: "read file", limit: 5 },
			undefined,
			undefined,
			undefined as never,
		);
		const output = text(result);
		expect(output).toContain("read_file");
		expect(output).not.toContain("\nread\n");

		const webResult = await findTools.execute(
			"find-web",
			{ query: "current external web information", limit: 5 },
			undefined,
			undefined,
			undefined as never,
		);
		expect(text(webResult)).toContain("search_web");
	});

	it("then_run appends the verification outcome to edit_file and write_file results", async () => {
		const root = await mkdtemp(join(tmpdir(), "step-tool-profile-"));
		try {
			const tools = createStepToolProfile(root);
			const edit = tools.find((tool) => tool.name === "edit_file")!;
			const write = tools.find((tool) => tool.name === "write_file")!;
			await writeFile(join(root, "sample.txt"), "alpha\n");

			const passed = await edit.execute(
				"then-run-pass",
				{ path: "sample.txt", search: "alpha", replace: "beta", then_run: "cat sample.txt" },
				undefined,
				undefined,
				undefined as never,
			);
			expect(text(passed)).toContain("Successfully replaced 1 occurrence(s) in sample.txt.");
			expect(text(passed)).toContain("then_run: $ cat sample.txt\nbeta");
			expect((passed.details as { thenRun: unknown }).thenRun).toMatchObject({
				command: "cat sample.txt",
				exitCode: 0,
				timedOut: false,
				stepTruncated: false,
				execution: {
					status: "exited",
					exitCode: 0,
					signal: null,
					timedOut: false,
					aborted: false,
					timeoutSeconds: 120,
				},
			});

			const failed = await edit.execute(
				"then-run-fail",
				{ path: "sample.txt", search: "beta", replace: "gamma", then_run: "echo broken; exit 3" },
				undefined,
				undefined,
				undefined as never,
			);
			expect(await readFile(join(root, "sample.txt"), "utf8")).toBe("gamma\n");
			expect(text(failed)).toContain("broken");
			expect(text(failed)).toMatch(/Command exited with code 3$/u);
			expect((failed.details as { thenRun: { exitCode: number } }).thenRun.exitCode).toBe(3);

			const written = await write.execute(
				"then-run-write",
				{ path: "new.txt", content: "fresh\n", then_run: "cat new.txt" },
				undefined,
				undefined,
				undefined as never,
			);
			expect(text(written)).toContain("Wrote 6 chars to new.txt.");
			expect(text(written)).toContain("then_run: $ cat new.txt\nfresh");

			const noop = await write.execute(
				"then-run-noop",
				{ path: "new.txt", content: "fresh\n", then_run: "echo checked" },
				undefined,
				undefined,
				undefined as never,
			);
			expect(text(noop)).toContain("already matches");
			expect(text(noop)).toContain("checked");

			for (const thenRun of [undefined, "   "]) {
				const plain = await write.execute(
					"then-run-skip",
					{
						path: "plain.txt",
						content: `${thenRun ?? "x"}\n`,
						...(thenRun === undefined ? {} : { then_run: thenRun }),
					},
					undefined,
					undefined,
					undefined as never,
				);
				expect(text(plain)).not.toContain("then_run");
				expect((plain.details as { thenRun?: unknown }).thenRun).toBeUndefined();
			}
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	// Regression: a write_file built from a stale read silently replaced another session's change.
	describe("stale-read protection", () => {
		function sessionContext(root: string, sessionId: string): never {
			return { cwd: root, sessionManager: { getSessionId: () => sessionId } } as never;
		}

		async function withProfile(
			run: (tools: {
				root: string;
				call: (name: string, args: Record<string, unknown>, sessionId?: string) => Promise<unknown>;
			}) => Promise<void>,
		): Promise<void> {
			const root = await mkdtemp(join(tmpdir(), "step-stale-read-"));
			try {
				const tools = createStepToolProfile(root);
				const call = (name: string, args: Record<string, unknown>, sessionId = "session-a") =>
					tools
						.find((tool) => tool.name === name)!
						.execute(`${name}-call`, args, undefined, undefined, sessionContext(root, sessionId));
				await run({ root, call });
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		}

		it("refuses write_file after the file changed on disk since read_file", async () => {
			await withProfile(async ({ root, call }) => {
				const file = join(root, "notes.md");
				await writeFile(file, "one\ntwo\n");
				await call("read_file", { path: "notes.md", start_line: 1, end_line: 1 });
				await writeFile(file, "one\ntwo\nexternal\n");
				await expect(call("write_file", { path: "notes.md", content: "mine\n" })).rejects.toThrow(
					"notes.md changed since this session last read it (another session or an editor modified it). Re-read it with read_file before writing.",
				);
				expect(await readFile(file, "utf8")).toBe("one\ntwo\nexternal\n");

				// Reading again acknowledges the change.
				await call("read_file", { path: "notes.md" });
				await call("write_file", { path: "notes.md", content: "mine\n" });
				expect(await readFile(file, "utf8")).toBe("mine\n");
			});
		});

		it("allows consecutive writes by the same session after a read", async () => {
			await withProfile(async ({ root, call }) => {
				const file = join(root, "notes.md");
				await writeFile(file, "start\n");
				await call("read_file", { path: "notes.md" });
				await call("write_file", { path: "notes.md", content: "first\n" });
				await call("write_file", { path: "notes.md", content: "second\n" });
				expect(await readFile(file, "utf8")).toBe("second\n");
			});
		});

		it("lets edit_file apply over an unseen change but keeps refusing a later write_file", async () => {
			await withProfile(async ({ root, call }) => {
				const file = join(root, "notes.md");
				await writeFile(file, "alpha\nbeta\n");
				await call("read_file", { path: "notes.md" });
				await writeFile(file, "alpha\nbeta\ngamma\n");
				const edited = await call("edit_file", { path: "notes.md", search: "alpha", replace: "ALPHA" });
				expect(text(edited as { content: Array<{ type: string; text?: string }> })).toContain(
					"had changed on disk since this session last read it",
				);
				expect(await readFile(file, "utf8")).toBe("ALPHA\nbeta\ngamma\n");
				await expect(call("write_file", { path: "notes.md", content: "alpha\nbeta\n" })).rejects.toThrow(
					"changed since this session last read it",
				);
				expect(await readFile(file, "utf8")).toBe("ALPHA\nbeta\ngamma\n");
			});
		});

		it("reports actionable diagnostics when edit_file misses on stale, unread, or mistyped files", async () => {
			await withProfile(async ({ root, call }) => {
				const file = join(root, "notes.ts");
				await writeFile(
					file,
					"\uFEFFfunction greet() {\r\n\tconst msg = \u201chello\u201d;  \r\n\treturn msg;\n}\r\n",
				);

				// Unread miss reports both unread state and indentation mismatch.
				await expect(
					call("edit_file", {
						path: "notes.ts",
						search: '  const msg = "hello";',
						replace: '  const msg = "hi";',
					}),
				).rejects.toThrow(/This session has not read notes\.ts yet[\s\S]*check tabs vs spaces/);

				// Read, then edit using LF + straight quotes + stripped trailing spaces (BOM + mixed EOL preserved).
				await call("read_file", { path: "notes.ts" });
				await call("edit_file", {
					path: "notes.ts",
					search: 'function greet() {\n\tconst msg = "hello";\n\treturn msg;',
					replace: 'function greet() {\n\tconst msg = "world";\n\treturn msg;',
				});
				expect(await readFile(file, "utf8")).toBe(
					"\uFEFFfunction greet() {\r\n\tconst msg = \u201cworld\u201d;\r\n\treturn msg;\n}\r\n",
				);

				// External edit followed by a miss attributes the stale disk state and prints closest lines.
				await writeFile(file, 'function greet() {\n\tconst msg = "external";\n\treturn msg;\n}\n');
				await expect(
					call("edit_file", {
						path: "notes.ts",
						search: 'function greet() {\n\tconst msg = "world";\n\treturn msg;',
						replace: 'function greet() {\n\tconst msg = "next";\n\treturn msg;',
					}),
				).rejects.toThrow(
					/changed on disk since this session last read or edited it[\s\S]*Closest lines in notes\.ts:/,
				);

				// ENOENT suggests a sibling file with the same stem and a different extension.
				await expect(call("edit_file", { path: "notes.js", search: "greet", replace: "hello" })).rejects.toThrow(
					"File not found: notes.js. Did you mean notes.ts?",
				);
			});
		});

		it("advances the record through edit_file when the session saw the edited version", async () => {
			await withProfile(async ({ root, call }) => {
				const file = join(root, "notes.md");
				await writeFile(file, "alpha\n");
				await call("read_file", { path: "notes.md" });
				await call("edit_file", { path: "notes.md", search: "alpha", replace: "beta" });
				await call("write_file", { path: "notes.md", content: "gamma\n" });
				expect(await readFile(file, "utf8")).toBe("gamma\n");
			});
		});

		it("writes a file the session never read, as before", async () => {
			await withProfile(async ({ root, call }) => {
				const file = join(root, "notes.md");
				await writeFile(file, "someone else's\n");
				await call("write_file", { path: "notes.md", content: "mine\n" });
				expect(await readFile(file, "utf8")).toBe("mine\n");
			});
		});

		it("refuses the later of two interleaved session writers", async () => {
			await withProfile(async ({ root, call }) => {
				const file = join(root, "notes.md");
				await writeFile(file, "base\n");
				await call("read_file", { path: "notes.md" }, "session-a");
				await call("read_file", { path: "notes.md" }, "session-b");
				await call("write_file", { path: "notes.md", content: "from b\n" }, "session-b");
				await expect(call("write_file", { path: "notes.md", content: "from a\n" }, "session-a")).rejects.toThrow(
					"changed since this session last read it",
				);
				expect(await readFile(file, "utf8")).toBe("from b\n");
			});
		});
	});
});
