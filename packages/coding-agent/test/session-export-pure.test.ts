import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { renderSessionToHtml } from "../src/core/export-html/index.ts";
import {
	findSessionFileForExport,
	readSessionExportSnapshot,
	SESSION_EXPORT_LIMITS,
	SessionExportTooLargeError,
	serializeSessionToJsonl,
	snapshotSessionForExport,
} from "../src/core/session-export.ts";
import {
	getDefaultSessionDir,
	readSessionSnapshot,
	SessionFileTooLargeError,
	SessionManager,
} from "../src/core/session-manager.ts";
import { createUsageLineage, UsageLineageTooLargeError } from "../src/core/usage-lineage.ts";
import { assistantMsg } from "./utilities.ts";

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeSession(): { sessionManager: SessionManager; sessionFile: string; dir: string } {
	const dir = mkdtempSync(join(tmpdir(), "step-export-pure-"));
	tempDirs.push(dir);
	const sessionManager = SessionManager.create(dir, getDefaultSessionDir(dir, dir));
	sessionManager.appendMessage({ role: "user", content: "hello", timestamp: 1 });
	sessionManager.appendMessage(assistantMsg("world"));
	const sessionFile = sessionManager.getSessionFile();
	if (!sessionFile) throw new Error("Expected a persisted session file");
	return { sessionManager, sessionFile, dir };
}

