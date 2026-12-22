import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { Agent, type AgentMessage, setDefaultStreamFn, type ThinkingLevel } from "@step-harness/agent-core";
import type { AssistantMessageEventStream, ModelsSimpleStreamOptions } from "@step-harness/providers";
import { StreamIdleHold, withStreamIdleWatchdog } from "@step-harness/providers";
import { type Api, clampThinkingLevel, type Message, type Model, streamSimple } from "@step-harness/providers/compat";
import { getAgentDir } from "../config.ts";
import { resolvePath } from "../utils/paths.ts";
import { AgentSession } from "./agent-session.ts";
import { formatNoModelsAvailableMessage } from "./auth-guidance.ts";
import { DEFAULT_THINKING_LEVEL } from "./defaults.ts";
import type { ExtensionRunner, LoadExtensionsResult, SessionStartEvent, ToolDefinition } from "./extensions/index.ts";
import { convertToLlm } from "./messages.ts";
import { type ModelFetchFactory, ModelQueueChannel } from "./model-fetch.ts";
import {
	createModelRequestTraceCapture,
	type ModelRequestObserver,
	observeModelRequestFailure,
	observeModelRequestStream,
	readResponseTraceId,
} from "./model-request-observer.ts";
import { findInitialModel } from "./model-resolver.ts";
import { ModelRuntime } from "./model-runtime.ts";
import { mergeProviderAttributionHeaders } from "./provider-attribution.ts";
import { RequestLedger, type RequestUsageProvenance, rememberRequestUsage } from "./request-provenance.ts";
import { RequestTeardowns } from "./request-teardowns.ts";
import { createRequestWarningHandler } from "./request-warnings.ts";
import type { ResourceLoader } from "./resource-loader.ts";
import { DefaultResourceLoader } from "./resource-loader.ts";
import { getDefaultSessionDir, SessionManager } from "./session-manager.ts";
import { SettingsManager } from "./settings-manager.ts";
import type { SystemPromptProduct } from "./system-prompt.ts";
import {
	createBashTool,
	createCodingTools,
	createEditTool,
	createFindTool,
	createGrepTool,
	createLsTool,
	createPowerShellTool,
	createReadOnlyTools,
	createReadTool,
	createWriteTool,
	type ToolName,
	withFileMutationQueue,
} from "./tools/index.ts";

/** The furthest kind of block the attempt produced, for reporting a user stop. */
/** Trace ids kept per request; a provider retries a handful of times at most. */
const MAX_RECORDED_TRACE_IDS = 8;

function reachedOf(message: { content?: readonly { type?: string }[] }): "thinking" | "text" | "toolCall" | undefined {
	let reached: "thinking" | "text" | "toolCall" | undefined;
	for (const block of message.content ?? []) {
		if (block.type === "toolCall") return "toolCall";
		if (block.type === "text") reached = "text";
		else if (block.type === "thinking" && reached === undefined) reached = "thinking";
	}
	return reached;
}

// Preserve the pre-0.81 fallback for extensions that construct Agent instances
// or invoke low-level agent loops without supplying streamFn. Agent core remains
// provider-agnostic and does not import pi-ai/compat itself.
setDefaultStreamFn(streamSimple);

export interface CreateAgentSessionOptions {
	/** Working directory for project-local discovery. Default: process.cwd() */
	cwd?: string;
	/** Global config directory. Default: ~/.pi/agent */
	agentDir?: string;
	/** Project resource directory name. Defaults to Pi's configured value. */
	configDirName?: string;

	/** Canonical model/auth runtime. Defaults to a runtime using agentDir/auth.json and models.json. */
	modelRuntime?: ModelRuntime;

	/** Model to use. Default: from settings, else first available */
	model?: Model<any>;
	/** Product fallback provider used only when settings do not select one. */
	defaultProvider?: string;
	/** Product fallback model id used only when settings do not select one. */
	defaultModelId?: string;
	/** Thinking level. Default: from settings, else 'medium' (clamped to model capabilities) */
	thinkingLevel?: ThinkingLevel;
	/** Models available for cycling (Ctrl+P in interactive mode) */
	scopedModels?: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;

