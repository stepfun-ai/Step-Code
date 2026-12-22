import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { planModeToolCallDecision } from "../src/features/step-plan.ts";
import { checkWorkflowToolCall } from "../src/features/workflow/tool-profile.ts";
import { applyPatchHunks, PatchParseError, parsePatch, patchTargetPaths } from "../src/step/apply-patch.ts";
import { createStepToolProfile } from "../src/step/tool-profile.ts";

function text(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content
		.filter((block) => block.type === "text")
		.map((block) => block.text ?? "")
		.join("\n");
}

const tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "step-apply-patch-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const patch = (body: string): string => ["*** Begin Patch", body, "*** End Patch"].join("\n");

function patchTool(cwd: string) {
	const tool = createStepToolProfile(cwd).find((candidate) => candidate.name === "apply_patch");
	if (!tool) throw new Error("apply_patch is not registered");
	return tool;
}

describe("parsePatch", () => {
	it("reads add, update, move and delete sections in order", () => {
		const operations = parsePatch(
			patch(
				[
					"*** Add File: new.md",
					"+first",
					"+second",
					"*** Update File: app.ts",
					"*** Move to: main.ts",
					"@@ function greet()",
					' const name = "world";',
					'-console.log("hi");',
					'+console.log("hello", name);',
					"*** Delete File: old.md",
				].join("\n"),
			),
		);

		expect(operations.map((operation) => operation.kind)).toEqual(["add", "update", "delete"]);
		expect(operations[0]).toMatchObject({ path: "new.md", content: "first\nsecond\n" });
		expect(operations[1]).toMatchObject({ path: "app.ts", moveTo: "main.ts" });
		const hunks = (operations[1] as { hunks: { headers: string[]; lines: unknown[] }[] }).hunks;
		expect(hunks).toHaveLength(1);
		expect(hunks[0]!.headers).toEqual(["function greet()"]);
		expect(hunks[0]!.lines).toEqual([
			{ marker: " ", text: 'const name = "world";' },
			{ marker: "-", text: 'console.log("hi");' },
			{ marker: "+", text: 'console.log("hello", name);' },
		]);
	});

	it("refuses a patch without the closing line, which is what a cut-off argument looks like", () => {
		expect(() => parsePatch("*** Begin Patch\n*** Update File: a.ts\n@@\n-a\n+b")).toThrow(PatchParseError);
		expect(() => parsePatch("*** Begin Patch\n*** Update File: a.ts\n@@\n-a\n+b")).toThrow(/must end with/);
	});

	it("refuses an empty patch and sections with nothing to do", () => {
		expect(() => parsePatch(patch(""))).toThrow(/no file operations/);
		expect(() => parsePatch(patch("*** Update File: a.ts"))).toThrow(/no changes/);
		expect(() => parsePatch(patch("*** Update File: a.ts\n@@ function f()\n*** End Patch"))).toThrow(PatchParseError);
	});

	it("refuses added-file lines without a plus and unknown headers", () => {
		expect(() => parsePatch(patch("*** Add File: a.ts\nnot prefixed"))).toThrow(/must start with '\+'/);
		expect(() => parsePatch(patch("*** Rename File: a.ts"))).toThrow(/unknown patch header/);
	});

	it("treats a unified-diff range as no anchor", () => {
		const [operation] = parsePatch(patch("*** Update File: a.ts\n@@ -1,2 +1,2 @@\n-a\n+b"));
		const hunks = (operation as { hunks: { headers: string[] }[] }).hunks;
		expect(hunks[0]!.headers).toEqual([]);
	});

	it("accepts a hunk of unchanged lines as an anchor for later hunks", () => {
		const [operation] = parsePatch(patch("*** Update File: a.ts\n@@\n alpha\n@@\n beta\n+inserted();"));
		const hunks = (operation as { hunks: { lines: unknown[] }[] }).hunks;
		expect(hunks).toHaveLength(2);
		expect(hunks[0]!.lines).toEqual([{ marker: " ", text: "alpha" }]);
	});

	it("accepts an added file with blank lines", () => {
		const [operation] = parsePatch(patch("*** Add File: a.md\n+one\n\n+two"));
		expect(operation).toMatchObject({ content: "one\n\ntwo\n" });
	});
});