describe("pure session export APIs", () => {
	test("serializes the current branch without writing another file", () => {
		const { sessionManager, dir } = makeSession();
		const before = readdirSync(dir).sort();
		const content = serializeSessionToJsonl(snapshotSessionForExport(sessionManager));
		const rows = content
			.trimEnd()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(rows[0]).toMatchObject({ type: "session", id: sessionManager.getSessionId(), cwd: dir });
		expect(rows.filter((row) => row.type === "message")).toHaveLength(2);
		expect(readdirSync(dir).sort()).toEqual(before);
	});

	test("renders standalone HTML without writing another file", async () => {
		const { sessionManager, dir } = makeSession();
		const before = readdirSync(dir).sort();
		const html = await renderSessionToHtml(snapshotSessionForExport(sessionManager));
		expect(html).toContain("<!DOCTYPE html>");
		expect(readdirSync(dir).sort()).toEqual(before);
	});

	test("finds the exact session through symlinks and skips child sessions", async () => {
		const { sessionManager, sessionFile } = makeSession();
		const sessionId = sessionManager.getSessionId();
		const sessionDir = dirname(sessionFile);
		const wrongId = `prefix_${sessionId}`;
		await writeFile(
			join(sessionDir, `2026-12-13T00-00-00-000Z_${sessionId}.jsonl`),
			`${JSON.stringify({ type: "session", id: wrongId })}\n`,
		);
		const linkedRoot = mkdtempSync(join(tmpdir(), "step-export-link-"));
		tempDirs.push(linkedRoot);
		const linkedAgent = join(linkedRoot, "agent");
		await mkdir(join(linkedAgent, "sessions"), { recursive: true });
		await symlink(sessionDir, join(linkedAgent, "sessions", "linked"), "dir");
		const found = await findSessionFileForExport(linkedAgent, sessionId);
		expect(found).toBeDefined();
		expect(await realpath(found!)).toBe(await realpath(sessionFile));
		const childId = "subagent-export-child";
		await writeFile(join(sessionDir, `${childId}.jsonl`), `${JSON.stringify({ type: "session", id: childId })}\n`);
		expect(await findSessionFileForExport(dirname(dirname(sessionDir)), childId)).toBeUndefined();
	});

	test("discovers custom file names and skips blank, malformed, and non-header lines", async () => {
		const root = mkdtempSync(join(tmpdir(), "step-export-discovery-"));
		tempDirs.push(root);
		const agentDir = join(root, "agent");
		const sessionDir = join(agentDir, "sessions", "custom");
		await mkdir(sessionDir, { recursive: true });
		await writeFile(
			join(sessionDir, "00-invalid.jsonl"),
			`${JSON.stringify({ type: "message", message: { role: "user", content: "not a header" } })}\n`,
		);
		const customPath = join(sessionDir, "custom-name.jsonl");
		await writeFile(
			customPath,
			`\nnot json\n${JSON.stringify({ type: "session", id: "custom-id", timestamp: "2026-12-13T00:00:00.000Z", cwd: root })}\n`,
		);
		expect(await findSessionFileForExport(agentDir, "custom-id")).toBe(customPath);
	});

	test("reads only complete lines and never repairs the source file", async () => {
		const { sessionFile } = makeSession();
		const original = readFileSync(sessionFile, "utf8");
		const withPartialLine = `${original}{"type":"message"`;
		await writeFile(sessionFile, withPartialLine);
		const snapshot = await readSessionExportSnapshot(sessionFile);
		expect(snapshot?.entries).toHaveLength(2);
		expect(readFileSync(sessionFile, "utf8")).toBe(withPartialLine);
		expect(existsSync(sessionFile)).toBe(true);
	});

	test("keeps a valid final line without a newline and leaves the source untouched", async () => {
		const { sessionFile } = makeSession();
		const withoutNewline = readFileSync(sessionFile, "utf8").trimEnd();
		await writeFile(sessionFile, withoutNewline);
		const snapshot = await readSessionSnapshot(sessionFile);
		expect(snapshot?.entries).toHaveLength(2);
		expect(readFileSync(sessionFile, "utf8")).toBe(withoutNewline);
	});

	test("rejects a parentId cycle instead of blocking the event loop", async () => {
		const { sessionFile } = makeSession();
		const rows = readFileSync(sessionFile, "utf8")
			.trimEnd()
			.split("\n")
			.map((line) => JSON.parse(line));
		rows[1].parentId = rows[2].id;
		rows[2].parentId = rows[1].id;
		await writeFile(sessionFile, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
		await expect(readSessionSnapshot(sessionFile)).rejects.toThrow(/parentId cycle/);
	});

	test("rejects a cycle outside the current branch", async () => {
		const { sessionFile } = makeSession();
		const rows = readFileSync(sessionFile, "utf8")
			.trimEnd()
			.split("\n")
			.map((line) => JSON.parse(line));
		rows[1].parentId = null;
		rows.push({ ...rows[2], id: "off-a", parentId: "off-b" });
		rows.push({ ...rows[2], id: "off-b", parentId: "off-a" });
		await writeFile(sessionFile, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
		await expect(readSessionSnapshot(sessionFile)).rejects.toThrow(/parentId cycle/);
	});

	test("enforces the read byte limit while streaming", async () => {
		const { sessionFile } = makeSession();
		await expect(readSessionSnapshot(sessionFile, 16)).rejects.toBeInstanceOf(SessionFileTooLargeError);
	});

	test("stops lineage growth at the byte budget", () => {
		const { sessionManager } = makeSession();
		sessionManager.appendCustomEntry("step.activity_capabilities", { sessionId: sessionManager.getSessionId() });
		const snapshot = snapshotSessionForExport(sessionManager);
		expect(() =>
			createUsageLineage(
				snapshot.header,
				[...snapshot.entries],
				[...snapshot.branch],
				snapshot.sessionId,
				new Date().toISOString(),
				null,
				1,
			),
		).toThrow(UsageLineageTooLargeError);
	});

	test("counts inline image budget as base64 characters rather than decoded bytes", async () => {
		const { sessionManager } = makeSession();
		const snapshot = snapshotSessionForExport(sessionManager);
		const data = Buffer.alloc(10 * 1024 * 1024).toString("base64");
		const image = {
			type: "image" as const,
			mimeType: "image/png",
			data,
			attachment: { id: `sha256:${"0".repeat(64)}`, bytes: 10 * 1024 * 1024, occurrence: "budget" },
		};
		const entry = {
			...snapshot.entries[0]!,
			message: { role: "user" as const, content: [image, image, image], timestamp: 1 },
		};
		await expect(renderSessionToHtml({ ...snapshot, entries: [entry], branch: [entry] })).rejects.toMatchObject({
			kind: "inlineImageBytes",
		});
	});

	test("rejects an over-limit snapshot before rendering or serializing", async () => {
		const { sessionManager } = makeSession();
		const snapshot = snapshotSessionForExport(sessionManager);
		const entry = snapshot.entries[0]!;
		const oversized = {
			...snapshot,
			entries: Array.from({ length: SESSION_EXPORT_LIMITS.entries + 1 }, () => entry),
		};
		expect(() => serializeSessionToJsonl(oversized)).toThrow(SessionExportTooLargeError);
		await expect(renderSessionToHtml(oversized)).rejects.toBeInstanceOf(SessionExportTooLargeError);
	});
});
