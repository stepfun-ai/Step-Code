/**
 * Runtime context that changes during a session, kept out of the system prompt.
 *
 * The provider caches the request prefix: tools, then the system prompt, then
 * history. The git branch used to live in the system prompt's <env> block, so
 * any prompt rebuild after a checkout rewrote the system prompt and re-billed
 * the whole conversation as cache writes. Between rebuilds the model saw a
 * stale branch.
 *
 * Instead, the branch rides a runtime-context snapshot appended to history: a
 * hidden custom message added beside the user's prompt only when the branch
 * differs from the last snapshot in the active context. Each snapshot states it
 * supersedes earlier ones, so history stays append-only and the cached prefix
 * survives. Within a run, a step that ran tools or a run started without a user
 * prompt re-reads the branch and shows a changed one at the request tail.
 * Working-tree changes are not announced: they are mostly the agent's own
 * edits, and the system prompt already tells it to inspect git state.
 *
 * Every session carries the local calendar date in a v2 snapshot. The date is
 * sampled for every request, so a long-lived session crossing midnight cannot
 * keep yesterday's date. Legacy sessions keep their original system-prompt date,
 * while the v2 snapshot explicitly overrides it without rewriting the cached
 * prompt prefix.
 */

import { execFile } from "node:child_process";
import { type AgentMessage, childEnvironment } from "@step-harness/agent-core";
import type { ExtensionAPI, ExtensionFactory } from "../core/extensions/types.ts";
import { encodeEnvironmentValue } from "../step/system-prompt.ts";
import { gitRunEnv } from "../utils/git-env.ts";

export const STEP_RUNTIME_CONTEXT_TYPE = "step-runtime-context";

/**
 * The checked-out branch, `DETACHED_HEAD` for a detached HEAD, or null outside
 * a git repository. Git refuses a branch named "HEAD", so the sentinel cannot
 * collide with a real branch.
 */
export type GitBranch = string | null;
export const DETACHED_HEAD = "HEAD";

type RuntimeContextDetails = { version: 1; branch: GitBranch } | { version: 2; branch?: GitBranch; date: string };

export interface StepRuntimeContextExtensionOptions {
	/** Reads the branch for a working directory; undefined when git cannot tell. Injectable for tests. */
	readBranch?: (cwd: string, signal?: AbortSignal) => Promise<GitBranch | undefined>;
	/** Runtime clock, injectable for cross-midnight tests. */
	now?: () => Date;
}

const GIT_TIMEOUT_MS = 1500;

/** The local calendar date as `YYYY-MM-DD`, independent of the UTC date. */
export function localCalendarDate(now: Date = new Date()): string {
	const shifted = new Date(now.getTime() - now.getTimezoneOffset() * 60_000);
	return shifted.toISOString().slice(0, 10);
}

/**
 * One `git symbolic-ref` call distinguishes all three states: exit 0 prints the
 * branch (also before the first commit), exit 1 means a detached HEAD, and exit
 * 128 means no repository. Any other failure (no git binary, timeout, abort) is
 * undefined so the caller announces nothing rather than a wrong fact.
 */
export function readGitBranch(cwd: string, signal?: AbortSignal): Promise<GitBranch | undefined> {
	return new Promise((resolve) => {
		try {
			execFile(
				"git",
				["--no-optional-locks", "symbolic-ref", "--quiet", "--short", "HEAD"],
				{
					cwd,
					encoding: "utf8",
					timeout: GIT_TIMEOUT_MS,
					windowsHide: true,
					env: childEnvironment(gitRunEnv()),
					...(signal === undefined ? {} : { signal }),
				},
				(error, stdout) => {
					if (!error) return resolve(stdout.trim() || undefined);
					if (error.code === 1) return resolve(DETACHED_HEAD);
					if (error.code === 128) return resolve(null);
					resolve(undefined);
				},
			);
		} catch {
			resolve(undefined);
		}
	});
}

function describeBranch(branch: GitBranch): string {
	if (branch === null) return "Git: the working directory is not inside a git repository.";
	if (branch === DETACHED_HEAD) return "Git branch: none (detached HEAD)";
	return `Git branch: ${encodeEnvironmentValue(branch)}`;
}

export function buildRuntimeContextText(branch: GitBranch | undefined, date?: string): string {
	const lines = [
		"<system-reminder>",
		"Current runtime context. This snapshot supersedes earlier runtime-context snapshots.",
	];
	if (branch !== undefined) lines.push(describeBranch(branch));
	if (date !== undefined) {
		lines.push(
			`Today's date: ${encodeEnvironmentValue(date)}. Use this date over any earlier date in the system prompt.`,
		);
	}
	lines.push("</system-reminder>");
	return lines.join("\n");
}

interface SnapshotRecord {
	customType?: string;
	details?: unknown;
}

function runtimeContextDetails(value: unknown): RuntimeContextDetails | undefined {
	if (value === null || typeof value !== "object") return undefined;
	const details = value as { version?: unknown; branch?: unknown; date?: unknown };
	if (details.version === 1 && (typeof details.branch === "string" || details.branch === null)) {
		return { version: 1, branch: details.branch };
	}
	if (
		details.version === 2 &&
		typeof details.date === "string" &&
		(details.branch === undefined || typeof details.branch === "string" || details.branch === null)
	) {
		return {
			version: 2,
			...(details.branch === undefined ? {} : { branch: details.branch }),
			date: details.date,
		};
	}
	return undefined;
}

/** The newest valid snapshot in the given context, or undefined when none is visible. */
function lastSnapshot(records: readonly SnapshotRecord[]): RuntimeContextDetails | undefined {
	for (let index = records.length - 1; index >= 0; index--) {
		const record = records[index]!;
		if (record.customType !== STEP_RUNTIME_CONTEXT_TYPE) continue;
		const details = runtimeContextDetails(record.details);
		if (details !== undefined) return details;
	}
	return undefined;
}

