/**
 * Pure utilities shared by the Step subagent modules: usage accounting
 * (emptyUsage/cloneUsage), label sanitization and child-tool alias
 * normalization, the git worktree allocator used for workspace isolation,
 * resolution of the current Step invocation for child spawns, and the
 * plain-record guard. Tool registration, event projection (parseJsonEvent),
 * and the child runner stay in step-subagent.ts.
 */

import { execFile as execFileCallback } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { childEnvironment } from "@step-harness/agent-core";
import { gitRunEnv } from "../../utils/git-env.ts";
import type { StepSubagentDetails, StepSubagentUsage, StepWorktreeLease } from "../step-subagent.ts";

const execFile = promisify(execFileCallback);

/**
 * Set to "1" in a subagent / workflow child's environment (`buildSubagentChildEnv`). Defined in this leaf
 * module so readers such as `step/subagent-route.ts` need not import `step-subagent.ts` (an import cycle).
 */
export const CHILD_MARKER = "STEPCODE_SUBAGENT_CHILD";

/**
 * Tasks in a call, including any a byte-bounded live frame left out.
 *
 * A frame stops adding records once it reaches its budget and reports the rest
 * as `omittedResults`. Counting `results.length` alone would tell a 600-task
 * batch it has 174 tasks — and, at the end of a run, that all of them are done.
 *
 * This lives in the leaf helpers module because both the renderers and the lane
 * notifications need it; importing it from a renderer made those two modules
 * import each other.
 */
export function totalResults(details: Pick<StepSubagentDetails, "results" | "omittedResults">): number {
	return details.results.length + (details.omittedResults ?? 0);
}

/** Tool names in agent files may use either Pi's native names or Step's
 * model-facing aliases. Child Step processes expose the latter. */
const TOOL_ALIASES: Readonly<Record<string, string>> = {
	read: "read_file",
	bash: "run_command",
	edit: "edit_file",
	write: "write_file",
	find: "find_files",
	grep: "search_files",
	ls: "list_directory",
};

export function emptyUsage(): StepSubagentUsage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		cost: 0,
		contextTokens: 0,
		turns: 0,
	};
}

export function cloneUsage(usage: StepSubagentUsage): StepSubagentUsage {
	return { ...usage };
}

export function sanitizeLabel(value: string, fallback = "agent"): string {
	const cleaned = value
		.trim()
		.replace(/[^a-zA-Z0-9._-]+/gu, "-")
		.replace(/^-+|-+$/gu, "");
	return cleaned || fallback;
}

export function normalizeChildTools(tools: readonly string[] | undefined): string[] | undefined {
	if (!tools || tools.length === 0) return undefined;
	return [...new Set(tools.map((tool) => TOOL_ALIASES[tool] ?? tool).filter((tool) => tool.length > 0))];
}

async function runGit(cwd: string, args: string[]): Promise<string> {
	const result = await execFile("git", ["-C", cwd, ...args], {
		maxBuffer: 2 * 1024 * 1024,
		// A worktree is allocated in the repository the child works in. Without this,
		// a host started from a hook or an editor wrapper resolves the outer
		// repository instead and the child runs on the wrong checkout.
		env: childEnvironment(gitRunEnv()),
	});
	return result.stdout.trim();
}

/** Create a detached branch/worktree outside the repository. Keeping the
 * worktree outside the project avoids exposing it to the parent agent's file
 * tools while still making the path available in the result for review or
 * cherry-picking. */
/** Windows reports transient EPERM/EBUSY while a just-released handle is still closing. */
const TEMP_PARENT_RM_OPTIONS = { recursive: true, force: true, maxRetries: 3, retryDelay: 100 } as const;

