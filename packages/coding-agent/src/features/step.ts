import process from "node:process";
import { type Api, clampThinkingLevel, type Model, modelsAreEqual } from "@step-harness/providers";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionFactory,
	ExtensionUIContext,
	InlineExtension,
} from "../core/extensions/types.ts";
import {
	listProcesses,
	type ProcessRegistration,
	releaseOwnerGracefully,
	subscribeToProcessRegistry,
} from "../core/process-registry.ts";
import { BUILTIN_SLASH_COMMANDS } from "../core/slash-commands.ts";
import type { FeedbackIdentity } from "../step/feedback/types.ts";
import { STEP_INIT_PROMPT } from "../step/init-prompt.ts";
import { createStepMcpExtension } from "../step/mcp.ts";
import {
	AUTO_RESUME_PROMPT,
	FULL_ACCESS_RISK_MESSAGE,
	FULL_ACCESS_RISK_OPTIONS,
	FULL_ACCESS_RISK_TITLE,
	getStepPermissionPreset,
	normalizeStepPermissionPresetId,
	parseFullAccessRiskChoice,
	publishStepPermissionStatus,
	StepAutoResumeController,
	StepPermissionController,
	type StepPermissionControllerOptions,
	type StepPermissionMode,
	type StepPermissionPresetId,
	type StepPermissionState,
} from "../step/permissions.ts";
import { createStepPluginResourcesExtension } from "../step/plugins.ts";
import type { StepSettingsManager } from "../step/settings-manager.ts";
import { recordStepSlashCommand, registerStepPiCommandAdapters } from "../step/slash-commands.ts";
import { readSubagentRoute, type StepChildRoute } from "../step/subagent-route.ts";
import { createStepLifecycleTelemetry, type StepTelemetryReporter, trackStepTelemetry } from "../step/telemetry.ts";
import type { TraceHeaderPolicy } from "../step/telemetry-contract.ts";
import { getThenRunCommand } from "../step/then-run.ts";
import { applyStepTraceHeaders } from "../step/trace-headers.ts";
import { registerUsageRecording } from "../step/usage/recording.ts";
import type { UsageResources } from "../step/usage/types.ts";
import { RepeatGuardCoordinator } from "./repeat-guard.ts";
import { isPlanExtensionMounted, planModeToolCallDecision } from "./step-plan.ts";
import {
	fetchStepModelEfforts,
	isStepProviderId,
	registerStepProvider,
	STEP_API_PROVIDER_ID,
	STEP_PROVIDER_ID,
	type StepProviderConfigOptions,
	stepModelsDetailBaseUrl,
	stepThinkingLevelMap,
} from "./step-provider/index.ts";
import { getStepGoalStatus } from "./step-schedule.ts";
import { registerStepStreamRecovery } from "./step-stream-recovery.ts";

export interface StepExtensionOptions {
	/** Local usage services and presentation supplied by the product host. */
	usageHost?: import("../step/usage/commands.ts").StepUsageHost;
	/**
	 * Resource accessor for hosts that record provenance without the `/usage`
	 * UI. Recording is part of the session lifecycle, so a host with no usage
	 * panel still writes the request ids and timings a report joins on.
	 */
	usageRecording?: () => UsageResources;
	/** Initial Step policy, normally populated from CLI/runtime options. */
	permission?: StepPermissionControllerOptions;
	/** Optional Step settings decorator used to restore and persist policy. */
	stepSettings?: () =>
		| (Pick<StepSettingsManager, "getStepSettings" | "setEffectiveStepSettings"> &
				Partial<Pick<StepSettingsManager, "getShellPath" | "getShellCommandPrefix">>)
		| undefined;
	/** Optional process/host reporter for Step lifecycle projections. */
	telemetry?: StepTelemetryReporter;
	/** Current account identity, resolved when `/feedback` is invoked. */
	feedbackIdentity?: () => FeedbackIdentity;
	traceHeaderPolicy?: TraceHeaderPolicy;
	/**
	 * Called with the live permission tier whenever it is (re)published: at
	 * session start and after every switch. A host that renders its own picker
	 * needs this because a "this session" Full Access grant is not persisted, so
	 * the Step settings still name the previous tier.
	 */
	onPermissionChange?: (preset: StepPermissionPresetId, mode: StepPermissionMode) => void;
	/**
	 * Called when the Step provider is registered. `false` = do not register;
	 * `undefined` = default (a subagent child carrying a parent route uses that route).
	 */
	stepProvider?: () => StepProviderConfigOptions | false | undefined;
}