	/**
	 * Optional default tool suppression mode when no explicit allowlist is provided.
	 *
	 * - "all": start with no tools enabled
	 * - "builtin": disable the default built-in tools (read, bash, edit, write)
	 *   but keep extension/custom tools enabled
	 */
	noTools?: "all" | "builtin";
	/**
	 * Optional allowlist of tool names.
	 *
	 * When omitted, pi uses the `defaultTools` setting for the initial built-in
	 * selection when configured. Otherwise it enables the default built-in tools
	 * (read, bash, edit, write). Extension/custom tools remain enabled unless
	 * `noTools` changes that default. When provided, only the listed tool names are
	 * enabled.
	 */
	tools?: string[];
	/** Optional denylist of tool names to disable. Applies after `tools` when both are provided. */
	excludeTools?: string[];
	/** Custom tools to register (in addition to built-in tools). */
	customTools?: ToolDefinition[];

	/** Resource loader. When omitted, DefaultResourceLoader is used. */
	resourceLoader?: ResourceLoader;

	/** Session manager. Default: SessionManager.create(cwd) */
	sessionManager?: SessionManager;

	/** Settings manager. Default: SettingsManager.create(cwd, agentDir) */
	settingsManager?: SettingsManager;
	/** Session start event metadata for extension runtime startup. */
	sessionStartEvent?: SessionStartEvent;
	/** Optional best-effort observer for provider request lifecycle metrics. */
	modelRequestObserver?: ModelRequestObserver;
	/** Optional host wrapper around each model request's HTTP fetch. */
	modelFetch?: ModelFetchFactory;
	/** Optional product identity used by the default system prompt. */
	systemPromptProduct?: SystemPromptProduct;
}

/** Result from createAgentSession */
export interface CreateAgentSessionResult {
	/** The created session */
	session: AgentSession;
	/** Extensions result (for UI context setup in interactive mode) */
	extensionsResult: LoadExtensionsResult;
	/** Warning if session was restored with a different model than saved */
	modelFallbackMessage?: string;
}

// Re-exports

export * from "./agent-session-runtime.ts";
export type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionFactory,
	InlineExtension,
	SlashCommandInfo,
	SlashCommandSource,
	ToolDefinition,
} from "./extensions/index.ts";
export type { PromptTemplate } from "./prompt-templates.ts";
export type { Skill } from "./skills.ts";
export type { Tool } from "./tools/index.ts";

export {
	withFileMutationQueue,
	// Tool factories (for custom cwd)
	createCodingTools,
	createReadOnlyTools,
	createReadTool,
	createBashTool,
	createEditTool,
	createWriteTool,
	createGrepTool,
	createFindTool,
	createLsTool,
	createPowerShellTool,
};

// Helper Functions

function getDefaultAgentDir(): string {
	return getAgentDir();
}

/**
 * Create an AgentSession with the specified options.
 *
 * @example
 * ```typescript
 * // Minimal - uses defaults
 * const { session } = await createAgentSession();
 *
 * // With explicit model
 * import { getModel } from '@step-harness/providers';
 * const { session } = await createAgentSession({
 *   model: getModel('anthropic', 'claude-opus-4-5'),
 *   thinkingLevel: 'high',
 * });
 *
 * // Continue previous session
 * const { session, modelFallbackMessage } = await createAgentSession({
 *   continueSession: true,
 * });
 *
 * // Full control
 * const loader = new DefaultResourceLoader({
 *   cwd: process.cwd(),
 *   agentDir: getAgentDir(),
 *   settingsManager: SettingsManager.create(),
 * });
 * await loader.reload();
 * const { session } = await createAgentSession({
 *   model: myModel,
 *   tools: ["read", "bash"],
 *   resourceLoader: loader,
 *   sessionManager: SessionManager.inMemory(),
 * });
 * ```
 */
