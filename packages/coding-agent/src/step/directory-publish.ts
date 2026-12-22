import { cp, lstat, rename, rm } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

/**
 * Windows returns EPERM/EBUSY when antivirus, OneDrive or an indexer still holds
 * a freshly written directory. A rename needs delete access that such a handle
 * may not share; retry briefly, then copy so a read lock cannot wedge every
 * runtime or resource install. The copy is a last resort, not the normal publish.
 */
const PUBLISH_RENAME_RETRY_DELAYS_MS = [100, 200, 400, 800, 1_200, 1_600, 2_000, 2_000] as const;

function isRetryableRename(error: unknown): boolean {
	if (!(error instanceof Error) || !("code" in error)) return false;
	return error.code === "EPERM" || error.code === "EBUSY" || error.code === "EACCES";
}

export interface DirectoryPublishOptions {
	readonly rename?: (source: string, destination: string) => Promise<void>;
	readonly wait?: (milliseconds: number) => Promise<void>;
	readonly copy?: (source: string, destination: string) => Promise<void>;
	readonly remove?: (path: string) => Promise<void>;
}

/** Publish an already-written directory at an absent destination, tolerating a Windows delete lock. */
export async function publishDirectory(
	source: string,
	destination: string,
	signal?: AbortSignal,
	options: DirectoryPublishOptions = {},
): Promise<void> {
	const move = options.rename ?? ((from, to) => rename(from, to));
	const wait = options.wait ?? ((milliseconds) => delay(milliseconds, undefined, { signal }));
	const copy = options.copy ?? ((from, to) => cp(from, to, { recursive: true, errorOnExist: true, force: false }));
	const remove = options.remove ?? ((path) => rm(path, { recursive: true, force: true }));
	for (let attempt = 0; ; attempt++) {
		try {
			await move(source, destination);
			return;
		} catch (error) {
			if (!isRetryableRename(error)) throw error;
			if (attempt < PUBLISH_RENAME_RETRY_DELAYS_MS.length) {
				signal?.throwIfAborted();
				await wait(PUBLISH_RENAME_RETRY_DELAYS_MS[attempt]);
				continue;
			}
			signal?.throwIfAborted();
			// Never let the fallback claim a destination another process owns.
			if (await lstat(destination).catch(() => undefined)) throw error;
			try {
				await copy(source, destination);
				await remove(source).catch(() => undefined);
				return;
			} catch {
				await remove(destination).catch(() => undefined);
				throw error;
			}
		}
	}
}
