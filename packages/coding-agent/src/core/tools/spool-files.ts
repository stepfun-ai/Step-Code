import { randomBytes } from "node:crypto";
import { lstat, opendir, readFile, realpath, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

/**
 * Full command output that does not fit a tool result is spooled to a log in
 * the OS temporary directory (`step-bash-<16 hex>.log`, also `step-powershell-`
 * and `step-output-`) and referenced from the result as `Full output: <path>`.
 *
 * Nothing removed those logs, so they outlived the session that referenced them
 *. Two owners now remove them:
 * - deleting a session removes the logs and retained `tool-output` files its
 *   recorded results reference (`removeSessionToolArtifacts`);
 * - creating a new log sweeps owned logs older than the seven days that
 *   `tool-output` artifacts are retained (`spoolFilePath`).
 * Only names this module creates, directly in the directory it creates them in,
 * are ever removed: a transcript is untrusted input, and its paths are not.
 */

const SPOOL_FILE = /^step-(?:bash|powershell|output)-[0-9a-f]{16}\.log$/u;
const RETAINED_FILE = /^tool-[0-9a-f]{32}\.txt$/u;
export const SPOOL_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** Temporary directories are shared with every program: bound the sweep's walk. */
const SWEEP_SCAN_LIMIT = 5000;
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
let lastSweep = 0;

/** A new spool log path; also starts a bounded sweep of expired logs, at most once an hour. */
export function spoolFilePath(prefix: string): string {
	const now = Date.now();
	if (now - lastSweep >= SWEEP_INTERVAL_MS) {
		lastSweep = now;
		void sweepExpiredSpoolFiles(now);
	}
	return join(tmpdir(), `${prefix}-${randomBytes(8).toString("hex")}.log`);
}

/** Remove owned spool logs older than the retention window. Never throws. */
export async function sweepExpiredSpoolFiles(now: number = Date.now(), directory: string = tmpdir()): Promise<number> {
	let removed = 0;
	try {
		const entries = await opendir(directory);
		let inspected = 0;
		for await (const entry of entries) {
			if (inspected++ >= SWEEP_SCAN_LIMIT) break;
			if (!entry.isFile() || !SPOOL_FILE.test(entry.name)) continue;
			const path = join(directory, entry.name);
			const stats = await lstat(path).catch(() => undefined);
			if (stats?.isFile() && stats.mtimeMs < now - SPOOL_RETENTION_MS) {
				await unlink(path).then(
					() => removed++,
					() => undefined,
				);
			}
		}
	} catch {
		// A sweep that cannot read the directory leaves the logs for the next one.
	}
	return removed;
}

const FULL_OUTPUT = /Full output: (?:"((?:[^"\\]|\\.)*)"|([^\s\]]+))/gu;

/** Paths a recorded result names: `details.fullOutputPath` and the `Full output:` notices in its text. */
function referencedPaths(line: string, into: Set<string>): void {
	let entry: unknown;
	try {
		entry = JSON.parse(line);
	} catch {
		return;
	}
	if (!entry || typeof entry !== "object") return;
	const message = (entry as { message?: unknown }).message;
	if (!message || typeof message !== "object") return;
	const { details, fullOutputPath, content } = message as {
		details?: { fullOutputPath?: unknown };
		fullOutputPath?: unknown;
		content?: unknown;
	};
	for (const path of [details?.fullOutputPath, fullOutputPath]) if (typeof path === "string") into.add(path);
	const texts = typeof content === "string" ? [content] : Array.isArray(content) ? content : [];
	for (const part of texts) {
		const text = typeof part === "string" ? part : (part as { text?: unknown })?.text;
		if (typeof text !== "string" || !text.includes("Full output: ")) continue;
		for (const match of text.matchAll(FULL_OUTPUT)) {
			if (match[2] !== undefined) into.add(match[2]);
			else {
				try {
					into.add(JSON.parse(`"${match[1]}"`) as string);
				} catch {
					// Not a path this product wrote.
				}
			}
		}
	}
}

async function canonicalDirectory(path: string): Promise<string> {
	return realpath(path).catch(() => resolve(path));
}

/**
 * Remove the spool logs and retained tool output a session's recorded results
 * reference, before the session file itself is deleted. Paths outside the owned
 * directories or with other names are left alone. A copy of the session (a fork)
 * that references the same files loses them, as it would after expiry.
 * Never throws; returns how many files were removed.
 */
export async function removeSessionToolArtifacts(sessionFile: string): Promise<number> {
	let text: string;
	try {
		text = await readFile(sessionFile, "utf8");
	} catch {
		return 0;
	}
	const paths = new Set<string>();
	for (const line of text.split("\n"))
		if (line.includes("ull output") || line.includes("fullOutputPath")) referencedPaths(line, paths);
	if (!paths.size) return 0;
	const spoolDirectory = await canonicalDirectory(tmpdir());
	const retainedDirectory = await canonicalDirectory(join(dirname(resolve(sessionFile)), "tool-output"));
	let removed = 0;
	for (const path of paths) {
		const name = basename(path);
		const owned = SPOOL_FILE.test(name) ? spoolDirectory : RETAINED_FILE.test(name) ? retainedDirectory : undefined;
		if (!owned || (await canonicalDirectory(dirname(resolve(path)))) !== owned) continue;
		const stats = await lstat(path).catch(() => undefined);
		if (!stats?.isFile()) continue;
		await unlink(path).then(
			() => removed++,
			() => undefined,
		);
	}
	return removed;
}
