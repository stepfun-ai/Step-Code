import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	canonicalizeWriteTarget,
	detectGitWorktreeRoots,
	findOutsideWorkspacePaths,
	OUTSIDE_WORKSPACE_REASON_PREFIX,
	withOutsideWorkspaceLine,
} from "../src/step/workspace-boundary.ts";

function gitAvailable(): boolean {
	try {
		execFileSync("git", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

// Regression: writes outside the workspace must be detected symlink-safely.
// The fixtures live under the OS temp directory, which is itself a writable root, so the
// "outside" locations here are system paths (/etc); nothing is written there.
describe("workspace boundary", () => {
	let base: string;
	let workspace: string;

	beforeEach(() => {
		base = realpathSync(mkdtempSync(path.join(tmpdir(), "stepcode-boundary-")));
		workspace = path.join(base, "ws");
		mkdirSync(workspace);
	});

	afterEach(() => {
		rmSync(base, { recursive: true, force: true });
	});

	it("allows the workspace, missing nested paths, /tmp, and the OS temp directory", () => {
		expect(
			findOutsideWorkspacePaths(
				[
					path.join(workspace, "a.txt"),
					path.join(workspace, "new", "deep", "nested", "file.ts"),
					"/tmp/stepcode-boundary-probe",
					path.join(tmpdir(), "elsewhere", "x"),
				],
				{ workspace },
			),
		).toEqual([]);
	});

	it("reports system locations and lexical escapes", () => {
		expect(findOutsideWorkspacePaths(["/etc/sc58-probe"], { workspace })).toEqual(["/etc/sc58-probe"]);
		// The workspace lives under the temp directory, so escape above every root.
		const escaped = `${workspace}${"/..".repeat(20)}/etc/x`;
		expect(findOutsideWorkspacePaths([escaped], { workspace })).toEqual(["/etc/x"]);
	});

	it("resolves a symlinked directory pointing outside the workspace", () => {
		symlinkSync("/etc", path.join(workspace, "link"));
		const outside = findOutsideWorkspacePaths([path.join(workspace, "link", "x")], { workspace });
		expect(outside).toHaveLength(1);
		// Reported by its physical location, since the lexical path looks inside.
		expect(outside[0]).toBe(path.join(realpathSync("/etc"), "x"));
	});

	it("follows a symlink before applying '..'", () => {
		const deep = path.join(base, "elsewhere", "deep");
		mkdirSync(deep, { recursive: true });
		symlinkSync(deep, path.join(workspace, "link"));
		expect(canonicalizeWriteTarget(`${workspace}/link/../x`)).toBe(path.join(base, "elsewhere", "x"));
	});

	it("resolves dangling symlinks to their target", () => {
		symlinkSync("/etc/stepcode-dangling-probe", path.join(workspace, "dangling"));
		expect(findOutsideWorkspacePaths([path.join(workspace, "dangling")], { workspace })).toEqual([
			path.join(realpathSync("/etc"), "stepcode-dangling-probe"),
		]);
	});

	it("honors additional writable roots", () => {
		expect(findOutsideWorkspacePaths(["/etc/x"], { workspace, additionalWritableRoots: ["/etc"] })).toEqual([]);
	});

	it("formats a single marker line", () => {
		const reason = withOutsideWorkspaceLine("base\nOutside the workspace: /old", ["/a", "/b"]);
		expect(reason).toBe(`base\n${OUTSIDE_WORKSPACE_REASON_PREFIX}/a, /b`);
	});

	it.skipIf(!gitAvailable())("detects the git worktrees of the workspace repository", () => {
		const main = path.join(base, "main");
		const linked = path.join(base, "linked");
		mkdirSync(main);
		const git = (...args: string[]) =>
			execFileSync("git", args, {
				cwd: main,
				stdio: "ignore",
				env: {
					...process.env,
					GIT_AUTHOR_NAME: "t",
					GIT_AUTHOR_EMAIL: "t@t",
					GIT_COMMITTER_NAME: "t",
					GIT_COMMITTER_EMAIL: "t@t",
				},
			});
		git("init", "-q");
		writeFileSync(path.join(main, "f"), "x");
		git("add", "f");
		git("commit", "-qm", "init");
		git("worktree", "add", "-q", linked);
		const fromMain = detectGitWorktreeRoots(main, 0).map((root) => realpathSync(root));
		expect(fromMain).toEqual(expect.arrayContaining([main, linked]));
		const fromLinked = detectGitWorktreeRoots(path.join(linked), 0).map((root) => realpathSync(root));
		expect(fromLinked).toEqual(expect.arrayContaining([main, linked]));
		// A write into a sibling worktree is inside the writable roots.
		expect(findOutsideWorkspacePaths([path.join(linked, "x")], { workspace: path.join(main) })).toEqual([]);
		expect(detectGitWorktreeRoots(workspace, 0)).toEqual([]);
	});
});
