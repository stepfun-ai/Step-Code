import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveBranchWithGitAsync, resolveBranchWithGitSync } from "../src/core/footer-data-provider.ts";
import { gitAwareEnv } from "../src/core/package-manager.ts";
import { gitRunEnv } from "../src/utils/git-env.ts";

/**
 * The footer, the composer's branch pill and the model's runtime-context
 * snapshot all read the same repository. They used to disagree when the host was
 * started from a hook or an editor wrapper, because only one of them stripped
 * git's repository-redirect variables. These tests pin the rule for the footer,
 * which is the copy a terminal user actually reads.
 *
 * Deliberately a separate file: `footer-data-provider.test.ts` mocks
 * `child_process` to drive the watcher, so it cannot run real git.
 */

const hasGit = spawnSync("git", ["--version"], { encoding: "utf8" }).status === 0;

const ENV_KEYS = ["GIT_DIR", "GIT_INDEX_FILE", "GIT_CEILING_DIRECTORIES", "GIT_WORK_TREE"] as const;
const saved = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));

describe("gitRunEnv", () => {
	afterEach(() => {
		for (const key of ENV_KEYS) {
			const value = saved.get(key);
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});

	it("strips every variable that would redirect or truncate the read", () => {
		// Runs without a git binary on purpose: the rule this file exists for is
		// how the environment is built, and an environment that needs `git` to be
		// checked is one a machine without it never checks at all.
		for (const key of ENV_KEYS) process.env[key] = `/tmp/${key.toLowerCase()}`;
		process.env.GIT_OBJECT_DIRECTORY = "/tmp/objects";
		process.env.GIT_COMMON_DIR = "/tmp/common";
		process.env.STEPCODE_GIT_ENV_PROBE = "kept";

		const env = gitRunEnv();

		for (const key of [...ENV_KEYS, "GIT_OBJECT_DIRECTORY", "GIT_COMMON_DIR"]) {
			expect(env[key], `${key} must be stripped`).toBeUndefined();
		}
		// Everything else is inherited: a git child still needs PATH, HOME and the
		// caller's own git configuration.
		expect(env.STEPCODE_GIT_ENV_PROBE).toBe("kept");

		delete process.env.GIT_OBJECT_DIRECTORY;
		delete process.env.GIT_COMMON_DIR;
		delete process.env.STEPCODE_GIT_ENV_PROBE;
	});

	it("returns a copy, so stripping never mutates the host's environment", () => {
		process.env.GIT_DIR = "/tmp/outer/.git";
		gitRunEnv();
		expect(process.env.GIT_DIR).toBe("/tmp/outer/.git");
	});

	it("pins a git command that modifies a checkout, and leaves other commands alone", () => {
		// The package manager rewinds and cleans checkouts it names itself. With a
		// `GIT_DIR` inherited from a hook, `git -C <package> reset --hard` rewinds the
		// outer repository's working tree and `git -C <package> clean -fdx` deletes
		// that tree's files. npm is not a git child and must keep its environment.
		process.env.GIT_DIR = "/tmp/outer/.git";
		const selector = process.env.ELECTRON_RUN_AS_NODE;
		process.env.ELECTRON_RUN_AS_NODE = "1";
		try {
			expect(gitAwareEnv("git").GIT_DIR).toBeUndefined();
			expect(gitAwareEnv("git").ELECTRON_RUN_AS_NODE).toBeUndefined();
			expect(gitAwareEnv("npm").GIT_DIR).toBe("/tmp/outer/.git");
		} finally {
			if (selector === undefined) delete process.env.ELECTRON_RUN_AS_NODE;
			else process.env.ELECTRON_RUN_AS_NODE = selector;
		}
	});
});

describe.skipIf(!hasGit)("footer branch reads use the shared git environment", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "footer-git-env-"));
	});

	afterEach(() => {
		for (const key of ENV_KEYS) {
			const value = saved.get(key);
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		rmSync(tempDir, { recursive: true, force: true });
	});

	/** Build a fixture repository with a clean environment, so an inherited redirect cannot leak in. */
	const git = (cwd: string, ...args: string[]) => {
		const env = gitRunEnv();
		delete env.GIT_CEILING_DIRECTORIES;
		const result = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
			cwd,
			encoding: "utf8",
			env,
		});
		expect(result.status, result.stderr).toBe(0);
	};

	it("ignores a redirecting GIT_DIR so the footer names this folder's branch", async () => {
		// A hook (husky pre-commit exports GIT_DIR and GIT_INDEX_FILE) points every
		// child git at that outer repository. Without stripping, both reads below
		// return "outer-branch" while the composer pill would say "inner-branch".
		const outer = join(tempDir, "outer");
		const inner = join(tempDir, "inner");
		mkdirSync(outer, { recursive: true });
		mkdirSync(inner, { recursive: true });
		git(outer, "init", "-q", "-b", "outer-branch");
		git(inner, "init", "-q", "-b", "inner-branch");
		process.env.GIT_DIR = join(outer, ".git");
		process.env.GIT_INDEX_FILE = join(outer, ".git", "index");

		expect(resolveBranchWithGitSync(inner)).toBe("inner-branch");
		expect(await resolveBranchWithGitAsync(inner)).toBe("inner-branch");
	});

	it("ignores GIT_CEILING_DIRECTORIES so a subdirectory of a repository reports its branch", async () => {
		// A ceiling truncates upward discovery, so a folder inside a repository
		// answers "not a git repository" and the footer goes blank. The caller
		// already names the directory it means; honouring the ceiling only makes the
		// answer wrong.
		const repo = join(tempDir, "repo");
		const nested = join(repo, "a", "b");
		mkdirSync(nested, { recursive: true });
		git(repo, "init", "-q", "-b", "main");
		process.env.GIT_CEILING_DIRECTORIES = repo;

		expect(resolveBranchWithGitSync(nested)).toBe("main");
		expect(await resolveBranchWithGitAsync(nested)).toBe("main");
	});
});
