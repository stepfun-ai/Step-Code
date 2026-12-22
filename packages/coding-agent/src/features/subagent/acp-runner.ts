/**
 * ACP subagent runner: delegates one `subagent` tool task to an external ACP
 * agent over stdio.
 *
 * Each run spawns a fresh child process, initializes one ACP session, sends
 * one text prompt, projects committed `session/update` notifications into the
 * live subagent result shape, and tears the process down through a bounded
 * EOF → SIGTERM → SIGKILL ladder. The external agent owns its own model, tools,
 * and conversation; only the task text and working directory cross the boundary.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { Readable as NodeReadable, Writable as NodeWritable } from "node:stream";
import {
	type StopReason as AcpStopReason,
	type ClientContext,
	type ClientRequestContext,
	client as createAcpClientApp,
	methods,
	ndJsonStream,
	PROTOCOL_VERSION,
	RequestError,
	type RequestPermissionRequest,
	type RequestPermissionResponse,
	type SessionUpdate,
	type ToolCallContent,
} from "@agentclientprotocol/sdk";
import { childEnvironment } from "@step-harness/agent-core";
import type { AssistantMessage, Message, StopReason as ProviderStopReason } from "@step-harness/providers";
import { forgetProcess, HOST_OWNER, registerProcess } from "../../core/process-registry.ts";
import type { StepAcpAgentConfig } from "../../step/acp-agents.ts";
import { redactSecretString } from "../../step/secret-redaction.ts";
import type { StepSubagentRunInput, StepSubagentRunResult } from "../step-subagent.ts";
import { WORKFLOW_ACL_ENV } from "../workflow/acl-extension.ts";
import { CHILD_MARKER, cloneUsage, emptyUsage } from "./helpers.ts";

const MAX_STDERR_CHARS = 32_000;
const EOF_GRACE_MS = 6_000;
const TERM_GRACE_MS = 3_000;
const KILL_GRACE_MS = 1_000;
const CLOSE_TIMEOUT_MS = 2_000;

type AcpFailureStage = "process" | "initialize" | "new-session" | "prompt" | "teardown";
type AcpFailureCategory = "protocol" | "configuration" | "transport" | "process-start" | "process-exit" | "unknown";

interface AcpFailureFacts {
	stage: AcpFailureStage;
	category: AcpFailureCategory;
	stopReason?: AcpStopReason | "unknown";
	exitCode?: number | null;
	signal?: NodeJS.Signals | null;
}

function failureMessage(facts: AcpFailureFacts): string {
	const fields = [`stage: ${facts.stage}`, `category: ${facts.category}`];
	if (facts.stopReason !== undefined) fields.push(`stop reason: ${facts.stopReason}`);
	if (typeof facts.exitCode === "number") fields.push(`exit code: ${facts.exitCode}`);
	if (facts.signal !== undefined && facts.signal !== null) fields.push(`signal: ${facts.signal}`);
	return `ACP subagent failed (${fields.join("; ")})`;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Build the cleaned environment for an external ACP agent child. */
export function buildAcpChildEnvironment(config: StepAcpAgentConfig): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...childEnvironment() };
	for (const key of [...Object.keys(env)]) {
		if (
			key === CHILD_MARKER ||
			key === "STEPCODE_PARENT_TOOL_CALL_ID" ||
			key.startsWith("STEPCODE_USAGE_PARENT_") ||
			key.startsWith("STEPCODE_SUBAGENT_") ||
			key === WORKFLOW_ACL_ENV ||
			key === "STEP_DISABLE_WORKFLOW" ||
			key === "STEP_DISABLE_CRON" ||
			key === "STEP_DISABLE_GOAL" ||
			key === "STEP_DISABLE_SCHEDULE" ||
			key === "STEP_DISABLE_SUBAGENT_BACKGROUND"
		) {
			delete env[key];
		}
	}
	return { ...env, ...(config.env ?? {}) };
}

function toProviderStopReason(reason: AcpStopReason): ProviderStopReason {
	switch (reason) {
		case "end_turn":
			return "stop";
		case "max_tokens":
			return "length";
		case "cancelled":
			return "aborted";
		default:
			return "error";
	}
}