describe("applyPatchHunks", () => {
	const hunks = (body: string): ReturnType<typeof parsePatch>[number] extends never ? never : any => {
		const operations = parsePatch(patch(`*** Update File: a.ts\n${body}`));
		return (operations[0] as { hunks: unknown }).hunks;
	};

	it("replaces only the changed lines and keeps the rest", () => {
		const before = "a\nb\nc\n";
		const result = applyPatchHunks(before, hunks("@@\n a\n-b\n+B\n c"));
		expect(result).toMatchObject({ ok: true, content: "a\nB\nc\n" });
	});

	it("uses a hunk of only unchanged lines to place the hunks after it", () => {
		const before = [
			"head",
			"let nextImageIdentity = 0;",
			"function imageIdentity(source: object): number {",
			"\tlet identity = 1;",
			"\treturn identity;",
			"}",
			"tail",
			"",
		].join("\n");
		const result = applyPatchHunks(
			before,
			hunks(
				[
					"@@",
					" let nextImageIdentity = 0;",
					" function imageIdentity(source: object): number {",
					"@@",
					" \treturn identity;",
					" }",
					"+inserted();",
				].join("\n"),
			),
		);
		expect(result).toMatchObject({
			ok: true,
			content: [
				"head",
				"let nextImageIdentity = 0;",
				"function imageIdentity(source: object): number {",
				"\tlet identity = 1;",
				"\treturn identity;",
				"}",
				"inserted();",
				"tail",
				"",
			].join("\n"),
		});
	});

	it("refuses a hunk that matches more than one place", () => {
		const result = applyPatchHunks("x\nx\n", hunks("@@\n-x\n+y"));
		expect(result.ok).toBe(false);
		expect(result.ok === false && result.reason).toMatch(/more than one place/);
	});

	it("refuses hunks that are out of file order", () => {
		const result = applyPatchHunks("alpha\nbeta\ngamma\n", hunks("@@\n gamma\n+GAMMA\n@@\n alpha\n+ALPHA"));
		expect(result.ok).toBe(false);
		expect(result.ok === false && result.reason).toMatch(/in file order/);
	});

	it("refuses lines the file does not contain", () => {
		const result = applyPatchHunks("a\nb\n", hunks("@@\n-zzz\n+y"));
		expect(result.ok).toBe(false);
		expect(result.ok === false && result.reason).toMatch(/do not match the file/);
	});

	it("keeps each untouched line's own terminator and gives added lines the file's", () => {
		const result = applyPatchHunks("one\r\ntwo\nTHREE\r\n", hunks("@@\n two\n-THREE\n+three"));
		expect(result).toMatchObject({ ok: true });
		// The first and last lines keep their CRLF, the added line takes the file's ending, and the
		// file still ends with one.
		expect(result.ok === true && result.content).toBe("one\r\ntwo\nthree\r\n");
	});

	it("matches lenient indentation but writes the file's own unchanged line", () => {
		// The patch writes one space of indentation; the file has two. Matching is lenient, and the
		// unchanged line is written back with the file's own text.
		const result = applyPatchHunks("  indented();\nnext();\n", hunks("@@\n  indented();\n-next();\n+last();"));
		expect(result.ok === true && result.content).toBe("  indented();\nlast();\n");
	});

	it("appends an insertion that matches no lines", () => {
		const result = applyPatchHunks("a\nb\n", hunks("@@\n+inserted();"));
		expect(result.ok === true && result.content).toBe("a\nb\ninserted();\n");
	});

	it("refuses an anchor line the file does not contain", () => {
		const result = applyPatchHunks("a\nb\n", hunks("@@ function f()\n+inserted();"));
		expect(result.ok).toBe(false);
		expect(result.ok === false && result.reason).toMatch(/no line of the file matches the '@@' line/);
	});

	it("keeps the file's end-of-file state and a byte order mark", () => {
		const withoutEol = applyPatchHunks("a\nb", hunks("@@\n-a\n+A"));
		expect(withoutEol.ok === true && withoutEol.content).toBe("A\nb");
		const withBom = applyPatchHunks("\uFEFFa\n", hunks("@@\n-a\n+A"));
		expect(withBom.ok === true && withBom.content).toBe("\uFEFFA\n");
	});
});

