/**
 * Step's model-facing tool contract.
 *
 * The runtime remains Pi's native AgentSession/agent loop.  These definitions
 * only change the public name, schema, and argument vocabulary; execution and
 * rendering are delegated to the corresponding Pi tool whenever the contracts
 * are equivalent.
 */

import type { ChildProcess } from "node:child_process";
import { createHash, type Hash, randomUUID } from "node:crypto";
import { closeSync, createReadStream, createWriteStream, openSync } from "node:fs";
import { mkdir as fsMkdir, readdir as fsReaddir, stat as fsStat, readFile, realpath, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { type AgentToolResult, ToolExecutionError } from "@step-harness/agent-core";
import { Box, type Component, Container, Spacer, Text } from "@step-harness/pi-tui";
import { type Static, Type } from "typebox";
import type {
	AgentToolUpdateCallback,
	ExtensionContext,
	ToolDefinition,
	ToolRenderContext,
	ToolRenderResultOptions,
} from "../core/extensions/types.ts";
import {
	forgetProcessIf,
	HOST_OWNER,
	listProcesses,
	registerProcess,
	releaseOwnerGracefully,
} from "../core/process-registry.ts";
import { writeFileAtomic } from "../core/tools/atomic-write.ts";
import { type BashExecutionOutcome, type BashToolDetails, ShellToolError } from "../core/tools/bash.ts";
import {
	commandOutcomeNotice,
	readCommandExecutionOutcome,
	readCommandOutputFooter,
	splitCommandOutputFooter,
} from "../core/tools/command-outcome.ts";
import type { EditToolOptions } from "../core/tools/edit.ts";
import {
	type EditDiffError,
	type EditDiffResult,
	generateDiffString,
	generateUnifiedPatch,
	normalizeToLF,
} from "../core/tools/edit-diff.ts";
import { withFileMutationQueue, withFileMutationQueues } from "../core/tools/file-mutation-queue.ts";
import type { FindToolOptions } from "../core/tools/find.ts";
import type { GrepToolOptions } from "../core/tools/grep.ts";
import {
	type BashToolOptions,
	createBashToolDefinition,
	createEditToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLsToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	type EditOperations,
	type EditToolDetails,
	type LsOperations,
	type WriteToolInput,
} from "../core/tools/index.ts";
import { fileTextChunks, scanLines } from "../core/tools/line-scan.ts";
import type { LsToolOptions } from "../core/tools/ls.ts";
import { pathExists, resolveReadPathAsync, resolveToCwd } from "../core/tools/path-utils.ts";
import type { ReadToolOptions } from "../core/tools/read.ts";
import { renderToolPath, str } from "../core/tools/render-utils.ts";
import { type WriteToolDetails, type WriteToolOptions, writeChangeDetails } from "../core/tools/write.ts";
import { renderDiff } from "../render/diff.ts";
import type { Theme } from "../theme/theme.ts";
import { detectSupportedImageMimeTypeFromFile } from "../utils/mime.ts";
import { armParentDeathGuard, type ParentDeathGuard } from "../utils/parent-death-guard.ts";
import { resolvePath } from "../utils/paths.ts";
import { getShellConfig, getShellEnv, killProcessTree, spawnShellChild } from "../utils/shell.ts";
import { applyPatchHunks, type PatchOperation, PatchParseError, parsePatch } from "./apply-patch.ts";
import { publishBackgroundCommandCompletion } from "./background-command-completions.ts";
import {
	applyStepEditMatch,
	buildStepEditMissMessage,
	computeStepEditPreview,
	type StepEditReadState,
} from "./edit-match.ts";
import { resolveStepAgentDir } from "./environment.ts";
import { createSearchWebTool, type SearchWebToolOptions } from "./search-web-tool.ts";
import { readThenRunCommand } from "./then-run.ts";

const STEP_TOOL_NAMES = [
	"list_directory",
	"find_files",
	"search_files",
	"search_web",
	"read_file",
	"write_file",
	"edit_file",
	"apply_patch",
	"run_command",
	"bash_list",
	"bash_kill",
	"find_tools",
] as const;

export type StepToolName = (typeof STEP_TOOL_NAMES)[number];

export const stepToolNames: readonly StepToolName[] = STEP_TOOL_NAMES;

const STEP_NATIVE_TOOL_NAMES = new Set(["read", "bash", "edit", "write", "grep", "find", "ls", "powershell"]);

const PATH_DESCRIPTION =
	"Relative paths resolve from the initial working directory; absolute paths and ~/ home paths are accepted.";
const RUN_COMMAND_CWD_DESCRIPTION = `Working directory. ${PATH_DESCRIPTION}`;
const DEFAULT_COMMAND_TIMEOUT_MS = 120_000;
const READ_FILE_DESCRIPTION =
	"Read a text file with optional line range; each text line is prefixed with `<line>: ` (line number, colon, single space) followed by verbatim file content. Image files (PNG/JPEG/GIF/WebP) are returned as attached images. Prefer this over shell cat for token efficiency.";
const WRITE_FILE_DESCRIPTION =
	"Write full content to a file, creating parent directories if missing. Overwrites existing content — for existing files prefer edit_file.";
const EDIT_FILE_DESCRIPTION =
	"Edit one file by search/replace. Read the file with read_file first when you are not sure of its current text. 'search' must match the current file content and appear once unless replace_all is true. When copying from read_file output, omit the leading `<line>: ` prefix (line number, colon, and single space) and preserve exact indentation (tabs or spaces) after it.";
const THEN_RUN_TAIL =
	"Uses the initial working directory and run_command defaults for timeout and output. Approval covers both actions before editing; a denied call makes no change. If the command fails or times out after editing, the file change remains applied: inspect the appended command status. Use a separate run_command for custom cwd, timeout, output limits, or background execution.";
/** write_file keeps the no-op: writing content a file already holds is an ordinary idempotent write. */
const THEN_RUN_DESCRIPTION = `Optional run_command command after a successful file change, including a no-op. ${THEN_RUN_TAIL}`;
/** An edit that would change nothing is refused, so this command only ever follows a real change. */
const EDIT_THEN_RUN_DESCRIPTION = `Optional run_command command after a successful edit. ${THEN_RUN_TAIL} An edit that would change nothing is refused instead, so this command runs only after the file changed.`;
const APPLY_PATCH_DESCRIPTION =
	"Change several files in one call with a patch. Prefer it over edit_file when a change spans files or separate regions of one file. The patch is checked as a whole first: if any file or hunk does not match, nothing is written.";
const APPLY_PATCH_INPUT_DESCRIPTION =
	"Patch text: start with '*** Begin Patch' and end with '*** End Patch'. Sections: '*** Add File: <path>' followed by '+' lines for every line of the new file; '*** Update File: <path>', optionally followed by '*** Move to: <new path>', then one or more hunks of ' ' unchanged, '-' removed and '+' added lines, each hunk starting with '@@' and optionally the enclosing function or class name; '*** Delete File: <path>'. Paths resolve like read_file. An update hunk's unchanged and removed lines must match the current file, and a hunk that matches more than one place needs more surrounding lines or an '@@' line. End a hunk with '*** End of File' when it changes the last lines of the file.";

const listDirectorySchema = Type.Object({
	path: Type.Optional(Type.String({ description: `Directory path. ${PATH_DESCRIPTION} Defaults to '.'` })),
	max_entries: Type.Optional(
		Type.Integer({
			minimum: 1,
			maximum: 1000,
			description: "Maximum entries to return (1-1000, default 200)",
		}),
	),
	include_hidden: Type.Optional(Type.Boolean({ description: "Include dotfiles and hidden directories" })),
});

const findFilesSchema = Type.Object({
	pattern: Type.String({ description: "Glob pattern, e.g. 'src/**/*.ts'" }),
	path: Type.Optional(Type.String({ description: `Directory to search from. ${PATH_DESCRIPTION} Defaults to '.'` })),
	max_results: Type.Optional(
		Type.Integer({
			minimum: 1,
			maximum: 1000,
			description: "Maximum files to return (1-1000, default 100)",
		}),
	),
});

const searchFilesSchema = Type.Object({
	pattern: Type.String({ description: "Regular expression to search for" }),
	path: Type.Optional(
		Type.String({ description: `Directory or file to search. ${PATH_DESCRIPTION} Defaults to '.'` }),
	),
	glob: Type.Optional(Type.String({ description: "Optional glob filter on file names, e.g. '*.ts'" })),
	context_lines: Type.Optional(
		Type.Integer({
			minimum: 0,
			maximum: 10,
			description: "Lines of context around each match (0-10, default 0)",
		}),
	),
	max_results: Type.Optional(
		Type.Integer({
			minimum: 1,
			maximum: 500,
			description: "Maximum matches to return (1-500, default 100)",
		}),
	),
});

const readFileSchema = Type.Object({
	path: Type.String({ description: `File path. ${PATH_DESCRIPTION}` }),
	start_line: Type.Optional(Type.Integer({ minimum: 1, description: "1-based start line" })),
	end_line: Type.Optional(Type.Integer({ minimum: 1, description: "1-based end line" })),
	max_chars: Type.Optional(
		Type.Integer({
			minimum: 200,
			maximum: 120000,
			description: "Max returned characters (200-120000, default 24000)",
		}),
	),
});

const writeFileSchema = Type.Object({
	path: Type.String({ description: `File path. ${PATH_DESCRIPTION}` }),
	content: Type.String({ description: "Full file content" }),
	then_run: Type.Optional(Type.String({ description: THEN_RUN_DESCRIPTION })),
});

const editFileSchema = Type.Object({
	path: Type.String({ description: `File path. ${PATH_DESCRIPTION}` }),
	search: Type.String({
		description: "Exact text to find (omit read_file '<line>: ' prefixes and preserve indentation)",
	}),
	replace: Type.String({
		description: "Replacement text (must differ from search; omit read_file '<line>: ' prefixes)",
	}),
	replace_all: Type.Optional(Type.Boolean({ description: "Replace all matches" })),
	then_run: Type.Optional(Type.String({ description: EDIT_THEN_RUN_DESCRIPTION })),
});

const applyPatchSchema = Type.Object({
	input: Type.String({ description: APPLY_PATCH_INPUT_DESCRIPTION }),
});

const runCommandSchema = Type.Object({
	command: Type.String({ description: "Shell command string" }),
	cwd: Type.Optional(Type.String({ description: RUN_COMMAND_CWD_DESCRIPTION })),
	timeout_ms: Type.Optional(
		Type.Integer({
			minimum: 1000,
			maximum: 600000,
			description: `Foreground timeout in milliseconds (1000-600000, default ${DEFAULT_COMMAND_TIMEOUT_MS}). Raise it for a slow build or test run; a command that is still running when it expires is stopped with its child processes.`,
		}),
	),
	max_output_chars: Type.Optional(
		Type.Integer({
			minimum: 200,
			maximum: 120000,
			description: "Output character cap for stdout+stderr (200-120000, default 24000)",
		}),
	),
	run_in_background: Type.Optional(
		Type.Boolean({
			description:
				"Start the command detached and return immediately with its pid and a log file capturing stdout+stderr. Use for long-running processes such as dev servers. You are notified when the command exits, so do not poll its log or sleep to re-check it; to wait for a server to become ready, run one bounded foreground check (e.g. `until curl -sf localhost:3000; do sleep 0.2; done` under a timeout) and stop the background command (and the processes it spawned) with bash_kill afterwards. It keeps running while the user views another conversation and stops when this session is deleted or the app exits; timeout_ms and max_output_chars do not apply.",
		}),
	),
});

const findToolsSchema = Type.Object({
	query: Type.String({ description: "Natural-language description of the tool you need" }),
	limit: Type.Optional(
		Type.Integer({
			minimum: 1,
			maximum: 20,
			description: "Maximum number of matching tools to return (1-20, default 8)",
		}),
	),
});

type ListDirectoryInput = Static<typeof listDirectorySchema>;
type FindFilesInput = Static<typeof findFilesSchema>;
type SearchFilesInput = Static<typeof searchFilesSchema>;
type ReadFileInput = Static<typeof readFileSchema>;
type WriteFileInput = Static<typeof writeFileSchema>;
type EditFileInput = Static<typeof editFileSchema>;
type ApplyPatchInput = Static<typeof applyPatchSchema>;
type RunCommandInput = Static<typeof runCommandSchema>;
type FindToolsInput = Static<typeof findToolsSchema>;

export interface StepToolProfileOptions {
	/** Step agent directory used by native find/grep/bash managed binaries. */
	agentDir?: string;
	read?: ReadToolOptions;
	bash?: BashToolOptions;
	edit?: EditToolOptions;
	find?: FindToolOptions;
	grep?: GrepToolOptions;
	ls?: LsToolOptions;
	write?: WriteToolOptions;
	searchWeb?: SearchWebToolOptions;
}

type AnyResult = AgentToolResult<any>;
type AnyToolDefinition = ToolDefinition<any, any, any>;

/** The Step tools intentionally use a smaller, character-oriented cap than Pi's byte cap. */
const DEFAULT_STEP_MAX_CHARS = 24_000;
const MIN_STEP_MAX_CHARS = 200;
const MAX_STEP_MAX_CHARS = 120_000;
const FIND_TIMEOUT_MS = 5_000;
const SEARCH_TIMEOUT_MS = 10_000;
const NATIVE_FIND_LIMIT = 5_000;
const SEARCH_MAX_LINE_LENGTH = 8_192;
const SEARCH_MAX_RENDERED_LINE_CHARS = 400;
const MIN_COMMAND_TIMEOUT_MS = 1_000;
const MAX_COMMAND_TIMEOUT_MS = 600_000;
const MIN_COMMAND_OUTPUT_CHARS = 200;
const MAX_COMMAND_OUTPUT_CHARS = 120_000;

const STEP_TRUNCATION_HINTS = {
	find_files: {
		banner: "WARNING: find_files output is truncated. This is not the full match list.",
		continuation: "To continue, narrow the pattern or path and call find_files again.",
	},
	read_file: {
		banner: "WARNING: read_file output is truncated. This is not the full file content.",
		continuation: "To continue, narrow start_line/end_line or increase max_chars and call read_file again.",
	},
	run_command: {
		banner: "WARNING: run_command output is truncated. This is not the full command output.",
		continuation: "To continue, narrow the command output or increase max_output_chars and call run_command again.",
	},
	search_files: {
		banner: "WARNING: search_files output is truncated. This is not the full match list.",
		continuation:
			"To continue, narrow the pattern, add a glob filter, lower context_lines, or call search_files again on a narrower path.",
	},
} as const;

type StepTruncationToolName = keyof typeof STEP_TRUNCATION_HINTS;

function getContextValue<T>(ctx: ExtensionContext | undefined, key: string): T | undefined {
	return ctx && typeof ctx === "object"
		? ((ctx as unknown as Record<string, unknown>)[key] as T | undefined)
		: undefined;
}

function getToolCwd(ctx: ExtensionContext | undefined, fallback: string): string {
	return getContextValue<string>(ctx, "cwd") ?? fallback;
}

/**
 * The session a tool call belongs to.
 *
 * Background process trees are owned per session, so a session that is deleted reclaims exactly its
 * own trees and no one else's. A host that runs a tool with no session (an SDK embedder, a test)
 * still gets an owner, so its trees are reclaimed on host exit.
 */
function getOwnerId(ctx: ExtensionContext | undefined): string {
	if (!ctx) return HOST_OWNER;
	try {
		return ctx.sessionManager.getSessionId() || HOST_OWNER;
	} catch {
		// A context from a replaced session throws on read; its trees belong to the host.
		return HOST_OWNER;
	}
}

/** Files remembered per session; the oldest are forgotten first, which only disables the check for them. */
const MAX_LEDGER_FILES_PER_OWNER = 4_096;

/**
 * What each session last saw of each file, as a SHA-256 of its bytes.
 *
 * Problem: sessions A and B read `notes.md`; B edits it; A then calls
 * write_file with the full content it built from its own read, silently
 * replacing B's change. The mutation queue serializes the two writes but
 * cannot tell that A's content is stale.
 *
 * read_file records the hash of the whole file, and write_file / edit_file
 * record the hash of what they wrote. write_file refuses to replace a file
 * whose current hash differs from the recorded one, so A must read again.
 * A file the session never read or wrote has no record and is written as
 * before. A content hash, not the mtime, decides: a touch or a checkout that
 * restores the same bytes is not a change.
 */
class FileReadLedger {
	private readonly owners = new Map<string, Map<string, string>>();

	get(owner: string, file: string): string | undefined {
		return this.owners.get(owner)?.get(file);
	}

	set(owner: string, file: string, hash: string): void {
		let files = this.owners.get(owner);
		if (!files) {
			files = new Map();
			this.owners.set(owner, files);
		}
		// Re-insert so the Map's insertion order is least recently recorded first.
		files.delete(file);
		files.set(file, hash);
		if (files.size > MAX_LEDGER_FILES_PER_OWNER) {
			const oldest = files.keys().next();
			if (!oldest.done) files.delete(oldest.value);
		}
	}
}

function contentHash(content: Buffer | string): string {
	return createHash("sha256").update(content).digest("hex");
}

/**
 * The ledger's name for a file: its real path, so a symlink and its target,
 * or `/var` and `/private/var` on macOS, are one file. A file that does not
 * exist yet is named by its parent's real path.
 */
async function ledgerKey(absolutePath: string): Promise<string> {
	const resolved = path.resolve(absolutePath);
	try {
		return await realpath(resolved);
	} catch {
		try {
			return path.join(await realpath(path.dirname(resolved)), path.basename(resolved));
		} catch {
			return resolved;
		}
	}
}

/** A local file's text as UTF-8 chunks, feeding its raw bytes into `hash` on the way. */
async function* hashedFileTextChunks(filePath: string, hash: Hash, signal: AbortSignal | undefined) {
	const decoder = new StringDecoder("utf8");
	for await (const chunk of createReadStream(filePath, { signal })) {
		hash.update(chunk as Buffer);
		const text = decoder.write(chunk as Buffer);
		if (text) yield text;
	}
	const rest = decoder.end();
	if (rest) yield rest;
}

function getContextOutputLimit(ctx: ExtensionContext | undefined): number | undefined {
	const limit = getContextValue<number>(ctx, "commandOutputLimit");
	return typeof limit === "number" && Number.isFinite(limit) ? limit : undefined;
}

function resolveStepMaxChars(requested: number | undefined, ctx: ExtensionContext | undefined): number {
	const configured = getContextOutputLimit(ctx);
	const upperBound = configured === undefined ? MAX_STEP_MAX_CHARS : Math.max(MIN_STEP_MAX_CHARS, configured * 2);
	return Math.max(MIN_STEP_MAX_CHARS, Math.min(MAX_STEP_MAX_CHARS, requested ?? DEFAULT_STEP_MAX_CHARS, upperBound));
}

function textFromResult(result: AnyResult): string {
	return result.content
		.map((block) => (block.type === "text" && typeof block.text === "string" ? block.text : ""))
		.join("\n");
}

function withStepTextLimit(
	toolName: StepTruncationToolName,
	text: string,
	maxChars: number,
): { text: string; truncated: boolean } {
	if (text.length <= maxChars) return { text, truncated: false };
	const hint = STEP_TRUNCATION_HINTS[toolName];
	const compatibilitySuffix = toolName === "read_file" ? `\n\n[Output truncated to ${maxChars} characters.]` : "";
	const prefix = `${hint.banner}\n${hint.continuation}\n\n`;
	if (prefix.length + compatibilitySuffix.length >= maxChars) {
		return { text: `${prefix}${compatibilitySuffix}`, truncated: true };
	}
	const remaining = maxChars - prefix.length - compatibilitySuffix.length;
	// Keep both ends: diagnostics and command output often put the useful part at EOF.
	const head = Math.ceil(remaining * 0.7);
	const tail = Math.max(0, remaining - head);
	const body = tail > 0 ? `${text.slice(0, head)}\n...\n${text.slice(-tail)}` : text.slice(0, head);
	return { text: `${prefix}${body}${compatibilitySuffix}`, truncated: true };
}

/**
 * Bound run_command text while keeping recovery metadata intact.
 *
 * Only a text whose complete form was stored may be shortened: dropping the
 * middle of the only surviving copy would lose observations that cannot be
 * re-read, which is worse than exceeding the inline budget.
 */
function limitRunCommandText(
	text: string,
	maxChars: number,
	fullOutputPath: string | undefined,
	footer: BashToolDetails["outputFooter"],
): { text: string; truncated: boolean } {
	if (!fullOutputPath || text.length <= maxChars) return { text, truncated: false };
	const { body, status } = splitCommandOutputFooter(text, footer);
	const notice = `\n\n[Full output: ${fullOutputPath}]`;
	const suffix = `${notice}${status ? `\n\n${status}` : ""}`;
	const prefix = maxChars < 512 ? "[Output truncated]\n" : `${STEP_TRUNCATION_HINTS.run_command.banner}\n\n`;
	// A path/status longer than the cap must remain usable, even without inline output.
	const remaining = Math.max(0, maxChars - prefix.length - suffix.length);
	let limitedBody = "";
	if (body.length <= remaining) {
		limitedBody = body;
	} else if (remaining >= 5) {
		const head = Math.ceil((remaining - 5) * 0.7);
		const tail = remaining - 5 - head;
		limitedBody = `${body.slice(0, head)}\n...\n${tail > 0 ? body.slice(-tail) : ""}`;
	} else if (remaining > 0) {
		limitedBody = body.slice(-remaining);
	}
	return { text: `${prefix}${limitedBody}${suffix}`, truncated: true };
}

/** Preserve the historical read_file suffix used by clients that display caps verbatim. */
function withReadTextLimit(text: string, maxChars: number): { text: string; truncated: boolean } {
	if (text.length <= maxChars) return { text, truncated: false };
	return {
		text: `${text.slice(0, maxChars)}\n\n[Output truncated to ${maxChars} characters.]`,
		truncated: true,
	};
}

function applyStepTextLimit(result: AnyResult, toolName: StepTruncationToolName, maxChars: number): AnyResult {
	const text = textFromResult(result);
	const fullOutputPath =
		typeof result.details?.fullOutputPath === "string" ? result.details.fullOutputPath : undefined;
	// Validate the producer framing here as well: a hook could inject malformed details.
	const outputFooter = readCommandOutputFooter((result.details as BashToolDetails | undefined)?.outputFooter);
	const limited =
		toolName === "run_command"
			? limitRunCommandText(text, maxChars, fullOutputPath, outputFooter)
			: withStepTextLimit(toolName, text, maxChars);
	if (!limited.truncated) return result;
	return {
		...result,
		content: [{ type: "text", text: limited.text }],
		details: {
			...(result.details && typeof result.details === "object" ? result.details : {}),
			stepTruncated: true,
			...(toolName === "run_command"
				? {
						// The replacement framing is what the new text actually ends with.
						outputFooter: {
							notice: fullOutputPath ? `\n\n[Full output: ${fullOutputPath}]` : "",
							status: outputFooter?.status ?? "",
						},
					}
				: {}),
		},
	} as AnyResult;
}

function isCallerAborted(signal: AbortSignal | undefined): boolean {
	return signal?.aborted === true;
}

/** Run a native Pi tool with a bounded Step deadline while preserving caller cancellation. */
async function executeNativeWithTimeout(
	native: AnyToolDefinition,
	toolCallId: string,
	args: unknown,
	signal: AbortSignal | undefined,
	onUpdate: AgentToolUpdateCallback<any> | undefined,
	ctx: ExtensionContext | undefined,
	timeoutMs: number,
): Promise<{ result?: AnyResult; timedOut: boolean }> {
	if (isCallerAborted(signal)) throw new Error("Operation aborted");
	const controller = new AbortController();
	let timedOut = false;
	const onAbort = () => controller.abort();
	signal?.addEventListener("abort", onAbort, { once: true });
	const timeout = setTimeout(() => {
		timedOut = true;
		controller.abort();
	}, timeoutMs);
	let raceTimer: ReturnType<typeof setTimeout> | undefined;
	let execution: Promise<AnyResult> | undefined;
	try {
		// Keep synchronous validation failures inside the cleanup boundary too.
		execution = Promise.resolve(
			native.execute(toolCallId, args, controller.signal, onUpdate, ctx as ExtensionContext),
		);
		const result = await Promise.race([
			execution,
			new Promise<AnyResult | undefined>((resolve) => {
				raceTimer = setTimeout(() => resolve(undefined), timeoutMs);
			}),
		]);
		if (result === undefined) {
			timedOut = true;
			controller.abort();
			void execution.catch(() => undefined);
			return { timedOut: true };
		}
		return { result, timedOut };
	} catch (error) {
		if (timedOut && !isCallerAborted(signal)) {
			void execution?.catch(() => undefined);
			return { timedOut: true };
		}
		throw error;
	} finally {
		clearTimeout(timeout);
		if (raceTimer !== undefined) clearTimeout(raceTimer);
		signal?.removeEventListener("abort", onAbort);
	}
}
type Renderer<TArgs = any, TState = any> = {
	renderCall?: (args: TArgs, theme: any, context: ToolRenderContext<TState, TArgs>) => Component;
	renderResult?: (
		result: AnyResult,
		options: ToolRenderResultOptions,
		theme: any,
		context: ToolRenderContext<TState, TArgs>,
	) => Component;
};

/** Keep the underlying Pi component/state while changing only its visible title. */
class RenamedRendererComponent implements Component {
	readonly wantsKeyRelease?: boolean;
	readonly inner: Component;
	readonly from: string;
	readonly to: string;

	constructor(inner: Component, from: string, to: string) {
		this.inner = inner;
		this.from = from;
		this.to = to;
		this.wantsKeyRelease = inner.wantsKeyRelease;
	}

	render(width: number): string[] {
		let replaced = false;
		return this.inner.render(width).map((line) => {
			if (replaced) return line;
			const index = line.indexOf(this.from);
			if (index < 0) return line;
			replaced = true;
			return `${line.slice(0, index)}${this.to}${line.slice(index + this.from.length)}`;
		});
	}

	handleInput(data: string): void {
		this.inner.handleInput?.(data);
	}

	invalidate(): void {
		this.inner.invalidate();
	}
}

function unwrapRendererComponent(component: Component | undefined): Component | undefined {
	return component instanceof RenamedRendererComponent ? component.inner : component;
}

function renameRendererComponent(component: Component, from: string, to: string): Component {
	return from === to ? component : new RenamedRendererComponent(component, from, to);
}

/** Keep renderer state/context native while presenting Step-shaped arguments. */
function aliasDefinition<
	TStepSchema extends ReturnType<typeof Type.Object>,
	TNativeArgs,
	TDetails = unknown,
	TState = any,
>(
	step: {
		name: StepToolName;
		label: string;
		description: string;
		promptSnippet: string;
		promptGuidelines?: string[];
		parameters: TStepSchema;
	},
	native: ToolDefinition<any, TDetails, TState>,
	mapArgs: (args: any) => TNativeArgs,
): ToolDefinition<TStepSchema, TDetails, TState> {
	const renderer = native as Renderer<TNativeArgs, TState>;
	return {
		name: step.name,
		label: step.label,
		description: step.description,
		promptSnippet: step.promptSnippet,
		promptGuidelines: step.promptGuidelines,
		parameters: step.parameters,
		constrainedSampling: native.constrainedSampling,
		executionMode: native.executionMode,
		renderShell: native.renderShell,
		execute: (toolCallId, args, signal, onUpdate, ctx) =>
			native.execute(toolCallId, mapArgs(args), signal, onUpdate, ctx),
		renderCall: renderer.renderCall
			? (args, theme, context) =>
					renameRendererComponent(
						renderer.renderCall!(mapArgs(args), theme, {
							...context,
							lastComponent: unwrapRendererComponent(context.lastComponent),
							args: mapArgs(args),
						}),
						native.name,
						step.name,
					)
			: undefined,
		renderResult: renderer.renderResult
			? (result, options, theme, context) =>
					renameRendererComponent(
						renderer.renderResult!(result, options, theme, {
							...context,
							lastComponent: unwrapRendererComponent(context.lastComponent),
							args: mapArgs(context.args),
						}),
						native.name,
						step.name,
					)
			: undefined,
	};
}

function mapListDirectoryArgs(args: ListDirectoryInput): { path?: string; limit?: number } {
	return { path: args.path, limit: args.max_entries };
}

type DirectoryEntry = { name: string; kind: "dir" | "link" | "file" };

/** Execute the Step directory contract (hidden filtering and directory-first order). */
async function executeListDirectory(
	args: ListDirectoryInput,
	cwd: string,
	operations: LsOperations | undefined,
	signal: AbortSignal | undefined,
): Promise<AnyResult> {
	if (signal?.aborted) throw new Error("Operation aborted");
	const target = args.path ?? ".";
	const absolute = resolveToCwd(target, cwd);
	const ops = operations ?? {
		exists: pathExists,
		stat: fsStat,
		readdir: async (path: string) =>
			(await fsReaddir(path, { withFileTypes: true })).map((entry) =>
				entry.isDirectory() ? `${entry.name}/` : entry.isSymbolicLink() ? `${entry.name}@` : entry.name,
			),
	};
	if (!(await ops.exists(absolute))) throw new Error(`Path not found: ${absolute}`);
	const stat = await ops.stat(absolute);
	if (!stat.isDirectory()) throw new Error(`Not a directory: ${absolute}`);
	const rawEntries = await ops.readdir(absolute);
	const includeHidden = args.include_hidden ?? false;
	const entries: DirectoryEntry[] = rawEntries
		.filter((entry) => includeHidden || !entry.replace(/[/@]$/u, "").startsWith("."))
		.map((entry) => {
			if (entry.endsWith("/")) return { name: entry.slice(0, -1), kind: "dir" as const };
			if (entry.endsWith("@")) return { name: entry.slice(0, -1), kind: "link" as const };
			return { name: entry, kind: "file" as const };
		});
	entries.sort((left, right) => {
		const leftRank = left.kind === "dir" ? 0 : 1;
		const rightRank = right.kind === "dir" ? 0 : 1;
		return leftRank - rightRank || left.name.localeCompare(right.name);
	});
	const maxEntries = Math.max(1, Math.min(1000, args.max_entries ?? 200));
	const selected = entries.slice(0, maxEntries);
	const lines = selected.map(
		(entry) =>
			`${entry.kind === "dir" ? "dir" : entry.kind === "link" ? "link" : "file"} ${entry.name}${entry.kind === "dir" ? "/" : entry.kind === "link" ? "@" : ""}`,
	);
	const truncated = entries.length > selected.length;
	if (truncated) lines.push(`... (${entries.length - selected.length} more entries)`);
	return {
		content: [{ type: "text", text: lines.join("\n") || "(empty directory)" }],
		details: {
			path: target,
			returnedEntries: selected.length,
			totalEntries: entries.length,
			directories: entries.filter((entry) => entry.kind === "dir").length,
			files: entries.filter((entry) => entry.kind !== "dir").length,
			truncated,
			...(truncated ? { entryLimitReached: selected.length } : {}),
		},
	};
}

function mapFindFilesArgs(args: FindFilesInput): { pattern: string; path?: string; limit?: number } {
	return { pattern: args.pattern, path: args.path, limit: args.max_results ?? 100 };
}

function mapSearchFilesArgs(args: SearchFilesInput): {
	pattern: string;
	path?: string;
	glob?: string;
	context?: number;
	limit?: number;
} {
	return {
		pattern: args.pattern,
		path: args.path,
		glob: args.glob,
		context: args.context_lines,
		limit: args.max_results,
	};
}

function nativeDetails(result: AnyResult): Record<string, unknown> {
	return result.details && typeof result.details === "object" ? (result.details as Record<string, unknown>) : {};
}

/**
 * Read the structured match list the find tool reports in `details.files`.
 * Returns `[]` when the search genuinely matched nothing, and `undefined` when
 * the backend did not report paths at all (custom/remote find operations), so
 * the caller knows whether to trust an empty result or fall back to text.
 */
function findFilesFromDetails(result: AnyResult): string[] | undefined {
	const files = nativeDetails(result).files;
	if (!Array.isArray(files)) return undefined;
	const paths: string[] = [];
	for (const entry of files) {
		if (typeof entry !== "string") return undefined;
		const display = entry.trim();
		if (display.length > 0) paths.push(display);
	}
	return paths;
}

/**
 * Fallback for backends that do not report `details.files` (custom/remote find
 * operations). Native find appends its notices as one bracketed block after a
 * blank line, so strip that block by shape instead of dropping every line that
 * starts with "[" — bracket-prefixed paths such as `[id]/page.tsx` are valid
 * matches, and a narrowed search returns them relative to the search root, so
 * they arrive with the bracket in the first position.
 */
function stripNativeFindNotices(text: string): string[] {
	const withoutNotice = text.replace(/\n\n\[[^\n]*\]$/u, "");
	return withoutNotice
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.length > 0 && line !== "No files found matching pattern");
}