/** Provider options for a parent-supplied child route; `{}` without one. */
function routeProviderOptions(
	route: StepChildRoute | undefined,
	providerId: string = STEP_PROVIDER_ID,
): StepProviderConfigOptions {
	if (!route) return {};
	const context = route.contextModel;
	const contextWindow = route.contextWindow;
	const finalizeModels =
		context && context.provider === providerId && contextWindow !== undefined
			? (models: Model<Api>[]) =>
					models.map((model) =>
						model.provider === providerId && model.id === context.id ? { ...model, contextWindow } : model,
					)
			: undefined;
	return {
		apiBaseUrl: route.apiBaseUrl,
		apiKeyOverride: () => route.apiKey,
		...(finalizeModels ? { finalizeModels } : {}),
	};
}

/**
 * Ensure an active Step model carries its supported reasoning-effort levels, so
 * the `/effort` picker only offers what the endpoint reports. The list endpoint
 * carries `reasoning_effort_support_list` on some profiles (e.g. step_plan); when
 * it does not (e.g. platform), fetch the per-model detail from the domain-root
 * `/v1`. Mutates the model in place — the session's active model is the same
 * object the picker reads. Keep the session's resolved thinking preference;
 * capability discovery may only clamp a level the active model cannot support.
 */
async function enrichStepModelEffort(
	model: Model<Api> | undefined,
	ctx: ExtensionContext,
	pi: ExtensionAPI,
): Promise<void> {
	try {
		if (!model || !isStepProviderId(model.provider)) return;
		if (!model.thinkingLevelMap) {
			const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
			if (auth.ok && auth.apiKey) {
				const efforts = await fetchStepModelEfforts({
					baseUrl: stepModelsDetailBaseUrl(auth.baseUrl ?? model.baseUrl),
					modelId: model.id,
					apiKey: auth.apiKey,
					signal: AbortSignal.timeout(10_000),
				});
				if (efforts) {
					const targets = new Set<Model<Api>>([model]);
					const live = ctx.model;
					if (live && modelsAreEqual(live, model)) targets.add(live);
					for (const target of targets) {
						target.thinkingLevelMap = stepThinkingLevelMap(efforts);
						target.reasoning = true;
					}
				}
			}
		}
		// Discovery may finish after a model switch, metadata rebind or user effort
		// change. Validate the live object, not the captured pre-await copy.
		const live = ctx.model;
		if (!live || !modelsAreEqual(live, model)) return;
		const selected = pi.getThinkingLevel();
		const supported = clampThinkingLevel(live, selected);
		if (supported !== selected) pi.setThinkingLevel(supported);
	} catch {
		// Best-effort; the model keeps its existing thinking-level defaults.
	}
}