describe("apply_patch tool", () => {
	it("changes several files in one call and reports one change record per file", async () => {
		const dir = await createTempDir();
		await writeFile(join(dir, "app.ts"), "export const a = 1;\nexport const b = 2;\n");
		await writeFile(join(dir, "old.md"), "gone\n");

		const result = await patchTool(dir).execute(
			"patch-1",
			{
				input: patch(
					[
						"*** Add File: notes/new.md",
						"+line",
						"*** Update File: app.ts",
						"@@",
						" export const a = 1;",
						"-export const b = 2;",
						"+export const b = 3;",
						"*** Delete File: old.md",
					].join("\n"),
				),
			},
			undefined,
			undefined,
			undefined as never,
		);

		expect(text(result)).toBe("Applied the patch to 3 file(s):\nA notes/new.md\nM app.ts\nD old.md");
		expect(await readFile(join(dir, "notes/new.md"), "utf8")).toBe("line\n");
		expect(await readFile(join(dir, "app.ts"), "utf8")).toBe("export const a = 1;\nexport const b = 3;\n");
		await expect(readFile(join(dir, "old.md"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });

		const details = result.details as {
			changed: boolean;
			operations: Array<{ path: string; status: string; change?: { patch?: string; created?: boolean } }>;
		};
		expect(details.changed).toBe(true);
		expect(details.operations.map((operation) => operation.path)).toEqual(["notes/new.md", "app.ts", "old.md"]);
		expect(details.operations[0]!.change).toMatchObject({ created: true });
		expect(details.operations[1]!.change?.patch).toContain("-export const b = 2;");
	});

	it("writes nothing when one operation of the patch does not match", async () => {
		const dir = await createTempDir();
		await writeFile(join(dir, "a.ts"), "one\n");
		await writeFile(join(dir, "b.ts"), "two\n");

		await expect(
			patchTool(dir).execute(
				"patch-2",
				{
					input: patch(
						[
							"*** Update File: a.ts",
							"@@",
							"-one",
							"+ONE",
							"*** Update File: b.ts",
							"@@",
							"-missing",
							"+TWO",
						].join("\n"),
					),
				},
				undefined,
				undefined,
				undefined as never,
			),
		).rejects.toThrow(/b\.ts: cannot place the hunk at line \d+ of the patch/);

		expect(await readFile(join(dir, "a.ts"), "utf8")).toBe("one\n");
		expect(await readFile(join(dir, "b.ts"), "utf8")).toBe("two\n");
	});

	it("refuses two sections for one file, an add over an existing file and a missing delete", async () => {
		const dir = await createTempDir();
		await writeFile(join(dir, "a.ts"), "x\n");
		const tool = patchTool(dir);
		const run = (input: string) => tool.execute("patch-3", { input }, undefined, undefined, undefined as never);

		await expect(run(patch("*** Update File: a.ts\n@@\n-x\n+y\n*** Delete File: a.ts"))).rejects.toThrow(
			/names a\.ts more than once/,
		);
		await expect(run(patch("*** Add File: a.ts\n+y"))).rejects.toThrow(/already exists/);
		await expect(run(patch("*** Delete File: missing.ts"))).rejects.toThrow(/does not exist/);
		await expect(run(patch("*** Update File: missing.ts\n@@\n-x\n+y"))).rejects.toThrow(/does not exist/);
	});

	it("moves a file and reports no change when the patch leaves the text as it was", async () => {
		const dir = await createTempDir();
		await writeFile(join(dir, "a.ts"), "same\n");
		const tool = patchTool(dir);

		const moved = await tool.execute(
			"patch-4",
			{ input: patch("*** Update File: a.ts\n*** Move to: b.ts\n@@\n same\n+added") },
			undefined,
			undefined,
			undefined as never,
		);
		expect(text(moved)).toContain("M a.ts -> b.ts");
		await expect(readFile(join(dir, "a.ts"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
		expect(await readFile(join(dir, "b.ts"), "utf8")).toBe("same\nadded\n");

		await writeFile(join(dir, "c.ts"), "keep\n");
		const unchanged = await tool.execute(
			"patch-5",
			{ input: patch("*** Update File: c.ts\n@@\n-keep\n+keep") },
			undefined,
			undefined,
			undefined as never,
		);
		expect(text(unchanged)).toBe("The patch changed nothing:\n= c.ts (no change)");
		expect((unchanged.details as { changed: boolean }).changed).toBe(false);
	});

	it("moves a file whose text the patch leaves alone, and records the source as removed", async () => {
		const dir = await createTempDir();
		await writeFile(join(dir, "a.ts"), "same\n");

		const result = await patchTool(dir).execute(
			"patch-7",
			{ input: patch("*** Update File: a.ts\n*** Move to: b.ts") },
			undefined,
			undefined,
			undefined as never,
		);

		// Moving the file is the change, even though its text is untouched.
		expect(text(result)).toContain("M a.ts -> b.ts");
		await expect(readFile(join(dir, "a.ts"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
		expect(await readFile(join(dir, "b.ts"), "utf8")).toBe("same\n");
		const details = result.details as {
			changed: boolean;
			operations: Array<{
				status: string;
				change?: { patch?: string };
				destinationChange?: { patch?: string; created?: boolean };
			}>;
		};
		expect(details.changed).toBe(true);
		expect(details.operations[0]?.status).toBe("written");
		// The source ends absent, so its record is the removal a client reverses to restore it...
		expect(details.operations[0]?.change?.patch).toContain("-same");
		expect(details.operations[0]?.change?.patch).not.toContain("+same");
		// ...and the destination's record starts from the empty file.
		expect(details.operations[0]?.destinationChange).toMatchObject({ created: true });
	});

	it("reports the patch error as the tool's message", async () => {
		const dir = await createTempDir();
		await expect(
			patchTool(dir).execute(
				"patch-6",
				{ input: "*** Begin Patch\n*** Update File: a.ts\n@@\n-a\n+b" },
				undefined,
				undefined,
				undefined as never,
			),
		).rejects.toThrow(/must end with '\*\*\* End Patch'/);
	});
});

describe("patch paths in the gates", () => {
	it("names every file a patch writes, for the workspace boundary", () => {
		expect(
			patchTargetPaths(
				patch(
					"*** Add File: a.ts\n+x\n*** Update File: b.ts\n*** Move to: c.ts\n@@\n-x\n+y\n*** Delete File: d.ts",
				),
			),
		).toEqual(["a.ts", "b.ts", "c.ts", "d.ts"]);
		// Text that does not parse names nothing; the executor refuses it before writing.
		expect(patchTargetPaths("*** Begin Patch\n*** Update File: a.ts")).toBeUndefined();
	});

	it("blocks a patch that names a file outside the writable mounts", () => {
		const inside = checkWorkflowToolCall(
			"/repo",
			"apply_patch",
			{ input: patch("*** Add File: src/a.ts\n+x") },
			{ writable: ["src"] },
		);
		expect(inside).toMatchObject({ allowed: true, operation: "write" });

		const outside = checkWorkflowToolCall(
			"/repo",
			"apply_patch",
			{ input: patch("*** Add File: src/a.ts\n+x\n*** Add File: outside/b.ts\n+y") },
			{ writable: ["src"] },
		);
		expect(outside.allowed).toBe(false);
		expect(outside.reason).toMatch(/outside writable mounts/);
	});

	it("keeps plan mode to the plan file, for every file in the patch", () => {
		const cwd = "/repo";
		const manager = {
			getSessionId: () => "session-1",
			getBranch: () => [
				{
					type: "custom",
					customType: "step-plan",
					data: { enabled: true, planSource: "user", planFilePath: "/repo/PLAN.md" },
				},
			],
		};

		const onlyPlan = planModeToolCallDecision({
			manager,
			cwd,
			toolName: "apply_patch",
			input: { input: patch("*** Update File: PLAN.md\n@@\n-a\n+b") },
		});
		expect(onlyPlan).toMatchObject({ targetsPlanFile: true });
		expect(onlyPlan?.block).toBeUndefined();

		const alsoCode = planModeToolCallDecision({
			manager,
			cwd,
			toolName: "apply_patch",
			input: { input: patch("*** Update File: PLAN.md\n@@\n-a\n+b\n*** Update File: src/app.ts\n@@\n-c\n+d") },
		});
		expect(alsoCode?.block?.block).toBe(true);
		expect(alsoCode?.block?.reason).toContain("src/app.ts");
	});
});
