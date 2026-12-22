/**
 * File changes per conversation turn.
 *
 * `edit` and `write` record a unified patch in their tool result
 * (`details.patch`, LF without BOM); `write` also records the overwritten
 * file's line ending and BOM, or why it recorded no patch. Hosts derive each
 * turn's change card from the same details.
 *
 * A turn is the run of entries from one user message to the next. Reverting a
 * turn reverse-applies its own patches, newest first, and writes nothing unless
 * every patch still applies. Changes without a patch (large or binary files)
 * cannot be reverted and are reported as skipped; what a `bash` command changed
 * is not recorded at all, so a file a command rewrote no longer matches and is
 * left as it is.
 */

import { readFile, stat, unlink } from "node:fs/promises";
import type { SessionEntry } from "./session-manager.ts";
import { writeFileAtomic } from "./tools/atomic-write.ts";
import { detectLineEnding, normalizeToLF, restoreLineEndings } from "./tools/edit-diff.ts";
import { resolveToCwd } from "./tools/path-utils.ts";
import type { WriteToolDetails } from "./tools/write.ts";

/**
 * File-changing tools: the built-in names and the Step tool profile's, which
 * Web sessions use. Step's `edit_file` records the same patch as `edit`, and
 * its `write_file` records the same patch (or why it recorded none) as `write`;
 * a `write_file` from older sessions has neither. Both report
 * `changed: false` for a file that already held the content. Step's
 * `apply_patch` changes several files in one call, so it contributes one change
 * per file it wrote (`applyPatchChanges`), not one per call.
 */
const FILE_CHANGE_TOOLS: ReadonlySet<string> = new Set(["edit", "write", "edit_file", "write_file", "apply_patch"]);

function toolPath(input: Readonly<Record<string, unknown>>): string | undefined {
	const value = input.path ?? input.file_path;
	return typeof value === "string" && value.trim() ? value : undefined;
}

/**
 * Whether a finished edit/write result records what the call left in the file:
 * a patch, or why it recorded none. A call can fail after its write landed (a
 * cancelled `then_run`, a failure preparing the result) and still carry that
 * record, so `isError` does not answer this; a call that failed before writing
 * records neither, and must not be counted as a change.
 */
function recordsAppliedChange(details: WriteToolDetails & { changed?: unknown }): boolean {
	return typeof details.patch === "string" || details.untracked !== undefined;
}

/** One file of an `apply_patch` result, as the tool records it. */
interface PatchOperationRecord {
	readonly kind?: unknown;
	readonly path?: unknown;
	readonly status?: unknown;
	readonly change?: unknown;
	readonly destinationChange?: unknown;
}

/** One file an `apply_patch` call changed, or the reason its change cannot be shown or undone. */
export interface PatchFileChange {
	readonly path: string;
	readonly details?: WriteToolDetails;
	readonly untracked?: NonNullable<WriteToolDetails["untracked"]> | "unknown";
	/** The operation left this file absent: a delete, or the source of a move. */
	readonly removed?: boolean;
}

/**
 * The file changes of an `apply_patch` result, in patch order.
 *
 * A move is two changes: its source ends absent and its destination starts from
 * nothing, so undoing the turn must restore one and delete the other. The
 * destination is recorded separately for exactly that reason.
 */
export function applyPatchChanges(details: unknown): PatchFileChange[] {
	const operations = (details as { operations?: unknown } | undefined)?.operations;
	if (!Array.isArray(operations)) return [];
	const changes: PatchFileChange[] = [];
	for (const value of operations as PatchOperationRecord[]) {
		// The patch left this file exactly as it was.
		if (value?.status !== "written") continue;
		const path = value.path;
		if (typeof path !== "string" || !path.trim()) continue;
		const record = (value.change ?? {}) as WriteToolDetails;
		const removed = value.kind === "delete" || value.kind === "move";
		changes.push(
			typeof record.patch === "string"
				? { path, details: record, ...(removed ? { removed } : {}) }
				: { path, untracked: record.untracked ?? "unknown", ...(removed ? { removed } : {}) },
		);
		if (value.kind !== "move") continue;
		const destination = (value.destinationChange ?? {}) as WriteToolDetails;
		const destinationPath = (value as { destination?: unknown }).destination;
		if (typeof destinationPath !== "string" || !destinationPath.trim()) continue;
		changes.push(
			typeof destination.patch === "string"
				? { path: destinationPath, details: destination }
				: { path: destinationPath, untracked: destination.untracked ?? "unknown" },
		);
	}
	return changes;
}