/** Product extension layered on pi's native coding-agent runtime. */
export function createStepExtension(options: StepExtensionOptions = {}): ExtensionFactory {
	return (pi: ExtensionAPI): void => {
		const chosen = options.stepProvider?.();
		// A child whose parent has no Step route (`null`) registers no Step provider either.
		const inherited = chosen === undefined ? readSubagentRoute() : undefined;
		if (chosen !== false && inherited !== null) registerStepProvider(pi, chosen ?? routeProviderOptions(inherited));
		// A child whose parent route carries a key also gets the API Key provider, so
		// `--model step-api/<id>` resolves there. Its catalog is discovered over the
		// network at startup (no fixed catalog), like `step`.
		if (inherited?.apiKey) {
			registerStepProvider(pi, {
				...routeProviderOptions(inherited, STEP_API_PROVIDER_ID),
				providerId: STEP_API_PROVIDER_ID,
				name: "API Key",
				apiKey: inherited.apiKey,
				mergeModelsJson: false,
			});
		}
		registerStepStreamRecovery(pi);
		// Populate a Step model's supported reasoning-effort levels (the `/effort`
		// picker) from `{base}/v1/models/{id}` the first time it becomes active.
		// Fire-and-forget; failures leave the model's defaults untouched.
		// (The initial model catalog is refreshed by the launcher before the
		// session's model is resolved, so it is already available here.)
		pi.on("session_start", (_event, ctx) => {
			void enrichStepModelEffort(ctx.model, ctx, pi);
		});
		pi.on("model_select", (event, ctx) => {
			void enrichStepModelEffort(event.model, ctx, pi);
		});
		// Declarative plugins (including StepPage) contribute MCP servers. The
		// bridge is loaded as part of the Step product extension so ordinary Pi
		// sessions remain unchanged.
		createStepMcpExtension()(pi);
		// The same plugins also contribute skills and commands, which the resource
		// loader reads from agent/project directories rather than the plugin root.
		createStepPluginResourcesExtension()(pi);
		// Provenance recording belongs to the session lifecycle, not the `/usage`
		// panel: a host without that UI still has to
		// record the request a feedback report is joined with. A host with a usage
		// UI keeps supplying its own resources through the host object.
		const usageHost = options.usageHost;
		registerUsageRecording(pi, options.usageRecording ?? (usageHost ? () => usageHost.resources() : undefined));
		registerStepPiCommandAdapters(
			pi,
			options.telemetry,
			options.stepSettings,
			options.feedbackIdentity,
			options.usageHost,
			() => getStepPermissionPreset(permissions.getState().preset)?.label ?? "Unknown",
		);
		const builtInSlashCommands = new Set(BUILTIN_SLASH_COMMANDS.map((command) => command.name));
		// Extension commands are wrapped at registration time below. Inputs that
		// reach Pi's normal prompt path are the remaining (usually unknown) slash
		// commands; record their name without arguments or message content.
		pi.on("input", (event) => {
			const token = event.text.trim().split(/\s+/u)[0] ?? "";
			if (!token.startsWith("/")) return;
			const name = token.slice(1).split(":", 1)[0] ?? "";
			recordStepSlashCommand(options.telemetry, token, builtInSlashCommands.has(name));
		});
		let permissions = new StepPermissionController(resolvePermissionOptions(options));
		const lifecycle = options.telemetry ? createStepLifecycleTelemetry(options.telemetry) : undefined;
		// Register before the permission hook: blocked calls short-circuit later
		// tool_call handlers, but still need a start paired with their result.
		lifecycle?.register(pi);
		let notify: ((message: string, type?: "info" | "warning" | "error") => void) | undefined;
		/** Live status-line subscription for this session's background commands. */
		let unsubscribeBackgroundStatus: (() => void) | undefined;
		let autoResumeAllowed = false;
		let autoResumeContext: ExtensionContext | undefined;
		let nativeRetryPreference: boolean | undefined;
		let nativeRetryOverridden = false;
		/**
		 * Session-scoped Full Access grant. The persisted "don't ask again" choice
		 * lives in Step settings and is consulted alongside this flag; the flag is
		 * cleared on session shutdown so a "this session" grant does not leak into
		 * a replacement session.
		 */
		let fullAccessAcknowledged = false;
		/**
		 * Incremented on every session_start. An async risk-dialog grant only
		 * applies while its generation is current, so a prompt answered after a
		 * trust re-probe or /new replaced the session cannot flip the new
		 * session's policy through a stale callback.
		 */
		let permissionSessionGeneration = 0;

		const isFullAccessAcknowledged = (): boolean =>
			fullAccessAcknowledged || options.stepSettings?.()?.getStepSettings().fullAccessAcknowledged === true;

		const isFullAccessState = (state: StepPermissionState): boolean => state.skipCommandPolicy === true;

		/**
		 * Whether an active goal is carrying its own recovery after this failure.
		 *
		 * Both layers answer the same signal (`agent_settled` after the retries are
		 * spent), so without this rule they both act on it: the goal marked itself
		 * blocked while Autopilot resumed with a plain prompt, and the resumed work
		 * left a blocked goal behind. The goal owns the session's automatic
		 * continuation whenever one is running; Autopilot is for sessions that have
		 * no goal at all.
		 *
		 * This handler runs before the goal extension settles the same run, so it
		 * reads the goal as it was. That is sound because both sides classify with
		 * one predicate: Autopilot resumes only failures `isRetryableAssistantError`
		 * accepts, and the goal treats exactly those as transient
		 * (`classifyGoalFailure`), so it schedules its own continuation or, when its
		 * window is spent, pauses. A failure the predicate rejects is one Autopilot
		 * gives up on anyway. No failure is left for neither to continue.
		 */
		const activeGoalOwnsRecovery = (ctx: {
			sessionManager: { getSessionId(): string; getEntries(): unknown };
		}): boolean => {
			try {
				const entries = ctx.sessionManager.getEntries() as readonly {
					type: string;
					customType?: string;
					data?: unknown;
				}[];
				return getStepGoalStatus(entries, ctx.sessionManager.getSessionId()) === "active";
			} catch {
				// A host without a readable session keeps Autopilot's old behavior.
				return false;
			}
		};

		/**
		 * Ask the user to accept the Full Access risk. Resolves true for both
		 * grant options ("always" persists the acknowledgment) and false when the
		 * dialog is dismissed, so callers keep the previous tier.
		 */
		const confirmFullAccessRisk = async (ui: ExtensionUIContext, allowAlways = true): Promise<boolean> => {
			const generation = permissionSessionGeneration;
			if (typeof ui.select !== "function") return false;
			const selected = await ui.select(`${FULL_ACCESS_RISK_TITLE}\n\n${FULL_ACCESS_RISK_MESSAGE}`, [
				FULL_ACCESS_RISK_OPTIONS[0],
				...(allowAlways ? [FULL_ACCESS_RISK_OPTIONS[1]] : []),
				FULL_ACCESS_RISK_OPTIONS[2],
			]);
			if (generation !== permissionSessionGeneration) return false;
			const choice = parseFullAccessRiskChoice(selected);
			if (choice === "cancel") return false;
			fullAccessAcknowledged = true;
			if (choice === "always") {
				try {
					options.stepSettings?.()?.setEffectiveStepSettings({
						permissionPreset: "full-access",
						approvalMode: "auto",
						nonInteractiveApproval: "allow",
						autoResume: true,
						fullAccessAcknowledged: true,
					});
				} catch {
					// Persisting the acknowledgment must not block the current grant.
				}
			}
			return true;
		};

		/** Apply a resolved policy state: retry switch, footer, telemetry, persistence. */
		const applyPermissionState = (
			ctx: ExtensionContext,
			state: StepPermissionState,
			apply: { source: "startup" | "shortcut" | "command"; persist: boolean },
		): void => {
			syncNativeRetry(ctx, state.autoResume);
			publishStepPermissionStatus(ctx.ui, state);
			options.onPermissionChange?.(state.preset, state.mode);
			trackPermissionMode(options.telemetry, state.preset, apply.source === "startup" ? "command" : apply.source);
			if (apply.persist) persistPermissionState(options.stepSettings, state);
			// The policy menu already shows the tier; announce it without adding a
			// transcript row to a conversation nobody typed into.
			ctx.ui.notify(`Permission mode: ${getStepPermissionPreset(state.preset)?.label ?? state.preset}`, "info", {
				transient: true,
			});
		};

		/**
		 * Let Pi own provider retries. Step's Autopilot only changes the native
		 * switch and keeps a bounded post-failure continuation for the final error.
		 * The preference is restored when the user leaves Autopilot so a temporary
		 * product mode change does not silently alter the user's Pi setting.
		 *
		 * The elapsed-time retry budget is not set here: it is configured
		 * (`retry.maxElapsedMs`, ten minutes by default) and applies to every run in
		 * every mode, so a long task keeps one run alive through an outage instead of
		 * spending an Autopilot resume on a network blip.
		 */
		const syncNativeRetry = (
			ctx: {
				autoRetryEnabled?: boolean;
				setAutoRetryEnabled?: (enabled: boolean) => void;
			},
			autoResume: boolean,
			resetPreference = false,
		): void => {
			if (ctx.autoRetryEnabled === undefined || !ctx.setAutoRetryEnabled) return;
			if (resetPreference || nativeRetryPreference === undefined) {
				nativeRetryPreference = ctx.autoRetryEnabled;
				nativeRetryOverridden = false;
			}
			if (autoResume) {
				// Do not persist an unchanged default just because a session started.
				if (ctx.autoRetryEnabled === true) return;
				nativeRetryOverridden = true;
				try {
					ctx.setAutoRetryEnabled(true);
				} catch {
					// Retry is a product convenience. A host that cannot persist settings
					// must still be able to execute the current turn.
				}
			} else if (nativeRetryOverridden) {
				try {
					ctx.setAutoRetryEnabled(nativeRetryPreference);
				} catch {
					// Keep shutdown/mode switching best-effort when settings persistence is
					// unavailable (for example in a read-only embedded host).
				}
				nativeRetryOverridden = false;
			}
		};
		const autoResume = new StepAutoResumeController({
			isEnabled: () => permissions.getState().autoResume,
			canResume: () =>
				autoResumeAllowed &&
				autoResumeContext?.hasPendingUserDecision?.() !== true &&
				autoResumeContext?.isTaskStopped?.() !== true,
			resume: async (prompt) => {
				autoResumeAllowed = false;
				try {
					await pi.sendUserMessage(prompt);
				} catch (error: unknown) {
					try {
						notify?.(
							`Autopilot could not resume: ${error instanceof Error ? error.message : String(error)}`,
							"error",
						);
					} catch {
						// The UI may have been torn down while the retry was dispatched.
					}
				}
			},
			announce: (message) => {
				try {
					notify?.(message, "warning");
				} catch {
					// A session can be replaced while a retry timer is pending. A stale
					// UI callback must not make the retry path fail.
				}
			},
			onTelemetry: (event) => {
				if (!options.telemetry) return;
				trackStepTelemetry(options.telemetry, "autopilot_resume", {
					outcome: event.outcome,
					trigger: event.trigger,
					probe_status: event.probeStatus,
					probe_attempts: event.probeAttempts,
					consecutive_resumes: event.consecutiveResumes,
					give_up_reason: event.giveUpReason,
				});
			},
		});

		const repeatGuard = new RepeatGuardCoordinator(pi, {
			toolEnabled: () => options.stepSettings?.()?.getStepSettings().repeatToolCallGuard ?? true,
			reasoningEnabled: () => options.stepSettings?.()?.getStepSettings().repeatReasoningGuard ?? false,
			singleTurnEnabled: () => options.stepSettings?.()?.getStepSettings().repeatSingleTurnGuard ?? true,
			telemetry: options.telemetry,
		});

		pi.on("session_start", (_event, ctx) => {
			autoResumeContext = ctx;
			const generation = ++permissionSessionGeneration;
			fullAccessAcknowledged = false;
			// The status line reports this session's background commands. Re-subscribe on every
			// start because a replaced session gets a new id; the previous subscription is dropped in
			// `session_shutdown`.
			unsubscribeBackgroundStatus?.();
			unsubscribeBackgroundStatus = publishBackgroundCommandStatus(ctx);
			notify = ctx.ui.notify;
			// During project-trust probing Pi loads inline extensions while the
			// project scope is hidden. Rehydrate once the final trust decision has
			// been applied so project-level Step policy is not silently ignored.
			const persistedOptions = resolvePermissionOptions(options);
			if (persistedOptions) permissions = new StepPermissionController(persistedOptions);
			let state = permissions.getState();
			// A replacement session gets its own context. The previous session's
			// shutdown handler restores any temporary auto-resume override before this
			// callback runs, so this snapshot is the user's real native preference.
			syncNativeRetry(ctx, state.autoResume, true);
			// A persisted or env-selected Full Access tier still owes the risk
			// acknowledgment. Prompt once; without a grant the session falls back to
			// Approve for Me instead of silently executing dangerous commands.
			if (isFullAccessState(state) && !isFullAccessAcknowledged()) {
				const requestedPermissions = permissions;
				if (ctx.hasUI) {
					void confirmFullAccessRisk(ctx.ui)
						.then((granted) => {
							// A newer session_start (trust re-probe, /new, reload) owns the
							// policy now; its own dialog decides the outcome.
							if (!granted || generation !== permissionSessionGeneration) return;
							permissions = requestedPermissions;
							applyPermissionState(ctx, permissions.getState(), { source: "startup", persist: false });
						})
						.catch(() => {
							// A UI torn down mid-dialog must not surface as an unhandled
							// rejection; the session stays on Approve for Me.
						});
				} else {
					notify?.(
						"Full access needs its risk acknowledgment, which requires an interactive session; using Approve for Me.",
						"warning",
					);
				}
				// Startup fallback changes only the tier, preserving explicit overrides
				// such as unattended denial and the requested auto-resume preference.
				permissions = new StepPermissionController({ ...persistedOptions, initialPreset: "approve-for-me" });
				state = permissions.getState();
			}
			publishStepPermissionStatus(ctx.ui, state);
			options.onPermissionChange?.(state.preset, state.mode);
		});

		pi.on("session_shutdown", (event, ctx) => {
			permissionSessionGeneration++;
			autoResumeContext = undefined;
			// Timers and UI callbacks are scoped to the old session. Cancel them before
			// Pi tears down its extension runner, and restore the native retry setting
			// if Step temporarily enabled it for auto-resume.
			autoResumeAllowed = false;
			autoResume.reset();
			// A "this session" Full Access grant must not carry into the next
			// session; only the persisted acknowledgment does.
			fullAccessAcknowledged = false;
			unsubscribeBackgroundStatus?.();
			unsubscribeBackgroundStatus = undefined;
			// A host tearing down may already have released its UI; clearing a footer line must not
			// turn shutdown into an error.
			try {
				ctx.ui.setStatus("background-commands", undefined);
			} catch {
				// UI already gone.
			}
			// Background commands belong to the conversation, not to the runtime object that
			// happens to be bound to it. They outlive every teardown reason except `quit`:
			// `new`, `resume` and `fork` replace the runtime while the conversation stays on
			// disk (and, in a multi-session host, on screen), `reload` keeps the same session
			// object, and `reclaim` is a host dropping a live object it intends to reopen with
			// the same id. Killing on any of those would stop the dev server the user is
			// watching the moment they open a conversation, fork one, or sign in again.
			//
			// `quit` is the only reason that means gone: the session is being deleted, or the
			// host is exiting. `process.exit` covers a host that never gets here.
			if (event.reason === "quit") releaseSessionProcesses(ctx);
			if (nativeRetryOverridden && nativeRetryPreference !== undefined && ctx.setAutoRetryEnabled) {
				try {
					ctx.setAutoRetryEnabled(nativeRetryPreference);
				} catch {
					// Do not turn a best-effort product setting into a shutdown failure.
				}
			}
			nativeRetryPreference = undefined;
			nativeRetryOverridden = false;
			notify = undefined;
		});

		pi.on("tool_call", async (event, ctx) => {
			// A call refused as a repeat is decided before plan mode and approval, so
			// the user is never asked to approve work that will not run.
			const repeatDecision = await repeatGuard.decide(event.toolCallId, ctx);
			if (repeatDecision) return repeatDecision;
			if (
				getThenRunCommand(event.toolName, event.input) !== undefined &&
				!pi.getActiveTools().includes("run_command")
			) {
				return {
					block: true,
					reason: "then_run requires run_command, which is not available in this session; retry without then_run",
					blockedBy: "then_run_unavailable",
				};
			}
			// Plan mode decides its own denials here, ahead of the approval prompt.
			// This handler is registered before the plan extension's, so without it
			// the `ask` preset would ask the user to approve an edit plan mode
			// forbids and only then report the block. Only enforce the boundary when
			// the plan extension is mounted, so an embedder that mounts this
			// extension alone cannot inherit a state it has no command to leave.
			// A write to the plan file itself falls through to the normal
			// permission policy below.
			if (isPlanExtensionMounted(ctx.sessionManager)) {
				const planDecision = planModeToolCallDecision({
					manager: ctx.sessionManager,
					cwd: ctx.cwd,
					toolName: event.toolName,
					input: event.input,
				});
				if (planDecision?.block) {
					// The tool never runs, so the lifecycle must not count it as executed.
					lifecycle?.markToolBlocked(event.toolCallId);
					return planDecision.block;
				}
			}
			let approvalRisk: string | undefined;
			try {
				const result = await permissions.handleToolCall(event, ctx, (decision) => {
					const risk = decision.hazardous ? "high" : decision.action === "allow" ? "low" : "normal";
					// Observe the exact decision used by the controller, without running
					// shell analysis or resolving mutable settings a second time.
					lifecycle?.recordPermissionDecision({
						toolName: event.toolName,
						mode: decision.action,
						risk,
						hazardous: decision.hazardous,
					});
					if (decision.action === "confirm" && ctx.hasUI) approvalRisk = risk;
				});
				if (approvalRisk) {
					lifecycle?.recordPermissionApproval({
						toolName: event.toolName,
						decision: result?.block ? "deny" : "allow",
						risk: approvalRisk,
					});
				}
				if (result?.block) lifecycle?.markToolBlocked(event.toolCallId);
				return result;
			} catch (error) {
				if (approvalRisk) {
					lifecycle?.recordPermissionApproval({
						toolName: event.toolName,
						decision: "error",
						risk: approvalRisk,
					});
				}
				throw error;
			}
		});

		pi.on("before_agent_start", (event) => {
			if (event.prompt !== AUTO_RESUME_PROMPT) {
				autoResumeAllowed = false;
				autoResume.reset();
			}
		});

		pi.on("agent_end", (event) => {
			autoResume.handleAgentEnd(event);
		});
		pi.on("task_stop", () => {
			autoResumeAllowed = false;
			autoResume.reset();
			repeatGuard.reset();
		});
		pi.on("agent_settled", (_event, ctx) => {
			// Autopilot stays out of four situations, and the goal's own recovery owns
			// the fifth: a run that is not idle, queued input, a pending decision the
			// user must answer, an explicitly stopped task, and an active goal — which
			// continues itself (`step-schedule.ts`) rather than being resumed here.
			autoResumeAllowed =
				ctx.isIdle() &&
				!ctx.hasPendingMessages() &&
				!ctx.hasPendingUserDecision?.() &&
				ctx.isTaskStopped?.() !== true &&
				!activeGoalOwnsRecovery(ctx);
			autoResume.handleAgentSettled();
		});

		// Keep Step request attribution at the provider boundary. Pi assembles the
		// final headers after the session/model are known, so this remains dynamic
		// across session replacement while the agent loop stays untouched.
		pi.on("before_provider_headers", (event, ctx) => {
			const model = ctx.model;
			if (!model) return;
			// x-step-client is written by ModelRuntime for every model request. The session id rides
			// every request to a Step first-party host (api.stepfun.com / .ai), keyed
			// by the request URL host regardless of provider id. The remaining
			// workspace/goal/provider attribution is policy-gated (allowlist +
			// highSensitivityFields), so it never egresses to a third-party endpoint.
			applyStepTraceHeaders(
				event.headers,
				{
					sessionId: ctx.sessionManager.getSessionId(),
					goalId: process.env.STEP_GOAL_ID,
					attemptId: process.env.STEP_ATTEMPT_ID,
					harnessId: process.env.STEPCODE_ID,
					spanId: process.env.STEP_SPAN_ID,
					workspaceId: process.env.STEP_WORKSPACE_ID ?? ctx.cwd,
					provider: model.provider,
					model: model.id,
				},
				{
					requestUrl: model.baseUrl,
					allowedBaseUrls: options.traceHeaderPolicy?.allowedBaseUrls ?? [],
					highSensitivityFields: options.traceHeaderPolicy?.highSensitivityFields,
				},
			);
		});

		pi.registerCommand("init", {
			description: "Create an AGENTS.md project instruction file",
			handler: async (_args, ctx) => {
				recordStepSlashCommand(options.telemetry, "/init", true);
				if (!ctx.isIdle()) {
					ctx.ui.notify("Wait for the current work to finish before initializing AGENTS.md", "warning");
					return;
				}
				// Route initialization through pi's normal user-message path. The model
				// inspects the repository, and pi's native write/approval flow owns the
				// actual file mutation and any existing-file decision. The command
				// source is inherited, so a user-typed /init may answer a pending
				// decision.
				await pi.sendUserMessage(STEP_INIT_PROMPT);
			},
		});

		const handlePermissionCommand = async (args: string, ctx: ExtensionCommandContext): Promise<void> => {
			const generation = permissionSessionGeneration;
			const requested = args.trim().toLowerCase();
			const sessionOnly = /(^|\s)--session(?:\s|$)/u.test(requested);
			if (requested === "--cycle" || requested === "cycle") {
				// Full Access is gated by the risk acknowledgment; a canceled dialog
				// keeps the current tier instead of moving.
				const nextPreset = permissions.nextPresetId();
				if (nextPreset === "full-access" && !isFullAccessAcknowledged()) {
					const granted = await confirmFullAccessRisk(ctx.ui);
					if (generation !== permissionSessionGeneration) return;
					if (!granted) {
						ctx.ui.notify("Full access was not enabled.", "warning");
						return;
					}
				}
				const state = permissions.cycle();
				// Deliberately not persisted. The shortcut means "stop asking me right
				// now, I am watching", but persisting it wrote the whole policy triple
				// — including `nonInteractiveApproval: "allow"` — to config.toml, so
				// one keypress silently granted every later unattended `--print` run in
				// that project permission to write and execute. Use
				// `/permissions <preset>` for a durable choice.
				autoResume.reset();
				applyPermissionState(ctx, state, { source: "shortcut", persist: false });
				return;
			}

			let selected = requested.replace(/(^|\s)--session(?:\s|$)/gu, " ").trim();
			if (!selected) {
				const options = permissionsPresetsForSelector();
				selected = (await ctx.ui.select("Permission mode", options))?.trim().toLowerCase() ?? "";
				if (!selected || generation !== permissionSessionGeneration) return;
			}
			if (normalizeStepPermissionPresetId(selected) === "full-access" && !isFullAccessAcknowledged()) {
				const granted = await confirmFullAccessRisk(ctx.ui, !sessionOnly);
				if (generation !== permissionSessionGeneration) return;
				if (!granted) {
					ctx.ui.notify("Full access was not enabled.", "warning");
					return;
				}
			}
			const state = permissions.setPreset(selected);
			if (!state) {
				ctx.ui.notify("Unknown permission mode. Use ask, approve-for-me, or full-access.", "warning");
				return;
			}
			autoResume.reset();
			applyPermissionState(ctx, state, {
				source: "command",
				persist:
					!sessionOnly &&
					(state.preset !== "full-access" ||
						options.stepSettings?.()?.getStepSettings().fullAccessAcknowledged === true),
			});
		};

		// Keep only the plural product command. The old singular alias was never a
		// separate approval engine and is intentionally no longer exposed.
		pi.registerCommand("permissions", {
			description: "Choose Step tool approval mode",
			handler: async (args, ctx) => {
				recordStepSlashCommand(options.telemetry, "/permissions", true);
				await handlePermissionCommand(args, ctx);
			},
		});
	};
}

