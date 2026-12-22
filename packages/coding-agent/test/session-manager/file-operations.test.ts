import { constants as bufferConstants } from "buffer";
import {
	appendFileSync,
	closeSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
	writeSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	findMostRecentSession,
	getDefaultSessionDir,
	loadEntriesFromFile,
	loadSessionFile,
	type SessionEntry,
	SessionManager,
	sessionEntryToContextMessages,
} from "../../src/core/session-manager.ts";

const HEADER_SCAN_LIMIT_BYTES = 1024 * 1024;

describe("loadEntriesFromFile", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = join(tmpdir(), `session-test-${Date.now()}`);
		mkdirSync(tempDir, { recursive: true });
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	function writeSessionHeader(file: string, cwd: string, id: string, prefix = ""): void {
		writeFileSync(
			file,
			`${prefix}${JSON.stringify({
				type: "session",
				version: 3,
				id,
				timestamp: "2025-01-01T00:00:00Z",
				cwd,
			})}\n`,
		);
	}

	it("returns empty array for non-existent file", () => {
		const entries = loadEntriesFromFile(join(tempDir, "nonexistent.jsonl"));
		expect(entries).toEqual([]);
	});

	it("returns empty array for empty file", () => {
		const file = join(tempDir, "empty.jsonl");
		writeFileSync(file, "");
		expect(loadEntriesFromFile(file)).toEqual([]);
	});

	it("returns empty array for file without valid session header", () => {
		const file = join(tempDir, "no-header.jsonl");
		writeFileSync(file, '{"type":"message","id":"1"}\n');
		expect(loadEntriesFromFile(file)).toEqual([]);
	});

	it("returns empty array for malformed JSON", () => {
		const file = join(tempDir, "malformed.jsonl");
		writeFileSync(file, "not json\n");
		expect(loadEntriesFromFile(file)).toEqual([]);
	});

	it("loads valid session file", () => {
		const file = join(tempDir, "valid.jsonl");
		writeFileSync(
			file,
			'{"type":"session","id":"abc","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}\n' +
				'{"type":"message","id":"1","parentId":null,"timestamp":"2025-01-01T00:00:01Z","message":{"role":"user","content":"hi","timestamp":1}}\n',
		);
		const entries = loadEntriesFromFile(file);
		expect(entries).toHaveLength(2);
		expect(entries[0].type).toBe("session");
		expect(entries[1].type).toBe("message");
	});

	it("skips malformed lines but keeps valid ones", () => {
		const file = join(tempDir, "mixed.jsonl");
		writeFileSync(
			file,
			'{"type":"session","id":"abc","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}\n' +
				"not valid json\n" +
				'{"type":"message","id":"1","parentId":null,"timestamp":"2025-01-01T00:00:01Z","message":{"role":"user","content":"hi","timestamp":1}}\n',
		);
		const entries = loadEntriesFromFile(file);
		expect(entries).toHaveLength(2);
	});

	it("adds a newline after an unterminated valid record", () => {
		const file = join(tempDir, "unterminated.jsonl");
		const content =
			'{"type":"session","id":"abc","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}\n' +
			'{"type":"message","id":"1","parentId":null,"timestamp":"2025-01-01T00:00:01Z","message":{"role":"user","content":"hi","timestamp":1}}';
		writeFileSync(file, content);

		expect(loadEntriesFromFile(file)).toHaveLength(2);
		expect(readFileSync(file, "utf8")).toBe(`${content}\n`);
	});

	it("adds a newline after an unterminated malformed final fragment", () => {
		const file = join(tempDir, "malformed-tail.jsonl");
		const content =
			'{"type":"session","id":"abc","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}\n' + '{"type":"message"';
		writeFileSync(file, content);

		expect(loadEntriesFromFile(file)).toHaveLength(1);
		expect(readFileSync(file, "utf8")).toBe(`${content}\n`);
	});

	it("does not modify an unterminated non-session file", () => {
		const file = join(tempDir, "invalid.jsonl");
		const content = '{"type":"message","id":"1"}';
		writeFileSync(file, content);

		expect(loadEntriesFromFile(file)).toEqual([]);
		expect(readFileSync(file, "utf8")).toBe(content);
	});

	it.each([
		["leading blank lines", "\n  \n", "leading-blank"],
		["leading malformed lines", "not json\n{broken json\n", "leading-malformed"],
		["a multi-buffer header", "", "a".repeat(8192)],
	])("reads cwd from a session with %s", (_description, prefix, sessionId) => {
		const file = join(tempDir, "header.jsonl");
		const storedCwd = join(tempDir, "stored-project");
		writeSessionHeader(file, storedCwd, sessionId, prefix);

		const sessionManager = SessionManager.open(file, tempDir);
		expect(sessionManager.getSessionId()).toBe(sessionId);
		expect(sessionManager.getCwd()).toBe(storedCwd);
	});

	it("opens compatible sessions beyond the discovery scan limit", () => {
		const storedCwd = join(tempDir, "stored-project");
		const overrideCwd = join(tempDir, "override-project");
		const cases = [
			{ name: "large-header", id: "a".repeat(HEADER_SCAN_LIMIT_BYTES + 1), prefix: "" },
			{
				name: "large-prefix",
				id: "large-prefix",
				prefix: `${"x".repeat(HEADER_SCAN_LIMIT_BYTES + 1)}\n`,
			},
		];

		for (const { name, id, prefix } of cases) {
			const file = join(tempDir, `${name}.jsonl`);
			writeSessionHeader(file, storedCwd, id, prefix);
			for (const cwdOverride of [undefined, overrideCwd]) {
				const sessionManager = SessionManager.open(file, tempDir, cwdOverride);
				expect(sessionManager.getSessionId()).toBe(id);
				expect(sessionManager.getCwd()).toBe(cwdOverride ?? storedCwd);
			}
		}
	});

	it("opens session files larger than Node's max string length", () => {
		const file = join(tempDir, "large.jsonl");
		writeFileSync(
			file,
			'{"type":"session","version":3,"id":"abc","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}\n',
		);

		const fd = openSync(file, "r+");
		try {
			const newline = Buffer.from("\n");
			const stride = 16 * 1024 * 1024;
			for (let offset = stride; offset <= bufferConstants.MAX_STRING_LENGTH + stride; offset += stride) {
				writeSync(fd, newline, 0, newline.length, offset);
			}
		} finally {
			closeSync(fd);
		}

		appendFileSync(
			file,
			'{"type":"message","id":"1","parentId":null,"timestamp":"2025-01-01T00:00:01Z","message":{"role":"user","content":"hi","timestamp":1}}\n',
		);

		const sessionManager = SessionManager.open(file, tempDir);
		expect(sessionManager.getSessionId()).toBe("abc");
		expect(sessionManager.getEntries()).toHaveLength(1);
		expect(sessionManager.buildSessionContext().messages).toEqual([{ role: "user", content: "hi", timestamp: 1 }]);
	});
});

