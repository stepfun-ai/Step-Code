/**
 * Rpc child plumbing for Step subagents (S2a): the stdout pre-router that
 * separates protocol frames (command acks, blocking extension UI dialogs,
 * extension errors, the needs-input nag) from Pi session events, and the
 * long-running `--mode rpc --session-id` session wrapper with LF-framed stdin
 * commands, ack correlation, dialog auto-cancel, and turn settlement. The
 * default runner (`runStepSubagentProcess`), the shared event projection
 * (`parseJsonEvent`), and tool registration stay in step-subagent.ts.
 */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { childEnvironment, isElectronNodeHost, nodeModeEnvironment } from "@step-harness/agent-core";
import { forgetProcess, HOST_OWNER, registerProcess } from "../../core/process-registry.ts";
import { redactSecretString } from "../../step/secret-redaction.ts";
import { childRouteEnv } from "../../step/subagent-route.ts";
import { waitForChildProcess } from "../../utils/child-process.ts";
import {
	CHILD_MARKER,
	cloneUsage,
	currentStepInvocation,
	emptyUsage,
	isRecordValue,
	MAX_JSON_LINE_BYTES,
	normalizeChildTools,
	PARENT_TOOL_CALL_ID_ENV,
	parseJsonEvent,
	readSettledFailure,
	type StepSubagentRunInput,
	type StepSubagentRunResult,
	settledTurnOutcome,
} from "../step-subagent.ts";
import { WORKFLOW_ACL_ENV } from "../workflow/acl-extension.ts";
import { liveSubagentSessions } from "./lane-lifecycle.ts";
import { type SubagentModelRoute, sameSubagentRoute } from "./model-route.ts";

const MAX_STDERR_CHARS = 32_000;
const EXIT_STDERR_TAIL_CHARS = 2_000;
/** Bound on the local `get_state` route handshake, which should answer at once. */
const ROUTE_CHECK_TIMEOUT_MS = 15_000;

/**
 * Error text for a child that exited nonzero without a structured error. A
 * bare exit code hides startup failures (bad loader config, missing entry),
 * so include the last stderr lines. Redacted because the message is shown to
 * the model and persisted in the transcript.
 */
export function exitErrorMessage(code: number, stderr: string): string {
	const base = `Subagent exited with code ${code}`;
	const trimmed = stderr.trim();
	if (!trimmed) return base;
	const tail = trimmed.length > EXIT_STDERR_TAIL_CHARS ? `…${trimmed.slice(-EXIT_STDERR_TAIL_CHARS)}` : trimmed;
	return `${base}:\n${redactSecretString(tail)}`;
}

/**
 * Handlers for one child stdout line in rpc mode. Lines are routed by JSON
 * `type` before Pi's session-event projection (`parseJsonEvent`) sees them:
 * command acks, blocking extension UI dialogs, extension errors, and the
 * Step-specific needs-input nag are protocol frames, not session events.
 */
export interface SubagentRpcLineHandlers {
	onModelRequest?: StepSubagentRunInput["onModelRequest"];
	/** `{"type":"response"}` command acks, correlated by `id`. */
	onResponse?: (response: {
		id?: string;
		command?: string;
		success?: boolean;
		error?: string;
		data?: Record<string, unknown>;
	}) => void;
	/**
	 * `{"type":"extension_ui_request"}` dialogs; blocking ones must be answered
	 * or the child hangs. `message` is the dialog body, which for a permission
	 * prompt carries the summarized tool input.
	 */
	onUiRequest?: (request: { id: string; method: string; title?: string; message?: string }) => void;
	/** `{"type":"extension_error"}` diagnostics. */
	onExtensionError?: (message: string) => void;
	/** `{"type":"progress-report"}`: the child wants the parent's attention (needs-input nag). */
	onNeedsInput?: (message: string) => void;
	/** Every other line: Pi session events, same shape as `--mode json` output. */
	onEvent?: (line: string, event: Record<string, unknown>) => void;
}

