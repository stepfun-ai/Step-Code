/**
 * One ACP session over a StepCode AgentSessionRuntime.
 *
 * The record owns the runtime, the ordered `session/update` chain, the single
 * in-flight prompt slot, and memoized quiescent teardown. It does not duplicate
 * agent loop semantics: prompts, aborts, compaction, retries, and persistence
 * stay in AgentSession / SessionManager.
 */

import type {
	PromptRequest,
	PromptResponse,
	RequestPermissionRequest,
	RequestPermissionResponse,
	SessionConfigOption,
	SessionUpdate,
	StopReason,
} from "@agentclientprotocol/sdk";
import { RequestError } from "@agentclientprotocol/sdk";
import type { AgentSession, AgentSessionEvent } from "../../core/agent-session.ts";
import type { AgentSessionRuntime } from "../../core/agent-session-runtime.ts";
import type { AgentRunFailure } from "../../core/run-failure.ts";
import { admitPromptContent, assistantStopReasonToAcp } from "./codec.ts";
import { AcpConfigError, applyConfigOption, buildConfigOptions } from "./config-control.ts";
import { createAcpExtensionUIContext } from "./ui-context.ts";
import { assistantMessageUpdates, configOptionUpdate, toolCallUpdate, toolResultUpdate } from "./updates.ts";

export interface AcpSessionBridge {
	notify: (sessionId: string, update: SessionUpdate) => Promise<void>;
	requestPermission: (params: RequestPermissionRequest, signal?: AbortSignal) => Promise<RequestPermissionResponse>;
	log: (message: string) => void;
}

interface InflightPrompt {
	cancelled: boolean;
	settledAborted: boolean;
	failure?: AgentRunFailure;
	readonly cancelController: AbortController;
	readonly settled: { promise: Promise<void>; resolve: () => void };
}

function invalidParams(detail: string): RequestError {
	return RequestError.invalidParams(undefined, detail);
}