export async function allocateStepWorktree(baseCwd: string, label: string): Promise<StepWorktreeLease> {
	const repositoryRoot = await runGit(baseCwd, ["rev-parse", "--show-toplevel"]);
	if (!repositoryRoot) throw new Error("The child working directory is not a Git repository");

	const parent = await mkdtemp(path.join(os.tmpdir(), "stepcode-worktree-"));
	const worktreePath = path.join(parent, "workspace");
	const branch = `step-agent/${sanitizeLabel(label)}-${randomUUID().slice(0, 8)}`;
	try {
		await runGit(repositoryRoot, ["worktree", "add", "-b", branch, worktreePath, "HEAD"]);
	} catch (error) {
		// Keep the git failure as the reported error; the temp parent is best effort.
		await rm(parent, TEMP_PARENT_RM_OPTIONS).catch(() => undefined);
		throw error;
	}

	let cleaned = false;
	return {
		path: worktreePath,
		branch,
		cleanup: async () => {
			if (cleaned) return;
			cleaned = true;
			try {
				await runGit(repositoryRoot, ["worktree", "remove", "--force", worktreePath]);
			} finally {
				await rm(parent, TEMP_PARENT_RM_OPTIONS);
			}
		},
	};
}

export function currentStepInvocation(
	args: string[],
	cliPath?: string,
): {
	command: string;
	args: string[];
} {
	const script = cliPath === undefined ? process.argv[1] : path.resolve(cliPath);
	if (cliPath !== undefined && (!script || !existsSync(script))) {
		throw new Error(`Subagent CLI entry does not exist: ${script}`);
	}
	const virtualScript = script?.startsWith("/$bunfs/") || script?.includes("$bunfs");
	if (script && !virtualScript && existsSync(script) && /\.(?:[cm]?js|[cm]?ts)$/iu.test(script)) {
		// Source launches need tsx's preflight and ESM loader as well as argv[1].
		// Forward only preload/loader options: debugger ports and parent-only
		// execution modes must not be copied to every subagent.
		const loaderArgs: string[] = [];
		for (let index = 0; index < process.execArgv.length; index += 1) {
			const arg = process.execArgv[index];
			if (/^(?:--require|--import|--loader|--experimental-loader|-r)$/u.test(arg)) {
				const value = process.execArgv[index + 1];
				if (value !== undefined) {
					loaderArgs.push(arg, absoluteLoaderSpecifier(arg, value));
					index += 1;
				}
			} else if (/^(?:--require|--import|--loader|--experimental-loader)=/u.test(arg)) {
				const separator = arg.indexOf("=");
				const flag = arg.slice(0, separator);
				loaderArgs.push(`${flag}=${absoluteLoaderSpecifier(flag, arg.slice(separator + 1))}`);
			} else if (/^-r.+/u.test(arg)) {
				loaderArgs.push(`-r${absoluteLoaderSpecifier("-r", arg.slice(2))}`);
			}
		}
		return { command: process.execPath, args: [...loaderArgs, script, ...args] };
	}

	const executable = path.basename(process.execPath).toLowerCase();
	if (!/^(?:node|bun)(?:\.exe)?$/u.test(executable)) {
		return { command: process.execPath, args };
	}
	return { command: "step", args };
}

/**
 * Node resolves `--import tsx` or `--require ./hook.cjs` against the process cwd
 * at startup. A subagent starts in the task's cwd, where the same specifier may
 * not resolve (`node --import tsx` from the repo, child in a scratch folder), so
 * forward the location the parent's cwd resolves to. A specifier that cannot be
 * resolved here is forwarded unchanged and fails in the child as before.
 */
export function absoluteLoaderSpecifier(flag: string, value: string, cwd = process.cwd()): string {
	if (/^(?:node|data|file|https?):/u.test(value) || path.isAbsolute(value)) return value;
	const require = flag === "--require" || flag === "-r";
	if (value.startsWith("./") || value.startsWith("../")) {
		const absolute = path.resolve(cwd, value);
		return require ? absolute : pathToFileURL(absolute).href;
	}
	try {
		return require
			? createRequire(path.join(cwd, "noop.js")).resolve(value)
			: // ESM resolution from an arbitrary parent URL is still flagged in Node,
				// so bare ESM loaders resolve from this module. Source launches share
				// one dependency tree, which holds the parent's loader.
				import.meta.resolve(value);
	} catch {
		return value;
	}
}

export function isRecordValue(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export {
	isChildAgentSession,
	isChildAgentSessionId,
	SUBAGENT_SESSION_ID_PREFIX,
	WORKFLOW_SESSION_ID_PREFIX,
} from "../../core/child-session.ts";