/** Route one LF-framed stdout line from an rpc-mode child. Oversized or non-JSON lines are dropped. */
export function routeSubagentRpcLine(line: string, handlers: SubagentRpcLineHandlers): void {
	if (line.length === 0 || Buffer.byteLength(line, "utf8") > MAX_JSON_LINE_BYTES) return;
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch {
		return;
	}
	if (!isRecordValue(parsed)) return;
	const type = typeof parsed.type === "string" ? parsed.type : "";
	if (type === "response") {
		handlers.onResponse?.({
			id: typeof parsed.id === "string" ? parsed.id : undefined,
			command: typeof parsed.command === "string" ? parsed.command : undefined,
			success: typeof parsed.success === "boolean" ? parsed.success : undefined,
			error: typeof parsed.error === "string" ? parsed.error : undefined,
			...(isRecordValue(parsed.data) ? { data: parsed.data } : {}),
		});
		return;
	}
	if (type === "extension_ui_request") {
		if (typeof parsed.id === "string" && typeof parsed.method === "string") {
			handlers.onUiRequest?.({
				id: parsed.id,
				method: parsed.method,
				...(typeof parsed.title === "string" ? { title: parsed.title } : {}),
				...(typeof parsed.message === "string" ? { message: parsed.message } : {}),
			});
		}
		return;
	}
	if (type === "extension_error") {
		handlers.onExtensionError?.(typeof parsed.error === "string" ? parsed.error : JSON.stringify(parsed.error));
		return;
	}
	if (type === "progress-report") {
		handlers.onNeedsInput?.(typeof parsed.message === "string" ? parsed.message : "");
		return;
	}
	if (
		type === "auto_retry_start" &&
		parsed.reason === "rate_limit" &&
		typeof parsed.attempt === "number" &&
		typeof parsed.maxAttempts === "number" &&
		typeof parsed.delayMs === "number" &&
		Number.isFinite(parsed.delayMs) &&
		parsed.delayMs >= 0
	) {
		handlers.onModelRequest?.({
			type: "rate_limit",
			attempt: parsed.attempt,
			maxRetries: parsed.maxAttempts,
			delayMs: parsed.delayMs,
			message: String(parsed.errorMessage ?? "429 rate limited"),
		});
	}
	// turn_start precedes the provider request. message_start may arrive only
	// after HTTP headers (or an error), too late to tag a congestion epoch.
	if (type === "turn_start") handlers.onModelRequest?.({ type: "started" });
	if (isRecordValue(parsed.message) && parsed.message.role === "assistant") {
		if (type === "message_end" && ["stop", "length", "toolUse"].includes(String(parsed.message.stopReason))) {
			handlers.onModelRequest?.({ type: "succeeded" });
		}
	}
	handlers.onEvent?.(line, parsed);
}

/** JSON command written LF-framed to an rpc child's stdin. */
type SubagentRpcCommand = Record<string, unknown> & { type: string; id?: string };

interface SubagentRpcTurn {
	promptId: string;
	/** Set while a `get_state` handshake is outstanding for this turn. */
	modelCheckId?: string;
	/** The route this turn must confirm before its prompt is sent. */
	expectedRoute?: SubagentModelRoute;
	input: StepSubagentRunInput;
	current: StepSubagentRunResult;
	aborted: boolean;
	resolve: (result: StepSubagentRunResult) => void;
	cleanup?: () => void;
}

/** A live `--mode rpc` child bound to one subagent session id. */
export interface StepSubagentRpcSession {
	/** Resolves only once the OS child has exited (including forced shutdown). */
	readonly exited: Promise<void>;
	readonly sessionId: string;
	/** True while the child can still accept stdin commands. */
	isAlive(): boolean;
	/** True while a prompt turn is in flight. */
	isTurnActive(): boolean;
	/** Write one JSON command; returns false when the child is gone. */
	send(command: SubagentRpcCommand): boolean;
	/** Send a prompt and resolve when the child's run settles. */
	runTurn(input: StepSubagentRunInput): Promise<StepSubagentRunResult>;
	/** Abort the current run and end stdin so the child exits. */
	stop(): void;
	/**
	 * Last resort for session shutdown: SIGKILL the child and remove its
	 * temporary directory synchronously, so neither outlives the parent.
	 */
	terminate(): void;
}

/** Blocking dialog methods that hang the child until answered. */
const RPC_UI_DIALOG_METHODS: ReadonlySet<string> = new Set(["select", "confirm", "input", "editor"]);
const CHILD_EXIT_SIGTERM_MS = 5_000;
const CHILD_EXIT_SIGKILL_MS = 10_000;
const ABORT_SETTLE_GRACE_MS = 5_000;
/** Cancelled dialog titles kept per turn for the lane notification. */
const MAX_CANCELLED_PROMPTS = 20;
/**
 * Backstop for a child that stays alive but stops talking. A turn otherwise
 * settles only on `agent_settled`, a failed prompt ack, or child exit, so a
 * wedged child strands its parent forever — and `executeSubagent` waits on
 * every lane, so one wedged lane blocks the whole tool.
 *
 * Measured against child output, not wall clock: the child forwards
 * `message_update` deltas over rpc, so a live generation keeps resetting this.
 * The default is deliberately generous because a long `run_command` is silent
 * while it runs and the bash tool's timeout is agent-supplied and effectively
 * unbounded.
 */