export async function createAgentSession(options: CreateAgentSessionOptions = {}): Promise<CreateAgentSessionResult> {
	const cwd = resolvePath(options.cwd ?? options.sessionManager?.getCwd() ?? process.cwd());
	const agentDir = options.agentDir ? resolvePath(options.agentDir) : getDefaultAgentDir();
	let resourceLoader = options.resourceLoader;

	const authPath = options.agentDir ? join(agentDir, "auth.json") : undefined;
	const modelsPath = options.agentDir ? join(agentDir, "models.json") : undefined;
	const modelRuntime = options.modelRuntime ?? (await ModelRuntime.create({ authPath, modelsPath }));

	const settingsManager =
		options.settingsManager ?? SettingsManager.create(cwd, agentDir, { configDirName: options.configDirName });
	const sessionManager = options.sessionManager ?? SessionManager.create(cwd, getDefaultSessionDir(cwd, agentDir));

	if (!resourceLoader) {
		resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir,
			configDirName: options.configDirName,
			settingsManager,
		});
		await resourceLoader.reload();
	}

	// Check if session has existing data to restore
	const existingSession = sessionManager.buildSessionContext();
	const hasExistingSession = existingSession.messages.length > 0;
	const hasThinkingEntry = sessionManager.getBranch().some((entry) => entry.type === "thinking_level_change");

	let model = options.model;
	let modelFallbackMessage: string | undefined;

	// If session has data, try to restore model from it
	if (!model && hasExistingSession && existingSession.model) {
		const restoredModel = modelRuntime.getModel(existingSession.model.provider, existingSession.model.modelId);
		if (restoredModel && modelRuntime.hasConfiguredAuth(restoredModel.provider)) {
			model = restoredModel;
		}
		if (!model) {
			modelFallbackMessage = `Could not restore model ${existingSession.model.provider}/${existingSession.model.modelId}`;
		}
	}

	// If still no model, use findInitialModel (checks settings default, then provider defaults)
	if (!model) {
		const result = await findInitialModel({
			scopedModels: [],
			isContinuing: hasExistingSession,
			defaultProvider: settingsManager.getDefaultProvider() ?? options.defaultProvider,
			defaultModelId: settingsManager.getDefaultModel() ?? options.defaultModelId,
			defaultThinkingLevel: settingsManager.getDefaultThinkingLevel(),
			modelThinkingLevels: settingsManager.getAllModelThinkingLevels(),
			modelRuntime,
		});
		model = result.model;
		if (!model) {
			modelFallbackMessage = formatNoModelsAvailableMessage();
		} else if (modelFallbackMessage) {
			modelFallbackMessage += `. Using ${model.provider}/${model.id}`;
		}
	}

	let thinkingLevel = options.thinkingLevel;

	// If session has data, restore thinking level from it
	if (thinkingLevel === undefined && hasExistingSession) {
		thinkingLevel = hasThinkingEntry
			? (existingSession.thinkingLevel as ThinkingLevel)
			: (settingsManager.getDefaultThinkingLevel() ?? DEFAULT_THINKING_LEVEL);
	}

	// Fall back to per-model override, then global default
	if (thinkingLevel === undefined && model) {
		const perModel = settingsManager.getModelThinkingLevel(model.provider, model.id);
		if (perModel) {
			thinkingLevel = perModel;
		}
	}
	if (thinkingLevel === undefined) {
		thinkingLevel = settingsManager.getDefaultThinkingLevel() ?? DEFAULT_THINKING_LEVEL;
	}

	// Clamp to model capabilities
	if (!model) {
		thinkingLevel = "off";
	} else {
		thinkingLevel = clampThinkingLevel(model, thinkingLevel) as ThinkingLevel;
	}

	const defaultActiveToolNames: ToolName[] = ["read", "bash", "edit", "write"];
	const configuredDefaultToolNames = settingsManager.getDefaultTools();
	const allowedToolNames = options.tools ?? (options.noTools === "all" ? [] : undefined);
	const excludedToolNames = options.excludeTools;
	const excludedToolNameSet = excludedToolNames ? new Set(excludedToolNames) : undefined;
	const initialActiveToolNames = (
		options.tools ?? (options.noTools ? [] : (configuredDefaultToolNames ?? defaultActiveToolNames))
	).filter((name) => !excludedToolNameSet?.has(name));

	let agent: Agent;

	// Create convertToLlm wrapper that filters images if blockImages is enabled (defense-in-depth)
	const convertToLlmWithBlockImages = (messages: AgentMessage[]): Message[] => {
		const converted = convertToLlm(messages);
		// Check setting dynamically so mid-session changes take effect
		if (!settingsManager.getBlockImages()) {
			return converted;
		}
		// Filter out ImageContent from all messages, replacing with text placeholder
		return converted.map((msg) => {
			if (msg.role === "user" || msg.role === "toolResult") {
				const content = msg.content;
				if (Array.isArray(content)) {
					const hasImages = content.some((c) => c.type === "image");
					if (hasImages) {
						const filteredContent = content
							.map((c) =>
								c.type === "image" ? { type: "text" as const, text: "Image reading is disabled." } : c,
							)
							.filter(
								(c, i, arr) =>
									// Dedupe consecutive "Image reading is disabled." texts
									!(
										c.type === "text" &&
										c.text === "Image reading is disabled." &&
										i > 0 &&
										arr[i - 1].type === "text" &&
										(arr[i - 1] as { type: "text"; text: string }).text === "Image reading is disabled."
									),
							);
						return { ...msg, content: filteredContent };
					}
				}
			}
			return msg;
		});
	};

	const extensionRunnerRef: { current?: ExtensionRunner } = {};
	const requestWarnings = createRequestWarningHandler(() => extensionRunnerRef.current);
	const modelRequestObserver = options.modelRequestObserver;
	const modelFetch = options.modelFetch;
	const modelQueue = new ModelQueueChannel();
	const requestTeardowns = new RequestTeardowns();
	const requestLedger = new RequestLedger();

	agent = new Agent({
		initialState: {
			systemPrompt: "",
			model,
			thinkingLevel,
			tools: [],
		},
		convertToLlm: convertToLlmWithBlockImages,
		streamFn: async (model, context, options) => {
			const usageProvenance = {
				requestId: randomUUID(),
				sessionId: options?.sessionId ?? sessionManager.getSessionId(),
				sourceLeafId: sessionManager.getLeafId(),
				reasoningAtDispatch: options?.reasoning ?? "off",
				requestedProvider: model.provider,
				requestedModel: model.id,
				// Dispatch-time facts: a later model or config change must not
				// rewrite what this request actually ran with.
				api: model.api,
				...(model.contextWindow > 0 ? { contextWindow: model.contextWindow } : {}),
				...(model.maxTokens > 0 ? { maxTokens: model.maxTokens } : {}),
			};
			const startedAt = Date.now();
			let statusCode = 0;
			// Summary requests are tagged by the session while it summarizes; read at
			// dispatch, since the session may clear it before this request settles.
			const purpose = requestLedger.purpose;
			// Responses the provider received, its own retries included.
			let responses = 0;
			// Gateway trace ids (`x-trace-id`) of those responses, in order, so a
			// feedback report can name the requests the gateway logged.
			const traceIds: string[] = [];
			const noteTraceId = (headers: Readonly<Record<string, string>> | undefined): void => {
				const traceId = readResponseTraceId(headers);
				if (traceId && traceIds.length < MAX_RECORDED_TRACE_IDS && !traceIds.includes(traceId))
					traceIds.push(traceId);
			};
			// ModelRuntime can replace the model's base URL after resolving auth
			// (for example an OAuth provider or a configured proxy). Keep the value
			// returned by the provider callback so telemetry classifies the endpoint
			// that actually handled this request.
			let responseModel: Model<Api> = model;
			const providerRetrySettings = settingsManager.getProviderRetrySettings();
			const httpIdleTimeoutMs = settingsManager.getHttpIdleTimeoutMs();
			// SDKs treat timeout=0 as 0ms (immediate timeout), not "no timeout".
			// Use max int32 to effectively disable the timeout.
			const effectiveTimeoutMs = httpIdleTimeoutMs === 0 ? 2147483647 : httpIdleTimeoutMs;
			const timeoutMs = options?.timeoutMs ?? providerRetrySettings.timeoutMs ?? effectiveTimeoutMs;
			const websocketConnectTimeoutMs =
				options?.websocketConnectTimeoutMs ?? settingsManager.getWebSocketConnectTimeoutMs();
			const headerRunner = extensionRunnerRef.current;
			// Trace ids belong to the session this agent serves. `options.sessionId`
			// is a routing id and may be a throwaway (one-off summaries mint one).
			const traceCapture = createModelRequestTraceCapture(modelRequestObserver, sessionManager.getSessionId());
			// The stream watchdog cancels a stalled request through this controller; a caller
			// abort still wins and reaches the provider unchanged.
			const watchdogAbort = new AbortController();
			const requestSignal = options?.signal
				? AbortSignal.any([options.signal, watchdogAbort.signal])
				: watchdogAbort.signal;
			const idleHold = new StreamIdleHold();
			const baseFetch = options?.fetch ?? ((input, init) => globalThis.fetch(input, init));
			const fetch = modelFetch?.({
				model,
				signal: requestSignal,
				fetch: baseFetch,
				holdIdleWatchdog: () => idleHold.acquire(),
				reportQueue: (queueId, state, exit) => modelQueue.report(queueId, state, exit),
				registerTeardown: (task) => requestTeardowns.register(task),
			});
			const requestOptions: ModelsSimpleStreamOptions = {
				...options,
				signal: requestSignal,
				...(fetch ? { fetch } : {}),
				timeoutMs,
				websocketConnectTimeoutMs,
				maxRetries: options?.maxRetries ?? providerRetrySettings.maxRetries,
				maxRetryDelayMs: options?.maxRetryDelayMs ?? providerRetrySettings.maxRetryDelayMs,
				// Always installed: the recorded provenance needs the status code and
				// the model that actually answered, whether or not a telemetry
				// observer is mounted (public builds mount none).
				onResponse: async (response, resolvedModel: Model<Api>) => {
					statusCode = response.status;
					responses++;
					noteTraceId(response?.headers);
					responseModel = resolvedModel;
					traceCapture?.onResponse(response, resolvedModel);
					await options?.onResponse?.(response, resolvedModel);
				},
				onErrorResponse: async (response, resolvedModel: Model<Api>) => {
					responses++;
					noteTraceId(response?.headers);
					traceCapture?.onErrorResponse(response, resolvedModel);
					await options?.onErrorResponse?.(response, resolvedModel);
				},
				transformHeaders: async (requestHeaders) => {
					const headers = mergeProviderAttributionHeaders(model, options?.sessionId, requestHeaders);
					return headerRunner?.hasHandlers("before_provider_headers")
						? headerRunner.emitBeforeProviderHeaders(headers ?? {})
						: (headers ?? {});
				},
			};
			let stream: AssistantMessageEventStream;
			try {
				stream = withStreamIdleWatchdog(modelRuntime.streamSimple(model, context, requestOptions), {
					idleTimeoutMs: providerRetrySettings.streamIdleTimeoutMs,
					hold: idleHold,
					onTimeout: () => watchdogAbort.abort(new Error("Provider stream idle timeout")),
					fallback: () => ({
						role: "assistant",
						content: [],
						api: model.api,
						provider: model.provider,
						model: model.id,
						usage: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 0,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "error",
						timestamp: Date.now(),
					}),
				});
			} catch (error) {
				observeModelRequestFailure(model, modelRequestObserver, error, {
					startedAt,
					sessionId: options?.sessionId,
					getStatusCode: () => statusCode,
				});
				// The loop turns this throw into its own error message, which carries no
				// provenance; the ledger keeps the request on record for the session.
				requestLedger.record(
					{
						...usageProvenance,
						durationMs: Math.max(0, Date.now() - startedAt),
						ttftMs: null,
						outcome: "transport_error",
						...(statusCode > 0 ? { statusCode } : {}),
						...(responses > 0 ? { transportAttempts: responses } : {}),
						...(traceIds.length > 0 ? { traceIds: [...traceIds] } : {}),
					},
					purpose,
				);
				throw error;
			}
			return observeModelRequestStream(model, stream, modelRequestObserver, {
				// A user stop during a slow or stuck request is a report of its own:
				// the timings say whether a token ever arrived.
				onCompleted: (message, completion) => {
					const settled: RequestUsageProvenance = {
						...usageProvenance,
						durationMs: completion.durationMs,
						ttftMs: completion.ttftMs,
						firstTokenMs: completion.firstTokenMs ?? null,
						outcome: completion.outcome,
						reached: reachedOf(message),
						...(completion.statusCode > 0 ? { statusCode: completion.statusCode } : {}),
						// Auth or a proxy can redirect the request; record who answered.
						...(completion.provider !== model.provider ? { responseProvider: completion.provider } : {}),
						...(completion.model !== model.id ? { responseModel: completion.model } : {}),
						...(responses > 0 ? { transportAttempts: responses } : {}),
						...(traceIds.length > 0 ? { traceIds: [...traceIds] } : {}),
					};
					rememberRequestUsage(message, settled);
					requestLedger.record(settled, purpose);
				},
				startedAt,
				sessionId: options?.sessionId,
				getStatusCode: () => statusCode,
				getModel: () => responseModel,
			});
		},
		onRequestDiagnostics: requestWarnings,
		onPayload: async (payload, _model) => {
			const runner = extensionRunnerRef.current;
			if (!runner?.hasHandlers("before_provider_request")) {
				return payload;
			}
			return runner.emitBeforeProviderRequest(payload);
		},
		onResponse: async (response, _model) => {
			const runner = extensionRunnerRef.current;
			if (!runner?.hasHandlers("after_provider_response")) {
				return;
			}
			await runner.emit({
				type: "after_provider_response",
				status: response.status,
				headers: response.headers,
			});
		},
		sessionId: sessionManager.getSessionId(),
		transformContext: async (messages) => {
			const runner = extensionRunnerRef.current;
			if (!runner) return messages;
			return runner.emitContext(messages);
		},
		steeringMode: settingsManager.getSteeringMode(),
		followUpMode: settingsManager.getFollowUpMode(),
		transport: settingsManager.getTransport(),
		thinkingBudgets: settingsManager.getThinkingBudgets(),
		maxRetryDelayMs: settingsManager.getProviderRetrySettings().maxRetryDelayMs,
	});

	// Restore messages if session has existing data
	if (hasExistingSession) {
		agent.state.messages = existingSession.messages;
		if (!hasThinkingEntry) {
			sessionManager.appendThinkingLevelChange(thinkingLevel);
		}
	} else {
		// Save initial model and thinking level for new sessions so they can be restored on resume
		if (model) {
			sessionManager.appendModelChange(model.provider, model.id);
		}
		sessionManager.appendThinkingLevelChange(thinkingLevel);
	}

	const session = new AgentSession({
		agent,
		sessionManager,
		settingsManager,
		cwd,
		agentDir,
		scopedModels: options.scopedModels,
		resourceLoader,
		customTools: options.customTools,
		modelRuntime,
		initialActiveToolNames,
		allowedToolNames,
		excludedToolNames,
		extensionRunnerRef,
		sessionStartEvent: options.sessionStartEvent,
		systemPromptProduct: options.systemPromptProduct,
		requestLedger,
		modelQueue,
		requestTeardowns,
	});
	const extensionsResult = resourceLoader.getExtensions();

	return {
		session,
		extensionsResult,
		modelFallbackMessage,
	};
}
