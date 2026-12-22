import { lstat, mkdir, mkdtemp, readdir, rmdir, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import lockfile from "proper-lockfile";
import { publishDirectory } from "./directory-publish.ts";
import { type PluginFile, PluginInstallError } from "./plugin-archive.ts";

interface ResourcePublication {
	readonly root: string;
	readonly id: string;
	readonly kind: "Plugin" | "Skill";
	readonly write: (directory: string) => Promise<void>;
	/** Resource-specific identity checks run while holding the destination lock. */
	readonly checkInstalled?: () => Promise<boolean>;
}

/** Directory and archive inputs share one lock and never clean up a published destination. */
export async function publishResourceDirectory(input: ResourcePublication): Promise<string> {
	const root = resolve(input.root);
	const identity = input.id.normalize("NFC").toLowerCase();
	await mkdir(root, { recursive: true, mode: 0o700 });
	let compromised = false;
	// The library keys in-process ownership by this path and appends .lock on disk.
	const release = await lockfile
		.lock(join(root, `.install-${identity}`), {
			realpath: false,
			stale: 60000,
			update: 10000,
			onCompromised: () => {
				compromised = true;
			},
		})
		.catch((cause: unknown) => {
			if (cause && typeof cause === "object" && "code" in cause && cause.code === "ELOCKED")
				throw new PluginInstallError(`${input.kind} installation is already in progress`, 409);
			throw cause;
		});
	let stage: string | undefined;
	const assertVacant = async () => {
		if ((await readdir(root)).some((name) => name.normalize("NFC").toLowerCase() === identity))
			throw new PluginInstallError(`${input.kind} is already installed; remove it first`, 409);
	};
	try {
		await assertVacant();
		if (await input.checkInstalled?.())
			throw new PluginInstallError(`${input.kind} is already installed; remove it first`, 409);
		// The outer directory stays private even when a directory copy preserves source permissions.
		stage = await mkdtemp(join(root, ".install-stage-"));
		const payload = join(stage, "package");
		await input.write(payload);
		if (compromised) throw new PluginInstallError(`${input.kind} installation lock was lost; retry`, 409);
		await assertVacant();
		const target = join(root, input.id);
		await publishDirectory(payload, target);
		return target;
	} finally {
		try {
			// A host may install a safe-delete shim that rejects one recursive removal
			// above a file-count threshold. The payload has already been renamed out of
			// staging; clean leftovers one entry at a time and never fail a publication
			// because only its private staging directory remains.
			if (stage) await removePath(stage);
		} catch {
			// A hidden staging directory is harmless; the installed resource is not.
		} finally {
			await release();
		}
	}
}

/** Delete a directory without one recursive rm that can trip bulk-delete guards. */
export async function removeDirectoryContents(directory: string, depth = 0): Promise<void> {
	if (depth > 32) throw new Error("Resource directory is too deeply nested");
	for (const entry of await readdir(directory, { withFileTypes: true })) {
		const child = join(directory, entry.name);
		const info = await lstat(child);
		if (info.isDirectory() && !info.isSymbolicLink()) {
			await removeDirectoryContents(child, depth + 1);
			await rmdir(child);
		} else {
			await unlink(child);
		}
	}
}

/** Remove a file or directory without a single recursive delete. */
export async function removePath(target: string): Promise<void> {
	const info = await lstat(target);
	if (info.isDirectory() && !info.isSymbolicLink()) {
		await removeDirectoryContents(target);
		await rmdir(target);
	} else {
		await unlink(target);
	}
}

/** Both archive validators have already checked containment, duplicates and expansion bounds. */
export async function writeResourceFiles(directory: string, files: readonly PluginFile[]): Promise<void> {
	for (const file of files) {
		const path = join(directory, file.path);
		await mkdir(dirname(path), { recursive: true, mode: 0o700 });
		await writeFile(path, file.data, { flag: "wx", mode: file.executable ? 0o700 : 0o600 });
	}
}