/**
 * Resolve persisted policy below explicit CLI/environment values. Passing a
 * persisted preset as `initialPreset` would otherwise outrank env aliases in
 * Pi's resolver, so only inject it when no policy override is present.
 */
/**
 * Show this session's background commands in the host's status line.
 *
 * The footer is where a terminal user sees state that outlives a turn: plan mode and goal state
 * already live there. A background command belongs in that set — it is the one thing a session can
 * leave running that the user cannot see in the transcript, and it is exactly what they need to
 * stop before deleting the session.
 *
 * Returns the unsubscribe function. Subscribing per session, not globally, is what keeps a session
 * from reporting another's commands: the registry is host-wide, the status line is not.
 */
function publishBackgroundCommandStatus(ctx: ExtensionContext): () => void {
	let ownerId: string;
	try {
		ownerId = ctx.sessionManager.getSessionId();
	} catch {
		return () => {};
	}
	if (!ownerId) return () => {};
	const update = (entries: readonly ProcessRegistration[]): void => {
		const mine = entries.filter((entry) => entry.ownerId === ownerId && entry.kind === "bash");
		if (mine.length === 0) {
			ctx.ui.setStatus("background-commands", undefined);
			return;
		}
		const stopping = mine.filter((entry) => entry.releasing).length;
		const label = `${mine.length} background command${mine.length === 1 ? "" : "s"}`;
		ctx.ui.setStatus("background-commands", stopping > 0 ? `${label} · stopping ${stopping}` : label);
	};
	update(listProcesses(ownerId));
	return subscribeToProcessRegistry(update);
}