const SUBAGENT_TURN_IDLE_TIMEOUT_MS = 30 * 60_000;

/** Resolve the turn idle budget; `0` (or a bad value) disables the watchdog. */
export function resolveSubagentTurnIdleTimeoutMs(
	raw: string | undefined = process.env.STEP_SUBAGENT_TURN_IDLE_TIMEOUT_MS,
): number {
	if (raw === undefined || raw.trim() === "") return SUBAGENT_TURN_IDLE_TIMEOUT_MS;
	const parsed = Number(raw);
	if (!Number.isFinite(parsed) || parsed < 0) return SUBAGENT_TURN_IDLE_TIMEOUT_MS;
	return Math.floor(parsed);
}

/**
 * Environment for one rpc child.
 *
 * All four kill switches are unconditional: a process we spawned is, by
 * definition, already inside somebody's fan-out, so it must neither fan out
 * again nor hold scheduling authority of its own.
 *
 * `CHILD_MARKER` and `STEP_DISABLE_WORKFLOW` close the fan-out edges. Gating
 * `STEP_DISABLE_WORKFLOW` on `workflowAcl` (a permission payload, not a depth
 * marker) used to leave `subagent -> workflow` open, because the subagent runner
 * passes no ACL and its children were therefore misread as top-level: they
 * inherited an enabled workflow env and each fanned out another wave of agents.
 *
 * `STEP_DISABLE_CRON` and `STEP_DISABLE_GOAL` close the scheduling edge. A child
 * runs in the parent's cwd and inherits its project trust, so a cron extension
 * there attaches to the same `.step-cli/cron/tasks.json`: a durable job that
 * comes due while the child sits idle is steered into the CHILD's session and
 * consumed under the shared lock, so the parent never sees it fire. A goal in a
 * child is the same escape in time rather than space: it keeps requesting
 * continuations after the parent has settled the turn and stopped reading.
 *
 * `WORKFLOW_ACL_ENV` stays conditional and is explicitly set to `undefined` when
 * there is no ACL: Node's `spawn` drops `undefined` values, which clears a value
 * inherited from `process.env` instead of leaking the parent's ACL to the child.
 *
 * A relative `TSX_TSCONFIG_PATH` (source hosts such as `pnpm web` set
 * `../../tsconfig.json`) is resolved against the parent's cwd. The child runs
 * in `input.cwd`, where the same relative path points elsewhere and tsx exits
 * before the CLI starts ("Cannot resolve tsconfig at path").
 *
 * `input.childRoute` (a Web session's billing route) travels in its own
 * variables; the child reads and deletes them at startup (`readSubagentRoute`).
 *
 * The child starts from `childEnvironment()`: the parent's launch mode is not part
 * of the child's contract. When the invocation is an Electron binary running
 * a script (`process.execPath`), the child needs Node mode to start
 * at all, so that one case asks for it explicitly. A real `step` binary never gets
 * the flag, which would otherwise travel into the commands the child runs.
 */
export function buildSubagentChildEnv(
	input: StepSubagentRunInput,
	invocation: ReturnType<typeof currentStepInvocation>,
): NodeJS.ProcessEnv {
	const tsconfigPath = process.env.TSX_TSCONFIG_PATH;
	const base =
		invocation.command === process.execPath && isElectronNodeHost() ? nodeModeEnvironment() : childEnvironment();
	return {
		...base,
		...(tsconfigPath && !path.isAbsolute(tsconfigPath) ? { TSX_TSCONFIG_PATH: path.resolve(tsconfigPath) } : {}),
		[CHILD_MARKER]: "1",
		STEPCODE_USAGE_PARENT_CWD: input.parentCwd ?? input.workflowAcl?.baseCwd,
		STEPCODE_USAGE_PARENT_SESSION_ID: input.parentSessionId,
		[PARENT_TOOL_CALL_ID_ENV]: input.parentToolCallId,
		STEP_DISABLE_WORKFLOW: "1",
		STEP_DISABLE_CRON: "1",
		STEP_DISABLE_GOAL: "1",
		...(input.workflowAcl
			? { [WORKFLOW_ACL_ENV]: JSON.stringify(input.workflowAcl) }
			: { [WORKFLOW_ACL_ENV]: undefined }),
		...(input.childRoute !== undefined ? childRouteEnv(input.childRoute) : {}),
	};
}