/**
 * Why a revert was refused; `path` is the file as the tool call named it.
 * `modified` means the file no longer matches the turn's patches and nothing
 * recorded explains it (a `bash` command, an outside edit); `conflict` means
 * undoing the later turns that changed it first was checked to let this turn
 * undo. Neither writes anything.
 */
export type TurnRevertCode = "busy" | "reverted" | "empty" | "missing" | "conflict" | "modified";

export class TurnRevertError extends Error {
	readonly code: TurnRevertCode;
	readonly path?: string;

	constructor(code: TurnRevertCode, message: string, path?: string) {
		super(message);
		this.code = code;
		this.path = path;
	}
}

/* ── Patches ─────────────────────────────────────────────────────────────── */

export interface Hunk {
	readonly newStart: number;
	readonly oldLines: readonly string[];
	readonly newLines: readonly string[];
	/** The last line of that side has no trailing newline ("\ No newline at end of file"). */
	readonly oldNoEol: boolean;
	readonly newNoEol: boolean;
	/** Unchanged lines at the start and at the end of the hunk. */
	readonly leading: number;
	readonly trailing: number;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

export function parseHunks(patch: string): Hunk[] {
	const lines = patch.split("\n");
	const hunks: Hunk[] = [];
	let index = 0;
	while (index < lines.length) {
		const header = HUNK_HEADER.exec(lines[index] ?? "");
		index += 1;
		if (!header) continue;
		let oldCount = header[2] === undefined ? 1 : Number(header[2]);
		let newCount = header[4] === undefined ? 1 : Number(header[4]);
		const oldLines: string[] = [];
		const newLines: string[] = [];
		let oldNoEol = false;
		let newNoEol = false;
		let last: " " | "-" | "+" | undefined;
		let leading = 0;
		let trailing = 0;
		while (index < lines.length && (oldCount > 0 || newCount > 0 || lines[index]?.startsWith("\\"))) {
			const line = lines[index] ?? "";
			index += 1;
			const marker = line[0];
			if (marker === "\\") {
				if (last === "-" || last === " ") oldNoEol = true;
				if (last === "+" || last === " ") newNoEol = true;
				continue;
			}
			const text = line.slice(1);
			if (marker === " ") {
				if (last === undefined || (last === " " && trailing === leading)) leading += 1;
				trailing += 1;
			} else trailing = 0;
			if (marker === "-") {
				oldLines.push(text);
				oldCount -= 1;
				last = "-";
			} else if (marker === "+") {
				newLines.push(text);
				newCount -= 1;
				last = "+";
			} else {
				oldLines.push(text);
				newLines.push(text);
				oldCount -= 1;
				newCount -= 1;
				last = " ";
			}
		}
		hunks.push({ newStart: Number(header[3]), oldLines, newLines, oldNoEol, newNoEol, leading, trailing });
	}
	return hunks;
}

/** Where `block` sits in `lines` within [0, limit), nearest to `center` first; -1 when absent. */
function locate(lines: readonly string[], block: readonly string[], center: number, limit: number): number {
	const last = limit - block.length;
	const fits = (start: number) => block.every((line, offset) => lines[start + offset] === line);
	for (let distance = 0; center - distance >= 0 || center + distance <= last; distance += 1) {
		if (center - distance >= 0 && center - distance <= last && fits(center - distance)) return center - distance;
		if (distance && center + distance >= 0 && center + distance <= last && fits(center + distance))
			return center + distance;
	}
	return -1;
}

/** `hunk` without up to `fuzz` unchanged lines at each end (GNU patch's fuzz factor). */
function trimmed(hunk: Hunk, fuzz: number): Hunk {
	const head = Math.min(fuzz, hunk.leading);
	// A hunk of context only (never produced by jsdiff) keeps its lines.
	const tail = Math.min(fuzz, hunk.trailing, hunk.oldLines.length - head, hunk.newLines.length - head);
	return {
		...hunk,
		newStart: hunk.newStart + head,
		oldLines: hunk.oldLines.slice(head, hunk.oldLines.length - tail),
		newLines: hunk.newLines.slice(head, hunk.newLines.length - tail),
		leading: hunk.leading - head,
		trailing: hunk.trailing - tail,
	};
}

/**
 * Undo `patch` on `content` (LF line endings). Like `patch -R`, a hunk may
 * have moved because later edits added or removed lines elsewhere, and its
 * unchanged context lines may have been edited since; the lines the patch
 * itself changed must still be there, or this throws.
 */
export function reversePatch(content: string, patch: string): string {
	const lines = content.split("\n");
	const hunks = parseHunks(patch);
	let limit = lines.length;
	// How far the hunks below have moved; the next one up is searched around the same shift.
	let shift = 0;
	for (const original of [...hunks].reverse()) {
		let hunk = original;
		let start = -1;
		for (let fuzz = 0; fuzz <= Math.max(original.leading, original.trailing); fuzz += 1) {
			hunk = trimmed(original, fuzz);
			const expected = (hunk.newLines.length ? hunk.newStart - 1 : hunk.newStart) + shift;
			start = hunk.newLines.length ? locate(lines, hunk.newLines, expected, limit) : Math.min(expected, limit);
			if (start >= 0) break;
		}
		if (start < 0) throw new Error("content changed since the patch");
		shift = start - (hunk.newLines.length ? hunk.newStart - 1 : hunk.newStart);
		lines.splice(start, hunk.newLines.length, ...hunk.oldLines);
		const after = start + hunk.oldLines.length;
		// Only the trailing newline differs between the two sides of the last line.
		if (hunk.oldNoEol && !hunk.newNoEol && lines[after] === "" && after === lines.length - 1) lines.pop();
		if (hunk.newNoEol && !hunk.oldNoEol && after === lines.length) lines.push("");
		limit = start;
	}
	return lines.join("\n");
}

/** `patch` with its two sides swapped, so reversing it applies the original forward. */
function invertedPatch(patch: string): string {
	return patch
		.split("\n")
		.map((line) => {
			const header = /^@@ -(\d+(?:,\d+)?) \+(\d+(?:,\d+)?) @@(.*)$/.exec(line);
			if (header) return `@@ -${header[2]} +${header[1]} @@${header[3]}`;
			// The "\ No newline" marker follows its line and keeps applying to it.
			if (line.startsWith("+")) return `-${line.slice(1)}`;
			if (line.startsWith("-")) return `+${line.slice(1)}`;
			return line;
		})
		.join("\n");
}

/** Apply a recorded unified patch forward; throws when the content no longer matches it. */
export function applyPatch(content: string, patch: string): string {
	return reversePatch(content, invertedPatch(patch));
}

/* ── Turns ───────────────────────────────────────────────────────────────── */

type LineEnding = "\r\n" | "\n";

export interface TurnChange {
	readonly toolCallId: string;
	readonly path: string;
	readonly patch: string;
	readonly created: boolean;
	/**
	 * The call left this file absent (`apply_patch` delete, or a move's source). Undoing
	 * starts from the empty file the patch ends at, not from the file on disk.
	 */
	readonly removed?: boolean;
	/** Line ending and BOM of the file a `write` replaced. */
	readonly previous?: { readonly lineEnding: LineEnding; readonly bom: boolean };
}

/** A successful edit/write with no patch to reverse. */
export interface SkippedChange {
	readonly path: string;
	readonly reason: NonNullable<WriteToolDetails["untracked"]> | "unknown";
}

/**
 * A tool call that may have written the workspace without recording what it
 * wrote: a command, a subagent, a workflow, an MCP or plugin tool, or an
 * embedded `then_run`. Restoring the tracked files around one of these leaves
 * the turn half-undone, so a file rollback must be refused instead of offered.
 */
export interface OpaqueWrite {
	readonly toolCallId: string;
	readonly tool: string;
}

export interface TurnChangeSet {
	readonly changes: readonly TurnChange[];
	readonly skipped: readonly SkippedChange[];
}

/**
 * Tools whose result cannot have written the workspace. Anything not listed
 * here — a command, a subagent, a workflow, an MCP server's tool, a tool a
 * plugin registered tomorrow — is treated as a possible unrecorded write: a
 * new read-only tool only costs a refused file rollback, while a new writing
 * tool mistook for read-only would let an undo half-restore a turn.
 */
const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
	// Step's tool profile.
	"read_file",
	"list_directory",
	"find_files",
	"search_files",
	"find_tools",
	"bash_list",
	"bash_kill",
	// The core profile's search and read tools.
	"read",
	"ls",
	"find",
	"fd",
	"git-ls",
	"grep",
	"git-grep",
	// Session state, not workspace files.
	"clarify_user",
	"exit_plan_mode",
	"task_create",
	"task_get",
	"task_list",
	"task_update",
	"create_goal",
	"get_goal",
	"update_goal",
	"cron_create",
	"cron_list",
	"cron_update",
	"cron_delete",
]);