/**
 * Release the background process trees one session owns.
 *
 * Called from `session_shutdown` only for `quit`. The other reasons keep the trees running: the
 * conversation that owns them is still there — `new`/`resume`/`fork` replace the runtime, `reload`
 * keeps the session object, and `reclaim` is a host dropping a live object it reopens with the same
 * id. Only a session that is being deleted, or a host that is exiting, ends the work.
 *
 * Failure is reported, not thrown: a session that cannot stop one tree must still finish shutting
 * down, and the host-exit sweep is the backstop.
 */
function releaseSessionProcesses(ctx: ExtensionContext): void {
	let ownerId: string;
	try {
		ownerId = ctx.sessionManager.getSessionId();
	} catch {
		// A context from an already-replaced session cannot name its owner; the host sweep covers it.
		return;
	}
	if (!ownerId) return;
	void releaseOwnerGracefully(ownerId).catch(() => {
		// The registry already marked the trees releasing; a failed wait must not surface as an
		// unhandled rejection during teardown.
	});
}

function resolvePermissionOptions(options: StepExtensionOptions): StepPermissionControllerOptions | undefined {
	const explicit: StepPermissionControllerOptions = {
		...options.permission,
		shellContext:
			options.permission?.shellContext ??
			(() => {
				const settings = options.stepSettings?.();
				return {
					shellPath: settings?.getShellPath?.(),
					commandPrefix: settings?.getShellCommandPrefix?.(),
				};
			}),
	};
	const persisted = options.stepSettings?.()?.getStepSettings();
	if (!persisted) return explicit;
	const env = explicit?.env ?? process.env;
	const hasEnvPreset = Boolean(env.STEP_PERMISSION_PRESET?.trim());
	const hasEnvMode = Boolean(env.STEP_APPROVAL_MODE?.trim() || env.STEP_PERMISSION_MODE?.trim());
	const hasEnvNonInteractive = Boolean(
		env.STEP_NON_INTERACTIVE_APPROVAL?.trim() || env.STEP_NONINTERACTIVE_APPROVAL?.trim(),
	);
	const hasEnvAutoResume = Boolean(env.STEP_AUTOPILOT?.trim() || env.STEP_AUTO_RESUME?.trim());
	return {
		...explicit,
		...(explicit?.initialPreset === undefined &&
		explicit?.approvalMode === undefined &&
		!hasEnvPreset &&
		!hasEnvMode &&
		persisted.permissionPreset
			? { initialPreset: persisted.permissionPreset }
			: {}),
		...(explicit?.approvalMode === undefined && !hasEnvMode && !hasEnvPreset && persisted.approvalMode
			? { approvalMode: persisted.approvalMode }
			: {}),
		...(explicit?.nonInteractiveApproval === undefined &&
		!hasEnvNonInteractive &&
		!hasEnvPreset &&
		persisted.nonInteractiveApproval
			? { nonInteractiveApproval: persisted.nonInteractiveApproval }
			: {}),
		...(explicit?.autoResume === undefined && !hasEnvAutoResume && !hasEnvPreset && persisted.autoResume !== undefined
			? { autoResume: persisted.autoResume }
			: {}),
	};
}

