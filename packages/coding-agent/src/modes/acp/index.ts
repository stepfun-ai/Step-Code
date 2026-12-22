/**
 * Automation-only ACP v1 server (`step --mode acp`).
 *
 * One connection carries many independent StepCode sessions. Every session has
 * its own AgentSessionRuntime, extension UI context, ordered update chain, and
 * prompt slot; the bridge itself only translates standard ACP methods onto those
 * existing runtime authorities.
 */

import { existsSync, statSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { Readable } from "node:stream";
import {
	type CloseSessionRequest,
	type CloseSessionResponse,
	agent as createAcpAgentApp,
	type InitializeResponse,
	type ListSessionsRequest,
	type ListSessionsResponse,
	methods,
	type NewSessionRequest,
	type NewSessionResponse,
	ndJsonStream,
	PROTOCOL_VERSION,
	type PromptRequest,
	type PromptResponse,
	RequestError,
	type RequestPermissionRequest,
	type RequestPermissionResponse,
	type ResumeSessionRequest,
	type ResumeSessionResponse,
	type SessionConfigOption,
	type SessionId,
	type SessionUpdate,
	type SetSessionConfigOptionRequest,
	type SetSessionConfigOptionResponse,
	type Stream,
} from "@agentclientprotocol/sdk";
import { VERSION } from "../../config.ts";
import type { AgentSessionRuntimeHost } from "../../core/agent-session-runtime.ts";
import { type CreateAgentSessionRuntimeFactory, createAgentSessionRuntime } from "../../core/agent-session-runtime.ts";
import { isChildAgentSession } from "../../core/child-session.ts";
import { waitForRawStdoutBackpressure, writeRawStdout } from "../../core/output-guard.ts";
import { type SessionInfo, SessionManager } from "../../core/session-manager.ts";
import type { SessionManagerFactory } from "../../core/session-manager-factory.ts";
import { listAllStepSessions, listStepSessions } from "../../step/session.ts";
import {
	compareSessionIds,
	decodeSessionListCursor,
	encodeSessionListCursor,
	isAfterSessionListCursor,
	type SessionListCursor,
} from "./codec.ts";
import { StepAcpSession } from "./session.ts";

const DEFAULT_SESSION_LIST_PAGE_SIZE = 100;

function invalidParams(detail: string): RequestError {
	return RequestError.invalidParams(undefined, detail);
}

function internalError(detail: string): RequestError {
	return RequestError.internalError(undefined, detail);
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function errorChain(error: unknown): string {
	const parts: string[] = [];
	let current: unknown = error;
	for (let depth = 0; depth < 5 && current !== undefined; depth++) {
		if (current instanceof AggregateError) {
			parts.push(current.message || "AggregateError");
			if (current.errors.length > 0) parts.push(current.errors.map((item) => errorChain(item)).join("; "));
			break;
		}
		if (current instanceof Error) {
			parts.push(current.message);
			current = current.cause;
		} else {
			parts.push(String(current));
			break;
		}
	}
	return parts.join(": ");
}

function validateWorkspaceParams(params: {
	cwd: string;
	additionalDirectories?: string[] | null;
	mcpServers?: unknown[] | null;
}): void {
	if (typeof params.cwd !== "string" || !isAbsolute(params.cwd)) {
		throw invalidParams(`cwd must be an absolute path: ${String(params.cwd)}`);
	}
	if (
		params.additionalDirectories !== undefined &&
		params.additionalDirectories !== null &&
		params.additionalDirectories.length > 0
	) {
		throw invalidParams("additionalDirectories is not supported");
	}
	if (params.mcpServers !== undefined && params.mcpServers !== null && params.mcpServers.length > 0) {
		throw invalidParams("session-level mcpServers declarations are not supported");
	}
}

async function sameDirectory(left: string | undefined, right: string): Promise<boolean> {
	if (left === undefined) return false;
	try {
		const [realLeft, realRight] = await Promise.all([realpath(left), realpath(right)]);
		return realLeft === realRight;
	} catch {
		return resolve(left) === resolve(right);
	}
}

function createRawStdoutWritable(): WritableStream<Uint8Array> {
	const decoder = new TextDecoder("utf-8");
	return new WritableStream<Uint8Array>({
		async write(chunk) {
			const text = decoder.decode(chunk, { stream: true });
			if (text.length > 0) writeRawStdout(text);
			await waitForRawStdoutBackpressure();
		},
		async close() {
			const rest = decoder.decode();
			if (rest.length > 0) writeRawStdout(rest);
			await waitForRawStdoutBackpressure();
		},
	});
}

/** Options passed from `prepareMain` through `MainOptions.acpModeFactory`. */
export interface RunAcpModeOptions {
	/** Initial runtime created by prepareMain; released before serving ACP. */
	runtimeHost?: AgentSessionRuntimeHost;
	/** Runtime factory re-used for every ACP session's cwd-bound runtime. */
	createRuntime: CreateAgentSessionRuntimeFactory;
	agentDir: string;
	configDirName: string;
	sessionManagerFactory?: SessionManagerFactory;
	version?: string;
	/** Test-only transport override; production uses ndJSON over stdio. */
	stream?: Stream;
	sessionListPageSize?: number;
	log?: (message: string) => void;
}

/**
 * Serve ACP over stdio until the client disconnects, then tear down every
 * active session through the same idempotent close path.
 */
export async function runAcpMode(options: RunAcpModeOptions): Promise<void> {
	const log = options.log ?? ((message: string) => process.stderr.write(`${message}\n`));
	const pageSize = options.sessionListPageSize ?? DEFAULT_SESSION_LIST_PAGE_SIZE;
	if (!Number.isSafeInteger(pageSize) || pageSize < 1) {
		throw new Error("acp: sessionListPageSize must be a positive safe integer");
	}

	// prepareMain always builds one initial runtime for the launcher cwd. ACP is
	// multi-session and does not reuse it, so release it before serving.
	if (options.runtimeHost !== undefined) {
		try {
			await options.runtimeHost.dispose("quit");
		} catch (error) {
			log(`acp: releasing launcher runtime failed: ${errorMessage(error)}`);
		}
	}

	const sessions = new Map<SessionId, StepAcpSession>();
	const activating = new Set<SessionId>();
	let closed = false;
	let quiescing: Promise<void> | undefined;

	const assertOpen = (): void => {
		if (closed) throw internalError("the ACP bridge has been disposed");
	};

	const requireSession = (sessionId: SessionId): StepAcpSession => {
		const record = sessions.get(sessionId);
		if (!record) throw invalidParams(`unknown session: ${sessionId}`);
		return record;
	};

	const bridge = {
		notify: async (sessionId: string, update: SessionUpdate): Promise<void> => {
			try {
				await connection.client.notify(methods.client.session.update, { sessionId, update });
			} catch (error) {
				log(`acp: session/update failed: ${errorMessage(error)}`);
			}
		},
		requestPermission: async (
			params: RequestPermissionRequest,
			signal?: AbortSignal,
		): Promise<RequestPermissionResponse> => {
			const request = connection.client.request(methods.client.session.requestPermission, params, {
				...(signal ? { cancellationSignal: signal } : {}),
			});
			if (!signal) return request;
			// Local abort settles the UI prompt even if the client never answers.
			return await new Promise<RequestPermissionResponse>((resolveResponse, rejectResponse) => {
				const onAbort = (): void => {
					rejectResponse(new Error("permission request aborted"));
				};
				if (signal.aborted) {
					onAbort();
					return;
				}
				signal.addEventListener("abort", onAbort, { once: true });
				request.then(
					(response) => {
						signal.removeEventListener("abort", onAbort);
						resolveResponse(response);
					},
					(error: unknown) => {
						signal.removeEventListener("abort", onAbort);
						rejectResponse(error instanceof Error ? error : new Error(String(error)));
					},
				);
			});
		},
		log,
	};

	const sessionInfosForList = async (params: ListSessionsRequest): Promise<SessionInfo[]> => {
		if (params.cwd !== undefined && params.cwd !== null && !isAbsolute(params.cwd)) {
			throw invalidParams(`cwd must be an absolute path: ${params.cwd}`);
		}
		const listed =
			params.cwd !== undefined && params.cwd !== null
				? await listStepSessions(params.cwd, { agentDir: options.agentDir })
				: await listAllStepSessions({ agentDir: options.agentDir });
		const filtered = await Promise.all(
			listed.map(async (info) => {
				if (
					sessions.has(info.id) ||
					activating.has(info.id) ||
					isChildAgentSession({ id: info.id, origin: info.origin }) ||
					!info.cwd ||
					!isAbsolute(info.cwd)
				) {
					return undefined;
				}
				if (params.cwd !== undefined && params.cwd !== null && !(await sameDirectory(info.cwd, params.cwd))) {
					return undefined;
				}
				return info;
			}),
		);
		return filtered.filter((info): info is SessionInfo => info !== undefined);
	};

	const listSessions = async (params: ListSessionsRequest): Promise<ListSessionsResponse> => {
		assertOpen();
		let cursor: SessionListCursor | undefined;
		try {
			cursor = decodeSessionListCursor(params.cursor);
		} catch (error) {
			throw invalidParams(errorMessage(error));
		}
		const entries = await sessionInfosForList(params);
		const ordered = entries
			.map((info) => ({ info, modifiedMs: info.modified.getTime() }))
			.sort((left, right) => right.modifiedMs - left.modifiedMs || compareSessionIds(left.info.id, right.info.id));
		const remaining =
			cursor === undefined
				? ordered
				: ordered.filter((entry) =>
						isAfterSessionListCursor({ modifiedMs: entry.modifiedMs, sessionId: entry.info.id }, cursor),
					);
		const page = remaining.slice(0, pageSize);
		const last = page.at(-1);
		const nextCursor =
			remaining.length > page.length && last !== undefined
				? encodeSessionListCursor({ modifiedMs: last.modifiedMs, sessionId: last.info.id })
				: undefined;
		return {
			sessions: page.map(({ info }) => ({
				sessionId: info.id,
				cwd: info.cwd,
				...(info.name ? { title: info.name } : {}),
				updatedAt: info.modified.toISOString(),
			})),
			...(nextCursor ? { nextCursor } : {}),
		};
	};

	const newSession = async (params: NewSessionRequest, _signal: AbortSignal): Promise<NewSessionResponse> => {
		assertOpen();
		validateWorkspaceParams(params);
		if (!existsSync(params.cwd) || !statSync(params.cwd).isDirectory()) {
			throw invalidParams(`cwd must be an existing directory: ${params.cwd}`);
		}
		const cwd = resolve(params.cwd);
		const sessionManager = options.sessionManagerFactory
			? options.sessionManagerFactory.create(cwd)
			: SessionManager.create(cwd);
		let runtime: Awaited<ReturnType<typeof createAgentSessionRuntime>>;
		try {
			runtime = await createAgentSessionRuntime(options.createRuntime, {
				cwd,
				agentDir: options.agentDir,
				sessionManager,
				sessionStartEvent: { type: "session_start", reason: "new" },
				sessionManagerFactory: options.sessionManagerFactory,
			});
		} catch (error) {
			throw internalError(`failed to create session runtime: ${errorMessage(error)}`);
		}
		let record: StepAcpSession | undefined;
		try {
			record = new StepAcpSession(runtime.session.sessionId, runtime, bridge);
			await record.start();
			runtime.session.sessionManager.persistNewSessionHeader();
			const configOptions = record.getConfigOptions();
			if (closed) {
				await record.close();
				throw internalError("connection closed during session/new");
			}
			sessions.set(record.sessionId, record);
			return { sessionId: record.sessionId, configOptions };
		} catch (error) {
			if (record) {
				await record.close().catch(() => {});
			} else {
				await runtime.dispose("quit").catch(() => {});
			}
			if (error instanceof RequestError) throw error;
			throw internalError(`session/new failed: ${errorMessage(error)}`);
		}
	};

	const resumeSession = async (params: ResumeSessionRequest, _signal: AbortSignal): Promise<ResumeSessionResponse> => {
		assertOpen();
		validateWorkspaceParams(params);
		const sessionId = String(params.sessionId);
		if (sessions.has(sessionId) || activating.has(sessionId)) {
			throw invalidParams(`session is already active: ${sessionId}`);
		}
		activating.add(sessionId);
		try {
			let info = (await listStepSessions(params.cwd, { agentDir: options.agentDir })).find(
				(candidate) => candidate.id === sessionId,
			);
			if (!info) {
				const all = await listAllStepSessions({ agentDir: options.agentDir });
				info = all.find((candidate) => candidate.id === sessionId);
			}
			if (
				!info ||
				isChildAgentSession({ id: info.id, origin: info.origin }) ||
				!(await sameDirectory(info.cwd, params.cwd))
			) {
				throw invalidParams(`session is not resumable: ${sessionId}`);
			}
			const sessionManager = options.sessionManagerFactory
				? options.sessionManagerFactory.open(info.path)
				: SessionManager.open(info.path);
			if (sessionManager.getSessionId() !== sessionId) {
				throw invalidParams(`session is not resumable: ${sessionId}`);
			}
			let runtime: Awaited<ReturnType<typeof createAgentSessionRuntime>>;
			try {
				runtime = await createAgentSessionRuntime(options.createRuntime, {
					cwd: sessionManager.getCwd(),
					agentDir: options.agentDir,
					sessionManager,
					sessionStartEvent: {
						type: "session_start",
						reason: "resume",
						previousSessionFile: info.path,
					},
					sessionManagerFactory: options.sessionManagerFactory,
				});
			} catch (error) {
				throw internalError(`failed to resume session runtime: ${errorMessage(error)}`);
			}
			let record: StepAcpSession | undefined;
			try {
				record = new StepAcpSession(sessionId, runtime, bridge);
				await record.start();
				const configOptions = record.getConfigOptions();
				if (closed) {
					await record.close();
					throw internalError("connection closed during session/resume");
				}
				sessions.set(sessionId, record);
				return { configOptions };
			} catch (error) {
				if (record) {
					await record.close().catch(() => {});
				} else {
					await runtime.dispose("quit").catch(() => {});
				}
				if (error instanceof RequestError) throw error;
				throw internalError(`session/resume failed: ${errorMessage(error)}`);
			}
		} finally {
			activating.delete(sessionId);
		}
	};

	const setSessionConfigOption = async (
		params: SetSessionConfigOptionRequest,
		signal: AbortSignal,
	): Promise<SetSessionConfigOptionResponse> => {
		assertOpen();
		const record = requireSession(params.sessionId);
		let configOptions: SessionConfigOption[];
		try {
			configOptions = await record.setConfig(params.configId, params.value, signal);
		} catch (error) {
			if (error instanceof RequestError) throw error;
			throw internalError(`set_config_option failed: ${errorMessage(error)}`);
		}
		return { configOptions };
	};

	const closeSession = async (params: CloseSessionRequest): Promise<CloseSessionResponse> => {
		assertOpen();
		const record = requireSession(params.sessionId);
		let failure: unknown;
		try {
			await record.close();
		} catch (error) {
			failure = error;
		} finally {
			if (sessions.get(params.sessionId) === record) sessions.delete(params.sessionId);
		}
		if (failure !== undefined) {
			throw internalError(`session close failed: ${errorChain(failure)}`);
		}
		return {};
	};

	const prompt = async (params: PromptRequest, signal: AbortSignal): Promise<PromptResponse> => {
		assertOpen();
		return requireSession(params.sessionId).prompt(params, signal);
	};

	const app = createAcpAgentApp({ name: "stepcode-acp" })
		.onRequest(methods.agent.initialize, async (): Promise<InitializeResponse> => {
			return {
				protocolVersion: PROTOCOL_VERSION,
				agentInfo: { name: "stepcode-acp", version: options.version ?? VERSION },
				agentCapabilities: {
					promptCapabilities: { image: true, audio: false, embeddedContext: false },
					mcpCapabilities: {},
					sessionCapabilities: { list: {}, resume: {}, close: {} },
				},
				authMethods: [],
			};
		})
		.onRequest(methods.agent.authenticate, async () => {
			return {};
		})
		.onRequest(methods.agent.session.new, async ({ params, signal }) => newSession(params, signal))
		.onRequest(methods.agent.session.list, async ({ params }) => listSessions(params))
		.onRequest(methods.agent.session.resume, async ({ params, signal }) => resumeSession(params, signal))
		.onRequest(methods.agent.session.close, async ({ params }) => closeSession(params))
		.onRequest(methods.agent.session.setConfigOption, async ({ params, signal }) =>
			setSessionConfigOption(params, signal),
		)
		.onRequest(methods.agent.session.prompt, async ({ params, signal }) => prompt(params, signal))
		.onNotification(methods.agent.session.cancel, ({ params }) => {
			sessions.get(params.sessionId)?.cancel();
			return undefined;
		});

	const stream: Stream =
		options.stream ??
		ndJsonStream(createRawStdoutWritable(), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>);
	const connection = app.connect(stream);

	const quiesce = (): Promise<void> => {
		if (quiescing !== undefined) return quiescing;
		closed = true;
		const records = [...sessions.values()];
		quiescing = (async () => {
			const results = await Promise.allSettled(records.map((record) => record.close()));
			for (const record of records) {
				if (sessions.get(record.sessionId) === record) sessions.delete(record.sessionId);
			}
			const failures = results
				.filter((result): result is PromiseRejectedResult => result.status === "rejected")
				.map((result) => result.reason as unknown);
			if (failures.length > 0) {
				throw new AggregateError(
					failures,
					`ACP agent teardown failed for ${failures.length} session(s): ${failures.map((failure) => errorChain(failure)).join("; ")}`,
				);
			}
		})();
		return quiescing;
	};

	await connection.closed
		.catch((error: unknown) => {
			log(`acp: connection closed with an error: ${errorMessage(error)}`);
		})
		.then(quiesce)
		.catch((error: unknown) => {
			log(`acp: connection-close teardown failed: ${errorMessage(error)}`);
		});
}