function isUserMessage(entry: SessionEntry): boolean {
	return entry.type === "message" && entry.message.role === "user";
}

/** Edit/write calls of the turn that starts at the user entry `turnId`, in order, that recorded a change. */
export function turnChanges(entries: readonly SessionEntry[], turnId: string): TurnChangeSet {
	const start = entries.findIndex((entry) => entry.id === turnId && isUserMessage(entry));
	const changes: TurnChange[] = [];
	const skipped: SkippedChange[] = [];
	if (start < 0) return { changes, skipped };
	const calls = new Map<string, { name: string; path?: string }>();
	for (const entry of entries.slice(start + 1)) {
		if (isUserMessage(entry)) break;
		if (entry.type !== "message") continue;
		const message = entry.message as {
			role: string;
			content?: unknown;
			toolCallId?: string;
			isError?: boolean;
			details?: unknown;
		};
		if (message.role === "assistant" && Array.isArray(message.content)) {
			for (const part of message.content as Array<Record<string, unknown>>) {
				if (part?.type !== "toolCall") continue;
				const args = (part.arguments ?? {}) as Record<string, unknown>;
				calls.set(String(part.id), { name: String(part.name ?? ""), path: toolPath(args) });
			}
		}
		if (message.role !== "toolResult" || !message.toolCallId) continue;
		const call = calls.get(message.toolCallId);
		if (!call || !FILE_CHANGE_TOOLS.has(call.name)) continue;

		if (call.name === "apply_patch") {
			// One call, one change per file. A call that failed before writing recorded no
			// operation; one that failed after writing still carries what it wrote.
			if (message.isError === true && !Array.isArray((message.details as { operations?: unknown })?.operations)) {
				continue;
			}
			for (const file of applyPatchChanges(message.details)) {
				if (file.details === undefined) {
					skipped.push({ path: file.path, reason: file.untracked ?? "unknown" });
					continue;
				}
				changes.push({
					toolCallId: message.toolCallId,
					path: file.path,
					patch: file.details.patch as string,
					created: file.details.created === true,
					...(file.removed ? { removed: true } : {}),
					...(file.details.previous ? { previous: file.details.previous } : {}),
				});
			}
			continue;
		}

		if (!call.path) continue;
		const details = (message.details ?? {}) as WriteToolDetails & { changed?: unknown };
		// A call that failed before writing recorded nothing; one that failed after
		// writing still carries the change it applied.
		if (message.isError === true && !recordsAppliedChange(details)) continue;
		// Step's write_file left a file that already held the content untouched.
		if (details.changed === false) continue;
		if (typeof details.patch !== "string") {
			skipped.push({ path: call.path, reason: details.untracked ?? "unknown" });
			continue;
		}
		const write = call.name === "write" || call.name === "write_file";
		changes.push({
			toolCallId: message.toolCallId,
			path: call.path,
			patch: details.patch,
			created: write && details.created === true,
			...(write && details.previous ? { previous: details.previous } : {}),
		});
	}
	return { changes, skipped };
}