function persistPermissionState(
	getSettings: StepExtensionOptions["stepSettings"],
	state: ReturnType<StepPermissionController["getState"]>,
): void {
	try {
		getSettings?.()?.setEffectiveStepSettings({
			permissionPreset: state.preset,
			approvalMode: state.mode,
			nonInteractiveApproval: state.nonInteractiveApproval,
			autoResume: state.autoResume,
		});
	} catch {
		// Persisting a preference must not prevent the current mode change.
	}
}

/** Default extension factory used by embedders that do not provide CLI policy. */
export const stepExtension: ExtensionFactory = createStepExtension();

function permissionsPresetsForSelector(): string[] {
	return ["ask", "approve-for-me", "full-access"];
}

function trackPermissionMode(
	reporter: StepTelemetryReporter | undefined,
	mode: string,
	source: "shortcut" | "command",
): void {
	if (!reporter) return;
	trackStepTelemetry(reporter, "permission_mode_toggled", { mode, source });
}

/** Inline descriptor used by the `step` launcher. Product wiring is hidden from
 * pi's startup resource list while its commands/providers remain registered. */
export const stepExtensionInline: InlineExtension = {
	name: "Step",
	factory: stepExtension,
	hidden: true,
};

/** Create a hidden inline extension with a caller-provided initial policy. */
export function createStepExtensionInline(options: StepExtensionOptions = {}): InlineExtension {
	return {
		name: "Step",
		factory: createStepExtension(options),
		hidden: true,
	};
}
