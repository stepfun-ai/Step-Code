// Regression: an in-place write that failed on a full disk left the original file empty.
import {
	chmod,
	link,
	lstat,
	mkdtemp,
	open,
	readdir,
	readFile,
	readlink,
	realpath,
	rename,
	rm,
	stat,
	symlink,
	unlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AtomicWriteFileSystem, writeFileAtomic, writeFileAtomicWith } from "../src/core/tools/atomic-write.ts";

function enospc(): NodeJS.ErrnoException {
	return Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
}

/** Real filesystem calls, with `overrides` replacing some of them. */
function filesystemWith(overrides: Partial<AtomicWriteFileSystem>): AtomicWriteFileSystem {
	return {
		realpath: (target) => realpath(target),
		lstat: (target) => lstat(target),
		stat: (target) => stat(target),
		open: (target, flags, mode) => open(target, flags, mode),
		chmod: (target, mode) => chmod(target, mode),
		rename: (from, to) => rename(from, to),
		unlink: (target) => unlink(target),
		writeFile: (target, content) => writeFile(target, content),
		platform: process.platform,
		...overrides,
	};
}

describe("writeFileAtomic", () => {
	let root: string;

	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "step-atomic-write-"));
	});

	afterEach(async () => {
		await rm(root, { recursive: true, force: true });
	});

	it("creates a new file", async () => {
		const file = join(root, "new.txt");
		await writeFileAtomic(file, "hello\n");
		expect(await readFile(file, "utf8")).toBe("hello\n");
		expect(await readdir(root)).toEqual(["new.txt"]);
	});

	it.skipIf(process.platform === "win32")("keeps the permission bits of the replaced file", async () => {
		const file = join(root, "script.sh");
		await writeFile(file, "#!/bin/sh\necho old\n");
		await chmod(file, 0o755);
		await writeFileAtomic(file, "#!/bin/sh\necho new\n");
		expect(await readFile(file, "utf8")).toBe("#!/bin/sh\necho new\n");
		expect((await stat(file)).mode & 0o7777).toBe(0o755);
	});

	it.skipIf(process.platform === "win32")("writes through a symbolic link and keeps the link", async () => {
		const target = join(root, "target.txt");
		const linkPath = join(root, "link.txt");
		await writeFile(target, "old\n");
		await symlink(target, linkPath);
		await writeFileAtomic(linkPath, "new\n");
		expect((await lstat(linkPath)).isSymbolicLink()).toBe(true);
		expect(await readlink(linkPath)).toBe(target);
		expect(await readFile(target, "utf8")).toBe("new\n");
		expect((await readdir(root)).sort()).toEqual(["link.txt", "target.txt"]);
	});

	it("writes a hard-linked file in place so every link sees the new content", async () => {
		const first = join(root, "first.txt");
		const second = join(root, "second.txt");
		await writeFile(first, "old\n");
		await link(first, second);
		await writeFileAtomic(first, "new\n");
		expect(await readFile(second, "utf8")).toBe("new\n");
	});

	it("keeps the original content and leaves no temporary file when the write fails", async () => {
		const file = join(root, "data.txt");
		await writeFile(file, "original\n");
		const fs = filesystemWith({
			open: async (target, flags, mode) => {
				const handle = await open(target, flags, mode);
				handle.writeFile = async () => {
					throw enospc();
				};
				return handle;
			},
		});
		await expect(writeFileAtomicWith(fs, file, "replacement\n")).rejects.toThrow("ENOSPC");
		expect(await readFile(file, "utf8")).toBe("original\n");
		expect(await readdir(root)).toEqual(["data.txt"]);
	});

	it("keeps the original content and leaves no temporary file when the rename fails", async () => {
		const file = join(root, "data.txt");
		await writeFile(file, "original\n");
		const fs = filesystemWith({
			rename: async () => {
				throw enospc();
			},
		});
		await expect(writeFileAtomicWith(fs, file, "replacement\n")).rejects.toThrow("ENOSPC");
		expect(await readFile(file, "utf8")).toBe("original\n");
		expect(await readdir(root)).toEqual(["data.txt"]);
	});

	it("does not fall back to an in-place write when the temporary file cannot be created for lack of space", async () => {
		const file = join(root, "data.txt");
		await writeFile(file, "original\n");
		let inPlace = false;
		const fs = filesystemWith({
			open: async () => {
				throw enospc();
			},
			writeFile: async () => {
				inPlace = true;
			},
		});
		await expect(writeFileAtomicWith(fs, file, "replacement\n")).rejects.toThrow("ENOSPC");
		expect(inPlace).toBe(false);
		expect(await readFile(file, "utf8")).toBe("original\n");
	});

	it("falls back to an in-place write when the directory refuses new files", async () => {
		const file = join(root, "data.txt");
		await writeFile(file, "original\n");
		const fs = filesystemWith({
			open: async () => {
				throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
			},
		});
		await writeFileAtomicWith(fs, file, "replacement\n");
		expect(await readFile(file, "utf8")).toBe("replacement\n");
	});
});