/**
 * The turn's calls that may have written the workspace without recording what
 * they wrote. Decided by allowlist, not by naming the writers: a command, another
 * agent, a workflow, an MCP server's tool and a plugin's tool all qualify, and so
 * does an untracked edit/write or one whose embedded `then_run` executed.
 * Reversing the turn's recorded patches around one of these leaves the rest of
 * its writes in place, so a caller that restores files must refuse instead.
 */
export function opaqueWrites(entries: readonly SessionEntry[], turnId: string): OpaqueWrite[] {
	const start = entries.findIndex((entry) => entry.id === turnId && isUserMessage(entry));
	const opaque: OpaqueWrite[] = [];
	if (start < 0) return opaque;
	const calls = new Map<string, string>();
	for (const entry of entries.slice(start + 1)) {
		if (isUserMessage(entry)) break;
		if (entry.type !== "message") continue;
		const message = entry.message as {
			role: string;
			content?: unknown;
			toolCallId?: string;
			details?: unknown;
		};
		if (message.role === "assistant" && Array.isArray(message.content)) {
			for (const part of message.content as Array<Record<string, unknown>>) {
				if (part?.type !== "toolCall") continue;
				calls.set(String(part.id), String(part.name ?? ""));
			}
		}
		if (message.role !== "toolResult" || !message.toolCallId) continue;
		const tool = calls.get(message.toolCallId);
		if (!tool) continue;
		const details = (message.details ?? {}) as { execution?: unknown; thenRun?: unknown };
		// An `edit`/`write` is covered by its own patch (or its `skipped` reason)
		// unless it also ran a command. Every other tool is decided by allowlist:
		// anything not known to be read-only may have written the workspace — a
		// command, another agent, a workflow, an MCP or plugin tool.
		const tracked = FILE_CHANGE_TOOLS.has(tool);
		const ranCommand = details.execution !== undefined || details.thenRun !== undefined;
		if (ranCommand || (!tracked && !READ_ONLY_TOOLS.has(tool))) {
			opaque.push({ toolCallId: message.toolCallId, tool });
		}
	}
	return opaque;
}

