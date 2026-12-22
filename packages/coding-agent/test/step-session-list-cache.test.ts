import { appendFile, mkdir, mkdtemp, readFile, rm, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { openSessionIndex } from "../src/core/session-index/client.ts";
import type { SessionIndex } from "../src/core/session-index/types.ts";
import {
	createStepSessionListCache,
	listAllStepSessions,
	readSessionIndexListSeed,
	type StepSessionListSeed,
} from "../src/step/session.ts";

const roots: string[] = [];

afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function header(id: string, cwd: string, timestamp: string): string {
	return `${JSON.stringify({ type: "session", version: 3, id, timestamp, cwd })}\n`;
}

function userMessage(id: string, parentId: string | null, text: string, timestamp: string): string {
	return `${JSON.stringify({
		type: "message",
		id,
		parentId,
		timestamp,
		message: { role: "user", content: [{ type: "text", text }], timestamp: Date.parse(timestamp) },
	})}\n`;
}

async function fixture(): Promise<{ agentDir: string; first: string; second: string }> {
	const root = await mkdtemp(join(tmpdir(), "step-session-list-cache-"));
	roots.push(root);
	const agentDir = join(root, ".stepcode", "agent");
	const projectA = join(agentDir, "sessions", "--project-a--");
	const projectB = join(agentDir, "sessions", "--project-b--");
	await Promise.all([mkdir(projectA, { recursive: true }), mkdir(projectB, { recursive: true })]);
	const first = join(projectA, "2026-11-01T00-00-00-000Z_first.jsonl");
	const second = join(projectB, "2026-11-02T00-00-00-000Z_second.jsonl");
	await writeFile(
		first,
		header("first", "/project-a", "2026-11-01T00:00:00.000Z") +
			userMessage("m1", null, "hello first", "2026-11-01T00:00:01.000Z"),
	);
	await writeFile(
		second,
		header("second", "/project-b", "2026-11-02T00:00:00.000Z") +
			userMessage("m1", null, "hello second", "2026-11-02T00:00:01.000Z"),
	);
	await writeFile(join(projectA, "notes.txt"), "not a session");
	return { agentDir, first, second };
}

describe("createStepSessionListCache", () => {
	test("lists the same rows as listAllStepSessions, without the message text", async () => {
		const { agentDir } = await fixture();
		const cache = createStepSessionListCache({ agentDir, recursive: true });
		const expected = (await listAllStepSessions({ agentDir, recursive: true })).map(
			({ allMessagesText: _text, ...row }) => row,
		);
		const rows = await cache.list();
		expect(rows).toEqual(expected);
		expect(rows.map((row) => row.id)).toEqual(["second", "first"]);
		expect(rows.some((row) => "allMessagesText" in row)).toBe(false);
	});

	test("rereads only files that changed, and forgets removed ones", async () => {
		const { agentDir, first, second } = await fixture();
		const cache = createStepSessionListCache({ agentDir, recursive: true });
		// A whole-second time survives utimes exactly, so the rewrite below can restore it.
		const fixedTime = new Date("2026-11-02T00:00:05.000Z");
		await utimes(second, fixedTime, fixedTime);
		await cache.list();

		// Same size and modification time: the cached row is kept, so the new text is not read.
		const original = await readFile(second, "utf8");
		await writeFile(second, original.replace("hello second", "HELLO SECOND"));
		await utimes(second, fixedTime, fixedTime);
		expect((await cache.list()).find((row) => row.id === "second")?.firstMessage).toBe("hello second");

		await appendFile(first, userMessage("m2", "m1", "again", "2026-11-03T00:00:00.000Z"));
		expect((await cache.list()).map((row) => [row.id, row.messageCount])).toEqual([
			["first", 2],
			["second", 1],
		]);

		await unlink(second);
		expect((await cache.list()).map((row) => row.id)).toEqual(["first"]);
	});

	test("calls made during a refresh share the next one, which sees files written before them", async () => {
		const { agentDir, first } = await fixture();
		const cache = createStepSessionListCache({ agentDir, recursive: true });
		const running = cache.list();
		await appendFile(first, userMessage("m2", "m1", "during", "2026-11-03T00:00:00.000Z"));
		const later = [cache.list(), cache.list(), cache.list()];
		const [, ...afterWrite] = await Promise.all([running, ...later]);
		expect(afterWrite[0]).toBe(afterWrite[1]);
		expect(afterWrite[1]).toBe(afterWrite[2]);
		expect(afterWrite[0]?.find((row) => row.id === "first")?.messageCount).toBe(2);
	});

	test("a seed row is used while its file is unchanged; a changed, unseeded or failed seed reads the file", async () => {
		const { agentDir, first, second } = await fixture();
		const reference = createStepSessionListCache({ agentDir, recursive: true });
		const rows = await reference.list();
		const fingerprint = async (path: string) => {
			const stats = await stat(path, { bigint: true });
			return { size: Number(stats.size), mtimeMs: Number(stats.mtimeMs) };
		};
		// Rows marked so the test can tell a seeded row from a parsed one.
		const marked = async (path: string): Promise<StepSessionListSeed> => {
			const info = rows.find((row) => row.path === path)!;
			return { path, ...(await fingerprint(path)), info: { ...info, firstMessage: "from the index" } };
		};
		const removed = join(agentDir, "sessions", "--project-a--", "gone.jsonl");
		let calls = 0;
		const cache = createStepSessionListCache({
			agentDir,
			recursive: true,
			seed: async () => {
				calls += 1;
				const stale = await marked(second);
				return [
					await marked(first),
					// Recorded before the file grew: the file is read instead.
					{ ...stale, size: stale.size - 1 },
					// A file that no longer exists is not listed.
					{ ...stale, path: removed },
				];
			},
		});
		const seeded = await cache.list();
		expect(seeded.map((row) => [row.id, row.firstMessage])).toEqual([
			["second", "hello second"],
			["first", "from the index"],
		]);
		// The seed serves the first refresh only; a change after it is read from the file.
		await appendFile(first, userMessage("m2", "m1", "again", "2026-11-03T00:00:00.000Z"));
		expect((await cache.list()).find((row) => row.id === "first")?.firstMessage).toBe("hello first");
		expect(calls).toBe(1);

		const failing = createStepSessionListCache({
			agentDir,
			recursive: true,
			seed: () => Promise.reject(new Error("index closed")),
		});
		expect((await failing.list()).map((row) => row.id)).toEqual(["first", "second"]);
	});

	test("a cache seeded from a real session index lists exactly what reading every file lists", async () => {
		const { agentDir, first } = await fixture();
		const projectA = join(agentDir, "sessions", "--project-a--");
		// Named, multi-message, child-agent and appended-after-indexing sessions.
		await writeFile(
			join(projectA, "2026-11-03T00-00-00-000Z_named.jsonl"),
			header("named", "/project-a", "2026-11-03T00:00:00.000Z") +
				userMessage("m1", null, "first ask", "2026-11-03T00:00:01.000Z") +
				userMessage("m2", "m1", "second ask", "2026-11-03T00:00:02.000Z") +
				`${JSON.stringify({ type: "session_info", id: "i1", parentId: "m2", timestamp: "2026-11-03T00:00:03.000Z", name: "Named session" })}\n`,
		);
		await writeFile(
			join(projectA, "2026-11-03T00-00-00-000Z_child.jsonl"),
			`${JSON.stringify({ type: "session", version: 3, id: "child", timestamp: "2026-11-03T00:00:00.000Z", cwd: "/project-a", origin: "subagent" })}\n` +
				userMessage("m1", null, "child task", "2026-11-03T00:00:01.000Z"),
		);
		let index: SessionIndex | undefined;
		try {
			index = await openSessionIndex({ agentDir, dbPath: join(agentDir, "index.sqlite") });
			const deadline = Date.now() + 10_000;
			while ((await index.status()).state === "backfilling" || (await index.status()).indexed < 4) {
				if (Date.now() > deadline) throw new Error("the index did not finish its backfill");
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
			// Written after indexing and not reported: its row must come from the file.
			await appendFile(first, userMessage("m2", "m1", "written later", "2026-11-04T00:00:00.000Z"));
			const seed = await readSessionIndexListSeed(index);
			expect(seed?.map((row) => row.info.id).sort()).toEqual(["child", "first", "named", "second"]);
			const seeded = await createStepSessionListCache({ agentDir, recursive: true, seed: async () => seed }).list();
			const read = await createStepSessionListCache({ agentDir, recursive: true }).list();
			expect(seeded).toEqual(read);
			expect(seeded.find((row) => row.id === "first")?.messageCount).toBe(2);
			expect(seeded.find((row) => row.id === "named")?.name).toBe("Named session");
		} finally {
			await index?.close();
		}
	});

	test("a degraded index offers no seed", async () => {
		const degraded = {
			status: async () => ({ state: "degraded" as const, indexed: 0, total: 0, pending: 0, errors: 0 }),
			listSessions: async () => {
				throw new Error("a degraded index must not be listed");
			},
		};
		expect(await readSessionIndexListSeed(degraded)).toBeUndefined();
	});
});
