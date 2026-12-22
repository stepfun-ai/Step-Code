import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	removeSessionToolArtifacts,
	SPOOL_RETENTION_MS,
	spoolFilePath,
	sweepExpiredSpoolFiles,
} from "../src/core/tools/spool-files.ts";

// Regression: command logs stayed in the temp directory after their session was deleted.
const cleanup: string[] = [];
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

function spool(): string {
	const path = spoolFilePath("step-bash");
	cleanup.push(path);
	return path;
}

function toolResult(text: string, details?: Record<string, unknown>) {
	return JSON.stringify({
		type: "message",
		id: "e",
		message: { role: "toolResult", toolCallId: "c", toolName: "bash", content: [{ type: "text", text }], details },
	});
}

async function sessionDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "step-spool-session-"));
	cleanup.push(dir);
	return dir;
}

describe("removeSessionToolArtifacts", () => {
	it("removes the spool logs and retained output a deleted session references", async () => {
		const dir = await sessionDir();
		const bySpoolDetails = spool();
		const byNotice = spool();
		const userBash = spool();
		await mkdir(join(dir, "tool-output"));
		const retained = join(dir, "tool-output", `tool-${"a".repeat(32)}.txt`);
		for (const path of [bySpoolDetails, byNotice, userBash, retained]) await writeFile(path, "output");
		const sessionFile = join(dir, "session.jsonl");
		await writeFile(
			sessionFile,
			[
				JSON.stringify({ type: "session", id: "s" }),
				toolResult(`1\n2\n\n[Showing lines 1-2 of 60000. Full output: ${bySpoolDetails}]`, {
					fullOutputPath: bySpoolDetails,
				}),
				toolResult(`tail\n\n[Full output: ${byNotice}]`),
				toolResult(`head\n\n[Full output: ${JSON.stringify(retained)}]`),
				JSON.stringify({ type: "message", message: { role: "bashExecution", fullOutputPath: userBash } }),
			].join("\n"),
		);

		expect(await removeSessionToolArtifacts(sessionFile)).toBe(4);
		for (const path of [bySpoolDetails, byNotice, userBash, retained]) expect(existsSync(path)).toBe(false);
	});

	it("never removes a path the product did not create there", async () => {
		const dir = await sessionDir();
		const foreign = join(dir, "step-bash-0123456789abcdef.log");
		const named = join(tmpdir(), `notes-${Date.now()}.log`);
		cleanup.push(named);
		for (const path of [foreign, named]) await writeFile(path, "keep");
		const sessionFile = join(dir, "session.jsonl");
		await writeFile(
			sessionFile,
			[
				toolResult(`[Full output: ${foreign}]`, { fullOutputPath: named }),
				toolResult("Full output: ../../etc/hosts"),
			].join("\n"),
		);

		expect(await removeSessionToolArtifacts(sessionFile)).toBe(0);
		expect(existsSync(foreign)).toBe(true);
		expect(existsSync(named)).toBe(true);
	});

	it("tolerates a missing session file", async () => {
		expect(await removeSessionToolArtifacts(join(await sessionDir(), "gone.jsonl"))).toBe(0);
	});
});

describe("sweepExpiredSpoolFiles", () => {
	it("removes only owned logs older than the retention window", async () => {
		const dir = await sessionDir();
		const old = join(dir, "step-powershell-00112233445566aa.log");
		const fresh = join(dir, "step-bash-00112233445566bb.log");
		const other = join(dir, "other-00112233445566cc.log");
		for (const path of [old, fresh, other]) await writeFile(path, "x");
		const past = new Date(Date.now() - SPOOL_RETENTION_MS - 60_000);
		await utimes(old, past, past);
		await utimes(other, past, past);

		expect(await sweepExpiredSpoolFiles(Date.now(), dir)).toBe(1);
		expect(existsSync(old)).toBe(false);
		expect(existsSync(fresh)).toBe(true);
		expect(existsSync(other)).toBe(true);
	});
});