function internalError(detail: string): RequestError {
	return RequestError.internalError(undefined, detail);
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function isAlreadyProcessing(error: unknown): boolean {
	return error instanceof Error && error.message.includes("Agent is already processing");
}

async function waitForIdleOrAbort(session: AgentSession, signal: AbortSignal): Promise<void> {
	if (session.isIdle || signal.aborted) return;
	await new Promise<void>((resolve) => {
		let finished = false;
		const finish = (): void => {
			if (finished) return;
			finished = true;
			signal.removeEventListener("abort", onAbort);
			resolve();
		};
		const onAbort = (): void => {
			finish();
		};
		signal.addEventListener("abort", onAbort, { once: true });
		session.waitForIdle().then(finish, finish);
	});
}

export class StepAcpSession {
	readonly sessionId: string;
	readonly runtime: AgentSessionRuntime;
	private readonly bridge: AcpSessionBridge;
	private outputTail: Promise<void> = Promise.resolve();
	private configTail: Promise<void> = Promise.resolve();
	private inflight: InflightPrompt | undefined;
	private closing: Promise<void> | undefined;
	private closingStarted = false;
	private unsubscribe: (() => void) | undefined;

	constructor(sessionId: string, runtime: AgentSessionRuntime, bridge: AcpSessionBridge) {
		this.sessionId = sessionId;
		this.runtime = runtime;
		this.bridge = bridge;
	}

	get session(): AgentSession {
		return this.runtime.session;
	}

	/** Bind extensions with the ACP UI context and begin projecting session events. */
	async start(): Promise<void> {
		this.runtime.setRebindSession(async () => {
			await this.rebindSession();
		});
		await this.rebindSession();
	}

	private createUiContext() {
		return createAcpExtensionUIContext({
			sessionId: this.sessionId,
			requestPermission: (params, signal) => this.bridge.requestPermission(params, signal),
			drainUpdates: () => this.drainUpdates(),
			log: (message) => this.bridge.log(message),
		});
	}

	private async rebindSession(): Promise<void> {
		const session = this.runtime.session;
		this.unsubscribe?.();
		this.unsubscribe = session.subscribe((event) => {
			this.onSessionEvent(event);
		});
		await session.bindExtensions({
			uiContext: this.createUiContext(),
			mode: "rpc",
			planReviewSurface: false,
			commandContextActions: {
				waitForIdle: () => session.waitForIdle(),
				newSession: async (options) => this.runtime.newSession(options),
				fork: async (entryId, forkOptions) => {
					const result = await this.runtime.fork(entryId, forkOptions);
					return { cancelled: result.cancelled };
				},
				navigateTree: async (targetId, options) => {
					const result = await session.navigateTree(targetId, {
						summarize: options?.summarize,
						customInstructions: options?.customInstructions,
						replaceInstructions: options?.replaceInstructions,
						label: options?.label,
					});
					return { cancelled: result.cancelled };
				},
				switchSession: async (sessionPath, options) => {
					return this.runtime.switchSession(sessionPath, options);
				},
				reload: async () => {
					await session.reload();
				},
			},
			onError: (err) => {
				this.bridge.log(`acp: extension error (${err.extensionPath} / ${err.event}): ${err.error}`);
			},
		});
	}

	private enqueueUpdates(
		build: () => SessionUpdate | SessionUpdate[] | Promise<SessionUpdate | SessionUpdate[]>,
	): void {
		const previous = this.outputTail;
		this.outputTail = previous
			.then(async () => {
				const updates = await build();
				for (const update of Array.isArray(updates) ? updates : [updates]) {
					await this.bridge.notify(this.sessionId, update);
				}
			})
			.catch((error: unknown) => {
				this.bridge.log(`acp: session/update delivery failed: ${errorMessage(error)}`);
			});
	}

	private onSessionEvent(event: AgentSessionEvent): void {
		const inflight = this.inflight;
		if (event.type === "agent_settled" && inflight !== undefined) {
			if (event.failure !== undefined) inflight.failure = event.failure;
			if (event.aborted === true) inflight.settledAborted = true;
		}
		if (event.type === "message_end" && event.message.role === "assistant") {
			const message = event.message;
			this.enqueueUpdates(() => assistantMessageUpdates(message, this.session.getContextUsage()));
			return;
		}
		if (event.type === "tool_execution_start") {
			this.enqueueUpdates(() =>
				toolCallUpdate({ toolCallId: event.toolCallId, toolName: event.toolName, args: event.args }),
			);
			return;
		}
		if (event.type === "tool_execution_end") {
			this.enqueueUpdates(() =>
				toolResultUpdate({
					toolCallId: event.toolCallId,
					isError: event.isError === true,
					result: event.result,
				}),
			);
			return;
		}
		if (event.type === "thinking_level_changed") {
			this.enqueueUpdates(() => configOptionUpdate(buildConfigOptions(this.session)));
		}
	}

	/** Await every queued `session/update` delivery. */
	drainUpdates(): Promise<void> {
		return this.outputTail;
	}

	/** Complete standard configuration state for this session. */
	getConfigOptions(): SessionConfigOption[] {
		return buildConfigOptions(this.session);
	}

	/** Serialize one configuration mutation and notify the client of the new state. */
	setConfig(configId: string, value: unknown, signal?: AbortSignal): Promise<SessionConfigOption[]> {
		if (this.closingStarted) return Promise.reject(invalidParams(`session is closing: ${this.sessionId}`));
		const operation = this.configTail.then(async () => {
			if (this.closingStarted) throw invalidParams(`session is closing: ${this.sessionId}`);
			if (signal?.aborted) throw RequestError.requestCancelled(undefined, "configuration request cancelled");
			let options: SessionConfigOption[];
			try {
				options = await applyConfigOption(this.session, configId, value);
			} catch (error) {
				if (error instanceof AcpConfigError) throw invalidParams(error.message);
				throw error;
			}
			if (signal?.aborted) throw RequestError.requestCancelled(undefined, "configuration request cancelled");
			this.enqueueUpdates(() => configOptionUpdate(options));
			return options;
		});
		this.configTail = operation.then(
			() => undefined,
			() => undefined,
		);
		return operation;
	}

	private cancelInflight(inflight: InflightPrompt): void {
		if (!inflight.cancelled) {
			inflight.cancelled = true;
			inflight.cancelController.abort();
		}
		void this.session.abort().catch((error: unknown) => {
			this.bridge.log(`acp: session abort failed: ${errorMessage(error)}`);
		});
	}

	/** Cancel the in-flight prompt, or autonomous work when no prompt is active. */
	cancel(): void {
		const inflight = this.inflight;
		if (inflight !== undefined) {
			this.cancelInflight(inflight);
			return;
		}
		void this.session.abort().catch((error: unknown) => {
			this.bridge.log(`acp: session abort failed: ${errorMessage(error)}`);
		});
	}

	/** Admit one prompt and settle only after the run and queued updates finish. */
	async prompt(params: PromptRequest, requestSignal?: AbortSignal): Promise<PromptResponse> {
		if (this.closingStarted) throw invalidParams(`session is closing: ${this.sessionId}`);
		if (this.inflight !== undefined) {
			throw invalidParams("a prompt is already in flight for this session");
		}
		let resolveSettled!: () => void;
		const settledPromise = new Promise<void>((resolve) => {
			resolveSettled = resolve;
		});
		const inflight: InflightPrompt = {
			cancelled: false,
			settledAborted: false,
			cancelController: new AbortController(),
			settled: { promise: settledPromise, resolve: resolveSettled },
		};
		this.inflight = inflight;
		const onRequestAbort = (): void => {
			this.cancelInflight(inflight);
		};
		requestSignal?.addEventListener("abort", onRequestAbort, { once: true });
		if (requestSignal?.aborted === true) onRequestAbort();

		try {
			const admitted = admitPromptContent(params.prompt);
			let completed = false;
			for (let attempt = 0; attempt < 2; attempt++) {
				if (inflight.cancelled) break;
				await waitForIdleOrAbort(this.session, inflight.cancelController.signal);
				if (inflight.cancelled) break;
				try {
					await this.session.prompt(admitted.text, {
						...(admitted.images.length > 0 ? { images: admitted.images } : {}),
						source: "rpc",
						expandPromptTemplates: false,
						preflightResult: (succeeded) => {
							if (succeeded && inflight.cancelled) {
								// The run controller is created synchronously at the start of the
								// prompt run; abort on the next turn so a cancel racing preflight
								// still stops it.
								setTimeout(() => {
									if (inflight.cancelled) void this.session.abort().catch(() => {});
								}, 0);
							}
						},
					});
					completed = true;
					break;
				} catch (error) {
					if (inflight.cancelled) break;
					if (attempt === 0 && isAlreadyProcessing(error)) {
						await waitForIdleOrAbort(this.session, inflight.cancelController.signal);
						continue;
					}
					throw internalError(`prompt failed: ${errorMessage(error)}`);
				}
			}
			await this.outputTail;
			if (!completed && !inflight.cancelled) {
				throw internalError("prompt did not start");
			}
			if (inflight.cancelled) {
				return { stopReason: "cancelled" };
			}
			return this.settlePrompt(inflight);
		} finally {
			requestSignal?.removeEventListener("abort", onRequestAbort);
			if (this.inflight === inflight) this.inflight = undefined;
			inflight.settled.resolve();
		}
	}

	private settlePrompt(inflight: InflightPrompt): PromptResponse {
		if (inflight.failure !== undefined) {
			throw internalError(`turn failed: ${inflight.failure.message}`);
		}
		const messages = this.session.messages;
		let lastAssistant: { stopReason?: string; errorMessage?: string } | undefined;
		for (let index = messages.length - 1; index >= 0; index--) {
			const message = messages[index];
			if (message.role === "assistant") {
				lastAssistant = message as { stopReason?: string; errorMessage?: string };
				break;
			}
		}
		if (lastAssistant?.stopReason === "error") {
			throw internalError(`turn failed: ${lastAssistant.errorMessage ?? "model request failed"}`);
		}
		if (inflight.settledAborted) {
			return { stopReason: "cancelled" };
		}
		const stopReason: StopReason = assistantStopReasonToAcp(lastAssistant?.stopReason);
		return { stopReason };
	}

	/** Cancel, drain, and dispose this session exactly once. */
	close(): Promise<void> {
		if (this.closing !== undefined) return this.closing;
		this.closingStarted = true;
		this.closing = (async () => {
			const failures: unknown[] = [];
			const inflight = this.inflight;
			if (inflight !== undefined) this.cancelInflight(inflight);
			else {
				void this.session.abort().catch((error: unknown) => {
					this.bridge.log(`acp: session abort failed: ${errorMessage(error)}`);
				});
			}
			try {
				await inflight?.settled.promise;
				await this.session.waitForIdle();
				await this.outputTail;
				await this.configTail;
			} catch (error) {
				failures.push(new Error("ACP session activity drain failed", { cause: error }));
			}
			try {
				await this.runtime.dispose("quit");
			} catch (error) {
				failures.push(error);
			}
			this.unsubscribe?.();
			this.unsubscribe = undefined;
			if (failures.length === 1) throw failures[0];
			if (failures.length > 1) {
				throw new AggregateError(failures, `ACP session teardown failed: ${failures.map(errorMessage).join("; ")}`);
			}
		})();
		return this.closing;
	}
}
