import { realpath } from "node:fs/promises";
import { resolve } from "node:path";

const fileMutationQueues = new Map<string, Promise<void>>();
let registrationQueue = Promise.resolve();

function isMissingPathError(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		(error.code === "ENOENT" || error.code === "ENOTDIR")
	);
}

async function getMutationQueueKey(filePath: string): Promise<string> {
	const resolvedPath = resolve(filePath);
	try {
		return await realpath(resolvedPath);
	} catch (error) {
		if (isMissingPathError(error)) {
			return resolvedPath;
		}
		throw error;
	}
}

/**
 * Serialize file mutation operations targeting the same file.
 * Operations for different files still run in parallel.
 */
export function withFileMutationQueue<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
	return withFileMutationQueues([filePath], fn);
}

/**
 * Run `fn` while holding the mutation queue of every file in `filePaths`.
 *
 * A change that spans several files must not interleave with a write to any of
 * them. Taking the queues one by one could deadlock two such changes that name
 * the same files in a different order. All of them are joined in one
 * registration step instead; registrations run one at a time, so every pair of
 * callers waits in the same direction on each file they share.
 */
export async function withFileMutationQueues<T>(filePaths: readonly string[], fn: () => Promise<T>): Promise<T> {
	const registration = registrationQueue.then(async () => {
		const keys = [...new Set(await Promise.all(filePaths.map(getMutationQueueKey)))];

		let releaseNext!: () => void;
		const nextQueue = new Promise<void>((resolveQueue) => {
			releaseNext = resolveQueue;
		});
		const joined = keys.map((key) => {
			const currentQueue = fileMutationQueues.get(key) ?? Promise.resolve();
			const chainedQueue = currentQueue.then(() => nextQueue);
			fileMutationQueues.set(key, chainedQueue);
			return { key, currentQueue, chainedQueue };
		});

		return { joined, releaseNext };
	});
	registrationQueue = registration.then(
		() => undefined,
		() => undefined,
	);

	const { joined, releaseNext } = await registration;
	await Promise.all(joined.map((queue) => queue.currentQueue));
	try {
		return await fn();
	} finally {
		releaseNext();
		for (const { key, chainedQueue } of joined) {
			if (fileMutationQueues.get(key) === chainedQueue) {
				fileMutationQueues.delete(key);
			}
		}
	}
}
