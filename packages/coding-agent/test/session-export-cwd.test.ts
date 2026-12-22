import { existsSync, linkSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { exportSessionToJsonl } from "../src/core/session-export.ts";
import { getDefaultSessionDir, SessionManager } from "../src/core/session-manager.ts";

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "step-export-"));
	tempDirs.push(dir);
	return dir;
}

describe("exportSessionToJsonl output base", () => {
	test("a relative output path lands in the session working directory", () => {
		const sessionCwd = makeTempDir();
		const sessionManager = SessionManager.create(sessionCwd, getDefaultSessionDir(sessionCwd, sessionCwd));

		const written = exportSessionToJsonl(sessionManager, "out.jsonl");

		expect(written).toBe(resolve(sessionCwd, "out.jsonl"));
		expect(existsSync(written)).toBe(true);
		const header = JSON.parse(readFileSync(written, "utf-8").split("\n")[0]);
		expect(header.cwd).toBe(resolve(sessionCwd));
	});

	test("an absolute output path is honoured as-is", () => {
		const sessionCwd = makeTempDir();
		const elsewhere = makeTempDir();
		const target = join(elsewhere, "custom.jsonl");
		const sessionManager = SessionManager.create(sessionCwd, getDefaultSessionDir(sessionCwd, sessionCwd));

		const written = exportSessionToJsonl(sessionManager, target);

		expect(written).toBe(resolve(target));
		expect(existsSync(target)).toBe(true);
	});

	test("preserves runtime date context across export and reopen", () => {
		const sessionCwd = makeTempDir();
		const sessionManager = SessionManager.create(sessionCwd, getDefaultSessionDir(sessionCwd, sessionCwd));
		expect(sessionManager.getHeader()?.dateContext).toBe("runtime");

		const written = exportSessionToJsonl(sessionManager, "out.jsonl");
		const header = JSON.parse(readFileSync(written, "utf-8").split("\n")[0]);
		expect(header.dateContext).toBe("runtime");

		const reopened = SessionManager.open(written);
		expect(reopened.getHeader()?.dateContext).toBe("runtime");
	});

	test("preserves the frozen legacy prompt date across export and reopen", () => {
		const sessionCwd = makeTempDir();
		const sessionManager = SessionManager.create(sessionCwd, getDefaultSessionDir(sessionCwd, sessionCwd));
		const sourceHeader = sessionManager.getHeader()!;
		delete sourceHeader.dateContext;
		sourceHeader.timestamp = "2026-12-07T06:00:00.000Z";

		const written = exportSessionToJsonl(sessionManager, "out.jsonl");
		const header = JSON.parse(readFileSync(written, "utf-8").split("\n")[0]);
		expect(header).not.toHaveProperty("dateContext");
		expect(header.systemPromptDate).toBe("2026-12-07");

		const reopened = SessionManager.open(written);
		expect(reopened.getSystemPromptDate()).toBe("2026-12-07");
	});

	test("refuses to overwrite the source session file", () => {
		const sessionCwd = makeTempDir();
		const sessionManager = SessionManager.create(sessionCwd, getDefaultSessionDir(sessionCwd, sessionCwd));
		sessionManager.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		const sessionFile = sessionManager.getSessionFile()!;
		const original = readFileSync(sessionFile, "utf8");
		expect(() => exportSessionToJsonl(sessionManager, sessionFile)).toThrow(/Refusing to overwrite/);
		expect(readFileSync(sessionFile, "utf8")).toBe(original);
	});

	test("refuses to overwrite a hardlink to the source session file", () => {
		const sessionCwd = makeTempDir();
		const sessionManager = SessionManager.create(sessionCwd, getDefaultSessionDir(sessionCwd, sessionCwd));
		sessionManager.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		const sessionFile = sessionManager.getSessionFile()!;
		const hardlink = join(sessionCwd, "hardlink.jsonl");
		linkSync(sessionFile, hardlink);
		const original = readFileSync(sessionFile, "utf8");
		expect(() => exportSessionToJsonl(sessionManager, hardlink)).toThrow(/Refusing to overwrite/);
		expect(readFileSync(sessionFile, "utf8")).toBe(original);
	});
});
