/**
 * Workspace write boundary for the Approve for Me tier.
 *
 * Decides whether a write location lies inside the writable roots: the session
 * workspace, the git worktrees of its repository, explicitly added directories,
 * `/tmp`, and the OS temporary directory. Containment is decided on physical
 * paths: every existing component is resolved through symlinks, so a symlinked
 * directory inside the workspace that points elsewhere counts as elsewhere.
 *
 * This only classifies paths a caller already extracted (file-tool `path`
 * inputs, statically detected shell write targets). It is not a sandbox: a
 * command can still write anywhere through paths static inspection cannot see.
 */

import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, type Stats, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { isPathContained } from "./path-containment.ts";

/**
 * Line marker in a permission reason listing out-of-workspace write targets:
 * `Outside the workspace: /abs/a, /abs/b`. Hosts parse it (the Web approval
 * card shows a badge), so its wording is a contract.
 */
export const OUTSIDE_WORKSPACE_REASON_PREFIX = "Outside the workspace: ";

export interface WorkspaceBoundaryOptions {
	/** Session working directory; its real path is the workspace root. */
	workspace: string;
	/** Extra writable directories supplied by the host. */
	additionalWritableRoots?: readonly string[];
}

const WORKTREE_CACHE_TTL_MS = 5_000;
const WORKTREE_CACHE_LIMIT = 64;
const MAX_SYMLINK_FOLLOWS = 40;
const worktreeCache = new Map<string, { expiresAt: number; roots: readonly string[] }>();

/** Replace any marker line in `reason` with one listing `paths`. */
export function withOutsideWorkspaceLine(reason: string, paths: readonly string[]): string {
	const lines = reason.split("\n").filter((line) => !line.startsWith(OUTSIDE_WORKSPACE_REASON_PREFIX));
	if (paths.length === 0) return lines.join("\n");
	return [...lines, `${OUTSIDE_WORKSPACE_REASON_PREFIX}${paths.join(", ")}`].join("\n");
}

function realpathOrUndefined(target: string): string | undefined {
	try {
		return realpathSync.native(target);
	} catch {
		return undefined;
	}
}

/**
 * The physical location a write to `target` would reach: existing components
 * are resolved through symlinks (including dangling ones), and the missing tail
 * is appended. `..` is applied after the preceding component is resolved, as
 * the kernel does. Returns undefined for a symlink loop.
 */
export function canonicalizeWriteTarget(target: string): string | undefined {
	return canonicalize(path.isAbsolute(target) ? target : `${process.cwd()}${path.sep}${target}`, 0);
}

function canonicalize(absolute: string, follows: number): string | undefined {
	const root = path.parse(absolute).root;
	let current = realpathOrUndefined(root) ?? root;
	const components = absolute
		.slice(root.length)
		.split(/[\\/]+/u)
		.filter((component) => component !== "" && component !== ".");
	let missing = false;
	for (let index = 0; index < components.length; index += 1) {
		const component = components[index]!;
		if (component === "..") {
			current = path.dirname(current);
			continue;
		}
		const next = path.join(current, component);
		if (missing) {
			current = next;
			continue;
		}
		let stats: Stats;
		try {
			stats = lstatSync(next);
		} catch {
			// Nothing exists here, so nothing below can be a symlink yet.
			missing = true;
			current = next;
			continue;
		}
		if (!stats.isSymbolicLink()) {
			current = next;
			continue;
		}
		if (follows >= MAX_SYMLINK_FOLLOWS) return undefined;
		let link: string;
		try {
			link = readlinkSync(next);
		} catch {
			return undefined;
		}
		const linked = path.isAbsolute(link) ? link : `${current}${path.sep}${link}`;
		const resolved = canonicalize(linked, follows + 1);
		if (resolved === undefined) return undefined;
		const rest = components.slice(index + 1);
		return rest.length === 0 ? resolved : canonicalize(`${resolved}${path.sep}${rest.join(path.sep)}`, follows + 1);
	}
	return current;
}