function resolveNativePath(display: string, searchRoot: string): string {
	return path.isAbsolute(display) ? display : path.resolve(searchRoot, display);
}

/** Split an absolute glob so fd searches from its literal directory prefix. */
function splitAbsolutePattern(pattern: string): { directory: string; pattern: string } | undefined {
	if (!path.isAbsolute(pattern)) return undefined;
	const wildcard = pattern.search(/[*?[{]/u);
	if (wildcard < 0) {
		return { directory: path.dirname(pattern), pattern: path.basename(pattern) };
	}
	const separator = pattern.lastIndexOf("/", wildcard);
	if (separator < 0) return undefined;
	const directory = pattern.slice(0, separator) || path.parse(pattern).root;
	return { directory, pattern: pattern.slice(separator + 1) || "*" };
}

async function executeFindFiles(
	native: AnyToolDefinition,
	args: FindFilesInput,
	cwd: string,
	signal: AbortSignal | undefined,
	onUpdate: AgentToolUpdateCallback<any> | undefined,
	ctx: ExtensionContext | undefined,
): Promise<AnyResult> {
	const effectiveCwd = getToolCwd(ctx, cwd);
	const requestedLimit = Math.max(1, Math.min(1_000, args.max_results ?? 100));
	const absoluteScope = splitAbsolutePattern(args.pattern);
	// Ask Pi for a broad set before applying the Step limit, otherwise sorting
	// only the first native page can put an older file ahead of a newer one.
	const nativeArgs = {
		pattern: absoluteScope?.pattern ?? args.pattern,
		path: absoluteScope?.directory ?? args.path,
		limit: Math.max(NATIVE_FIND_LIMIT, requestedLimit),
	};
	const timeoutMs = getContextValue<number>(ctx, "toolTimeoutMs") ?? FIND_TIMEOUT_MS;
	const execution = await executeNativeWithTimeout(
		native,
		"step-find-files",
		nativeArgs,
		signal,
		onUpdate,
		ctx,
		Math.max(1, timeoutMs),
	);
	if (execution.timedOut || !execution.result) {
		return {
			content: [{ type: "text", text: "WARNING: find_files scan timed out before all matches were collected." }],
			details: { timedOut: true, stepTruncated: true },
		} as AnyResult;
	}

	const result = execution.result;
	// Prefer the paths the find tool already resolved; only backends that report
	// no structured list need the rendered text parsed.
	const structuredPaths = findFilesFromDetails(result);
	const rawPaths = structuredPaths ?? stripNativeFindNotices(textFromResult(result));
	const searchRoot = resolveToCwd(nativeArgs.path ?? ".", effectiveCwd);
	const ranked = await Promise.all(
		rawPaths.map(async (display) => {
			const prefixedDisplay =
				absoluteScope && !path.isAbsolute(display) ? path.join(absoluteScope.directory, display) : display;
			let mtimeMs = 0;
			try {
				mtimeMs = (await fsStat(resolveNativePath(display, searchRoot))).mtimeMs;
			} catch {
				// A file can disappear between fd output and stat; keep it in the
				// deterministic tail rather than dropping an otherwise valid match.
			}
			return { display: prefixedDisplay.split(path.sep).join("/"), mtimeMs };
		}),
	);
	ranked.sort((left, right) => right.mtimeMs - left.mtimeMs || left.display.localeCompare(right.display, "en"));
	const returned = ranked.slice(0, requestedLimit).map((entry) => entry.display);
	const details = nativeDetails(result);
	const nativeCapped = typeof details.resultLimitReached === "number" || details.truncation !== undefined;
	const truncated = nativeCapped || ranked.length > returned.length;
	const maxChars = resolveStepMaxChars(undefined, ctx);
	const limited = withStepTextLimit("find_files", returned.join("\n") || "(no matches)", maxChars);
	return {
		...result,
		content: [{ type: "text", text: limited.text }],
		details: {
			...details,
			...(ranked.length > returned.length && details.resultLimitReached === undefined
				? { resultLimitReached: requestedLimit }
				: {}),
			matchedFiles: ranked.length,
			returnedFiles: returned.length,
			truncated: truncated || limited.truncated,
			timedOut: false,
			stepTruncated: limited.truncated,
		},
	} as AnyResult;
}

type SearchRow = { display: string; line: number; text: string };

/**
 * Read the structured match rows the grep tool reports in `details.matchRows`.
 * Returns undefined when the backend did not provide them (custom/remote search
 * operations), so the caller can fall back to parsing the rendered text.
 */
function searchRowsFromDetails(result: AnyResult): SearchRow[] | undefined {
	const details = result.details;
	if (!details || typeof details !== "object") return undefined;
	const matches = (details as { matchRows?: unknown }).matchRows;
	if (!Array.isArray(matches) || matches.length === 0) return undefined;
	const rows: SearchRow[] = [];
	for (const entry of matches) {
		if (!entry || typeof entry !== "object") return undefined;
		const { path: display, line, text } = entry as { path?: unknown; line?: unknown; text?: unknown };
		if (typeof display !== "string" || typeof line !== "number" || !Number.isFinite(line)) return undefined;
		rows.push({ display, line, text: typeof text === "string" ? text : "" });
	}
	return rows;
}

/**
 * Fallback for backends that do not report structured rows (custom/remote
 * search operations). The native grep tool supplies `details.matches`, so this
 * only runs when those are absent; the lazy path group is the best that can be
 * done from rendered text, which is exactly why the structured form is primary.
 */
function parseNativeSearchRows(text: string): SearchRow[] {
	const rows: SearchRow[] = [];
	for (const rawLine of text.split("\n")) {
		const line = rawLine.trimEnd();
		// Match the row shape, not a prefix: "[" and "WARNING:" can start valid paths.
		// The path group must stay lazy: matched text can itself contain ":<digits>:"
		// shapes (compiler errors, timestamps), and a greedy path would swallow up to
		// the last one, mis-reading the line number and reloading the wrong line.
		const match = /^(.*?):(\d+): (.*)$/u.exec(line);
		if (match) {
			rows.push({ display: match[1] ?? "", line: Number(match[2]), text: match[3] ?? "" });
		}
	}
	return rows.filter((row) => row.display.length > 0 && Number.isFinite(row.line));
}

/**
 * A line as `search_files` shows it: at most `SEARCH_MAX_RENDERED_LINE_CHARS`
 * characters. A cut line says so in words, with the line's real length when it
 * is known: a bare "..." reads like the source's own text (spread syntax, an
 * ellipsis in prose), so the model could not tell the line went on.
 */
function shortenSearchLine(line: string, length?: number): string {
	const normalized = line.replace(/\r$/u, "");
	// `length` counts the whole line; a kept text that is the whole line drops its CR above.
	const total = length === undefined ? undefined : length - (line.length === length && line.endsWith("\r") ? 1 : 0);
	if ((total ?? normalized.length) <= SEARCH_MAX_RENDERED_LINE_CHARS) return normalized;
	const shown = normalized.slice(0, SEARCH_MAX_RENDERED_LINE_CHARS);
	return total === undefined
		? `${shown}... [line truncated]`
		: `${shown}... [line truncated: ${total} chars, first ${SEARCH_MAX_RENDERED_LINE_CHARS} shown]`;
}

/** A match `search_files` left out because its line is longer than `SEARCH_MAX_LINE_LENGTH`. */
interface SkippedSearchMatch {
	readonly display: string;
	readonly line: number;
	readonly length: number;
}

const SKIPPED_MATCHES_LISTED = 5;

/**
 * Tell the model about matches it was not shown. They used to vanish silently:
 * a search whose only hits were in minified or base64 lines read as "(no
 * matches)", and the model concluded there were none.
 */
function skippedMatchesNotice(skipped: readonly SkippedSearchMatch[]): string {
	const count = skipped.length;
	const listed = skipped
		.slice(0, SKIPPED_MATCHES_LISTED)
		.map((match) => `${match.display}:${match.line} (${match.length} chars)`)
		.join(", ");
	const more = count > SKIPPED_MATCHES_LISTED ? `, and ${count - SKIPPED_MATCHES_LISTED} more` : "";
	return `[Skipped ${count} ${count === 1 ? "match" : "matches"} on ${count === 1 ? "a line" : "lines"} longer than ${SEARCH_MAX_LINE_LENGTH} characters (minified, generated or encoded data), not shown above: ${listed}${more}. To inspect one, call read_file with start_line and end_line set to that line and a small max_chars.]`;
}

/**
 * The lines of one matched file that the rendered blocks need, read without
 * holding the file (`text` line numbering). Each keeps the line's full length
 * but at most `SEARCH_MAX_LINE_LENGTH + 1` characters: enough for the
 * long-line skip and the 400-character rendering.
 */
interface SearchSourceLines {
	readonly count: number;
	readonly lines: ReadonlyMap<number, { readonly text: string; readonly length: number }>;
}

async function readSearchSourceLines(
	file: string,
	wanted: ReadonlySet<number>,
	signal: AbortSignal | undefined,
): Promise<SearchSourceLines> {
	const lines = new Map<number, { text: string; length: number }>();
	const count = await scanLines(fileTextChunks(file, signal), {
		numbering: "text",
		keep: (number) => (wanted.has(number) ? SEARCH_MAX_LINE_LENGTH + 1 : 0),
		onLine: ({ number, text, length }) => {
			if (wanted.has(number)) lines.set(number, { text, length });
		},
	});
	return { count, lines };
}

function renderSearchBlocks(
	rows: readonly SearchRow[],
	files: ReadonlyMap<string, SearchSourceLines>,
	contextLines: number,
): { text: string; matches: number; filesMatched: number; skipped: SkippedSearchMatch[] } {
	const blocks: Array<{ display: string; start: number; end: number; lines: string[] }> = [];
	const accepted = new Set<string>();
	const skipped: SkippedSearchMatch[] = [];
	const sourceLineText = (source: SearchSourceLines, number: number, fallback: string) => {
		const line = source.lines.get(number);
		return line ? shortenSearchLine(line.text, line.length) : shortenSearchLine(fallback);
	};
	// A match inside another match's context is still a match (`:`), as grep marks it.
	const shownMatches = new Set(
		rows
			.filter((row) => (files.get(row.display)?.lines.get(row.line)?.length ?? 0) <= SEARCH_MAX_LINE_LENGTH)
			.map((row) => `${row.display}:${row.line}`),
	);
	const marker = (display: string, number: number) => (shownMatches.has(`${display}:${number}`) ? ":" : "-");
	for (const row of rows) {
		const source = files.get(row.display);
		const sourceLine = source?.lines.get(row.line);
		// Pi's rg renderer shortens long lines, but Step deliberately skips them
		// so a binary/generated blob cannot dominate the model context. The
		// skip is reported after the blocks, so the match is not lost silently.
		if (sourceLine !== undefined && sourceLine.length > SEARCH_MAX_LINE_LENGTH) {
			skipped.push({ display: row.display, line: row.line, length: sourceLine.length });
			continue;
		}
		if (!source) {
			const previous = blocks.at(-1);
			if (previous && previous.display === row.display && previous.end + 1 === row.line) {
				previous.lines.push(`${row.display}:${row.line}: ${shortenSearchLine(row.text)}`);
				previous.end = row.line;
			} else {
				blocks.push({
					display: row.display,
					start: row.line,
					end: row.line,
					lines: [`${row.display}:${row.line}: ${shortenSearchLine(row.text)}`],
				});
			}
			accepted.add(`${row.display}:${row.line}`);
			continue;
		}
		const start = Math.max(1, row.line - contextLines);
		const end = Math.min(source.count, row.line + contextLines);
		const blockLines: string[] = [];
		for (let number = start; number <= end; number += 1) {
			const lineText = sourceLineText(source, number, number === row.line ? row.text : "");
			blockLines.push(`${row.display}:${number}${marker(row.display, number)} ${lineText}`);
		}
		const previous = blocks.at(-1);
		if (previous && previous.display === row.display && start <= previous.end + 1) {
			for (let number = Math.max(previous.end + 1, start); number <= end; number += 1) {
				const lineText = sourceLineText(source, number, "");
				previous.lines.push(`${row.display}:${number}${marker(row.display, number)} ${lineText}`);
			}
			previous.end = Math.max(previous.end, end);
		} else {
			blocks.push({ display: row.display, start, end, lines: blockLines });
		}
		accepted.add(`${row.display}:${row.line}`);
	}
	return {
		text: blocks.map((block) => block.lines.join("\n")).join("\n--\n"),
		matches: accepted.size,
		filesMatched: new Set(rows.filter((row) => accepted.has(`${row.display}:${row.line}`)).map((row) => row.display))
			.size,
		skipped,
	};
}

async function executeSearchFiles(
	native: AnyToolDefinition,
	args: SearchFilesInput,
	cwd: string,
	signal: AbortSignal | undefined,
	onUpdate: AgentToolUpdateCallback<any> | undefined,
	ctx: ExtensionContext | undefined,
): Promise<AnyResult> {
	const effectiveCwd = getToolCwd(ctx, cwd);
	const requestedLimit = Math.max(1, Math.min(500, args.max_results ?? 100));
	const contextLines = Math.max(0, Math.min(10, args.context_lines ?? 0));
	// Step renders context from its own reads below; native context lines would
	// be discarded after native grep read every matched file in full.
	const nativeArgs = {
		pattern: args.pattern,
		path: args.path,
		glob: args.glob,
		context: 0,
		limit: requestedLimit,
	};
	const timeoutMs = getContextValue<number>(ctx, "toolTimeoutMs") ?? SEARCH_TIMEOUT_MS;
	const execution = await executeNativeWithTimeout(
		native,
		"step-search-files",
		nativeArgs,
		signal,
		onUpdate,
		ctx,
		Math.max(1, timeoutMs),
	);
	if (execution.timedOut || !execution.result) {
		return {
			content: [{ type: "text", text: "WARNING: search_files scan timed out before all matches were collected." }],
			details: { timedOut: true, stepTruncated: true },
		} as AnyResult;
	}

	const result = execution.result;
	// Prefer the structured rows the grep tool already resolved. Falling back to
	// re-parsing the rendered text is what silently mis-reads rows whose path or
	// matched text itself contains a ":<digits>:" shape.
	const rows = searchRowsFromDetails(result) ?? parseNativeSearchRows(textFromResult(result));
	const searchRoot = resolveToCwd(args.path ?? ".", effectiveCwd);
	let searchRootIsFile = false;
	try {
		searchRootIsFile = (await fsStat(searchRoot)).isFile();
	} catch {
		// Native grep already reports a path error; keep its rows as a fallback.
	}
	const wanted = new Map<string, Set<number>>();
	for (const row of rows) {
		let lines = wanted.get(row.display);
		if (!lines) {
			lines = new Set();
			wanted.set(row.display, lines);
		}
		for (let number = Math.max(1, row.line - contextLines); number <= row.line + contextLines; number += 1) {
			lines.add(number);
		}
	}
	const files = new Map<string, SearchSourceLines>();
	for (const [display, lines] of wanted) {
		try {
			const sourcePath = searchRootIsFile ? searchRoot : resolveNativePath(display, searchRoot);
			files.set(display, await readSearchSourceLines(sourcePath, lines, signal));
		} catch {
			if (isCallerAborted(signal)) throw new Error("Operation aborted");
			// Custom/remote grep operations may not have a local file. Keep the
			// native row as a fallback instead of losing a valid match.
		}
	}
	const rendered = renderSearchBlocks(rows, files, contextLines);
	const details = nativeDetails(result);
	const nativeCapped = typeof details.matchLimitReached === "number" || details.truncation !== undefined;
	const maxChars = resolveStepMaxChars(undefined, ctx);
	// Native grep stopped at the match limit: matches past it were never collected.
	const limitNotice =
		typeof details.matchLimitReached === "number"
			? `[Stopped at the match limit (${details.matchLimitReached}); there may be more matches. Narrow the pattern, path or glob, or raise max_results (up to 500).]`
			: "";
	// The notices go last, so the head-and-tail cut of an oversized result keeps them.
	const body = [rendered.text, rendered.skipped.length > 0 ? skippedMatchesNotice(rendered.skipped) : "", limitNotice]
		.filter(Boolean)
		.join("\n\n");
	const limited = withStepTextLimit("search_files", body || "(no matches)", maxChars);
	return {
		...result,
		content: [{ type: "text", text: limited.text }],
		details: {
			...persistedSearchDetails(details),
			// `matches` stays the rendered match count (pre-existing contract).
			matches: rendered.matches,
			filesMatched: rendered.filesMatched,
			...(rendered.skipped.length > 0 ? { skippedLongLines: rendered.skipped.length } : {}),
			truncated: nativeCapped || limited.truncated,
			timedOut: false,
			stepTruncated: limited.truncated,
		},
	} as AnyResult;
}

/**
 * Native grep details as `search_files` persists them. `matchRows` is how the
 * grep tool hands its resolved rows to this adapter during the call; nothing
 * reads it from a recorded result, and kept in the session it cost hundreds of
 * bytes per row (megabytes before rows were shortened). `truncation.content`
 * repeats the discarded native text; the renderer reads only the truncation
 * flags and limits, which are kept.
 */
function persistedSearchDetails(details: Record<string, unknown>): Record<string, unknown> {
	const persisted = Object.fromEntries(Object.entries(details).filter(([key]) => key !== "matchRows"));
	const truncation = details.truncation;
	if (truncation && typeof truncation === "object") {
		persisted.truncation = Object.fromEntries(Object.entries(truncation).filter(([key]) => key !== "content"));
	}
	return persisted;
}

function mapReadFileArgs(args: ReadFileInput): { path: string; offset?: number; limit?: number } {
	const start = args.start_line;
	const end = args.end_line;
	if (start !== undefined && end !== undefined && end < start) {
		throw new Error("end_line must be greater than or equal to start_line");
	}
	return {
		path: args.path,
		offset: start,
		limit:
			start !== undefined && end !== undefined
				? end - start + 1
				: start === undefined && end !== undefined
					? end
					: undefined,
	};
}

/** Apply Step's explicit character cap while retaining Pi's native image path. */
async function executeReadFile(
	native: AnyToolDefinition,
	args: ReadFileInput,
	cwd: string,
	readOptions: ReadToolOptions | undefined,
	signal: AbortSignal | undefined,
	onUpdate: AgentToolUpdateCallback<any> | undefined,
	ctx: ExtensionContext | undefined,
	ledger: FileReadLedger,
): Promise<AnyResult> {
	const effectiveCwd = getToolCwd(ctx, cwd);
	const absolute = await resolveReadPathAsync(args.path, effectiveCwd);
	if (readOptions?.operations && !readOptions.operations.detectImageMimeType) {
		// A remote operation without image detection is intentionally delegated to
		// Pi's reader. Keep the original context so provider/model-aware image
		// handling and extension hooks remain intact.
		const result = await native.execute(
			"step-read-file",
			mapReadFileArgs(args),
			signal,
			onUpdate,
			ctx as ExtensionContext,
		);
		const maxChars = resolveStepMaxChars(args.max_chars, ctx);
		const limited = withReadTextLimit(textFromResult(result), maxChars);
		return limited.truncated
			? ({
					...result,
					content: [{ type: "text", text: limited.text }],
					details: { ...(nativeDetails(result) ?? {}), stepTruncated: true },
				} as AnyResult)
			: result;
	}
	const detectImage = readOptions?.operations?.detectImageMimeType ?? detectSupportedImageMimeTypeFromFile;
	let mimeType: string | null | undefined;
	try {
		mimeType = await detectImage(absolute);
	} catch {
		// Let the native reader produce its usual path-aware error (including the
		// macOS filename fallbacks) when image probing cannot access the path.
		return native.execute("step-read-file", mapReadFileArgs(args), signal, onUpdate, ctx as ExtensionContext);
	}
	if (mimeType) {
		// Line ranges do not apply to images. In particular, do not validate a
		// reversed range here: a model may include stale line arguments alongside
		// an image path and Pi's native image reader accepts that call.
		const result = await native.execute(
			"step-read-file",
			{ path: args.path },
			signal,
			onUpdate,
			ctx as ExtensionContext,
		);
		return result;
	}
	if (isCallerAborted(signal)) throw new Error("Operation aborted");
	const customRead = readOptions?.operations?.readFile;
	// A local file streams through the scanner, which reads it whole, so hashing it costs no second
	// read. A custom (remote) operation only offers the whole buffer and is not recorded in the ledger.
	let hash: Hash | undefined;
	let chunks: AsyncIterable<string> | string[];
	if (customRead) {
		chunks = [(await customRead(absolute)).toString("utf8")];
	} else {
		hash = createHash("sha256");
		chunks = hashedFileTextChunks(absolute, hash, signal);
	}
	const startLine = args.start_line ?? 1;
	const requestedEnd = args.end_line;
	const maxChars = resolveStepMaxChars(args.max_chars, ctx);
	// Keep only the window, and of it only what can survive the `maxChars` cut:
	// once the numbered body is past `maxChars` the rest cannot be shown.
	const selected: string[] = [];
	let bodyLength = 0;
	const inWindow = (number: number) => number >= startLine && (requestedEnd === undefined || number <= requestedEnd);
	const totalLines = await scanLines(chunks, {
		numbering: "text",
		keep: (number) => {
			if (!inWindow(number) || bodyLength > maxChars) return 0;
			const prefix = (selected.length > 0 ? 1 : 0) + `${number}: `.length;
			return Math.max(0, maxChars - bodyLength - prefix) + 1;
		},
		onLine: ({ number, text, length }) => {
			if (!inWindow(number) || bodyLength > maxChars) return;
			bodyLength += (selected.length > 0 ? 1 : 0) + `${number}: `.length + length;
			selected.push(text);
		},
	});
	const start = startLine - 1;
	if (start < 0) throw new Error("start_line must be greater than or equal to 1");
	if (start >= totalLines) {
		throw new Error(`Offset ${args.start_line ?? 1} is beyond end of file (${totalLines} lines total)`);
	}
	if (requestedEnd !== undefined && requestedEnd < startLine) {
		throw new Error(`end_line (${requestedEnd}) must be greater than or equal to start_line (${startLine})`);
	}
	const end = requestedEnd === undefined ? totalLines : Math.min(totalLines, requestedEnd);
	let output = selected.map((line, index) => `${startLine + index}: ${line}`).join("\n");
	const rangeWarning =
		requestedEnd !== undefined && requestedEnd > totalLines
			? `WARNING: requested end_line ${requestedEnd} exceeds the file's ${totalLines} lines; clamped to ${totalLines}.`
			: undefined;
	if (rangeWarning) {
		output = `${rangeWarning}\n${output}`;
	}
	const limited = withReadTextLimit(output, maxChars);
	if (hash) ledger.set(getOwnerId(ctx), await ledgerKey(absolute), hash.digest("hex"));
	return {
		content: [{ type: "text", text: limited.text }],
		details: {
			startLine,
			endLine: end,
			totalLines,
			requestedEndLine: requestedEnd,
			rangeAdjusted: requestedEnd !== undefined && requestedEnd > totalLines,
			...(rangeWarning ? { warning: rangeWarning } : {}),
			stepTruncated: limited.truncated,
		},
	} as AnyResult;
}

function mapWriteFileArgs(args: WriteFileInput): WriteToolInput {
	return { path: args.path, content: args.content };
}

function isMissingFileError(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		((error as { code?: unknown }).code === "ENOENT" || (error as { code?: unknown }).code === "ENOTDIR")
	);
}

/**
 * Execute the Step write contract while retaining Pi's native preview
 * renderer.  The native writer intentionally always writes; Step's contract
 * additionally preserves CRLF files and reports no-op writes, so the adapter
 * performs the small read/compare before delegating the actual filesystem
 * operations.
 */
async function executeStepWriteFile(
	args: WriteFileInput,
	cwd: string,
	writeOptions: WriteToolOptions | undefined,
	signal: AbortSignal | undefined,
	ctx: ExtensionContext | undefined,
	ledger: FileReadLedger,
): Promise<AnyResult> {
	const absolutePath = resolveToCwd(args.path, getToolCwd(ctx, cwd));
	const configured = writeOptions?.operations;
	const readExisting = configured?.readFile ?? ((filePath: string) => readFile(filePath));
	const write = configured?.writeFile ?? ((filePath: string, content: string) => writeFileAtomic(filePath, content));
	const owner = getOwnerId(ctx);
	const mkdir =
		configured?.mkdir ?? ((directory: string) => fsMkdir(directory, { recursive: true }).then(() => undefined));
	const throwIfAborted = (): void => {
		if (signal?.aborted) throw new Error("Operation aborted");
	};

	return withFileMutationQueue(absolutePath, async () => {
		throwIfAborted();
		let existing: string | undefined;
		// The bytes as read, for the change record: its size and binary checks need them unconverted.
		let raw: Buffer | string | undefined;
		try {
			raw = await readExisting(absolutePath);
			existing = Buffer.isBuffer(raw) ? raw.toString("utf8") : raw;
		} catch (error) {
			if (!isMissingFileError(error)) throw error;
		}
		throwIfAborted();

		const content = existing === undefined ? args.content : alignTextToFileEol(existing, args.content);
		const changed = existing !== content;
		const key = await ledgerKey(absolutePath);
		const currentHash = raw === undefined ? undefined : contentHash(raw);
		if (!changed) {
			// Nothing is replaced, and the session now knows the file holds exactly what it asked for.
			if (currentHash !== undefined) ledger.set(owner, key, currentHash);
			return {
				content: [{ type: "text", text: `${args.path} already matches the requested content.` }],
				details: {
					path: args.path,
					bytesWritten: 0,
					charsWritten: 0,
					requestedBytes: Buffer.byteLength(content, "utf8"),
					requestedChars: content.length,
					changed: false,
				},
			} as AnyResult;
		}

		// Replacing a file whose bytes changed since this session last read or wrote it would discard
		// that change (another session's edit, an editor save). A deleted file has nothing left to lose.
		const known = ledger.get(owner, key);
		if (known !== undefined && currentHash !== undefined && known !== currentHash) {
			throw new Error(
				`${args.path} changed since this session last read it (another session or an editor modified it). Re-read it with read_file before writing.`,
			);
		}

		// Recorded like `write` (patch, created, previous), so diffs, undo and per-turn versions work for it too.
		const change = writeChangeDetails(args.path, raw, content);
		await mkdir(path.dirname(absolutePath));
		throwIfAborted();
		await write(absolutePath, content);
		// A created file (or parent directory) may resolve differently once it exists.
		ledger.set(owner, raw === undefined ? await ledgerKey(absolutePath) : key, contentHash(content));
		throwIfAborted();
		return {
			content: [{ type: "text", text: `Wrote ${content.length} chars to ${args.path}.` }],
			details: {
				path: args.path,
				bytesWritten: Buffer.byteLength(content, "utf8"),
				charsWritten: content.length,
				changed: true,
				...change,
			},
		} as AnyResult;
	});
}

const EDIT_PATH_ALIASES = ["file_path"] as const;
const EDIT_SEARCH_ALIASES = ["old_string", "old_str", "oldText"] as const;
const EDIT_REPLACE_ALIASES = ["new_string", "new_str", "newText"] as const;

/**
 * Normalize well-known parameter aliases from other coding-agent tool schemas
 * before TypeBox validation without dropping unrelated unknown properties.
 */
export function prepareStepEditArguments(input: unknown): EditFileInput {
	if (!input || typeof input !== "object" || Array.isArray(input)) {
		return input as EditFileInput;
	}
	const raw = input as Record<string, unknown>;
	let copy: Record<string, unknown> | undefined;
	const ensureCopy = () => {
		if (!copy) copy = { ...raw };
		return copy;
	};
	const promoteStringAlias = (canonical: string, aliases: readonly string[]) => {
		if (canonical in raw) return;
		for (const alias of aliases) {
			if (alias in raw && typeof raw[alias] === "string") {
				const target = ensureCopy();
				target[canonical] = raw[alias];
				delete target[alias];
				return;
			}
		}
	};
	promoteStringAlias("path", EDIT_PATH_ALIASES);
	promoteStringAlias("search", EDIT_SEARCH_ALIASES);
	promoteStringAlias("replace", EDIT_REPLACE_ALIASES);
	if (!("replace_all" in raw) && "replaceAll" in raw && typeof raw.replaceAll === "boolean") {
		const target = ensureCopy();
		target.replace_all = raw.replaceAll;
		delete target.replaceAll;
	}
	return (copy ?? raw) as EditFileInput;
}

function mapRunCommandArgs(args: RunCommandInput, ctx?: ExtensionContext): { command: string; timeout?: number } {
	if (
		args.timeout_ms !== undefined &&
		(args.timeout_ms < MIN_COMMAND_TIMEOUT_MS ||
			args.timeout_ms > MAX_COMMAND_TIMEOUT_MS ||
			!Number.isInteger(args.timeout_ms))
	) {
		throw new Error(`timeout_ms must be between ${MIN_COMMAND_TIMEOUT_MS} and ${MAX_COMMAND_TIMEOUT_MS}`);
	}
	if (
		args.max_output_chars !== undefined &&
		(args.max_output_chars < MIN_COMMAND_OUTPUT_CHARS ||
			args.max_output_chars > MAX_COMMAND_OUTPUT_CHARS ||
			!Number.isInteger(args.max_output_chars))
	) {
		throw new Error(`max_output_chars must be between ${MIN_COMMAND_OUTPUT_CHARS} and ${MAX_COMMAND_OUTPUT_CHARS}`);
	}
	const configuredTimeout = getContextValue<number>(ctx, "commandTimeoutMs");
	const timeoutMs =
		args.timeout_ms ?? (typeof configuredTimeout === "number" ? configuredTimeout : DEFAULT_COMMAND_TIMEOUT_MS);
	return {
		command: args.command,
		timeout: args.run_in_background === true ? undefined : timeoutMs / 1000,
	};
}

/** Preserve command recovery metadata when the Step output cap also shortens an error. */
class StepCommandError extends ShellToolError {
	readonly stepTruncated: boolean;

	constructor(error: ShellToolError, maxChars: number) {
		const details = error.details;
		const limited = limitRunCommandText(error.message, maxChars, error.fullOutputPath, details.outputFooter);
		const outputFooter = limited.truncated
			? {
					notice: error.fullOutputPath ? `\n\n[Full output: ${error.fullOutputPath}]` : "",
					status: details.outputFooter?.status ?? "",
				}
			: details.outputFooter;
		super(limited.text, { ...details, outputFooter, stepTruncated: limited.truncated }, { cause: error });
		this.stepTruncated = limited.truncated;
	}
}

export interface StepThenRunDetails {
	command: string;
	exitCode: number | null;
	timedOut: boolean;
	/** Whether run_command's Step character cap shortened its inline output. */
	stepTruncated: boolean;
	/** Complete command output, retained by run_command when inline output is shortened. */
	fullOutputPath?: string;
	/** Command facts retained independently from the enclosing file mutation. */
	execution?: BashExecutionOutcome;
	outputFooter?: BashToolDetails["outputFooter"];
	/** A check that could not be invoked; the file mutation above still applied. */
	invocationError?: string;
}

/**
 * Run the embedded run_command after a successful file mutation. A failing
 * command must not hide or repeat the already-applied mutation. Caller
 * cancellation still propagates with the mutation receipt.
 */
async function withThenRunResult(
	result: AnyResult,
	runCommand: ToolDefinition<typeof runCommandSchema>,
	command: string,
	signal: AbortSignal | undefined,
	ctx: ExtensionContext | undefined,
): Promise<AnyResult> {
	const receipt = textFromResult(result);
	let output: string;
	let exitCode: number | null = null;
	let timedOut = false;
	let execution: BashExecutionOutcome | undefined;
	let outputFooter: BashToolDetails["outputFooter"];
	let commandError: unknown;
	let invocationError: string | undefined;
	let isError = false;
	let stepTruncated = false;
	let fullOutputPath: string | undefined;
	try {
		// No onUpdate: command partials would reach the edit/write renderers.
		const commandResult = await runCommand.execute(
			"step-then-run",
			{ command },
			signal,
			undefined,
			ctx as ExtensionContext,
		);
		output = textFromResult(commandResult);
		const details = nativeDetails(commandResult);
		execution = readCommandExecutionOutcome((commandResult.details as BashToolDetails | undefined)?.execution);
		outputFooter = (commandResult.details as BashToolDetails | undefined)?.outputFooter;
		exitCode = execution?.exitCode ?? null;
		timedOut = execution?.timedOut === true;
		// Forward only a flag an extension or hook set on the command result; the
		// built-in command tool reports outcomes through `details.execution`.
		isError = commandResult.isError === true;
		stepTruncated = details.stepTruncated === true;
		fullOutputPath = typeof details.fullOutputPath === "string" ? details.fullOutputPath : undefined;
	} catch (error) {
		// The mutation already applied, so a check that cannot be invoked describes
		// the check, not this call. Reporting it as an invocation failure would hide
		// the change from consumers that filter error results.
		commandError = error;
		output = error instanceof Error ? error.message : String(error);
		execution = error instanceof ShellToolError ? readCommandExecutionOutcome(error.details.execution) : undefined;
		// Only a fault without observed execution facts is "could not be invoked";
		// an aborted or failing command already describes itself through `execution`.
		invocationError = execution ? undefined : describeCommandFailure(error);
		outputFooter = error instanceof ShellToolError ? error.details.outputFooter : undefined;
		exitCode = execution?.exitCode ?? null;
		timedOut = execution?.timedOut === true;
		stepTruncated = error instanceof StepCommandError && error.stepTruncated;
		fullOutputPath = error instanceof ShellToolError ? error.fullOutputPath : undefined;
	}
	// run_command already bounded the output and preserved its log/status footer.
	// Limiting it again here could discard the only reference to the full output.
	const thenRun: StepThenRunDetails = {
		command,
		exitCode,
		timedOut,
		stepTruncated,
		...(fullOutputPath ? { fullOutputPath } : {}),
		...(execution ? { execution } : {}),
		...(outputFooter ? { outputFooter } : {}),
		...(invocationError ? { invocationError } : {}),
	};
	const combined = {
		...result,
		...(isError ? { isError: true } : {}),
		content: [
			{
				type: "text",
				text: `${receipt}\n\n${thenRunMarker(command)}${output || "(no output)"}`,
			},
		],
		details: { ...nativeDetails(result), thenRun },
	} as AnyResult;
	// Only caller cancellation escalates. An adapter that stopped the command on
	// its own already reported that as an execution failure; rethrowing it here
	// would mark an applied mutation as a failed call.
	if (isCallerAborted(signal)) {
		throw new ToolExecutionError(textFromResult(combined), { ...combined, content: [] }, { cause: commandError });
	}
	return combined;
}

/** Describe why a check could not run, without the rendered status framing. */
function describeCommandFailure(error: unknown): string {
	if (error instanceof StepCommandError) return describeCommandFailure(error.cause);
	if (error instanceof ShellToolError && error.cause instanceof Error) return error.cause.message;
	return error instanceof Error ? error.message : String(error);
}

function thenRunMarker(command: string): string {
	return `then_run: $ ${command}\n`;
}

function readThenRunDetails(result: AnyResult): StepThenRunDetails | undefined {
	const value = nativeDetails(result).thenRun;
	return value && typeof value === "object" && typeof (value as StepThenRunDetails).command === "string"
		? (value as StepThenRunDetails)
		: undefined;
}

/** Appends the then_run summary below the native edit/write result component. */
class ThenRunResultComponent implements Component {
	readonly wantsKeyRelease?: boolean;
	readonly inner: Component;
	readonly extra: Text;
	private cache?: { innerLines: string[]; extraLines: string[]; lines: string[] };

	constructor(inner: Component, text: string) {
		this.inner = inner;
		this.extra = new Text(text, 0, 0);
		this.wantsKeyRelease = inner.wantsKeyRelease;
	}

	render(width: number): string[] {
		const innerLines = this.inner.render(width);
		const extraLines = this.extra.render(width);
		// Return a stable array so parent containers can reuse their cached prefix.
		if (this.cache?.innerLines === innerLines && this.cache.extraLines === extraLines) return this.cache.lines;
		const lines = [...innerLines, ...extraLines];
		this.cache = { innerLines, extraLines, lines };
		return lines;
	}

	handleInput(data: string): void {
		this.inner.handleInput?.(data);
	}

	invalidate(): void {
		this.cache = undefined;
		this.inner.invalidate();
		this.extra.invalidate();
	}
}

function formatThenRunSummary(result: AnyResult, thenRun: StepThenRunDetails, expanded: boolean, theme: any): string {
	const command = thenRun.command.replace(/\s+/gu, " ").trim();
	// Keep the summary short: the notice text belongs in the expanded body.
	// Keep the summary short; the full sentence belongs in the expanded body.
	const executionStatus =
		thenRun.execution?.status === "unknown"
			? "failed"
			: thenRun.execution
				? commandOutcomeNotice(thenRun.execution)
				: undefined;
	const status = executionStatus
		? theme.fg("error", executionStatus)
		: thenRun.invocationError
			? theme.fg("error", "check failed to start")
			: thenRun.timedOut
				? theme.fg("error", "timed out")
				: thenRun.exitCode === 0
					? theme.fg("success", "exit 0")
					: theme.fg("error", thenRun.exitCode === null ? "failed" : `exit ${thenRun.exitCode}`);
	const summary = `${theme.fg("muted", `then_run $ ${command} ·`)} ${status}`;
	if (!expanded) return summary;
	const text = textFromResult(result);
	const markerIndex = text.indexOf(thenRunMarker(thenRun.command));
	if (markerIndex < 0) return summary;
	const observedBody = text.slice(markerIndex + thenRunMarker(thenRun.command).length);
	const footer = readCommandOutputFooter(thenRun.outputFooter);
	// New records declare their own framing. Legacy records carry none, so they
	// keep the historical text-based strip to avoid showing the status twice.
	const body = footer
		? splitCommandOutputFooter(observedBody, footer).body
		: observedBody.replace(
				/\n\n(Command exited with code \d+|Command timed out[^\n]*|Command terminated by signal \S+|Command aborted)$/u,
				"",
			);
	return `${theme.fg("toolOutput", body)}\n${summary}`;
}

/** Wrap a native edit/write result renderer so then_run output stays visible. */
function withThenRunRenderResult(renderResult: Renderer["renderResult"]): Renderer["renderResult"] {
	if (!renderResult) return undefined;
	return (result, options, theme, context) => {
		const lastComponent =
			context.lastComponent instanceof ThenRunResultComponent ? context.lastComponent.inner : context.lastComponent;
		const inner = renderResult(result, options, theme, { ...context, lastComponent });
		const thenRun = options.isPartial ? undefined : readThenRunDetails(result);
		if (!thenRun) return inner;
		return new ThenRunResultComponent(inner, formatThenRunSummary(result, thenRun, options.expanded, theme));
	};
}

type StepEditPreview = EditDiffResult | EditDiffError;

type StepEditCallRenderComponent = Box & {
	preview?: StepEditPreview;
	previewArgsKey?: string;
	previewPending?: boolean;
	settledError?: boolean;
	settled?: boolean;
};

type StepEditRenderState = {
	callComponent?: StepEditCallRenderComponent;
};

function getStepEditHeaderBg(
	preview: StepEditPreview | undefined,
	settledError: boolean | undefined,
	theme: Theme,
): (text: string) => string {
	if (preview) {
		return "error" in preview
			? (text: string) => theme.bg("toolErrorBg", text)
			: (text: string) => theme.bg("toolSuccessBg", text);
	}
	return settledError
		? (text: string) => theme.bg("toolErrorBg", text)
		: (text: string) => theme.bg("toolPendingBg", text);
}

function buildStepEditCallComponent(
	component: StepEditCallRenderComponent,
	rawPath: string | undefined,
	theme: Theme,
	cwd: string,
): StepEditCallRenderComponent {
	component.setBgFn(getStepEditHeaderBg(component.preview, component.settledError, theme));
	component.clear();
	const pathDisplay = renderToolPath(str(rawPath), theme, cwd);
	component.addChild(new Text(`${theme.fg("toolTitle", theme.bold("edit_file"))} ${pathDisplay}`, 0, 0));

	if (!component.preview) return component;
	const body =
		"error" in component.preview ? theme.fg("error", component.preview.error) : renderDiff(component.preview.diff);
	component.addChild(new Spacer(1));
	component.addChild(new Text(body, 0, 0));
	return component;
}

function setStepEditPreview(
	component: StepEditCallRenderComponent,
	preview: StepEditPreview,
	argsKey: string | undefined,
): boolean {
	const current = component.preview;
	const changed =
		current === undefined ||
		("error" in current && "error" in preview
			? current.error !== preview.error
			: "error" in current !== "error" in preview) ||
		(!("error" in current) &&
			!("error" in preview) &&
			(current.diff !== preview.diff || current.firstChangedLine !== preview.firstChangedLine));
	component.preview = preview;
	component.previewArgsKey = argsKey;
	component.previewPending = false;
	return changed;
}

function getStepEditPreviewInput(
	args: unknown,
): { path: string; search: string; replace: string; replaceAll: boolean } | null {
	const prepared = prepareStepEditArguments(args) as Partial<EditFileInput> | undefined;
	if (!prepared || typeof prepared.path !== "string" || !prepared.path) return null;
	if (typeof prepared.search !== "string" || typeof prepared.replace !== "string") return null;
	return {
		path: prepared.path,
		search: prepared.search,
		replace: prepared.replace,
		replaceAll: prepared.replace_all === true,
	};
}

function createStepEditRenderer(): {
	renderCall: NonNullable<
		ToolDefinition<typeof editFileSchema, EditToolDetails | undefined, StepEditRenderState>["renderCall"]
	>;
	renderResult: NonNullable<
		ToolDefinition<typeof editFileSchema, EditToolDetails | undefined, StepEditRenderState>["renderResult"]
	>;
} {
	return {
		renderCall(args, theme, context) {
			const component: StepEditCallRenderComponent =
				context.lastComponent instanceof Box
					? (context.lastComponent as StepEditCallRenderComponent)
					: (context.state.callComponent ??
						Object.assign(new Box(1, 1, (text: string) => text), {
							preview: undefined as StepEditPreview | undefined,
							previewArgsKey: undefined as string | undefined,
							previewPending: false,
							settledError: false,
							settled: false,
						}));
			context.state.callComponent = component;

			const prepared = prepareStepEditArguments(args) as Partial<EditFileInput> | undefined;
			const previewInput = getStepEditPreviewInput(prepared);
			const argsKey = previewInput ? JSON.stringify(previewInput) : undefined;
			if (component.previewArgsKey !== argsKey) {
				component.preview = undefined;
				component.previewArgsKey = argsKey;
				component.previewPending = false;
				component.settledError = false;
				component.settled = false;
			}

			if (
				context.argsComplete &&
				previewInput &&
				!component.settled &&
				!component.preview &&
				!component.previewPending
			) {
				component.previewPending = true;
				const requestKey = argsKey;
				void computeStepEditPreview(
					previewInput.path,
					previewInput.search,
					previewInput.replace,
					previewInput.replaceAll,
					context.cwd,
				).then((preview) => {
					if (component.previewArgsKey === requestKey && !component.settled) {
						setStepEditPreview(component, preview, requestKey);
						context.invalidate();
					}
				});
			}

			return buildStepEditCallComponent(component, prepared?.path, theme, context.cwd);
		},
		renderResult(result, options, theme, context) {
			const callComponent = context.state.callComponent;
			const prepared = prepareStepEditArguments(context.args) as Partial<EditFileInput> | undefined;
			const previewInput = getStepEditPreviewInput(prepared);
			const argsKey = previewInput ? JSON.stringify(previewInput) : undefined;
			const resultDiff = result.details?.diff;
			let changed = false;
			if (callComponent) {
				if (!options.isPartial) {
					callComponent.settled = true;
				}
				if (typeof resultDiff === "string") {
					changed =
						setStepEditPreview(
							callComponent,
							{ diff: resultDiff, firstChangedLine: result.details?.firstChangedLine },
							argsKey,
						) || changed;
				} else if (context.isError && callComponent.preview !== undefined) {
					callComponent.preview = undefined;
					callComponent.previewPending = false;
					changed = true;
				}
				if (callComponent.settledError !== context.isError) {
					callComponent.settledError = context.isError;
					changed = true;
				}
				if (changed) {
					buildStepEditCallComponent(callComponent, prepared?.path, theme, context.cwd);
				}
			}

			let output: string | undefined;
			if (context.isError) {
				const errorText = result.content
					.filter(
						(item): item is { type: "text"; text: string } =>
							item.type === "text" && typeof item.text === "string",
					)
					.map((item) => item.text)
					.join("\n");
				const previewError =
					callComponent?.preview && "error" in callComponent.preview ? callComponent.preview.error : undefined;
				if (errorText && errorText !== previewError) {
					output = theme.fg("error", errorText);
				}
			} else {
				const previewDiff =
					callComponent?.preview && !("error" in callComponent.preview) ? callComponent.preview.diff : undefined;
				if (resultDiff && resultDiff !== previewDiff) {
					output = renderDiff(resultDiff, { filePath: str(prepared?.path) ?? undefined });
				}
			}

			const component = (context.lastComponent as Container | undefined) ?? new Container();
			component.clear();
			if (!output) return component;
			component.addChild(new Spacer(1));
			component.addChild(new Text(output, 1, 0));
			return component;
		},
	};
}

async function suggestSimilarExistingPath(
	rawPath: string,
	absolutePath: string,
	effectiveCwd: string,
): Promise<string | undefined> {
	// 1. Check whether the caller omitted the working directory basename (e.g. parent/file instead of cwd/file).
	const cwdParent = path.dirname(effectiveCwd);
	const cwdParentPrefix = cwdParent.endsWith(path.sep) ? cwdParent : `${cwdParent}${path.sep}`;
	const cwdPrefix = effectiveCwd.endsWith(path.sep) ? effectiveCwd : `${effectiveCwd}${path.sep}`;
	if (
		cwdParent !== effectiveCwd &&
		absolutePath.startsWith(cwdParentPrefix) &&
		!absolutePath.startsWith(cwdPrefix) &&
		absolutePath !== effectiveCwd
	) {
		const candidate = path.join(effectiveCwd, path.relative(cwdParent, absolutePath));
		if (await pathExists(candidate)) {
			return path.relative(effectiveCwd, candidate);
		}
	}

	// 2. Check the same directory for a sibling file with the same stem and a different extension.
	const dir = path.dirname(absolutePath);
	const base = path.basename(absolutePath);
	const stem = path.basename(base, path.extname(base));
	if (!stem) return undefined;
	try {
		const entries = await fsReaddir(dir, { withFileTypes: true });
		const match = entries.find(
			(entry) =>
				entry.isFile() && entry.name !== base && path.basename(entry.name, path.extname(entry.name)) === stem,
		);
		if (!match) return undefined;
		const rawDir = path.dirname(rawPath);
		return rawDir === "." ? match.name : path.join(rawDir, match.name);
	} catch {
		return undefined;
	}
}

/** Execute Step's edit contract with controlled fallback matching and miss diagnostics. */
async function executeStepEdit(
	native: ToolDefinition<any, EditToolDetails | undefined>,
	toolCallId: string,
	args: EditFileInput,
	cwd: string,
	editOptions: EditToolOptions | undefined,
	signal: AbortSignal | undefined,
	onUpdate: AgentToolUpdateCallback<any> | undefined,
	ctx: ExtensionContext | undefined,
	ledger: FileReadLedger,
): Promise<AnyResult> {
	void native;
	void toolCallId;
	void onUpdate;
	if (args.search.length === 0) throw new Error("search must not be empty");
	const effectiveCwd = getToolCwd(ctx, cwd);
	const absolutePath = resolveToCwd(args.path, effectiveCwd);
	const operations: EditOperations = editOptions?.operations ?? {
		readFile: (filePath) => readFile(filePath),
		writeFile: (filePath, content) => writeFileAtomic(filePath, content),
		access: async (filePath) => {
			await fsStat(filePath);
		},
	};
	return withFileMutationQueue(absolutePath, async () => {
		if (isCallerAborted(signal)) throw new Error("Operation aborted");
		try {
			await operations.access(absolutePath);
		} catch (error) {
			if (!editOptions?.operations && isMissingFileError(error)) {
				const suggestion = await suggestSimilarExistingPath(args.path, absolutePath, effectiveCwd);
				if (suggestion) {
					const notFound = new Error(
						`File not found: ${args.path}. Did you mean ${suggestion}?`,
					) as NodeJS.ErrnoException;
					notFound.code = "ENOENT";
					throw notFound;
				}
			}
			throw error;
		}
		const originalBytes = await operations.readFile(absolutePath);
		const original = originalBytes.toString("utf8");
		if (isCallerAborted(signal)) throw new Error("Operation aborted");

		const owner = getOwnerId(ctx);
		const key = await ledgerKey(absolutePath);
		const known = ledger.get(owner, key);
		const originalHash = contentHash(originalBytes);
		const readState: StepEditReadState = editOptions?.operations
			? "current"
			: known === undefined
				? "unread"
				: known === originalHash
					? "current"
					: "stale";

		const applied = applyStepEditMatch(original, args.search, args.replace, args.replace_all === true);
		if (applied.status === "not_found") {
			throw new Error(
				buildStepEditMissMessage({
					path: args.path,
					original,
					search: args.search,
					replace: args.replace,
					triedUnicodeEscapes: applied.triedUnicodeEscapes,
					readState,
				}),
			);
		}
		if (applied.status === "ambiguous") {
			throw new Error(
				`Search string occurs ${applied.matchCount} times in ${args.path}; provide a unique search string or set replace_all=true`,
			);
		}
		if (!applied.changed) {
			// The search matched, so this request replaces text with itself: the file
			// already holds it. Reporting that as a success ("no textual changes
			// needed") leaves the model unable to tell a no-op from an edit that
			// failed to apply, and recorded sessions show it re-sending the same edit
			// to find out. A determinate error says what the file contains instead.
			throw new ToolExecutionError(
				`No change made: ${args.path} already contains the replacement text at line ${applied.firstMatchLine} (${applied.matchCount} match${applied.matchCount === 1 ? "" : "es"}). Nothing was written. Search for the text that should change, or treat this edit as already applied.`,
				{
					content: [],
					details: {
						changed: false,
						replacedCount: 0,
						matchCount: applied.matchCount,
						firstMatchLine: applied.firstMatchLine,
					},
				},
			);
		}

		await operations.writeFile(absolutePath, applied.updated);
		// A literal/controlled search/replace cannot discard a change it did not match, so an edit never
		// blocks on the ledger. It advances the record only from the version this session knew; after a
		// change it did not see, the old record stays so that a later write_file of a stale copy is still
		// refused, and the success message notes the unseen disk change.
		if (known === undefined || known === originalHash) ledger.set(owner, key, contentHash(applied.updated));
		if (isCallerAborted(signal)) throw new Error("Operation aborted");
		const normalizedOriginal = normalizeToLF(original);
		const normalizedUpdated = normalizeToLF(applied.updated);
		const diff = generateDiffString(normalizedOriginal, normalizedUpdated);
		const staleNote =
			readState === "stale"
				? ` Note: ${args.path} had changed on disk since this session last read it; call read_file before edits that depend on surrounding lines.`
				: "";
		return {
			content: [
				{
					type: "text",
					text: `Successfully replaced ${applied.replacedCount} occurrence(s) in ${args.path}.${staleNote}`,
				},
			],
			details: {
				diff: diff.diff,
				patch: generateUnifiedPatch(args.path, normalizedOriginal, normalizedUpdated),
				firstChangedLine: diff.firstChangedLine,
				changed: true,
				replacedCount: applied.replacedCount,
				matchCount: applied.matchCount,
			},
		} as AnyResult;
	});
}

function usesCrlfOnly(content: string): boolean {
	const crlfCount = countOccurrences(content, "\r\n");
	return crlfCount > 0 && countOccurrences(content, "\n") === crlfCount;
}

function alignTextToFileEol(fileContent: string, text: string): string {
	if (!text.includes("\n") || text.includes("\r\n") || !usesCrlfOnly(fileContent)) return text;
	return text.replaceAll("\n", "\r\n");
}

function countOccurrences(text: string, needle: string): number {
	let count = 0;
	let offset = 0;
	while (true) {
		const index = text.indexOf(needle, offset);
		if (index < 0) return count;
		count += 1;
		offset = index + needle.length;
	}
}

function createFindToolsDefinition(
	fallbackDefinitions: readonly AnyToolDefinition[],
): ToolDefinition<typeof findToolsSchema, undefined> {
	return {
		name: "find_tools",
		label: "find_tools",
		description: "Search registered tools by natural-language intent, tool name, description, and parameter names.",
		promptSnippet: "Find a tool by describing the operation you need",
		parameters: findToolsSchema,
		execute: async (_toolCallId, args: FindToolsInput, _signal, _onUpdate, ctx) => {
			const definitions = ctx?.getToolCatalog?.() ?? fallbackDefinitions;
			const queryTokens = args.query.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
			const limit = Math.max(1, Math.min(20, args.limit ?? 8));
			const matches = definitions
				.map((definition) => {
					const haystack =
						`${definition.name} ${definition.description} ${JSON.stringify(definition.parameters)}`.toLowerCase();
					const score = queryTokens.reduce((total, token) => total + (haystack.includes(token) ? 1 : 0), 0);
					return { definition, score };
				})
				.filter((entry) => entry.score > 0)
				.sort(
					(left, right) => right.score - left.score || left.definition.name.localeCompare(right.definition.name),
				)
				.slice(0, limit);
			const content = matches.length
				? matches
						.map(
							({ definition, score }, index) =>
								`${index + 1}. ${definition.name} [score=${score}]\ndescription: ${definition.description}\nparameters: ${JSON.stringify(definition.parameters)}`,
						)
						.join("\n\n")
				: "(no matching tools)";
			return {
				content: [{ type: "text", text: content }],
				details: undefined,
			};
		},
	};
}

/**
 * Detached run for long-lived processes (dev servers, watchers). The child outlives the tool call,
 * but not its session: it is registered as `kind: "bash"` under the owning session, so the session's
 * teardown reclaims it while a session switch or fork leaves it running.
 *
 * `kind: "bash"` is deliberate. A background command is a side effect the user inspects, not work
 * the session is still performing, so it must not make an otherwise finished session read as busy.
 */
async function startBackgroundCommand(
	command: string,
	commandCwd: string,
	options: { shellPath?: string; agentDir?: string; ownerId: string },
): Promise<AnyResult> {
	try {
		await fsStat(commandCwd);
	} catch {
		throw new Error(`Working directory does not exist: ${commandCwd}`);
	}
	const shellConfig = getShellConfig(options.shellPath);
	const logPath = path.join(os.tmpdir(), `step-run-bg-${process.pid}-${randomUUID().slice(0, 8)}.log`);
	const logFd = openSync(logPath, "a", 0o600);
	let child: ChildProcess;
	const pipeLog = process.platform === "win32";
	try {
		child = spawnShellChild(shellConfig, command, {
			cwd: commandCwd,
			env: getShellEnv(options.agentDir),
			stdout: pipeLog ? "pipe" : logFd,
			stderr: pipeLog ? "pipe" : logFd,
		});
	} catch (error) {
		closeSync(logFd);
		throw error;
	}
	if (pipeLog) {
		// MSYS/Git Bash can fail when Windows file descriptors are inherited directly.
		// Drain pipes into a parent-owned stream; preserve backpressure and close only
		// after both child output streams have finished.
		const log = createWriteStream(logPath, { fd: logFd, autoClose: true });
		log.on("error", () => {
			if (child.pid !== undefined) killProcessTree(child.pid);
			child.stdout?.destroy();
			child.stderr?.destroy();
		});
		child.stdout?.pipe(log, { end: false });
		child.stderr?.pipe(log, { end: false });
		child.once("close", () => log.end());
		child.once("error", () => log.destroy());
	} else {
		// Unix children hold their own duplicated descriptors after spawn.
		closeSync(logFd);
	}

	await new Promise<void>((resolve, reject) => {
		child.once("spawn", () => resolve());
		child.once("error", (error) => reject(error));
	});
	const pid = child.pid;
	let guard: ParentDeathGuard | undefined;
	if (pid !== undefined) {
		registerProcess({
			pid,
			kind: "bash",
			ownerId: options.ownerId,
			label: commandLabel(command),
			cwd: commandCwd,
			logPath,
		});
		// The guard is what reclaims this tree if the host dies without running its own shutdown,
		// including SIGKILL. It is best-effort: an unavailable supervisor leaves the other layers.
		guard = armParentDeathGuard(pid);
		void guard?.ready.catch(() => {});
	}
	// One exit handler for both jobs: reclaim the registry record, and report the
	// outcome to the session that started the command. The second is what removes
	// the reason to poll this log at all.
	child.once("exit", (exitCode, signal) => {
		void guard?.disarm();
		if (pid !== undefined) {
			forgetProcessIf(pid, (entry) => entry.kind === "bash" && entry.ownerId === options.ownerId);
		}
		publishBackgroundCommandCompletion({
			ownerId: options.ownerId,
			...(pid !== undefined ? { pid } : {}),
			label: commandLabel(command),
			logPath,
			cwd: commandCwd,
			exitCode: exitCode ?? null,
			signal: signal ?? null,
		});
	});
	child.unref();
	// Stop the whole process tree, not just the wrapper shell. The child is spawned
	// detached (a process-group leader on Unix), so a bare `kill <pid>` signals only the
	// wrapper and orphans the real process (e.g. the dev server it launched). Unix:
	// `kill -TERM -<pid>` signals the group — a leading `-<pid>` without a signal token
	// parses as a signal number, so -TERM is required. Windows run_command routes through
	// Git Bash, so MSYS_NO_PATHCONV=1 keeps it from mangling taskkill's /F /T /PID flags
	// (without it MSYS rewrites `/F` to `F:/` and taskkill rejects the argument). Verified
	// on real Git Bash (MINGW64): the returned command terminates the whole tree (exit 0).
	const stopCommand =
		pid === undefined
			? undefined
			: process.platform === "win32"
				? `MSYS_NO_PATHCONV=1 taskkill /F /T /PID ${pid}`
				: `kill -TERM -${pid}`;
	return {
		content: [
			{
				type: "text",
				text: [
					`Started background command (pid ${pid ?? "unknown"}).`,
					`Log: ${logPath}`,
					// The session reports the exit as a message, so a poll here would be
					// asking the model to duplicate a fact it is about to be handed.
					"You are notified when it exits; do not poll this log or sleep to re-check it.",
					stopCommand === undefined
						? "Its output stays in the log if you need it later."
						: `Stop it and its child processes with run_command(${JSON.stringify(stopCommand)}).`,
				].join("\n"),
			},
		],
		details: { background: true, kind: "bash", pid: pid ?? null, logPath, command: commandLabel(command) },
	};
}

/** First line of a command, bounded: the label identifies a row, it is not the command itself. */
function commandLabel(command: string): string {
	const firstLine = command.trim().split("\n")[0]?.trim() ?? "";
	return firstLine.length > 120 ? `${firstLine.slice(0, 117)}...` : firstLine;
}

/** One file a patch changed, as the result reports it. */
type AppliedPatchOperation = {
	kind: "add" | "update" | "delete" | "move";
	path: string;
	destination?: string;
	/** `unchanged` when the patch named a change the file already had. */
	status: "written" | "unchanged";
	/** The same record `write_file` returns, so clients read one change format. */
	change?: WriteToolDetails;
	/**
	 * The same record for a move's destination, which came into existence. A move is two file
	 * changes: the source ends empty and the destination starts from nothing.
	 */
	destinationChange?: WriteToolDetails;
};

type ApplyPatchDetails = {
	changed: boolean;
	operations: AppliedPatchOperation[];
	/** Every path the patch named, whether or not it changed. */
	affectedPaths: string[];
};

/** What one operation of a checked patch will do, computed before anything is written. */
interface PatchStep {
	operation: PatchOperation;
	absolutePath: string;
	destinationPath?: string;
	before: Buffer | undefined;
	after: string;
	status: "written" | "unchanged";
}

/**
 * Apply a patch that changes several files.
 *
 * The whole patch is checked against the files as they are now before the first
 * write, so a patch whose last hunk does not match leaves nothing half done.
 * Files are re-read inside the queue that holds all of their mutation slots, so
 * what was checked is what is changed.
 *
 * Once writing starts it is not rolled back: a failure in the middle reports
 * the files it already wrote and the one it could not. Undoing a write that
 * succeeds and a write that fails in the same report cannot be made atomic
 * across files without a journal, and a wrong report is worse than a partial
 * one the model can see and repair.
 */
async function executeApplyPatch(
	args: ApplyPatchInput,
	cwd: string,
	writeOptions: WriteToolOptions | undefined,
	signal: AbortSignal | undefined,
	ctx: ExtensionContext | undefined,
	ledger: FileReadLedger,
): Promise<AnyResult> {
	let operations: PatchOperation[];
	try {
		operations = parsePatch(args.input);
	} catch (error) {
		// A message about the patch is the model's to fix; only a bug carries a stack.
		throw error instanceof PatchParseError ? new Error(error.message) : error;
	}

	const workdir = getToolCwd(ctx, cwd);
	const configured = writeOptions?.operations;
	const readExisting = configured?.readFile ?? ((filePath: string) => readFile(filePath));
	const write = configured?.writeFile ?? ((filePath: string, content: string) => writeFileAtomic(filePath, content));
	const mkdir =
		configured?.mkdir ?? ((directory: string) => fsMkdir(directory, { recursive: true }).then(() => undefined));
	const owner = getOwnerId(ctx);
	const throwIfAborted = (): void => {
		if (signal?.aborted) throw new Error("Operation aborted");
	};

	const readIfExists = async (absolutePath: string): Promise<Buffer | undefined> => {
		try {
			const raw = await readExisting(absolutePath);
			return Buffer.isBuffer(raw) ? raw : Buffer.from(raw, "utf8");
		} catch (error) {
			if (isMissingFileError(error)) return undefined;
			throw error;
		}
	};

	// Two sections naming one file would each be checked against the file as it is now, so the second
	// would silently undo the first. One section with several hunks is the change the model meant.
	const targetPaths: string[] = [];
	const named = new Map<string, string>();
	for (const operation of operations) {
		const paths =
			operation.kind === "update" && operation.moveTo !== undefined
				? [operation.path, operation.moveTo]
				: [operation.path];
		for (const target of paths) {
			targetPaths.push(target);
			const key = resolveToCwd(target, workdir);
			const previous = named.get(key);
			if (previous !== undefined) {
				throw new Error(
					`The patch names ${target} more than once (with ${previous}). Put every change to one file in a single section with several hunks.`,
				);
			}
			named.set(key, target);
		}
	}

	return withFileMutationQueues(
		targetPaths.map((target) => resolveToCwd(target, workdir)),
		async () => {
			throwIfAborted();
			// Check every operation against the current files first.
			const steps: PatchStep[] = [];
			for (const operation of operations) {
				const absolutePath = resolveToCwd(operation.path, workdir);
				const before = await readIfExists(absolutePath);
				if (operation.kind === "add") {
					if (before !== undefined) {
						throw new Error(
							`${operation.path} already exists; use '*** Update File: ${operation.path}' to change an existing file`,
						);
					}
					steps.push({ operation, absolutePath, before, after: operation.content, status: "written" });
					continue;
				}
				if (before === undefined) {
					throw new Error(
						operation.kind === "delete"
							? `${operation.path} does not exist, so it cannot be deleted`
							: `${operation.path} does not exist, so it cannot be updated`,
					);
				}
				if (operation.kind === "delete") {
					steps.push({ operation, absolutePath, before, after: "", status: "written" });
					continue;
				}
				const applied = applyPatchHunks(before.toString("utf8"), operation.hunks);
				if (!applied.ok) {
					throw new Error(
						`${operation.path}: cannot place the hunk at line ${applied.lineNumber} of the patch. ${applied.reason}`,
					);
				}
				let destinationPath: string | undefined;
				if (operation.moveTo !== undefined) {
					destinationPath = resolveToCwd(operation.moveTo, workdir);
					const occupant = await readIfExists(destinationPath);
					if (occupant !== undefined) {
						throw new Error(`${operation.moveTo} already exists, so ${operation.path} cannot move there`);
					}
				}
				steps.push({
					operation,
					absolutePath,
					...(destinationPath === undefined ? {} : { destinationPath }),
					before,
					after: applied.content,
					// A move changes the file even when its text is untouched: it is written elsewhere
					// and its source is removed.
					status:
						destinationPath === undefined && applied.content === before.toString("utf8")
							? "unchanged"
							: "written",
				});
			}
			throwIfAborted();

			const details: ApplyPatchDetails = { changed: false, operations: [], affectedPaths: targetPaths };
			const report = (
				step: PatchStep,
				change: WriteToolDetails | undefined,
				destinationChange?: WriteToolDetails,
			): void => {
				const operation = step.operation;
				const applied: AppliedPatchOperation = {
					kind: operation.kind === "update" && step.destinationPath !== undefined ? "move" : operation.kind,
					path: operation.path,
					...(operation.kind === "update" && operation.moveTo !== undefined
						? { destination: operation.moveTo }
						: {}),
					status: step.status,
					...(change === undefined ? {} : { change }),
					...(destinationChange === undefined ? {} : { destinationChange }),
				};
				details.operations.push(applied);
				if (step.status === "written") details.changed = true;
			};

			const written: string[] = [];
			for (const step of steps) {
				if (step.status === "unchanged") {
					report(step, writeChangeDetails(step.operation.path, step.before, step.after));
					continue;
				}
				const destination = step.destinationPath ?? step.absolutePath;
				try {
					await mkdir(path.dirname(destination));
					throwIfAborted();
					await write(destination, step.after);
					// A move removes its source only after the destination exists.
					if (step.destinationPath !== undefined) await unlink(step.absolutePath);
					if (step.operation.kind === "delete") await unlink(step.absolutePath);
					ledger.set(owner, await ledgerKey(destination), contentHash(step.after));
					written.push(step.operation.path);
					// A move's source ends absent, so its record is the removal: reverting the turn
					// writes the old content back from the empty file the patch ends at.
					report(
						step,
						step.destinationPath === undefined
							? writeChangeDetails(step.operation.path, step.before, step.after)
							: writeChangeDetails(step.operation.path, step.before, ""),
						// The destination did not exist, so its recorded base is the empty file.
						step.destinationPath === undefined
							? undefined
							: writeChangeDetails(step.operation.path, undefined, step.after),
					);
				} catch (error) {
					const reason = error instanceof Error ? error.message : String(error);
					const alreadyWritten =
						written.length === 0 ? "Nothing was written" : `Written before it stopped: ${written.join(", ")}`;
					throw new ToolExecutionError(
						`${step.operation.path}: ${reason}. ${alreadyWritten}. The patch is not rolled back; inspect the files before retrying.`,
						{
							content: [{ type: "text", text: reportText(details, true) }],
							details: { ...details, stoppedAt: step.operation.path },
						},
						{ cause: error },
					);
				}
			}
			throwIfAborted();
			return { content: [{ type: "text", text: reportText(details, false) }], details } as AnyResult;
		},
	);
}

/** The patch result as the model reads it: one line per operation, grouped by what happened. */
function reportText(details: ApplyPatchDetails, stopped: boolean): string {
	const line = (operation: AppliedPatchOperation): string => {
		const glyph =
			operation.status === "unchanged"
				? "="
				: operation.kind === "add"
					? "A"
					: operation.kind === "delete"
						? "D"
						: "M";
		const move = operation.destination === undefined ? "" : ` -> ${operation.destination}`;
		return `${glyph} ${operation.path}${move}${operation.status === "unchanged" ? " (no change)" : ""}`;
	};
	if (details.operations.length === 0) return "No operations were applied.";
	const heading = stopped
		? `Stopped after ${details.operations.filter((operation) => operation.status === "written").length} file(s):`
		: details.changed
			? `Applied the patch to ${details.operations.filter((operation) => operation.status === "written").length} file(s):`
			: "The patch changed nothing:";
	return [heading, ...details.operations.map(line)].join("\n");
}

/** Create Step-facing definitions backed by Pi's native tools. */
export function createStepToolProfile(cwd: string, options: StepToolProfileOptions = {}): AnyToolDefinition[] {
	// A Step profile is also used by embedded hosts that do not launch
	// Embedded hosts may bypass the Step entrypoint (and therefore never run
	// step-bootstrap.ts). Resolve the
	// product root here so native fd/rg/bash definitions cannot fall back to
	// Pi's process-global ~/.pi/agent directory.
	const agentDir = resolvePath(options.agentDir?.trim() || resolveStepAgentDir());
	const withAgentDir = <T extends { agentDir?: string }>(toolOptions: T | undefined): T => {
		if (toolOptions?.agentDir) return toolOptions;
		return { ...(toolOptions ?? {}), agentDir } as T;
	};
	const nativeFindOptions = withAgentDir(options.find);
	const nativeGrepOptions = withAgentDir(options.grep);
	const nativeBashOptions = withAgentDir(options.bash);
	const nativeLs = createLsToolDefinition(cwd, options.ls);
	const nativeFind = createFindToolDefinition(cwd, nativeFindOptions);
	const nativeGrep = createGrepToolDefinition(cwd, nativeGrepOptions);
	const nativeRead = createReadToolDefinition(cwd, options.read);
	const nativeWrite = createWriteToolDefinition(cwd, options.write);
	const nativeEdit = createEditToolDefinition(cwd, options.edit);
	const nativeBash = createBashToolDefinition(cwd, nativeBashOptions);
	const searchWeb = createSearchWebTool(options.searchWeb);
	const ledger = new FileReadLedger();

	const listDirectoryBase = aliasDefinition(
		{
			name: "list_directory",
			label: "list_directory",
			description: "List one directory with directories first. Prefer this before recursive shell listing.",
			promptSnippet: "List one directory with directories first",
			parameters: listDirectorySchema,
		},
		nativeLs,
		mapListDirectoryArgs,
	);
	const listDirectory = {
		...listDirectoryBase,
		execute: (
			_toolCallId: string,
			args: ListDirectoryInput,
			signal: AbortSignal | undefined,
			_onUpdate: AgentToolUpdateCallback<any> | undefined,
			ctx: ExtensionContext,
		) => executeListDirectory(args, getToolCwd(ctx, cwd), options.ls?.operations, signal),
	} as AnyToolDefinition;

	const findFilesBase = aliasDefinition(
		{
			name: "find_files",
			label: "find_files",
			description:
				"Find files by glob pattern, sorted by modification time (newest first). Prefer this over shell find or recursive ls.",
			promptSnippet: "Find files by glob pattern",
			parameters: findFilesSchema,
		},
		nativeFind,
		mapFindFilesArgs,
	);
	const findFiles = {
		...findFilesBase,
		execute: (
			_toolCallId: string,
			args: FindFilesInput,
			signal: AbortSignal | undefined,
			onUpdate: AgentToolUpdateCallback<any> | undefined,
			ctx: ExtensionContext,
		) => executeFindFiles(nativeFind, args, cwd, signal, onUpdate, ctx),
	} as AnyToolDefinition;

	const searchFilesBase = aliasDefinition(
		{
			name: "search_files",
			label: "search_files",
			description:
				"Search file contents with a regular expression. Returns matching file paths, line numbers, and matched lines. Prefer this over shell grep.",
			promptSnippet: "Search file contents with a regular expression",
			parameters: searchFilesSchema,
		},
		nativeGrep,
		mapSearchFilesArgs,
	);
	const searchFiles = {
		...searchFilesBase,
		execute: (
			_toolCallId: string,
			args: SearchFilesInput,
			signal: AbortSignal | undefined,
			onUpdate: AgentToolUpdateCallback<any> | undefined,
			ctx: ExtensionContext,
		) => executeSearchFiles(nativeGrep, args, cwd, signal, onUpdate, ctx),
	} as AnyToolDefinition;

	const readFileBase = aliasDefinition(
		{
			name: "read_file",
			label: "read_file",
			description: READ_FILE_DESCRIPTION,
			promptSnippet: "Read a file with an optional line range",
			parameters: readFileSchema,
		},
		nativeRead,
		mapReadFileArgs,
	);
	const readFile = {
		...readFileBase,
		execute: (
			_toolCallId: string,
			args: ReadFileInput,
			signal: AbortSignal | undefined,
			onUpdate: AgentToolUpdateCallback<any> | undefined,
			ctx: ExtensionContext,
		) => executeReadFile(nativeRead, args, cwd, options.read, signal, onUpdate, ctx, ledger),
	} as AnyToolDefinition;

	const writeFileBase = aliasDefinition(
		{
			name: "write_file",
			label: "write_file",
			description: WRITE_FILE_DESCRIPTION,
			promptSnippet: "Write full content to a file",
			parameters: writeFileSchema,
		},
		nativeWrite,
		mapWriteFileArgs,
	);
	const writeFile = {
		...writeFileBase,
		execute: async (
			_toolCallId: string,
			args: WriteFileInput,
			signal: AbortSignal | undefined,
			_onUpdate: AgentToolUpdateCallback<any> | undefined,
			ctx: ExtensionContext,
		) => {
			const result = await executeStepWriteFile(args, cwd, options.write, signal, ctx, ledger);
			const thenRun = readThenRunCommand(args);
			return thenRun === undefined ? result : withThenRunResult(result, runCommand, thenRun, signal, ctx);
		},
		renderResult: withThenRunRenderResult(writeFileBase.renderResult as Renderer["renderResult"]),
	} as AnyToolDefinition;

	const stepEditRenderer = createStepEditRenderer();
	const editFile: ToolDefinition<typeof editFileSchema, EditToolDetails | undefined, StepEditRenderState> = {
		name: "edit_file",
		label: "edit_file",
		description: EDIT_FILE_DESCRIPTION,
		promptSnippet: "Make a precise literal search/replace edit",
		promptGuidelines: [
			"Use edit_file for precise changes; set replace_all=true only when every occurrence should change.",
			"Read or re-read the file with read_file when you are not sure of its current text, and omit read_file's `<line>: ` prefix while preserving indentation in search and replace.",
		],
		parameters: editFileSchema,
		prepareArguments: prepareStepEditArguments,
		constrainedSampling: nativeEdit.constrainedSampling,
		executionMode: nativeEdit.executionMode,
		renderShell: nativeEdit.renderShell,
		execute: async (toolCallId, args, signal, onUpdate, ctx) => {
			const result = await executeStepEdit(
				nativeEdit,
				toolCallId,
				args,
				cwd,
				options.edit,
				signal,
				onUpdate,
				ctx,
				ledger,
			);
			const thenRun = readThenRunCommand(args);
			return thenRun === undefined ? result : withThenRunResult(result, runCommand, thenRun, signal, ctx);
		},
		renderCall: stepEditRenderer.renderCall,
		renderResult: withThenRunRenderResult(stepEditRenderer.renderResult as Renderer["renderResult"]),
	};

	const applyPatch: ToolDefinition<typeof applyPatchSchema, ApplyPatchDetails> = {
		name: "apply_patch",
		label: "apply_patch",
		description: APPLY_PATCH_DESCRIPTION,
		promptSnippet: "Change several files in one call with a patch",
		promptGuidelines: [
			"Use apply_patch when a change touches several files or several separate regions of one file; one call replaces many edit_file calls.",
			"Unchanged and removed lines of a hunk must match the current file exactly. Re-read a file with read_file when you are not sure of its current text.",
		],
		parameters: applyPatchSchema,
		execute: async (_toolCallId, args, signal, _onUpdate, ctx) =>
			executeApplyPatch(args, cwd, options.write, signal, ctx, ledger),
	};

	const runCommand: ToolDefinition<typeof runCommandSchema> = {
		name: "run_command",
		label: "run_command",
		description:
			"Run a non-interactive shell command from the initial working directory by default. Use for tests, builds, formatters, git, and project scripts; prefer dedicated file/search tools for reading and searching.",
		promptSnippet: "Run a non-interactive shell command",
		parameters: runCommandSchema,
		constrainedSampling: nativeBash.constrainedSampling,
		executionMode: nativeBash.executionMode,
		execute: async (toolCallId, args, signal, onUpdate, ctx) => {
			const effectiveCwd = getToolCwd(ctx, cwd);
			const commandCwd = resolveToCwd(args.cwd ?? ".", effectiveCwd);
			if (args.run_in_background === true) {
				return startBackgroundCommand(args.command, commandCwd, {
					...(nativeBashOptions.shellPath ? { shellPath: nativeBashOptions.shellPath } : {}),
					agentDir,
					// A background command belongs to the session that asked for it, but it is not
					// that session's work: a switch or fork must leave it running.
					ownerId: getOwnerId(ctx),
				});
			}
			const nativeArgs = mapRunCommandArgs(args, ctx);
			const maxChars = resolveStepMaxChars(args.max_output_chars, ctx);
			const nativeForCwd = createBashToolDefinition(args.cwd === undefined ? cwd : commandCwd, {
				...nativeBashOptions,
				persistOutputAboveChars: maxChars,
			});
			try {
				const result = await nativeForCwd.execute(toolCallId, nativeArgs, signal, onUpdate, ctx);
				return applyStepTextLimit(result, "run_command", maxChars);
			} catch (error) {
				if (error instanceof ShellToolError) {
					throw new StepCommandError(error, maxChars);
				}
				throw error;
			}
		},
		renderCall: nativeBash.renderCall
			? (args, theme, context) =>
					nativeBash.renderCall!(mapRunCommandArgs(args), theme, {
						...context,
						args: mapRunCommandArgs(args),
					})
			: undefined,
		renderResult: nativeBash.renderResult
			? (result, renderOptions, theme, context) =>
					nativeBash.renderResult!(result as any, renderOptions, theme, {
						...context,
						args: mapRunCommandArgs(context.args),
					})
			: undefined,
	};

	const profileWithoutFindTools: AnyToolDefinition[] = [
		listDirectory,
		findFiles,
		searchFiles,
		searchWeb,
		readFile,
		writeFile,
		editFile,
		applyPatch,
		runCommand,
		createBashListDefinition(getOwnerId),
		createBashKillDefinition(getOwnerId),
	];
	const findTools = createFindToolsDefinition(profileWithoutFindTools);
	return [...profileWithoutFindTools, findTools];
}

/** Details for `bash_list`: the session's background commands, in registry order. */
interface BashListDetails {
	background: true;
	kind: "bash";
	commands: Array<{
		pid: number;
		label: string;
		status: "running" | "stopping";
		cwd?: string;
		logPath?: string;
	}>;
}

/** Details for `bash_kill`: how many trees the release covered. */
interface BashKillDetails {
	background: true;
	kind: "bash";
	stopped: number;
	pid?: number;
}

const bashListSchema = Type.Object({});
const bashKillSchema = Type.Object({
	pid: Type.Optional(Type.Integer({ minimum: 1, description: "Pid from bash_list." })),
	all: Type.Optional(Type.Boolean({ description: "Stop every background command in this session." })),
});

type BashKillInput = Static<typeof bashKillSchema>;

/**
 * `bash_list`: the background commands this session started.
 *
 * The model otherwise has to remember pids from earlier tool results, and a session that was
 * resumed or compacted has lost them. Listing from the registry makes the state authoritative
 * rather than derived from transcript text.
 */
function createBashListDefinition(
	ownerOf: (ctx: ExtensionContext | undefined) => string,
): ToolDefinition<typeof bashListSchema, BashListDetails | undefined> {
	return {
		name: "bash_list",
		label: "bash_list",
		shouldDefer: true,
		searchHint: "list this session's background commands",
		description:
			"List the background commands this session started, with pid, status, and log path. A completion message already reports each exit, so read this only when you need the current set — do not poll it. Background commands keep running across a session switch and stop when the session is deleted or the app exits.",
		promptSnippet: "List this session's background commands",
		parameters: bashListSchema,
		execute: async (_toolCallId, _args, _signal, _onUpdate, ctx) => {
			const ownerId = ownerOf(ctx);
			const entries = listProcesses(ownerId).filter((entry) => entry.kind === "bash");
			if (entries.length === 0) {
				return { content: [{ type: "text" as const, text: "(no background commands)" }], details: undefined };
			}
			const text = entries
				.map((entry) => {
					const parts = [
						`pid ${entry.pid}`,
						entry.releasing ? "stopping" : "running",
						entry.label,
						entry.logPath ? `log: ${entry.logPath}` : undefined,
					].filter((part): part is string => part !== undefined);
					return parts.join(" · ");
				})
				.join("\n");
			return {
				content: [{ type: "text" as const, text }],
				details: {
					background: true,
					kind: "bash" as const,
					commands: entries.map((entry) => ({
						pid: entry.pid,
						label: entry.label,
						status: entry.releasing ? ("stopping" as const) : ("running" as const),
						...(entry.cwd ? { cwd: entry.cwd } : {}),
						...(entry.logPath ? { logPath: entry.logPath } : {}),
					})),
				},
			};
		},
	};
}

/**
 * `bash_kill`: stop background commands this session started.
 *
 * Scoped to the caller's own session on purpose. A subagent or a fork must not be able to kill a
 * dev server another session is watching.
 */
function createBashKillDefinition(
	ownerOf: (ctx: ExtensionContext | undefined) => string,
): ToolDefinition<typeof bashKillSchema, BashKillDetails | undefined> {
	return {
		name: "bash_kill",
		label: "bash_kill",
		shouldDefer: true,
		searchHint: "stop a background command started by this session",
		description:
			"Stop background commands this session started. Accepts one pid or `all`. Sends SIGTERM, then SIGKILL after a short grace period. Only the caller's own session's commands can be stopped.",
		promptSnippet: "Stop a background command started by this session",
		parameters: bashKillSchema,
		execute: async (_toolCallId, args: BashKillInput, _signal, _onUpdate, ctx) => {
			const ownerId = ownerOf(ctx);
			const owned = listProcesses(ownerId).filter((entry) => entry.kind === "bash");
			const killAll = args.all === true;
			if (!killAll && args.pid === undefined) {
				throw new Error("Pass `pid` or `all: true`.");
			}
			if (args.pid !== undefined && !owned.some((entry) => entry.pid === args.pid)) {
				throw new Error(`No background command with pid ${args.pid} in this session.`);
			}
			if (killAll) {
				// Narrow to this session's background commands. The registry's owner release is
				// kind-agnostic by design, so passing the whole owner would also stop this session's
				// subagent and workflow trees — which the description does not promise and which the
				// user did not ask for.
				const count = await releaseOwnerGracefully(ownerId, undefined, new Set(owned.map((entry) => entry.pid)));
				return {
					content: [
						{
							type: "text" as const,
							text: count === 0 ? "(no background commands)" : `Stopped ${count} background command(s).`,
						},
					],
					details: { background: true, kind: "bash" as const, stopped: count },
				};
			}
			const target = args.pid as number;
			await releaseOwnerGracefully(ownerId, undefined, new Set([target]));
			return {
				content: [{ type: "text" as const, text: `Stopped background command ${target}.` }],
				details: { background: true, kind: "bash" as const, stopped: 1, pid: target },
			};
		},
	};
}

/** True for the Step model-facing names. */
export function isStepToolName(name: string): name is StepToolName {
	return (STEP_TOOL_NAMES as readonly string[]).includes(name);
}

/** Native Pi names are intentionally inactive in the Step profile. */
export function isPiNativeToolName(name: string): boolean {
	return STEP_NATIVE_TOOL_NAMES.has(name);
}