export interface RevertFile {
	/** The path the revert reads and writes: the first one a change named it by. */
	absolute: string;
	/** LF, without BOM: the view the patches were made against. */
	content: string;
	lineEnding: LineEnding;
	bom: boolean;
	deleted: boolean;
}

/**
 * The same file however a path names it: `a.txt` and `A.txt` on a
 * case-insensitive disk, a symlink and its target. Two paths that would be
 * planned separately overwrite each other's result. A path that does not
 * exist keys as itself; the revert refuses it as `missing`.
 */
export async function turnFileKey(absolute: string): Promise<string> {
	try {
		const { dev, ino } = await stat(absolute, { bigint: true });
		return `${dev}:${ino}`;
	} catch {
		return absolute;
	}
}

/** A file's text as a revert sees it; `undefined` when it cannot be read. */
export type ReadText = (absolute: string, key: string) => Promise<string | undefined>;

export async function readTextFile(absolute: string): Promise<string | undefined> {
	try {
		return await readFile(absolute, "utf8");
	} catch {
		// Unreadable counts as gone: the revert refuses it as `missing` and writes nothing.
		return undefined;
	}
}

/** The text a planned file is written back as. */
export function revertedText(file: RevertFile): string {
	const text = restoreLineEndings(file.content, file.lineEnding);
	return file.bom ? `\uFEFF${text}` : text;
}