// Regression: corrupted session files listed as "(no messages)" and failed
// to open with "Cannot read properties of undefined (reading 'content')".
describe("loading corrupted session files", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = join(tmpdir(), `session-corrupt-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(tempDir, { recursive: true });
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	const header = '{"type":"session","version":3,"id":"abc","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}';
	const message = (id: string, parentId: string | null, text: string) =>
		JSON.stringify({
			type: "message",
			id,
			parentId,
			timestamp: "2025-01-01T00:00:01Z",
			message: { role: "user", content: text, timestamp: 1 },
		});

	it("skips entries that parse as JSON but are not entries, and counts them", () => {
		const file = join(tempDir, "shapes.jsonl");
		writeFileSync(
			file,
			[
				header,
				'{"type":"message","id":"m0","parentId":null,"timestamp":"2025-01-01T00:00:01Z"}',
				"123",
				'"s"',
				"[]",
				"null",
				'{"type":"message","id":"m1","parentId":null,"timestamp":"t","message":{"content":"no role"}}',
				'{"type":"message","id":"m2","parentId":null,"timestamp":"t","message":{"role":"user","content":5}}',
				'{"type":"message","id":"m3","parentId":null,"timestamp":"t","message":{"role":"user","content":[null]}}',
				'{"type":"custom_message","id":"c1","parentId":null,"timestamp":"t","customType":"x","content":{}}',
				'{"type":"session_info","id":"i1","parentId":null,"timestamp":"t","name":7}',
				'{"no":"type"}',
				"",
				message("ok", null, "hi"),
				'{"type":"message","id":"half","parentId":"ok","timestamp":"2025-01-01T00:00:02Z","message":{"role":"us',
			].join("\n"),
		);

		const loaded = loadSessionFile(file);
		expect(loaded.entries.map((entry) => (entry.type === "session" ? "header" : entry.id))).toEqual(["header", "ok"]);
		expect(loaded.skippedLines).toBe(12);

		const manager = SessionManager.open(file, tempDir);
		expect(manager.getLoadDiagnostics()).toEqual({ skippedLines: 12 });
		expect(manager.buildSessionContext().messages).toEqual([{ role: "user", content: "hi", timestamp: 1 }]);
		// The half line was terminated, so an append starts a line of its own and survives a reload.
		manager.appendMessage({ role: "user", content: "after", timestamp: 2 });
		const reopened = SessionManager.open(file, tempDir);
		expect(reopened.buildSessionContext().messages.map((m) => (m as { content: unknown }).content)).toEqual([
			"hi",
			"after",
		]);
		expect(reopened.getLoadDiagnostics()).toEqual({ skippedLines: 12 });
	});

	it("keeps an entry whose string holds invalid UTF-8", () => {
		const file = join(tempDir, "utf8.jsonl");
		const [before, after] = message("bad", null, "X").split("X");
		writeFileSync(
			file,
			Buffer.concat([
				Buffer.from(`${header}\n${before}a`),
				Buffer.from([0xff, 0xfe, 0xc3]),
				Buffer.from(`b${after}\n`),
			]),
		);

		const loaded = loadSessionFile(file);
		expect(loaded.skippedLines).toBe(0);
		expect(loaded.entries).toHaveLength(2);
		const manager = SessionManager.open(file, tempDir);
		expect(manager.getLoadDiagnostics()).toEqual({ skippedLines: 0 });
		expect(manager.buildSessionContext().messages).toHaveLength(1);
	});

	it("drops a line longer than the cap instead of throwing", () => {
		const file = join(tempDir, "long.jsonl");
		// Spans several 1 MiB read buffers; the cap is lowered so the test stays small.
		writeFileSync(file, `${header}\n${"x".repeat(3 * 1024 * 1024)}\n${message("ok", null, "hi")}\n`);
		const loaded = loadSessionFile(file, 512 * 1024);
		expect(loaded.entries.map((entry) => entry.type)).toEqual(["session", "message"]);
		expect(loaded.skippedLines).toBe(1);
	});

	it("terminates an over-long unfinished last line so later appends stay readable", () => {
		const file = join(tempDir, "long-tail.jsonl");
		writeFileSync(file, `${header}\n${message("ok", null, "hi")}\n{"type":"message",${"x".repeat(3 * 1024 * 1024)}`);
		const loaded = loadSessionFile(file, 512 * 1024);
		expect(loaded.skippedLines).toBe(1);
		expect(loaded.entries).toHaveLength(2);
		expect(readFileSync(file, "utf8").endsWith("\n")).toBe(true);
		appendFileSync(file, `${message("next", "ok", "after")}\n`);
		expect(loadSessionFile(file, 512 * 1024).entries.map((entry) => entry.type)).toEqual([
			"session",
			"message",
			"message",
		]);
	});

	it("backs up a v1 file before its migration rewrite drops skipped lines", () => {
		const file = join(tempDir, "v1.jsonl");
		const original = [
			'{"type":"session","id":"old","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}',
			'{"type":"message","timestamp":"2025-01-01T00:00:01Z","message":{"role":"user","content":"hi","timestamp":1}}',
			'{"type":"message","timestamp":"2025-01-01T00:00:02Z"}',
			"",
		].join("\n");
		writeFileSync(file, original);

		const manager = SessionManager.open(file, tempDir);
		expect(manager.getLoadDiagnostics()).toEqual({ skippedLines: 1 });
		expect(manager.buildSessionContext().messages).toHaveLength(1);
		const backups = readdirSync(tempDir).filter((name) => name.endsWith(".unreadable.bak"));
		expect(backups).toHaveLength(1);
		expect(readFileSync(join(tempDir, backups[0]!), "utf8")).toBe(original);
		// The rewritten file is the migrated, readable part only.
		expect(loadSessionFile(file).skippedLines).toBe(0);
		expect(SessionManager.open(file, tempDir).getHeader()?.version).toBe(3);
	});

	it("does not back up a migrated file that loaded completely", () => {
		const file = join(tempDir, "v1-clean.jsonl");
		writeFileSync(
			file,
			'{"type":"session","id":"old","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}\n' +
				'{"type":"message","timestamp":"2025-01-01T00:00:01Z","message":{"role":"user","content":"hi","timestamp":1}}\n',
		);
		SessionManager.open(file, tempDir);
		expect(readdirSync(tempDir).filter((name) => name.endsWith(".bak"))).toEqual([]);
	});

	it("projects a message entry without a message to nothing", () => {
		const entry = { type: "message", id: "x", parentId: null, timestamp: "t" } as unknown as SessionEntry;
		expect(sessionEntryToContextMessages(entry)).toEqual([]);
	});
});

describe("findMostRecentSession", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = join(tmpdir(), `session-test-${Date.now()}`);
		mkdirSync(tempDir, { recursive: true });
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("returns null for empty directory", () => {
		expect(findMostRecentSession(tempDir)).toBeNull();
	});

	it("returns null for non-existent directory", () => {
		expect(findMostRecentSession(join(tempDir, "nonexistent"))).toBeNull();
	});

	it("ignores non-jsonl files", () => {
		writeFileSync(join(tempDir, "file.txt"), "hello");
		writeFileSync(join(tempDir, "file.json"), "{}");
		expect(findMostRecentSession(tempDir)).toBeNull();
	});

	it("ignores jsonl files without valid session header", () => {
		writeFileSync(join(tempDir, "invalid.jsonl"), '{"type":"message"}\n');
		expect(findMostRecentSession(tempDir)).toBeNull();
	});

	it("returns single valid session file", () => {
		const file = join(tempDir, "session.jsonl");
		writeFileSync(file, '{"type":"session","id":"abc","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}\n');
		expect(findMostRecentSession(tempDir)).toBe(file);
	});

	it("returns most recently modified session", async () => {
		const file1 = join(tempDir, "older.jsonl");
		const file2 = join(tempDir, "newer.jsonl");

		writeFileSync(file1, '{"type":"session","id":"old","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}\n');
		// Small delay to ensure different mtime
		await new Promise((r) => setTimeout(r, 10));
		writeFileSync(file2, '{"type":"session","id":"new","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}\n');

		expect(findMostRecentSession(tempDir)).toBe(file2);
	});

	it("skips invalid files and returns valid one", async () => {
		const invalid = join(tempDir, "invalid.jsonl");
		const valid = join(tempDir, "valid.jsonl");

		writeFileSync(invalid, '{"type":"not-session"}\n');
		await new Promise((r) => setTimeout(r, 10));
		writeFileSync(valid, '{"type":"session","id":"abc","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}\n');

		expect(findMostRecentSession(tempDir)).toBe(valid);
	});

	it("skips oversized corrupt files and returns a valid session", () => {
		const invalid = join(tempDir, "oversized.jsonl");
		const valid = join(tempDir, "valid.jsonl");
		writeFileSync(invalid, "x".repeat(HEADER_SCAN_LIMIT_BYTES + 1));
		writeFileSync(valid, '{"type":"session","id":"abc","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}\n');

		expect(findMostRecentSession(tempDir)).toBe(valid);
	});

	it("filters most recent session by cwd", async () => {
		const projectA = join(tempDir, "project-a");
		const projectB = join(tempDir, "project-b");
		const fileA = join(tempDir, "a.jsonl");
		const fileB = join(tempDir, "b.jsonl");

		writeFileSync(
			fileA,
			`${JSON.stringify({ type: "session", id: "a", timestamp: "2025-01-01T00:00:00Z", cwd: projectA })}\n`,
		);
		await new Promise((r) => setTimeout(r, 10));
		writeFileSync(
			fileB,
			`${JSON.stringify({ type: "session", id: "b", timestamp: "2025-01-01T00:00:00Z", cwd: projectB })}\n`,
		);

		expect(findMostRecentSession(tempDir, projectA)).toBe(fileA);
		expect(findMostRecentSession(tempDir, projectB)).toBe(fileB);
	});
});

describe("SessionManager custom flat session directory", () => {
	let tempDir: string;
	let projectA: string;
	let projectB: string;

	beforeEach(() => {
		tempDir = join(tmpdir(), `session-test-${Date.now()}`);
		projectA = join(tempDir, "project-a");
		projectB = join(tempDir, "project-b");
		mkdirSync(projectA, { recursive: true });
		mkdirSync(projectB, { recursive: true });
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	function createPersistedSession(cwd: string, label: string): string {
		const session = SessionManager.create(cwd, tempDir);
		session.appendMessage({ role: "user", content: label, timestamp: Date.now() });
		session.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: `reply to ${label}` }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "test",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		});
		const sessionFile = session.getSessionFile();
		if (!sessionFile) {
			throw new Error("Expected persisted session file");
		}
		return sessionFile;
	}

	it("scopes current-folder APIs by cwd while listing all flat sessions", async () => {
		const sessionA = createPersistedSession(projectA, "from A");
		await new Promise((r) => setTimeout(r, 10));
		const sessionB = createPersistedSession(projectB, "from B");

		const currentA = await SessionManager.list(projectA, tempDir);
		expect(currentA.map((session) => session.path)).toEqual([sessionA]);

		const all = await SessionManager.listAll(tempDir);
		expect(new Set(all.map((session) => session.path))).toEqual(new Set([sessionA, sessionB]));

		const continuedA = SessionManager.continueRecent(projectA, tempDir);
		expect(continuedA.getSessionFile()).toBe(sessionA);
	});
});

describe("SessionManager default session directory with colliding project paths", () => {
	let tempDir: string;
	let agentDir: string;
	let projectA: string;
	let projectASlash: string;

	beforeEach(() => {
		tempDir = join(tmpdir(), `session-collision-${Date.now()}`);
		agentDir = join(tempDir, "agent");
		// Both paths encode to the same default session directory name.
		projectA = join(tempDir, "case", "project-a");
		projectASlash = join(tempDir, "case", "project", "a");
		mkdirSync(projectA, { recursive: true });
		mkdirSync(projectASlash, { recursive: true });
		vi.stubEnv("STEP_CODING_AGENT_DIR", agentDir);
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		rmSync(tempDir, { recursive: true, force: true });
	});

	function createDefaultSession(cwd: string, id: string): string {
		const session = SessionManager.create(cwd, undefined, { id });
		const file = session.getSessionFile();
		if (!file) {
			throw new Error("Expected a persisted session file");
		}
		writeFileSync(file, `${JSON.stringify(session.getHeader())}\n`);
		return file;
	}

	it("maps colliding project paths onto one default session directory", () => {
		expect(getDefaultSessionDir(projectA, agentDir)).toBe(getDefaultSessionDir(projectASlash, agentDir));
	});

	it("lists only the current project's sessions from the shared default directory", async () => {
		const own = createDefaultSession(projectA, "own");
		await new Promise((r) => setTimeout(r, 10));
		const foreign = createDefaultSession(projectASlash, "foreign");

		const listed = await SessionManager.list(projectA);
		expect(listed.map((session) => session.path)).toEqual([own]);

		const foreignListed = await SessionManager.list(projectASlash);
		expect(foreignListed.map((session) => session.path)).toEqual([foreign]);
	});

	it("continues the current project's newest session, not the foreign one", async () => {
		createDefaultSession(projectA, "own");
		await new Promise((r) => setTimeout(r, 10));
		// The colliding project owns the newest file in the shared directory.
		createDefaultSession(projectASlash, "foreign");

		const continued = SessionManager.continueRecent(projectA);
		expect(continued.getSessionId()).toBe("own");
		expect(continued.getCwd()).toBe(projectA);
	});

	it("creates a new session when the shared directory only holds foreign sessions", async () => {
		createDefaultSession(projectASlash, "foreign");

		const continued = SessionManager.continueRecent(projectA);
		expect(continued.getSessionId()).not.toBe("foreign");
		expect(continued.getCwd()).toBe(projectA);
		expect(continued.getSessionFile()).toContain(getDefaultSessionDir(projectA, agentDir));
	});
});

describe("SessionManager.setSessionFile with corrupted files", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = join(tmpdir(), `session-test-${Date.now()}`);
		mkdirSync(tempDir, { recursive: true });
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("truncates and rewrites empty file with valid header", () => {
		const emptyFile = join(tempDir, "empty.jsonl");
		writeFileSync(emptyFile, "");

		const sm = SessionManager.open(emptyFile, tempDir);

		// Should have created a new session with valid header
		expect(sm.getSessionId()).toBeTruthy();
		expect(sm.getHeader()).toBeTruthy();
		expect(sm.getHeader()?.type).toBe("session");

		// File should now contain a valid header
		const content = readFileSync(emptyFile, "utf-8");
		const lines = content.trim().split("\n").filter(Boolean);
		expect(lines.length).toBe(1);
		const header = JSON.parse(lines[0]);
		expect(header.type).toBe("session");
		expect(header.id).toBe(sm.getSessionId());
	});

	it("throws and preserves non-empty file without valid header", () => {
		const noHeaderFile = join(tempDir, "no-header.jsonl");
		const originalContent =
			'{"type":"message","id":"abc","parentId":"orphaned","timestamp":"2025-01-01T00:00:00Z","message":{"role":"assistant","content":"test"}}\n';
		writeFileSync(noHeaderFile, originalContent);

		expect(() => SessionManager.open(noHeaderFile, tempDir)).toThrow(
			`Session file is not a valid step session: ${noHeaderFile}`,
		);
		expect(readFileSync(noHeaderFile, "utf-8")).toBe(originalContent);
	});

	it("throws and preserves non-session JSONL files", () => {
		const nonSessionFile = join(tempDir, "not-a-session.log");
		const originalContent = '{"type":"event","data":"not a session"}\n';
		writeFileSync(nonSessionFile, originalContent);

		expect(() => SessionManager.open(nonSessionFile, tempDir)).toThrow(
			`Session file is not a valid step session: ${nonSessionFile}`,
		);
		expect(readFileSync(nonSessionFile, "utf-8")).toBe(originalContent);
	});

	it("preserves explicit session file path when recovering from corrupted file", () => {
		const explicitPath = join(tempDir, "my-session.jsonl");
		writeFileSync(explicitPath, "");

		const sm = SessionManager.open(explicitPath, tempDir);

		// The session file path should be preserved
		expect(sm.getSessionFile()).toBe(explicitPath);
	});

	it("subsequent loads of initialized empty file work correctly", () => {
		const emptyFile = join(tempDir, "empty.jsonl");
		writeFileSync(emptyFile, "");

		const sm1 = SessionManager.open(emptyFile, tempDir);
		const sessionId = sm1.getSessionId();

		const sm2 = SessionManager.open(emptyFile, tempDir);
		expect(sm2.getSessionId()).toBe(sessionId);
		expect(sm2.getHeader()?.type).toBe("session");
	});
});
