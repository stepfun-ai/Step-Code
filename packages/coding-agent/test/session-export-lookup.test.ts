import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
	findSessionFileForExport,
	SESSION_EXPORT_LIMITS,
	SessionExportTooLargeError,
} from "../src/core/session-export.ts";
import { getDefaultSessionDir, SessionManager } from "../src/core/session-manager.ts";

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeAgentDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "step-export-lookup-"));
	tempDirs.push(dir);
	return dir;
}

describe("session export lookup", () => {
	test("finds a normal session in its cwd directory", async () => {
		const agentDir = makeAgentDir();
		const cwd = join(agentDir, "workspace");
		mkdirSync(cwd, { recursive: true });
		const manager = SessionManager.create(cwd, getDefaultSessionDir(cwd, agentDir));
		manager.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		const file = manager.getSessionFile()!;
		expect(await findSessionFileForExport(agentDir, manager.getSessionId())).toBe(file);
	});

	test("bounds the fallback directory scan", async () => {
		const agentDir = makeAgentDir();
		const sessions = join(agentDir, "sessions");
		mkdirSync(sessions, { recursive: true });
		for (let index = 0; index <= SESSION_EXPORT_LIMITS.lookupDirectories; index++) {
			mkdirSync(join(sessions, `dir-${index}`));
		}
		await expect(findSessionFileForExport(agentDir, "missing-session")).rejects.toBeInstanceOf(
			SessionExportTooLargeError,
		);
	});
});
