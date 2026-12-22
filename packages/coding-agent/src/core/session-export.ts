import { type Dirent, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { open, readdir, realpath, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { resolvePath } from "../utils/paths.ts";
import { isChildAgentSession, isChildAgentSessionId } from "./child-session.ts";
import { isStructurallyValidEntry } from "./session-entry-shape.ts";
import { assertOutputIsNotInput } from "./session-export-guard.ts";
import {
	CURRENT_SESSION_VERSION,
	readSessionSnapshot,
	resolveSystemPromptDate,
	type SessionEntry,
	SessionFileTooLargeError,
	type SessionHeader,
	type SessionManager,
} from "./session-manager.ts";
import { createUsageLineage, UsageLineageTooLargeError } from "./usage-lineage.ts";

export const SESSION_EXPORT_LIMITS = {
	fileBytes: 32 * 1024 * 1024,
	entries: 100_000,
	inlineImageBytes: 32 * 1024 * 1024,
	outputBytes: 64 * 1024 * 1024,
	lookupDirectories: 256,
	lookupFiles: 4096,
	lookupMs: 5000,
} as const;

export type SessionExportLimit = keyof typeof SESSION_EXPORT_LIMITS;

export class SessionExportTooLargeError extends Error {
	readonly kind: SessionExportLimit;

	constructor(kind: SessionExportLimit, message: string) {
		super(message);
		this.name = "SessionExportTooLargeError";
		this.kind = kind;
	}
}

export class SessionExportInvalidError extends Error {
	constructor(message = "Session file is invalid or unreadable") {
		super(message);
		this.name = "SessionExportInvalidError";
	}
}

/** Authoritative session data needed by both export formats. */
export interface SessionExportSnapshot {
	readonly header: SessionHeader;
	readonly entries: readonly SessionEntry[];
	readonly branch: readonly SessionEntry[];
	readonly leafId: string | null;
	readonly cwd: string;
	readonly sessionId: string;
}

export interface SerializeSessionJsonlOptions {
	readonly timestamp?: string;
	readonly createTrailingEntries?: (parentId: string | null, timestamp: string) => readonly object[];
	/** App/Host exports are bounded; CLI file exports keep their existing unbounded behavior. */
	readonly enforceLimits?: boolean;
}

export function snapshotSessionForExport(sessionManager: SessionManager): SessionExportSnapshot {
	const header = sessionManager.getHeader();
	if (!header) throw new Error("Session has no header to export");
	return {
		header,
		entries: sessionManager.getEntries(),
		branch: sessionManager.getBranch(),
		leafId: sessionManager.getLeafId(),
		cwd: sessionManager.getCwd(),
		sessionId: sessionManager.getSessionId(),
	};
}

function parseExportHeaderLine(line: string): SessionHeader | null | undefined {
	if (!line.trim()) return undefined;
	let value: unknown;
	try {
		value = JSON.parse(line);
	} catch {
		return undefined;
	}
	if (!isStructurallyValidEntry(value)) return undefined;
	const entry = value as { type?: unknown; id?: unknown };
	if (entry.type !== "session" || typeof entry.id !== "string") return null;
	return entry as SessionHeader;
}

async function readExportHeader(filePath: string): Promise<SessionHeader | undefined> {
	try {
		const handle = await open(filePath, "r");
		try {
			const stats = await handle.stat();
			if (!stats.isFile() || stats.size === 0) return undefined;
			const decoder = new StringDecoder("utf8");
			const buffer = Buffer.allocUnsafe(4096);
			const lineChunks: string[] = [];
			let scannedBytes = 0;
			while (scannedBytes < 1024 * 1024) {
				const { bytesRead } = await handle.read(
					buffer,
					0,
					Math.min(buffer.length, 1024 * 1024 - scannedBytes),
					null,
				);
				if (bytesRead === 0) {
					lineChunks.push(decoder.end());
					return parseExportHeaderLine(lineChunks.join("")) ?? undefined;
				}
				scannedBytes += bytesRead;
				const chunk = decoder.write(buffer.subarray(0, bytesRead));
				let lineStart = 0;
				let newlineIndex = chunk.indexOf("\n", lineStart);
				while (newlineIndex !== -1) {
					lineChunks.push(chunk.slice(lineStart, newlineIndex));
					const header = parseExportHeaderLine(lineChunks.join(""));
					if (header !== undefined) return header ?? undefined;
					lineChunks.length = 0;
					lineStart = newlineIndex + 1;
					newlineIndex = chunk.indexOf("\n", lineStart);
				}
				lineChunks.push(chunk.slice(lineStart));
			}
			const probe = Buffer.allocUnsafe(1);
			if ((await handle.read(probe, 0, 1, null)).bytesRead === 0) {
				lineChunks.push(decoder.end());
				return parseExportHeaderLine(lineChunks.join("")) ?? undefined;
			}
		} finally {
			await handle.close();
		}
	} catch {
		return undefined;
	}
	return undefined;
}

/** Find a session by bounded header validation without parsing full summaries. */
export async function findSessionFileForExport(
	agentDir: string,
	sessionId: string,
	signal?: AbortSignal,
): Promise<string | undefined> {
	if (
		!sessionId ||
		sessionId.length > 256 ||
		sessionId === "." ||
		sessionId === ".." ||
		/[/\\\0]/u.test(sessionId) ||
		isChildAgentSessionId(sessionId)
	) {
		return undefined;
	}
	signal?.throwIfAborted();
	const sessionsDir = join(agentDir, "sessions");
	const direct = join(sessionsDir, `${sessionId}.jsonl`);
	const directHeader = await readExportHeader(direct);
	if (directHeader?.id === sessionId && !isChildAgentSession(directHeader)) return direct;

	const pending = [sessionsDir];
	const visited = new Set<string>();
	const startedAt = Date.now();
	let directories = 0;
	let files = 0;
	while (pending.length > 0) {
		signal?.throwIfAborted();
		if (Date.now() - startedAt > SESSION_EXPORT_LIMITS.lookupMs) {
			throw new SessionExportTooLargeError("lookupMs", "Session lookup exceeded the application time limit");
		}
		const directory = pending.pop();
		if (!directory) continue;
		directories += 1;
		if (directories > SESSION_EXPORT_LIMITS.lookupDirectories) {
			throw new SessionExportTooLargeError("lookupDirectories", "Session lookup exceeded the application limit");
		}
		let canonical: string;
		try {
			canonical = await realpath(directory);
		} catch {
			continue;
		}
		if (visited.has(canonical)) continue;
		visited.add(canonical);
		let entries: Dirent[];
		try {
			entries = await readdir(directory, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			signal?.throwIfAborted();
			if (Date.now() - startedAt > SESSION_EXPORT_LIMITS.lookupMs) {
				throw new SessionExportTooLargeError("lookupMs", "Session lookup exceeded the application time limit");
			}
			const path = join(directory, entry.name);
			let isDirectory = entry.isDirectory();
			let isFile = entry.isFile();
			if (entry.isSymbolicLink()) {
				const target = await stat(path).catch(() => undefined);
				isDirectory = target?.isDirectory() ?? false;
				isFile = target?.isFile() ?? false;
			}
			if (isDirectory) {
				pending.push(path);
				continue;
			}
			if (!isFile || !entry.name.endsWith(".jsonl")) continue;
			files += 1;
			if (files > SESSION_EXPORT_LIMITS.lookupFiles) {
				throw new SessionExportTooLargeError("lookupFiles", "Session lookup exceeded the application limit");
			}
			const header = await readExportHeader(path);
			if (header?.id === sessionId && !isChildAgentSession(header)) return path;
		}
	}
	return undefined;
}

/** Read a bounded session snapshot without starting a runtime or writing the source file. */
export async function readSessionExportSnapshot(filePath: string): Promise<SessionExportSnapshot | undefined> {
	let snapshot: Awaited<ReturnType<typeof readSessionSnapshot>>;
	try {
		snapshot = await readSessionSnapshot(filePath, SESSION_EXPORT_LIMITS.fileBytes);
	} catch (error) {
		if (error instanceof SessionFileTooLargeError) {
			throw new SessionExportTooLargeError("fileBytes", "Session is too large to export from the app");
		}
		throw new SessionExportInvalidError(error instanceof Error ? error.message : undefined);
	}
	if (!snapshot) return undefined;
	if (snapshot.entries.length > SESSION_EXPORT_LIMITS.entries) {
		throw new SessionExportTooLargeError("entries", "Session has too many entries to export from the app");
	}
	return {
		header: snapshot.header,
		entries: snapshot.entries,
		branch: snapshot.branch,
		leafId: snapshot.leafId,
		cwd: snapshot.header.cwd ?? "",
		sessionId: snapshot.header.id,
	};
}

/** Serialize the current branch, preserving export-only trailing entries and usage lineage. */
export function serializeSessionToJsonl(
	snapshot: SessionExportSnapshot,
	options: SerializeSessionJsonlOptions = {},
): string {
	if (options.enforceLimits !== false && snapshot.entries.length > SESSION_EXPORT_LIMITS.entries) {
		throw new SessionExportTooLargeError("entries", "Session has too many entries to export from the app");
	}
	const timestamp = options.timestamp ?? new Date().toISOString();
	const sourceHeader = snapshot.header;
	const systemPromptDate = resolveSystemPromptDate(sourceHeader);
	const header: SessionHeader = {
		type: "session",
		version: CURRENT_SESSION_VERSION,
		id: snapshot.sessionId,
		timestamp,
		cwd: snapshot.cwd,
		...(sourceHeader.dateContext ? { dateContext: sourceHeader.dateContext } : {}),
		...(systemPromptDate ? { systemPromptDate } : {}),
	};
	const chunks: string[] = [];
	let bytes = 0;
	const append = (value: string): void => {
		bytes += Buffer.byteLength(value, "utf8") + 1;
		if (options.enforceLimits !== false && bytes > SESSION_EXPORT_LIMITS.outputBytes) {
			throw new SessionExportTooLargeError("outputBytes", "Exported session is too large");
		}
		chunks.push(value);
	};
	append(JSON.stringify(header));

	let parentId: string | null = null;
	for (const entry of snapshot.branch) {
		append(JSON.stringify({ ...entry, parentId }));
		parentId = entry.id;
	}
	for (const entry of options.createTrailingEntries?.(parentId, timestamp) ?? []) {
		append(JSON.stringify(entry));
	}
	let lineage: ReturnType<typeof createUsageLineage>;
	try {
		lineage = createUsageLineage(
			sourceHeader,
			[...snapshot.entries],
			[...snapshot.branch],
			header.id,
			timestamp,
			parentId,
			options.enforceLimits === false ? Number.POSITIVE_INFINITY : SESSION_EXPORT_LIMITS.outputBytes - bytes,
		);
	} catch (error) {
		if (error instanceof UsageLineageTooLargeError) {
			throw new SessionExportTooLargeError("outputBytes", "Exported session is too large");
		}
		throw error;
	}
	for (const entry of lineage) append(JSON.stringify(entry));
	return `${chunks.join("\n")}\n`;
}

/** Write the current session branch and optional trailing export-only entries as JSONL. */
export function exportSessionToJsonl(
	sessionManager: SessionManager,
	outputPath?: string,
	createTrailingEntries?: (parentId: string | null, timestamp: string) => readonly object[],
): string {
	// Resolve a relative --export path against the session's working directory, the same
	// base the other CLI-side paths (@file, -e/--skill/...) use, so `step -C <dir> --export out.jsonl`
	// lands in <dir> rather than the launcher directory.
	const filePath = resolvePath(
		outputPath ?? `session-${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`,
		sessionManager.getCwd(),
	);
	const sessionFile = sessionManager.getSessionFile();
	if (sessionFile) assertOutputIsNotInput(filePath, resolvePath(sessionFile));
	const dir = dirname(filePath);
	if (!existsSync(dir)) {
		mkdirSync(dir, { recursive: true });
	}

	const content = serializeSessionToJsonl(snapshotSessionForExport(sessionManager), {
		createTrailingEntries,
		enforceLimits: false,
	});
	writeFileSync(filePath, content, { mode: 0o600 });
	return filePath;
}
