/**
 * Replace a file's content without a window where the original is gone.
 *
 * `fs.writeFile` truncates the target before writing. When the write then
 * fails (ENOSPC on a full disk, EIO, a killed process) the original content is
 * already lost and the file is left empty or partial. Here the new content is
 * written to a temporary file next to the target, flushed, and renamed over
 * the target; a rename within one directory is atomic, so the target holds
 * either the old content or the new content, never a mix.
 *
 * Kept properties of the target:
 * - A symbolic link stays a link: the real file it points to is replaced.
 * - Permission bits are copied to the temporary file before the rename.
 *
 * Cases where a rename would be wrong or cannot be done, so the target is
 * written in place as before:
 * - A hard-linked file (nlink > 1): a rename would detach this name from the
 *   other links, which would keep the old content.
 * - A target that is not a regular file (a FIFO, a device) or a dangling link.
 * - A directory where no file can be created (EACCES/EPERM) while the target
 *   itself may still be writable.
 * - Windows refusing the rename over a file another process holds open
 *   (EPERM/EBUSY).
 * A full disk is never a reason to fall back: an in-place write would destroy
 * the original.
 */

import { randomBytes } from "node:crypto";
import type { Stats } from "node:fs";
import {
	type FileHandle,
	chmod as fsChmod,
	lstat as fsLstat,
	open as fsOpen,
	realpath as fsRealpath,
	rename as fsRename,
	stat as fsStat,
	unlink as fsUnlink,
	writeFile as fsWriteFile,
} from "node:fs/promises";
import path from "node:path";

/** The filesystem calls an atomic write makes; replaceable in tests to simulate failures. */
export interface AtomicWriteFileSystem {
	realpath(target: string): Promise<string>;
	lstat(target: string): Promise<Stats>;
	stat(target: string): Promise<Stats>;
	open(target: string, flags: string, mode: number): Promise<FileHandle>;
	chmod(target: string, mode: number): Promise<void>;
	rename(from: string, to: string): Promise<void>;
	unlink(target: string): Promise<void>;
	writeFile(target: string, content: string | Uint8Array): Promise<void>;
	platform: NodeJS.Platform;
}

const nodeFileSystem: AtomicWriteFileSystem = {
	realpath: (target) => fsRealpath(target),
	lstat: (target) => fsLstat(target),
	stat: (target) => fsStat(target),
	open: (target, flags, mode) => fsOpen(target, flags, mode),
	chmod: (target, mode) => fsChmod(target, mode),
	rename: (from, to) => fsRename(from, to),
	unlink: (target) => fsUnlink(target),
	writeFile: (target, content) => fsWriteFile(target, content, typeof content === "string" ? "utf8" : undefined),
	platform: process.platform,
};

function errorCode(error: unknown): string | undefined {
	if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
	const code = (error as { code?: unknown }).code;
	return typeof code === "string" ? code : undefined;
}

/** A temporary name in the target's directory; long names are shortened to stay under NAME_MAX. */
function temporaryPath(resolved: string): string {
	const base = path.basename(resolved);
	const stem = Buffer.byteLength(base, "utf8") > 120 ? "stepcode-write" : base;
	return path.join(path.dirname(resolved), `.${stem}.${randomBytes(6).toString("hex")}.tmp`);
}

/**
 * Write `content` (UTF-8 for a string) to `target` atomically. Parent
 * directories must exist. See the module comment for the in-place cases.
 */
export async function writeFileAtomic(target: string, content: string | Uint8Array): Promise<void> {
	return writeFileAtomicWith(nodeFileSystem, target, content);
}

/** {@link writeFileAtomic} over the given filesystem calls. */
export async function writeFileAtomicWith(
	fs: AtomicWriteFileSystem,
	target: string,
	content: string | Uint8Array,
): Promise<void> {
	let resolved = target;
	try {
		resolved = await fs.realpath(target);
	} catch (error) {
		if (errorCode(error) !== "ENOENT") throw error;
		// A dangling link: writing in place creates the file it points to, like
		// `fs.writeFile`; a rename would replace the link with a regular file.
		const link = await fs.lstat(target).catch(() => undefined);
		if (link?.isSymbolicLink()) return fs.writeFile(target, content);
	}

	let mode: number | undefined;
	try {
		const existing = await fs.stat(resolved);
		if (!existing.isFile() || existing.nlink > 1) return fs.writeFile(resolved, content);
		mode = existing.mode & 0o7777;
	} catch (error) {
		if (errorCode(error) !== "ENOENT") throw error;
	}

	const temporary = temporaryPath(resolved);
	let handle: FileHandle;
	try {
		handle = await fs.open(temporary, "wx", mode ?? 0o666);
	} catch (error) {
		const code = errorCode(error);
		if (code === "EACCES" || code === "EPERM") return fs.writeFile(resolved, content);
		throw error;
	}

	try {
		try {
			await handle.writeFile(content, typeof content === "string" ? "utf8" : undefined);
			await handle.sync();
		} finally {
			await handle.close();
		}
		if (mode !== undefined) {
			// The umask may have dropped bits from the creation mode. Best effort:
			// some filesystems (FAT, SMB mounts) reject chmod, and the content matters more.
			await fs.chmod(temporary, mode).catch(() => undefined);
		}
	} catch (error) {
		await fs.unlink(temporary).catch(() => undefined);
		throw error;
	}

	try {
		await fs.rename(temporary, resolved);
	} catch (error) {
		await fs.unlink(temporary).catch(() => undefined);
		const code = errorCode(error);
		if (fs.platform === "win32" && (code === "EPERM" || code === "EBUSY")) {
			return fs.writeFile(resolved, content);
		}
		throw error;
	}
}