/**
 * CLI arguments for one subagent RPC child. Exported so the no-context-files
 * switch for `injectAgentsMd: false` is testable without spawning a process.
 */
export function buildSubagentCliArgs(
	input: Pick<StepSubagentRunInput, "agent" | "model" | "thinkingLevel" | "expectedModelRoute">,
	sessionId: string,
	options: { readonly promptPath?: string } = {},
): string[] {
	// The child's stdout is a pipe this process reads frame by frame, not a log
	// file: live progress belongs here, and the parent renders it in the lane
	// list. Serialized transports default to durable events, so ask for them.
	const args = ["--mode", "rpc", "--session-id", sessionId, "--include-live-events"];
	const model = input.agent.model ?? input.model;
	if (model) args.push("--model", model);
	if (input.thinkingLevel && !input.agent.model) args.push("--thinking", input.thinkingLevel);
	const tools = normalizeChildTools(input.agent.tools);
	if (tools && tools.length > 0) args.push("--tools", tools.join(","));
	if (input.agent.injectAgentsMd === false) args.push("--no-context-files");
	if (options.promptPath) args.push("--append-system-prompt", options.promptPath);
	return args;
}

/** Spawn a long-running `--mode rpc --session-id` child for one subagent session. */
export async function createSubagentRpcSession(
	input: StepSubagentRunInput,
	sessionId: string,
): Promise<StepSubagentRpcSession> {
	const tempDir = await mkdtemp(path.join(os.tmpdir(), "stepcode-subagent-"));
	let promptPath: string | undefined;
	if (input.agent.systemPrompt.trim()) {
		promptPath = path.join(tempDir, "system-prompt.md");
		await writeFile(promptPath, input.agent.systemPrompt, { encoding: "utf8", mode: 0o600 });
	}
	const args = buildSubagentCliArgs(input, sessionId, promptPath ? { promptPath } : {});
	// Every turn of this child confirms the exact route authorized for it.
	const expectedRoute = input.expectedModelRoute;

	const invocation = currentStepInvocation(args, input.cliPath);
	const child = spawn(invocation.command, invocation.args, {
		cwd: input.cwd,
		env: buildSubagentChildEnv(input, invocation),
		shell: false,
		stdio: ["pipe", "pipe", "pipe"],
	});
	// Registered as `kind: "subagent"` under the parent session, so the parent's teardown reclaims
	// it and so it counts as unfinished work: a running subagent means the session is still doing
	// something, unlike a background dev server the user may be inspecting.
	const childPid = child.pid;
	if (childPid) {
		registerProcess({
			pid: childPid,
			kind: "subagent",
			// A workflow agent names its parent session only for the child's session
			// header; its process stays host-owned, as before, and is stopped by the run.
			ownerId: (input.workflowAcl ? undefined : input.parentSessionId) ?? HOST_OWNER,
			label: `subagent ${sessionId}`,
			cwd: input.cwd,
		});
	}
	// `close` can be held open by inherited descendant pipes after OS exit.
	// Reuse the bounded-idle stdio drain used by our other child processes.
	const exitStatus = waitForChildProcess(child);
	const exited = exitStatus.then(
		() => undefined,
		() => undefined,
	);

	let stdoutBuffer = "";
	let turn: SubagentRpcTurn | undefined;
	let idleStderr = "";
	let processError: string | undefined;
	let stdinEnded = false;
	let childExited = false;
	let sessionFile: string | undefined;
	const stateRequestId = randomUUID();
	const pendingCommandAcks = new Map<string, string>();
	const exitTimers: Array<ReturnType<typeof setTimeout>> = [];
	const turnIdleTimeoutMs = input.turnIdleTimeoutMs ?? resolveSubagentTurnIdleTimeoutMs();
	let idleTimer: ReturnType<typeof setTimeout> | undefined;
	let wallTimer: ReturnType<typeof setTimeout> | undefined;
	let routeTimer: ReturnType<typeof setTimeout> | undefined;
	let tempDirRemoval: Promise<void> | undefined;

	/**
	 * Remove the temp dir at most once. The spawn-error and exit handlers can
	 * both request it, and on Windows a second concurrent removal of the same
	 * directory fails with EPERM; unhandled, that rejection terminates the host.
	 */
	const removeTempDir = (): Promise<void> => {
		tempDirRemoval ??= rm(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {
			// Best effort: the directory lives under the OS temp root.
		});
		return tempDirRemoval;
	};

	const clearIdleWatchdog = (): void => {
		if (!idleTimer) return;
		clearTimeout(idleTimer);
		idleTimer = undefined;
	};

	const clearWallClock = (): void => {
		if (!wallTimer) return;
		clearTimeout(wallTimer);
		wallTimer = undefined;
	};

	/** Start the turn's wall-clock limit. Unlike the idle watchdog, output never resets it. */
	const armWallClock = (limitMs: number | undefined): void => {
		clearWallClock();
		if (!limitMs || limitMs <= 0 || !turn) return;
		const active = turn;
		wallTimer = setTimeout(() => {
			if (turn !== active) return;
			send({ type: "abort", id: randomUUID() });
			settleTurn((current) => {
				current.exitCode = 1;
				current.stopReason = "error";
				current.errorMessage = `Subagent timed out: the turn exceeded its ${Math.round(limitMs / 1000)}s time limit and was stopped`;
				// A child still mid-run cannot take the next reply; a later reply
				// respawns it with the same session id and resumes the transcript.
				closeStdin();
			});
		}, limitMs);
		wallTimer.unref?.();
	};

	/** (Re)start the idle budget for the in-flight turn. No-op when disabled. */
	const armIdleWatchdog = (): void => {
		clearIdleWatchdog();
		if (turnIdleTimeoutMs <= 0 || !turn) return;
		const active = turn;
		idleTimer = setTimeout(() => {
			if (turn !== active) return;
			settleTurn((current) => {
				current.exitCode = 1;
				current.stopReason = "error";
				current.errorMessage = `Subagent produced no output for ${Math.round(turnIdleTimeoutMs / 1000)}s; the turn was abandoned`;
				// The child is unresponsive, so end it even for a keep-alive lane
				// rather than leaving it to be reused for the next reply.
				closeStdin();
			});
		}, turnIdleTimeoutMs);
		idleTimer.unref?.();
	};

	/** Any byte from the child counts as progress and resets the idle budget. */
	const noteChildActivity = (): void => {
		if (turn) armIdleWatchdog();
	};

	/**
	 * Bound the `get_state` route handshake.
	 *
	 * The turn's other timers are deliberately generous (a turn may legitimately
	 * run for an hour), but a child that never answers the handshake would sit
	 * there until the idle budget expires. This handshake is one local round trip,
	 * so a short limit is enough and a clear error beats a silent wait.
	 */
	const armRouteCheck = (): void => {
		clearRouteCheck();
		if (!turn?.modelCheckId) return;
		const active = turn;
		routeTimer = setTimeout(() => {
			if (turn !== active || active.modelCheckId === undefined) return;
			settleTurn((current) => {
				current.exitCode = 1;
				current.stopReason = "error";
				current.errorMessage = `Subagent did not answer the route check within ${Math.round(ROUTE_CHECK_TIMEOUT_MS / 1000)}s`;
				closeStdin();
			});
		}, ROUTE_CHECK_TIMEOUT_MS);
		routeTimer.unref?.();
	};

	const clearRouteCheck = (): void => {
		if (routeTimer) clearTimeout(routeTimer);
		routeTimer = undefined;
	};

	const appendStderr = (text: string): void => {
		if (turn) {
			const current = turn.current;
			if (current.stderr.length < MAX_STDERR_CHARS) {
				current.stderr += text.slice(0, MAX_STDERR_CHARS - current.stderr.length);
			}
			return;
		}
		if (idleStderr.length < MAX_STDERR_CHARS) {
			idleStderr += text.slice(0, MAX_STDERR_CHARS - idleStderr.length);
		}
	};

	const send = (command: SubagentRpcCommand): boolean => {
		if (childExited || stdinEnded || !child.stdin || child.stdin.destroyed) return false;
		if (typeof command.id === "string") pendingCommandAcks.set(command.id, command.type);
		try {
			// LF-only framing per modes/rpc/jsonl.ts; never CRLF.
			child.stdin.write(`${JSON.stringify(command)}\n`);
			return true;
		} catch {
			return false;
		}
	};

	const dropFromRegistry = (): void => {
		if (liveSubagentSessions.get(sessionId) === handle) liveSubagentSessions.delete(sessionId);
	};

	/** End stdin so the child exits through its own rpc shutdown; escalate if it lingers. */
	const closeStdin = (): void => {
		if (stdinEnded || childExited) return;
		stdinEnded = true;
		dropFromRegistry();
		try {
			child.stdin?.end();
		} catch {
			// The pipe may already be gone; the exit timers below still apply.
		}
		const sigterm = setTimeout(() => {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
		}, CHILD_EXIT_SIGTERM_MS);
		const sigkill = setTimeout(() => {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		}, CHILD_EXIT_SIGKILL_MS);
		sigterm.unref?.();
		sigkill.unref?.();
		exitTimers.push(sigterm, sigkill);
	};

	const settleTurn = (finalize: (current: StepSubagentRunResult, aborted: boolean) => void): void => {
		const active = turn;
		if (!active) return;
		turn = undefined;
		clearIdleWatchdog();
		clearWallClock();
		clearRouteCheck();
		active.cleanup?.();
		finalize(active.current, active.aborted);
		// A turn that ended is out of every line, whatever its last report said; a final result never carries it.
		delete active.current.queue;
		active.current.updatedAt = Date.now();
		if (sessionFile) active.current.sessionFile = sessionFile;
		active.current.sessionId = sessionId;
		if (!active.input.keepAlive) closeStdin();
		active.current.pendingReply = active.input.keepAlive === true && !childExited && !stdinEnded;
		active.resolve({
			...active.current,
			messages: [...active.current.messages],
			usage: cloneUsage(active.current.usage),
		});
	};

	/**
	 * Ask the host for the user's verdict on a child's confirmation prompt and
	 * return it. A handler that fails, or a turn that ends while the card is up,
	 * answers "no": the call stays unexecuted rather than running unattended.
	 */
	const answerChildConfirm = async (
		request: { id: string; title?: string; message?: string },
		approval: NonNullable<StepSubagentRunInput["requestApproval"]>,
	): Promise<void> => {
		let approved = false;
		try {
			approved = await approval({
				title: request.title ?? "Approve subagent action",
				message: request.message ?? "",
				...(turn?.input.signal ? { signal: turn.input.signal } : {}),
			});
		} catch {
			approved = false;
		}
		// A child that already gave up on this dialog drops the late answer.
		send({ type: "extension_ui_response", id: request.id, confirmed: approved });
	};

	const handleLine = (line: string): void => {
		routeSubagentRpcLine(line, {
			onResponse: (response) => {
				const commandType = response.id ? pendingCommandAcks.get(response.id) : undefined;
				if (response.id) pendingCommandAcks.delete(response.id);
				const active = turn;
				const expectedRoute = active?.expectedRoute;
				if (active?.modelCheckId && response.id === active.modelCheckId && expectedRoute) {
					active.modelCheckId = undefined;
					clearRouteCheck();
					// The handshake response carries the child's session file too, so take
					// it before any branch settles; otherwise an abort here would lose it.
					const file = response.data?.sessionFile;
					if (typeof file === "string" && file) sessionFile = file;
					if (active.aborted) {
						settleTurn((current) => {
							current.exitCode = 0;
							current.stopReason = "aborted";
							current.errorMessage = "Subagent was aborted";
						});
						return;
					}
					const actual = response.data?.model;
					const actualRoute: SubagentModelRoute | undefined =
						isRecordValue(actual) &&
						typeof actual.provider === "string" &&
						typeof actual.id === "string" &&
						actual.provider !== "" &&
						actual.id !== ""
							? { provider: actual.provider, model: actual.id }
							: undefined;
					if (
						response.success !== true ||
						actualRoute === undefined ||
						!sameSubagentRoute(actualRoute, expectedRoute)
					) {
						// Name what actually answered, and why it was rejected: "get_state
						// failed" and "the child resolved elsewhere" need different fixes.
						const reason =
							response.success !== true
								? `the route check failed: ${response.error ?? "unknown error"}`
								: `it resolved to ${actualRoute === undefined ? "an unknown route" : `${actualRoute.provider}/${actualRoute.model}`}`;
						settleTurn((current) => {
							current.exitCode = 1;
							current.stopReason = "error";
							current.errorMessage = `Subagent did not resolve to the authorized LLM route "${expectedRoute.provider}/${expectedRoute.model}": ${reason}`;
							closeStdin();
						});
						return;
					}
					if (!send({ type: "prompt", id: active.promptId, message: active.input.task })) {
						settleTurn((current) => {
							current.exitCode = 1;
							current.stopReason = "error";
							current.errorMessage = "Failed to write the task to the subagent's stdin";
						});
					} else if (!sessionFile) {
						// The handshake response may omit the path (for example a session
						// with no file); ask once more so live frames can still name it.
						send({ type: "get_state", id: stateRequestId });
					}
					return;
				}
				if (response.id === stateRequestId) {
					// The session-file probe is best effort; a failure only omits the path.
					const file = response.data?.sessionFile;
					if (response.success !== false && typeof file === "string" && file) sessionFile = file;
					return;
				}
				if (response.success !== false) return;
				const failure = `rpc ${response.command ?? commandType ?? "command"} failed: ${response.error ?? "unknown error"}`;
				if (turn && response.id === turn.promptId) {
					// Prompt preflight failed: no agent_settled will follow this turn.
					settleTurn((current) => {
						current.exitCode = 1;
						current.stopReason = "error";
						current.errorMessage = failure;
					});
					return;
				}
				appendStderr(`${failure}\n`);
			},
			onUiRequest: (request) => {
				// A confirmation belongs to the user, not to the lane: a host that can
				// show the card answers it here. Asked before the auto-cancel below so
				// a subagent's write is approved instead of silently denied.
				const approval = turn?.input.requestApproval ?? input.requestApproval;
				if (request.method === "confirm" && approval) {
					void answerChildConfirm(request, approval);
					return;
				}
				// Auto-cancel blocking dialogs: a headless lane has nobody to answer
				// and the child would hang forever (there is no default timeout).
				if (RPC_UI_DIALOG_METHODS.has(request.method)) {
					send({ type: "extension_ui_response", id: request.id, cancelled: true });
					if (turn) {
						turn.current.cancelledPrompts ??= [];
						const cancelled = turn.current.cancelledPrompts;
						if (cancelled.length < MAX_CANCELLED_PROMPTS) {
							cancelled.push(`${request.method}: ${(request.title ?? "(untitled)").slice(0, 200)}`);
						}
					}
				}
			},
			onExtensionError: (message) => appendStderr(`extension_error: ${message}\n`),
			onNeedsInput: (message) => turn?.input.onNeedsInput?.(message),
			onModelRequest: (event) => turn?.input.onModelRequest?.(event),
			onEvent: (eventLine, event) => {
				const active = turn;
				if (!active) return;
				parseJsonEvent(eventLine, active.current, active.input.onUpdate);
				if (event.type === "agent_settled") {
					// The run (including queued steer/follow_up messages) fully drained.
					// A settled run is not automatically a successful one: a terminal
					// incomplete turn reports itself here, because its assistant message
					// keeps the provider's stop reason.
					const failure = readSettledFailure(event);
					settleTurn((current, aborted) => {
						Object.assign(current, settledTurnOutcome(failure, aborted));
					});
				}
			},
		});
	};

	child.stdout?.on("data", (chunk: Buffer | string) => {
		noteChildActivity();
		stdoutBuffer += chunk.toString();
		if (Buffer.byteLength(stdoutBuffer, "utf8") > MAX_JSON_LINE_BYTES * 2) {
			processError = "Subagent emitted an oversized JSON event";
			child.kill("SIGTERM");
			return;
		}
		const lines = stdoutBuffer.split("\n");
		stdoutBuffer = lines.pop() ?? "";
		for (const line of lines) handleLine(line.trimEnd());
	});
	child.stderr?.on("data", (chunk: Buffer | string) => {
		noteChildActivity();
		appendStderr(chunk.toString());
	});
	child.once("error", (error) => {
		processError = error.message;
		childExited = true;
		if (childPid) forgetProcess(childPid);
		dropFromRegistry();
		clearIdleWatchdog();
		clearWallClock();
		for (const timer of exitTimers) clearTimeout(timer);
		settleTurn((current) => {
			current.exitCode = 1;
			current.stopReason = "error";
			current.errorMessage = processError;
		});
		void removeTempDir();
	});
	let exitHandled = false;
	/** Runs once: `close` and the bounded `exitStatus` drain both report the same exit. */
	const finishExitedChild = (code: number | null): void => {
		if (exitHandled) return;
		exitHandled = true;
		childExited = true;
		if (childPid) forgetProcess(childPid);
		dropFromRegistry();
		clearIdleWatchdog();
		clearWallClock();
		for (const timer of exitTimers) clearTimeout(timer);
		if (stdoutBuffer.trim()) handleLine(stdoutBuffer.trim());
		stdoutBuffer = "";
		const modelCheckPending = turn?.modelCheckId !== undefined;
		settleTurn((current, aborted) => {
			current.exitCode = code ?? 1;
			if (aborted) {
				current.stopReason = "aborted";
				current.errorMessage = "Subagent was aborted";
			} else if (processError) {
				current.stopReason = "error";
				current.errorMessage = processError;
			} else if (modelCheckPending) {
				current.exitCode = 1;
				current.stopReason = "error";
				current.errorMessage = "Subagent exited before confirming its authorized LLM route";
			} else if ((code ?? 1) !== 0 && current.stopReason === undefined) {
				current.stopReason = "error";
				current.errorMessage = current.errorMessage ?? exitErrorMessage(code ?? 1, current.stderr);
			}
		});
		void removeTempDir();
	};
	child.once("exit", () => {
		childExited = true;
		dropFromRegistry();
	});
	child.once("close", finishExitedChild);
	void exitStatus.then(finishExitedChild, () => undefined);

	const runTurn = (turnInput: StepSubagentRunInput): Promise<StepSubagentRunResult> => {
		if (turn) {
			return Promise.reject(new Error(`Subagent session ${sessionId} already has an active turn`));
		}
		if (childExited || stdinEnded) {
			return Promise.reject(new Error(`Subagent session ${sessionId} is no longer running`));
		}
		return new Promise<StepSubagentRunResult>((resolve) => {
			const promptId = randomUUID();
			const current: StepSubagentRunResult = {
				messages: [],
				// Surface startup stderr (for example the "creating a new session
				// with that id" warning) on the turn that follows it.
				stderr: idleStderr,
				exitCode: -1,
				usage: emptyUsage(),
				model: turnInput.agent.model ?? turnInput.model,
				startedAt: Date.now(),
				updatedAt: Date.now(),
			};
			idleStderr = "";
			// The route is per turn: a lane can start on the parent's model and be
			// handed a route later, or keep the one it was launched with.
			const turnRoute = turnInput.expectedModelRoute ?? expectedRoute;
			const active: SubagentRpcTurn = {
				promptId,
				...(turnRoute ? { modelCheckId: randomUUID(), expectedRoute: turnRoute } : {}),
				input: turnInput,
				current,
				aborted: turnInput.signal?.aborted === true,
				resolve,
			};
			turn = active;
			if (active.aborted) {
				settleTurn((result) => {
					result.exitCode = 0;
					result.stopReason = "aborted";
					result.errorMessage = "Subagent was aborted";
				});
				return;
			}
			const onAbort = (): void => {
				if (turn !== active || active.aborted) return;
				active.aborted = true;
				// Abort the run inside the child rather than killing the process; a
				// keep-alive lane child stays usable for the next reply.
				send({ type: "abort", id: randomUUID() });
				if (!turnInput.keepAlive) closeStdin();
				const grace = setTimeout(() => {
					if (turn === active) {
						settleTurn((result) => {
							result.exitCode = 0;
							result.stopReason = "aborted";
							result.errorMessage = "Subagent was aborted";
						});
					}
				}, ABORT_SETTLE_GRACE_MS);
				grace.unref?.();
				exitTimers.push(grace);
			};
			if (turnInput.signal) {
				turnInput.signal.addEventListener("abort", onAbort, { once: true });
				active.cleanup = () => turnInput.signal?.removeEventListener("abort", onAbort);
			}
			const command: SubagentRpcCommand = active.modelCheckId
				? { type: "get_state", id: active.modelCheckId }
				: { type: "prompt", id: promptId, message: turnInput.task };
			if (!send(command)) {
				settleTurn((result) => {
					result.exitCode = 1;
					result.stopReason = "error";
					result.errorMessage = "Failed to write the task to the subagent's stdin";
				});
				return;
			}
			if (!sessionFile && !active.modelCheckId) send({ type: "get_state", id: stateRequestId });
			armRouteCheck();
			armIdleWatchdog();
			armWallClock(turnInput.turnTimeoutMs);
		});
	};

	const handle: StepSubagentRpcSession = {
		exited,
		sessionId,
		isAlive: () => !childExited && !stdinEnded,
		isTurnActive: () => turn !== undefined,
		send,
		runTurn,
		stop: () => {
			if (turn) turn.aborted = true;
			send({ type: "abort", id: randomUUID() });
			closeStdin();
		},
		terminate: () => {
			handle.stop();
			if (!childExited && child.exitCode === null && child.signalCode === null) {
				try {
					child.kill("SIGKILL");
				} catch {
					// Already gone; the exit handlers settle the rest.
				}
			}
			// An async removal already in flight owns the directory; racing it is what fails on Windows.
			if (!tempDirRemoval) {
				try {
					rmSync(tempDir, { recursive: true, force: true });
					tempDirRemoval = Promise.resolve();
				} catch {
					// Best effort: left for the async removal when the child exits.
				}
			}
		},
	};
	liveSubagentSessions.set(sessionId, handle);
	return handle;
}