function sameSnapshot(left: RuntimeContextDetails | undefined, right: RuntimeContextDetails | undefined): boolean {
	if (left === undefined || right === undefined) return left === right;
	if (left.version !== right.version || left.branch !== right.branch) return false;
	return left.version === 1 || right.version === 1 || left.date === right.date;
}

function firstDefinedBranch(...values: Array<GitBranch | undefined>): GitBranch | undefined {
	for (const value of values) {
		if (value !== undefined) return value;
	}
	return undefined;
}

function snapshotMessage(details: RuntimeContextDetails) {
	return {
		customType: STEP_RUNTIME_CONTEXT_TYPE,
		content: buildRuntimeContextText(details.branch, details.version === 2 ? details.date : undefined),
		display: false,
		details,
	};
}

export function createStepRuntimeContextExtension(options: StepRuntimeContextExtensionOptions = {}): ExtensionFactory {
	const readBranch = options.readBranch ?? readGitBranch;
	const now = options.now ?? (() => new Date());
	return (pi: ExtensionAPI): void => {
		// The snapshot the model should currently see; undefined while there is nothing to state.
		let current: RuntimeContextDetails | undefined;
		// The branch may have moved since the last read: a step ran tools (the agent
		// may have checked out), or a run started without a user prompt.
		let stale = false;
		// before_agent_start already read git for the run that is about to start.
		let readForPrompt = false;
		// The cwd the last read covered, and whether it turned out to be outside a
		// repository. A turn that ran tools marks the branch stale even in a folder
		// that is not a repository, and re-spawning git every turn to learn the same
		// 128 is pure latency. A user prompt clears this via `before_agent_start`, so
		// a `git init` between turns is picked up on the next message.
		let readCwd: string | undefined;
		let outsideRepository = false;

		pi.on("session_start", () => {
			current = undefined;
			stale = false;
			readForPrompt = false;
			readCwd = undefined;
			outsideRepository = false;
		});

		// Read once per user prompt and persist a snapshot beside it only when the
		// branch or date changed since the last one the model can see.
		pi.on("before_agent_start", async (_event, ctx) => {
			// Everything this handler needs from the context is read before the
			// await: every getter asserts the runner is still active, so a `/new`,
			// fork or reload that lands during the (up to 1.5s) git read would turn
			// the rest of this handler into an extension error on a dead session.
			const cwd = ctx.cwd;
			const sessionManager = ctx.sessionManager;
			const signal = ctx.signal;
			const branch = await readBranch(cwd, signal);
			readForPrompt = true;
			stale = false;
			readCwd = cwd;
			outsideRepository = branch === null;
			const previous = lastSnapshot(
				sessionManager.buildContextEntries().filter((entry) => entry.type === "custom_message"),
			);
			const retainedBranch = firstDefinedBranch(branch, current?.branch, previous?.branch);
			current = {
				version: 2,
				...(retainedBranch === undefined ? {} : { branch: retainedBranch }),
				date: localCalendarDate(now()),
			};
			if (sameSnapshot(previous, current)) return;
			return { message: snapshotMessage(current) };
		});

		// Goal continuation, cron, background subagent wake-ups, approved plans and
		// retries start runs without before_agent_start, so they never read git above.
		pi.on("agent_start", () => {
			if (!readForPrompt) {
				stale = true;
				// A run nobody prompted can be the very thing that makes a folder a
				// repository (goal-driven project setup runs `git init`), and there is
				// no user message coming to clear the cache. Pay for one read.
				outsideRepository = false;
			}
			readForPrompt = false;
		});

		pi.on("turn_end", (event) => {
			if (event.toolResults.length > 0) stale = true;
		});

		// Each request re-reads git only when it may have moved, then restores the
		// current snapshot at the tail when the request does not already show it:
		// after a mid-run checkout, after compaction summarized the persisted one
		// away, or during runs that persist nothing. The addition is request-local,
		// so the cached prefix is untouched; the next user prompt persists a fresh one.
		pi.on("context", async (event, ctx) => {
			const visible = lastSnapshot(
				event.messages.filter((message): message is AgentMessage & SnapshotRecord => message.role === "custom"),
			);
			if (stale) {
				stale = false;
				// Capture before the await for the same reason as `before_agent_start`:
				// a context from a session replaced during the read throws on every
				// getter, and this handler has nothing to say to a dead session.
				const cwd = ctx.cwd;
				const signal = ctx.signal;
				// Same cwd, already known to be outside a repository: nothing to re-read.
				// A moved cwd is a new question, so it always reads.
				const skip = cwd === readCwd && outsideRepository;
				const branch = skip ? undefined : await readBranch(cwd, signal);
				if (!skip) {
					readCwd = cwd;
					outsideRepository = branch === null;
				}
				const retainedBranch = firstDefinedBranch(branch, current?.branch, visible?.branch);
				current = {
					version: 2,
					...(retainedBranch === undefined ? {} : { branch: retainedBranch }),
					date: localCalendarDate(now()),
				};
			} else {
				const retainedBranch = firstDefinedBranch(current?.branch, visible?.branch);
				current = {
					version: 2,
					...(retainedBranch === undefined ? {} : { branch: retainedBranch }),
					date: localCalendarDate(now()),
				};
			}
			if (sameSnapshot(visible, current)) return;
			return {
				messages: [
					...event.messages,
					{ role: "custom" as const, ...snapshotMessage(current), timestamp: Date.now() },
				],
			};
		});
	};
}