function toResultOutcome(reason: AcpStopReason): {
	stopReason: string;
	exitCode: number;
	errorMessage?: string;
} {
	switch (reason) {
		case "end_turn":
			return { stopReason: "stop", exitCode: 0 };
		case "max_tokens":
			return { stopReason: "length", exitCode: 0 };
		case "cancelled":
			return { stopReason: "aborted", exitCode: 0 };
		case "refusal":
			return { stopReason: "error", exitCode: 1, errorMessage: "ACP agent refused the task" };
		case "max_turn_requests":
			return {
				stopReason: "error",
				exitCode: 1,
				errorMessage: "ACP agent exhausted its turn-request budget",
			};
		default:
			return {
				stopReason: "error",
				exitCode: 1,
				errorMessage: `ACP agent stopped with reason: ${String(reason)}`,
			};
	}
}

function toolContentText(content: readonly ToolCallContent[] | null | undefined): string {
	if (!content) return "";
	const parts: string[] = [];
	for (const item of content) {
		if (item.type !== "content") continue;
		const block = item.content;
		if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
	}
	return parts.join("\n").slice(0, 20_000);
}

function stringifyPreview(value: unknown): string | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value === "string") return value.slice(0, 2_000);
	try {
		return JSON.stringify(value).slice(0, 2_000);
	} catch {
		return String(value).slice(0, 2_000);
	}
}

function waitForExitWithin(exited: () => boolean, exitPromise: Promise<void>, ms: number): Promise<boolean> {
	if (exited()) return Promise.resolve(true);
	return new Promise<boolean>((resolve) => {
		let settled = false;
		const finish = (value: boolean): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(value);
		};
		const timer = setTimeout(() => finish(false), ms);
		void exitPromise.then(() => finish(true));
	});
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => reject(new Error("timeout")), ms);
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/**
 * Run one delegated task against an external ACP agent declared in
 * `input.agent.acp`.
 */