function readGitFile(file: string): string | undefined {
	try {
		return readFileSync(file, "utf8").trim() || undefined;
	} catch {
		return undefined;
	}
}

/** Locate the repository's common git directory from any directory inside a worktree. */
function findCommonGitDir(workspace: string): string | undefined {
	let directory = path.resolve(workspace);
	for (;;) {
		const dotGit = path.join(directory, ".git");
		let isDirectory: boolean | undefined;
		try {
			isDirectory = statSync(dotGit).isDirectory();
		} catch {
			isDirectory = undefined;
		}
		if (isDirectory === true) return dotGit;
		if (isDirectory === false) {
			const pointer = /^gitdir:\s*(.+)$/mu.exec(readGitFile(dotGit) ?? "")?.[1]?.trim();
			if (!pointer) return undefined;
			const gitDir = path.resolve(directory, pointer);
			const common = readGitFile(path.join(gitDir, "commondir"));
			return common ? path.resolve(gitDir, common) : gitDir;
		}
		const parent = path.dirname(directory);
		if (parent === directory) return undefined;
		directory = parent;
	}
}

/**
 * Root directories of every worktree of the repository containing `workspace`:
 * the main worktree and each `<commonDir>/worktrees/<name>/gitdir` entry, which
 * points at `<worktree>/.git`. Cached briefly per workspace; any failure yields
 * no extra roots.
 */
export function detectGitWorktreeRoots(workspace: string, now = Date.now()): readonly string[] {
	const key = path.resolve(workspace);
	const cached = worktreeCache.get(key);
	if (cached && cached.expiresAt > now) return cached.roots;
	let roots: string[] = [];
	try {
		const commonDir = findCommonGitDir(key);
		if (commonDir) {
			if (path.basename(commonDir) === ".git") roots.push(path.dirname(commonDir));
			const worktrees = path.join(commonDir, "worktrees");
			let names: string[] = [];
			try {
				names = readdirSync(worktrees);
			} catch {
				names = [];
			}
			for (const name of names) {
				const gitdir = readGitFile(path.join(worktrees, name, "gitdir"));
				if (!gitdir) continue;
				const dotGit = path.resolve(worktrees, name, gitdir);
				if (path.basename(dotGit) === ".git") roots.push(path.dirname(dotGit));
			}
		}
	} catch {
		roots = [];
	}
	if (worktreeCache.size >= WORKTREE_CACHE_LIMIT) worktreeCache.clear();
	worktreeCache.set(key, { expiresAt: now + WORKTREE_CACHE_TTL_MS, roots });
	return roots;
}

/** Physical paths of every writable root, workspace first. */
export function resolveWritableRoots(options: WorkspaceBoundaryOptions): string[] {
	const candidates = [
		options.workspace,
		...detectGitWorktreeRoots(options.workspace),
		...(options.additionalWritableRoots ?? []),
		...(process.platform === "win32" ? [] : ["/tmp"]),
		tmpdir(),
	];
	const roots = candidates.map(
		(candidate) => canonicalizeWriteTarget(path.resolve(candidate)) ?? path.resolve(candidate),
	);
	return [...new Set(roots)];
}

/**
 * Targets outside every writable root, deduplicated, in input order. A target
 * is reported by its absolute lexical path, unless it only escapes through a
 * symlink, in which case the physical path explains the prompt.
 */
export function findOutsideWorkspacePaths(targets: readonly string[], options: WorkspaceBoundaryOptions): string[] {
	if (targets.length === 0) return [];
	const roots = resolveWritableRoots(options);
	const lexicalRoots = [path.resolve(options.workspace), ...roots];
	const outside: string[] = [];
	for (const target of targets) {
		const canonical = canonicalizeWriteTarget(target);
		if (canonical !== undefined && roots.some((root) => isPathContained(root, canonical))) continue;
		const lexical = path.resolve(target);
		const looksInside = lexicalRoots.some((root) => isPathContained(root, lexical));
		const reported = looksInside && canonical !== undefined ? canonical : lexical;
		if (!outside.includes(reported)) outside.push(reported);
	}
	return outside;
}