/**
 * What reverting `changes` would leave, file by file, read through `read`;
 * nothing is written. Throws `modified` when a file no longer matches the
 * patches and `missing` when one is gone. A file is deleted only when
 * reversing reaches the `write` that created it with nothing left, and the
 * turn has no unpatched change to the same path: `created` says the file was
 * absent before that one write, and an unrecorded change to the path leaves
 * open what was there before the turn. Files are keyed by `turnFileKey`.
 */
export async function planTurnRevert(
	changes: readonly TurnChange[],
	skipped: readonly SkippedChange[],
	cwd: string,
	read: ReadText,
): Promise<Map<string, RevertFile>> {
	if (!changes.length) throw new TurnRevertError("empty", "This turn has no file changes that can be reverted");
	const unpatched = new Set(await Promise.all(skipped.map((change) => turnFileKey(resolveToCwd(change.path, cwd)))));
	const files = new Map<string, RevertFile>();
	for (const change of [...changes].reverse()) {
		const absolute = resolveToCwd(change.path, cwd);
		const key = await turnFileKey(absolute);
		const mismatch = () =>
			new TurnRevertError("modified", `${change.path} no longer matches this turn's changes`, change.path);
		let file = files.get(key);
		if (!file) {
			const raw = await read(absolute, key);
			// A file this turn's own patch removed is gone on purpose: the patch ends at
			// the empty file, which is what reversing it starts from.
			if (raw === undefined && change.removed !== true) {
				throw new TurnRevertError("missing", `${change.path} no longer exists`, change.path);
			}
			const bom = raw?.startsWith("\uFEFF") === true;
			const text = raw === undefined ? "" : bom ? raw.slice(1) : raw;
			file = { absolute, content: normalizeToLF(text), lineEnding: detectLineEnding(text), bom, deleted: false };
			files.set(key, file);
		}
		// A change from before the file was recreated: what it held in between was not recorded.
		if (file.deleted) throw mismatch();
		try {
			file.content = reversePatch(file.content, change.patch);
		} catch {
			throw mismatch();
		}
		if (change.created) {
			if (file.content !== "" || unpatched.has(key)) throw mismatch();
			file.deleted = true;
		} else if (change.previous) {
			// A write replaced the whole file, line endings and BOM included.
			file.lineEnding = change.previous.lineEnding;
			file.bom = change.previous.bom;
		}
	}
	return files;
}

/**
 * Reverse-apply a turn's changes. Every file is computed first, and a refusal
 * (`TurnRevertError`) writes nothing. A failure while writing is passed on
 * unchanged; files written before it stay written. Returns the absolute paths
 * touched.
 */
export async function revertTurnChanges(
	changes: readonly TurnChange[],
	cwd: string,
	skipped: readonly SkippedChange[] = [],
): Promise<string[]> {
	const files = [...(await planTurnRevert(changes, skipped, cwd, readTextFile)).values()];
	await writeRevertedFiles(files);
	return files.map((file) => file.absolute);
}

/** Write (or delete) every planned file; returns the absolute paths touched. */
export async function writeRevertedFiles(files: readonly RevertFile[]): Promise<string[]> {
	for (const file of files) {
		if (file.deleted) {
			await unlink(file.absolute).catch((error: NodeJS.ErrnoException) => {
				if (error.code !== "ENOENT") throw error;
			});
		} else await writeFileAtomic(file.absolute, revertedText(file));
	}
	return files.map((file) => file.absolute);
}