export async function runAcpSubagent(input: StepSubagentRunInput): Promise<StepSubagentRunResult> {
	const sessionId = input.sessionId;
	const base = (): StepSubagentRunResult => ({
		messages: [],
		stderr: "",
		exitCode: 1,
		usage: emptyUsage(),
		...(sessionId ? { sessionId } : {}),
		startedAt: Date.now(),
		updatedAt: Date.now(),
	});
	if (input.signal?.aborted) {
		return {
			...base(),
			exitCode: 0,
			stopReason: "aborted",
			errorMessage: "Subagent was aborted",
		};
	}
	const config = input.agent.acp;
	if (!config) {
		return {
			...base(),
			stopReason: "error",
			errorMessage: `Agent "${input.agent.name}" is not configured for ACP`,
		};
	}

	const environment = buildAcpChildEnvironment(config);
	let child: ChildProcess;
	try {
		child = spawn(config.command, [...(config.args ?? [])], {
			cwd: input.cwd,
			env: environment,
			shell: false,
			stdio: ["pipe", "pipe", "pipe"],
		});
	} catch (error) {
		return {
			...base(),
			stopReason: "error",
			errorMessage: failureMessage({ stage: "process", category: "process-start" }),
			stderr: redactSecretString(errorMessage(error)),
		};
	}
	if (!child.stdin || !child.stdout) {
		try {
			child.kill("SIGKILL");
		} catch {
			// ignore
		}
		return {
			...base(),
			stopReason: "error",
			errorMessage: failureMessage({ stage: "process", category: "process-start" }),
		};
	}
	const pid = child.pid;
	if (pid) {
		registerProcess({
			pid,
			kind: "subagent",
			ownerId: input.parentSessionId ?? HOST_OWNER,
			label: `acp ${input.agent.name}`,
			cwd: input.cwd,
		});
	}

	const result = base();
	let stderrText = "";
	let spawnError: Error | undefined;
	let exitedFlag = false;
	let exitCode: number | null = null;
	let exitSignal: NodeJS.Signals | null = null;
	const exitPromise = new Promise<void>((resolve) => {
		const finish = (): void => {
			if (exitedFlag) return;
			exitedFlag = true;
			resolve();
		};
		child.once("exit", (code, signal) => {
			exitCode = code;
			exitSignal = signal;
			finish();
		});
		child.once("error", (error) => {
			spawnError = error;
			finish();
		});
		child.once("close", () => finish());
	});
	child.stderr?.on("data", (chunk: Buffer | string) => {
		stderrText += chunk.toString();
		if (stderrText.length > MAX_STDERR_CHARS) stderrText = stderrText.slice(-MAX_STDERR_CHARS);
	});

	const textByMessage = new Map<string, string>();
	let activeText = "";
	const activeThinkingParts: string[] = [];
	let activeTool: string | undefined;
	let activeToolArgs: string | undefined;
	let activeToolOutput: string | undefined;

	const snapshot = (): StepSubagentRunResult => ({
		...result,
		messages: [...result.messages],
		usage: cloneUsage(result.usage),
		stderr: redactSecretString(stderrText),
		updatedAt: Date.now(),
	});
	const publish = (): void => {
		input.onUpdate?.(snapshot());
	};

	let sessionIdAcp: string | undefined;
	let connectionRef: ClientContext | undefined;
	let cancelled = false;
	let signalCancelled!: () => void;
	const cancelPromise = new Promise<"cancelled">((resolve) => {
		signalCancelled = () => resolve("cancelled");
	});
	const onAbort = (): void => {
		if (cancelled) return;
		cancelled = true;
		result.activeText = activeText || result.activeText;
		if (sessionIdAcp !== undefined && connectionRef) {
			void connectionRef.notify(methods.agent.session.cancel, { sessionId: sessionIdAcp }).catch(() => {});
		}
		signalCancelled();
	};
	input.signal?.addEventListener("abort", onAbort, { once: true });
	if (input.signal?.aborted) onAbort();

	const handleUpdate = (update: SessionUpdate): void => {
		if (update.sessionUpdate === "agent_message_chunk") {
			if (update.content.type === "text") {
				const id = update.messageId ?? "__default";
				const next = `${textByMessage.get(id) ?? ""}${update.content.text}`.slice(-200_000);
				textByMessage.set(id, next);
				activeText = next;
				result.activeText = next;
			}
			publish();
			return;
		}
		if (update.sessionUpdate === "agent_thought_chunk") {
			if (update.content.type === "text") {
				activeThinkingParts.push(update.content.text);
				result.activeThinking = activeThinkingParts.join("").slice(-50_000);
			}
			publish();
			return;
		}
		if (update.sessionUpdate === "tool_call") {
			activeTool = update.title ?? update.name ?? "tool";
			activeToolArgs = stringifyPreview(update.rawInput);
			activeToolOutput = undefined;
			result.activeTool = activeTool;
			result.activeToolArgs = activeToolArgs;
			delete result.activeToolOutput;
			publish();
			return;
		}
		if (update.sessionUpdate === "tool_call_update") {
			if (update.status === "completed" || update.status === "failed" || update.content) {
				activeToolOutput = toolContentText(update.content);
				result.activeToolOutput = activeToolOutput;
				delete result.activeTool;
				delete result.activeToolArgs;
			}
			publish();
			return;
		}
		if (update.sessionUpdate === "usage_update" && typeof update.used === "number") {
			result.usage.contextTokens = update.used;
			publish();
		}
	};

	const clientApp = createAcpClientApp({ name: "stepcode-subagent-acp" })
		.onNotification(methods.client.session.update, ({ params }) => {
			handleUpdate(params.update);
			return undefined;
		})
		.onRequest(
			methods.client.session.requestPermission,
			async (context: ClientRequestContext<RequestPermissionRequest>) => {
				const params = context.params;
				const allowOption = params.options.find(
					(option) => option.kind === "allow_once" || option.kind === "allow_always",
				);
				const deny = (): RequestPermissionResponse => ({ outcome: { outcome: "cancelled" } });
				if (input.requestApproval) {
					try {
						const approved = await input.requestApproval({
							title: params.toolCall.title ?? `Approve ACP tool call ${params.toolCall.toolCallId}`,
							message: `ACP agent "${input.agent.name}" requests permission for ${params.toolCall.kind ?? "tool"} ${params.toolCall.toolCallId}.`,
							...(input.signal ? { signal: input.signal } : {}),
						});
						if (approved && allowOption) {
							return { outcome: { outcome: "selected", optionId: allowOption.optionId } };
						}
						return deny();
					} catch {
						return deny();
					}
				}
				if ((config.permission ?? "reject") === "allow" && allowOption) {
					return { outcome: { outcome: "selected", optionId: allowOption.optionId } };
				}
				return deny();
			},
		);

	const connection = clientApp.connect(
		ndJsonStream(
			NodeWritable.toWeb(child.stdin) as WritableStream<Uint8Array>,
			NodeReadable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
		),
	);
	connectionRef = connection.agent;
	const agent = connection.agent;

	let teardownPromise: Promise<void> | undefined;
	const teardown = (): Promise<void> => {
		if (teardownPromise) return teardownPromise;
		teardownPromise = (async () => {
			if (sessionIdAcp !== undefined) {
				try {
					await withTimeout(
						agent.request(methods.agent.session.close, { sessionId: sessionIdAcp }),
						CLOSE_TIMEOUT_MS,
					);
				} catch {
					// Best effort: the close capability is optional and the child may be gone.
				}
			}
			try {
				connection.close();
			} catch {
				// Already closed.
			}
			try {
				child.stdin?.end();
			} catch {
				// Stream already destroyed.
			}
			let exited = await waitForExitWithin(() => exitedFlag, exitPromise, EOF_GRACE_MS);
			if (!exited) {
				try {
					child.kill("SIGTERM");
				} catch {
					// ignore
				}
				exited = await waitForExitWithin(() => exitedFlag, exitPromise, TERM_GRACE_MS);
				if (!exited) {
					try {
						child.kill("SIGKILL");
					} catch {
						// ignore
					}
					await waitForExitWithin(() => exitedFlag, exitPromise, KILL_GRACE_MS);
				}
			}
			if (pid) forgetProcess(pid);
		})();
		return teardownPromise;
	};

	const stopFacts = (): { exitCode: number | null; signal: NodeJS.Signals | null } => ({
		exitCode,
		signal: exitSignal,
	});

	const raceStage = async <T>(
		promise: Promise<T>,
	): Promise<{ kind: "ok"; value: T } | { kind: "cancelled" } | { kind: "exit" }> => {
		return Promise.race([
			promise.then((value) => ({ kind: "ok" as const, value })),
			cancelPromise.then(() => ({ kind: "cancelled" as const })),
			exitPromise.then(() => ({ kind: "exit" as const })),
		]);
	};

	let stage: AcpFailureStage = "process";
	let failed = false;
	try {
		stage = "initialize";
		const initialized = await raceStage(
			agent.request(methods.agent.initialize, {
				protocolVersion: PROTOCOL_VERSION,
				clientCapabilities: {},
			}),
		);
		if (initialized.kind === "cancelled") {
			failed = true;
			Object.assign(result, {
				exitCode: 0,
				stopReason: "aborted",
				errorMessage: "Subagent was aborted",
			});
			return snapshot();
		}
		if (initialized.kind === "exit") {
			throw new Error(
				failureMessage({ stage, category: spawnError ? "process-start" : "process-exit", ...stopFacts() }),
			);
		}

		stage = "new-session";
		const created = await raceStage(
			agent.request(methods.agent.session.new, {
				cwd: input.cwd,
				mcpServers: [],
			}),
		);
		if (created.kind === "cancelled") {
			failed = true;
			Object.assign(result, {
				exitCode: 0,
				stopReason: "aborted",
				errorMessage: "Subagent was aborted",
			});
			return snapshot();
		}
		if (created.kind === "exit") {
			throw new Error(
				failureMessage({ stage, category: spawnError ? "process-start" : "process-exit", ...stopFacts() }),
			);
		}
		const returnedId: unknown = Reflect.get(created.value, "sessionId");
		if (typeof returnedId !== "string" || returnedId.length === 0) {
			throw new Error(failureMessage({ stage, category: "protocol" }));
		}
		sessionIdAcp = returnedId;

		stage = "prompt";
		const prompted = await raceStage(
			agent.request(methods.agent.session.prompt, {
				sessionId: sessionIdAcp,
				prompt: [{ type: "text", text: input.task }],
			}),
		);
		if (prompted.kind === "cancelled") {
			failed = true;
			Object.assign(result, {
				exitCode: 0,
				stopReason: "aborted",
				errorMessage: "Subagent was aborted",
			});
			return snapshot();
		}
		if (prompted.kind === "exit") {
			Object.assign(result, {
				exitCode: typeof exitCode === "number" && exitCode !== 0 ? exitCode : 1,
				stopReason: "error",
				errorMessage: failureMessage({
					stage,
					category: spawnError ? "process-start" : "process-exit",
					...stopFacts(),
				}),
			});
			failed = true;
			return snapshot();
		}

		const outcome = toResultOutcome(prompted.value.stopReason);
		const values = [...textByMessage.values()].reverse();
		const finalText = values.find((value) => value.length > 0) ?? activeText;
		const thinking = activeThinkingParts.join("");
		const providerStop = toProviderStopReason(prompted.value.stopReason);
		const content: AssistantMessage["content"] = [];
		if (thinking.length > 0) content.push({ type: "thinking", thinking });
		if (finalText.length > 0) content.push({ type: "text", text: finalText });
		const assistant: AssistantMessage = {
			role: "assistant",
			content,
			api: "acp",
			provider: "acp",
			model: input.model ?? input.agent.name,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: result.usage.contextTokens,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: providerStop,
			...(outcome.errorMessage ? { errorMessage: outcome.errorMessage } : {}),
			timestamp: Date.now(),
		};
		const messages: Message[] = [assistant];
		Object.assign(result, {
			messages,
			activeText: finalText,
			activeThinking: thinking || undefined,
			activeTool: undefined,
			activeToolArgs: undefined,
			activeToolOutput: undefined,
			stopReason: outcome.stopReason,
			exitCode: outcome.exitCode,
			...(outcome.errorMessage ? { errorMessage: outcome.errorMessage } : {}),
			model: assistant.model,
			lastEvent: `acp:${prompted.value.stopReason}`,
		});
		delete result.activeThinking;
		delete result.activeTool;
		delete result.activeToolArgs;
		delete result.activeToolOutput;
		if (thinking) result.activeThinking = thinking;
		if (outcome.stopReason === "error") failed = true;
		return snapshot();
	} catch (error) {
		failed = true;
		// A protocol stream can close a beat before the child's exit event is
		// observed; wait briefly so process-exit is classified from real facts.
		if (!(error instanceof RequestError) && spawnError === undefined && !exitedFlag) {
			await waitForExitWithin(() => exitedFlag, exitPromise, 300);
		}
		const category: AcpFailureCategory =
			error instanceof RequestError
				? "protocol"
				: spawnError
					? "process-start"
					: exitedFlag
						? "process-exit"
						: "transport";
		const message =
			error instanceof Error && error.message.startsWith("ACP subagent failed")
				? error.message
				: failureMessage({ stage, category, ...stopFacts() });
		Object.assign(result, {
			exitCode: typeof exitCode === "number" && exitCode !== 0 ? exitCode : 1,
			stopReason: "error",
			errorMessage: message,
		});
		return snapshot();
	} finally {
		stage = "teardown";
		input.signal?.removeEventListener("abort", onAbort);
		try {
			await teardown();
		} catch {
			if (!failed) {
				Object.assign(result, {
					exitCode: 1,
					stopReason: "error",
					errorMessage: failureMessage({ stage: "teardown", category: "unknown", ...stopFacts() }),
				});
			}
		}
	}
}
