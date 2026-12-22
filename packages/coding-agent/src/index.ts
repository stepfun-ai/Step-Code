// Core session management

// The environment a child process starts from: the host's own, without the flag that says how the host
// itself was launched. A child that needs Node mode asks for it explicitly.
export {
	childEnvironment,
	ELECTRON_NODE_MODE_VARIABLE,
	isElectronNodeHost,
	nodeModeEnvironment,
	stripNodeModeSelector,
} from "@step-harness/agent-core";
// The user-facing wording for an empty turn, and its reason type. A host that
// renders a run needs both; re-exporting keeps it from depending on the provider
// package directly.
export {
	clampThinkingLevel,
	getSupportedThinkingLevels,
	INCOMPLETE_TURN_MESSAGES,
	type IncompleteTurnReason,
	isAnthropicAdaptiveThinkingModel,
	normalizeModelInput,
} from "@step-harness/providers";
export { type Args, type Mode, parseArgs } from "./cli/args.ts";
// -----------------------------------------------------------------------------
// S4-0 barrel widening: symbols consumed by the interactive UI that moved to the
// product shell (@step-harness/cli). Adding named exports to the existing "."
// subpath is allowed by the entry-freeze gate (only subpath/bin KEYS are frozen).
// -----------------------------------------------------------------------------
export { getAuthCredential } from "./cli/auth-command.ts";
// BorderedLoader and CustomEditor stay resident in this package (consumed by
// coding-agent examples/extensions via the barrel); re-export them so external
// barrel consumers keep working after the interactive UI moved to the shell.
export { BorderedLoader } from "./components/bordered-loader.ts";
export { CustomEditor } from "./components/custom-editor.ts";
// Config paths
export {
	APP_NAME,
	APP_TITLE,
	CONFIG_DIR_NAME,
	ENV_AGENT_DIR,
	getAgentDir,
	getBundledInteractiveAssetPath,
	getDocsPath,
	getExamplesPath,
	getPackageDir,
	getReadmePath,
	getSettingsPath,
	IS_STEP_ENTRYPOINT,
	PACKAGE_NAME,
	VERSION,
} from "./config.ts";
export {
	type AgentRunFailure,
	AgentSession,
	type AgentSessionConfig,
	type AgentSessionEvent,
	type AgentSessionEventListener,
	type GuardStopReason,
	MAX_SKILL_COMMANDS,
	type MessageSkillInvocations,
	type ModelCycleResult,
	messageSkillInvocations,
	type ParsedSkillBlock,
	type PromptOptions,
	type PromptUndoBlocked,
	PromptUndoError,
	type PromptUndoErrorCode,
	type PromptUndoFile,
	type PromptUndoPreview,
	type PromptUndoResult,
	type PromptUndoScope,
	parseSkillBlock,
	type SessionStats,
	type SkillInstructionView,
	type SubmitOptions,
} from "./core/agent-session.ts";
export type { SessionShutdownReason } from "./core/agent-session-runtime.ts";
export { SessionImportFileNotFoundError } from "./core/agent-session-runtime.ts";
export {
	type AttachedImageContent,
	ImageAttachmentStore,
	imageAttachmentPath,
	imageAttachmentStore,
	imageAttachmentStoreForAgentDir,
	imageData,
	imageDataSync,
	isAttachedImage,
	isInlineImage,
	newImageOccurrence,
	readImageAttachment,
	readImageAttachmentSync,
} from "./core/attachments/image-store.ts";
export { AuthStorage, readStoredCredential } from "./core/auth-storage.ts";
export {
	CACHE_TTL_MS,
	type CacheMiss,
	collectCacheMisses,
	computeCacheWaste,
	detectCacheMiss,
} from "./core/cache-stats.ts";
export {
	CHILD_SESSION_ORIGIN,
	isChildAgentSession,
	isChildAgentSessionId,
	SUBAGENT_SESSION_ID_PREFIX,
	WORKFLOW_SESSION_ID_PREFIX,
} from "./core/child-session.ts";
// Compaction
export {
	type BranchPreparation,
	type BranchSummaryResult,
	type CollectEntriesResult,
	type CompactionResult,
	calculateContextTokens,
	collectEntriesForBranchSummary,
	compact,
	DEFAULT_COMPACTION_SETTINGS,
	estimateTokens,
	type FileOperations,
	type GenerateBranchSummaryOptions,
	generateBranchSummary,
	generateSummary,
	generateSummaryWithUsage,
	getLastAssistantUsage,
	MAX_COMPACTION_TRIGGER_RATIO,
	MIN_COMPACTION_TRIGGER_RATIO,
	prepareBranchEntries,
	serializeConversation,
	shouldCompact,
} from "./core/compaction/index.ts";
export { DEFAULT_THINKING_LEVEL, THINKING_LEVEL_OPTIONS } from "./core/defaults.ts";
export {
	createEventBus,
	type EventBus,
	type EventBusController,
} from "./core/event-bus.ts";
export {
	TOOL_EXECUTION_ENTRY_TYPE,
	type ToolExecutionEndData,
	type ToolExecutionOutcome,
	type ToolExecutionStartData,
} from "./core/execution-trace.ts";
export {
	type ExportOptions,
	exportSessionToHtml,
	renderSessionToHtml,
	type ToolHtmlRenderer,
} from "./core/export-html/index.ts";
// Extension system
export type {
	AgentEndEvent,
	AgentSettledEvent,
	AgentStartEvent,
	AgentToolResult,
	AgentToolUpdateCallback,
	AppKeybinding,
	AutocompleteProviderFactory,
	BashToolCallEvent,
	BeforeAgentStartEvent,
	BeforeAgentStartEventResult,
	BeforeProviderHeadersEvent,
	BeforeProviderRequestEvent,
	BeforeProviderRequestEventResult,
	BuildSystemPromptOptions,
	CompactOptions,
	ContextEvent,
	ContextUsage,
	CustomToolCallEvent,
	EditorFactory,
	EditToolCallEvent,
	EntryRenderer,
	EntryRenderOptions,
	ExecOptions,
	ExecResult,
	Extension,
	ExtensionActions,
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionCommandContextActions,
	ExtensionContext,
	ExtensionContextActions,
	ExtensionError,
	ExtensionEvent,
	ExtensionFactory,
	ExtensionFlag,
	ExtensionHandler,
	ExtensionNotifyOptions,
	ExtensionRuntime,
	ExtensionShortcut,
	ExtensionUIContext,
	ExtensionUIDialogOptions,
	ExtensionWidgetOptions,
	FindToolCallEvent,
	GrepToolCallEvent,
	InlineExtension,
	InputEvent,
	InputEventResult,
	InputSource,
	IsTaskStoppedHandler,
	LoadExtensionsResult,
	LsToolCallEvent,
	MarkdownTransformContext,
	MarkdownTransformer,
	MessageEndEvent,
	MessageRenderer,
	MessageRenderOptions,
	MessageStartEvent,
	MessageUpdateEvent,
	PowerShellToolCallEvent,
	ProjectTrustContext,
	ProjectTrustEvent,
	ProjectTrustEventDecision,
	ProjectTrustEventResult,
	ProjectTrustHandler,
	ProviderConfig,
	ProviderModelConfig,
	ReadToolCallEvent,
	RegisteredCommand,
	RegisteredTool,
	ResolvedCommand,
	ResumeTaskHandler,
	SessionBeforeCompactEvent,
	SessionBeforeForkEvent,
	SessionBeforeSwitchEvent,
	SessionBeforeTreeEvent,
	SessionCompactEvent,
	SessionInfoChangedEvent,
	SessionShutdownEvent,
	SessionStartEvent,
	SessionTreeEvent,
	// Side answers (`/btw`) with a host surface of their own
	SideAnswer,
	SlashCommandInfo,
	SlashCommandSource,
	SourceInfo,
	StopTaskHandler,
	TaskStopEvent,
	TerminalInputHandler,
	ToolCallEvent,
	ToolCallEventResult,
	ToolDefinition,
	ToolExecutionEndEvent,
	ToolExecutionMode,
	ToolExecutionStartEvent,
	ToolExecutionUpdateEvent,
	ToolInfo,
	ToolRenderResultOptions,
	ToolResultEvent,
	TurnEndEvent,
	TurnStartEvent,
	UIPromptEndEvent,
	UIPromptKind,
	UIPromptStartEvent,
	UserBashEvent,
	UserBashEventResult,
	WidgetPlacement,
	WorkingIndicatorOptions,
	WriteToolCallEvent,
} from "./core/extensions/index.ts";
export {
	createExtensionRuntime,
	defineTool,
	discoverAndLoadExtensions,
	ExtensionRunner,
	isBashToolResult,
	isEditToolResult,
	isFindToolResult,
	isGrepToolResult,
	isLsToolResult,
	isPowerShellToolResult,
	isReadToolResult,
	isToolCallEventType,
	isWriteToolResult,
	wrapRegisteredTool,
	wrapRegisteredTools,
} from "./core/extensions/index.ts";
export type { ToolRenderContext } from "./core/extensions/types.ts";
export type { UIDecisionRequest } from "./core/extensions/ui-decisions.ts";
// Footer data provider (git branch + extension statuses - data not otherwise available to extensions)
export type { ReadonlyFooterDataProvider } from "./core/footer-data-provider.ts";
export { FooterDataProvider } from "./core/footer-data-provider.ts";
// -----------------------------------------------------------------------------
// Entry-composition surface (S3).
//
// The process entry, argv dispatch and mode selection now live in the
// @step-harness/cli app. These are the product-side pieces that the app's
// composition root imports to build MainOptions, resolve the run mode, and run
// its own dispatch switch. They stay in this product package (product
// behaviour, not shell), and are re-exported through the single "." export
// subpath (no new export subpath, so the entry-freeze gate stays green).
//
// restoreStdout / stopThemeWatcher operate on module-global state
// owned here (the stdout takeover installed by prepareMain,
// and the theme file watcher). The shell MUST call these exported functions
// rather than reimplement them, or it would act on empty/detached local state.
// -----------------------------------------------------------------------------
export { configureHttpDispatcher, formatHttpIdleTimeoutMs, HTTP_IDLE_TIMEOUT_CHOICES } from "./core/http-dispatcher.ts";
export {
	createIncompleteTurnRecoveryMessage,
	INCOMPLETE_TURN_RECOVERY_ATTEMPTS,
	INCOMPLETE_TURN_RECOVERY_CUSTOM_TYPE,
} from "./core/incomplete-turn-recovery.ts";
export { KeybindingsManager } from "./core/keybindings.ts";
export {
	type BranchSummaryMessage,
	type CompactionSummaryMessage,
	type CustomMessage,
	convertToLlm,
	createCompactionSummaryMessage,
} from "./core/messages.ts";
export {
	type ModelFetch,
	type ModelFetchFactory,
	type ModelFetchRequest,
	ModelQueueChannel,
	type ModelQueueExit,
	type ModelQueueListener,
	type ModelQueuePhase,
	type ModelQueueState,
} from "./core/model-fetch.ts";
export { ModelRegistry } from "./core/model-registry.ts";
export {
	createModelRequestTraceCapture,
	type ModelRequestCompleted,
	type ModelRequestObserver,
	type ModelRequestOutcome,
	type ModelRequestResponse,
	type ModelRequestStarted,
	type ModelRequestTrace,
	type ModelRequestTraceCapture,
	type ModelRequestUsage,
	type ObserveModelRequestFailureOptions,
	type ObserveModelRequestStreamOptions,
	observeModelRequestFailure,
	observeModelRequestStream,
	readResponseTraceId,
} from "./core/model-request-observer.ts";
export {
	defaultModelPerProvider,
	findExactModelReferenceMatch,
	findInitialModel,
	type InitialModelResult,
	type ModelScopeDiagnostic,
	type ResolveCliModelResult,
	type ResolveModelScopeResult,
	resolveCliModel,
	resolveModelScopeFromModels,
	resolveModelScopeWithDiagnostics,
	type ScopedModel,
} from "./core/model-resolver.ts";
export {
	type CreateModelRuntimeOptions,
	CredentialSynchronizationError,
	type CredentialSynchronizationOperation,
	ModelRuntime,
	type ModelRuntimeAuthOverrides,
} from "./core/model-runtime.ts";
// Models
export { restoreStdout } from "./core/output-guard.ts";
export type {
	PackageManager,
	PathMetadata,
	ProgressCallback,
	ProgressEvent,
	ResolvedPaths,
	ResolvedResource,
} from "./core/package-manager.ts";
export { DefaultPackageManager } from "./core/package-manager.ts";
export {
	forgetProcess,
	HOST_OWNER,
	isUnfinishedWork,
	listProcesses,
	listUnfinishedWork,
	PROCESS_TERM_GRACE_MS,
	type ProcessKind,
	type ProcessRegistration,
	registerProcess,
	releaseAllProcessesSync,
	releaseOwnerGracefully,
	releaseOwnerProcessesSync,
	subscribeToProcessRegistry,
} from "./core/process-registry.ts";
export type { AppMode } from "./core/project-trust.ts";
/** How `AgentSession.prompt` turns `/<template> args` into a prompt; hosts use it to recognise what was sent. */
export { expandPromptTemplate } from "./core/prompt-templates.ts";
// Read-only view of the request timing the session recorded for a reply. The record
// is attached to the same assistant message before its terminal event is forwarded.
export { readRequestUsage } from "./core/request-provenance.ts";
export type {
	ResourceCollision,
	ResourceDiagnostic,
	ResourceLoader,
} from "./core/resource-loader.ts";
export {
	DefaultResourceLoader,
	loadProjectContextFiles,
} from "./core/resource-loader.ts";
// SDK for programmatic usage
export {
	AgentSessionRuntime,
	type AgentSessionRuntimeDiagnostic,
	type AgentSessionRuntimeHost,
	type AgentSessionServices,
	type CreateAgentSessionFromServicesOptions,
	type CreateAgentSessionOptions,
	type CreateAgentSessionResult,
	type CreateAgentSessionRuntimeFactory,
	type CreateAgentSessionRuntimeResult,
	type CreateAgentSessionServicesOptions,
	// Factory
	createAgentSession,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	createBashTool,
	// Tool factories (for custom cwd)
	createCodingTools,
	createEditTool,
	createFindTool,
	createGrepTool,
	createLsTool,
	createPowerShellTool,
	createReadOnlyTools,
	createReadTool,
	createWriteTool,
	type PromptTemplate,
} from "./core/sdk.ts";
export { formatMissingSessionCwdPrompt, MissingSessionCwdError } from "./core/session-cwd.ts";
export {
	isEphemeralSessionEvent,
	type SessionEventDurability,
	sessionEventDurability,
} from "./core/session-event-durability.ts";
export {
	exportSessionToJsonl,
	findSessionFileForExport,
	readSessionExportSnapshot,
	SESSION_EXPORT_LIMITS,
	SessionExportInvalidError,
	type SessionExportSnapshot,
	SessionExportTooLargeError,
	serializeSessionToJsonl,
} from "./core/session-export.ts";
export * from "./core/session-index/index.ts";
export type {
	SessionFilePersistedEvent,
	SessionFilePersistedListener,
	SessionListProgress,
} from "./core/session-manager.ts";
export {
	type BranchSummaryEntry,
	buildContextEntries,
	buildSessionContext,
	type CompactionEntry,
	CURRENT_SESSION_VERSION,
	type CustomEntry,
	type CustomMessageEntry,
	type FileEntry,
	getLatestCompactionEntry,
	type ModelChangeEntry,
	migrateSessionEntries,
	type NewSessionOptions,
	parseSessionEntries,
	type ReadSessionSnapshot,
	readSessionBranch,
	readSessionSnapshot,
	type SessionContext,
	type SessionEntry,
	type SessionEntryBase,
	SessionFileTooLargeError,
	type SessionHeader,
	type SessionInfo,
	type SessionInfoEntry,
	type SessionListInfo,
	SessionManager,
	type SessionMessageEntry,
	type SessionTreeNode,
	sessionEntryToContextMessages,
	type ThinkingLevelChangeEntry,
} from "./core/session-manager.ts";
export {
	nativeSessionManagerFactory,
	type SessionManagerFactory,
} from "./core/session-manager-factory.ts";
export type { MermaidRenderingMode, WarningSettings } from "./core/settings-manager.ts";
export {
	type CompactionSettings,
	type DefaultProjectTrust,
	type FullscreenExitOutput,
	type ImageSettings,
	type PackageSource,
	type RetrySettings,
	SettingsManager,
	type SettingsManagerCreateOptions,
	type TuiMode,
	type TurnCompleteNotificationMode,
} from "./core/settings-manager.ts";
// Skills
export {
	formatSkillsForPrompt,
	type LoadSkillsFromDirOptions,
	type LoadSkillsResult,
	loadSkills,
	loadSkillsFromDir,
	type Skill,
	type SkillFrontmatter,
} from "./core/skills.ts";
export { BUILTIN_SLASH_COMMANDS } from "./core/slash-commands.ts";
export { createSyntheticSourceInfo } from "./core/source-info.ts";
export {
	isThinkingTimingEntryType,
	LEGACY_THINKING_TIMING_ENTRY_TYPE,
	readThinkingObservation,
	savedThinkingTimings,
	THINKING_TIMING_ENTRY_TYPE,
	ThinkingClock,
	type ThinkingObservation,
	type ThinkingTiming,
	type ThinkingTimings,
} from "./core/thinking-timing.ts";
export {
	DEFERRED_TOOL_CALL_NAME,
	isToolSearchName,
	LOCAL_TOOL_SEARCH_NAME,
	TOOL_SEARCH_ANNOUNCEMENT_TYPE,
	TOOL_SEARCH_NAME,
	type ToolSearchMode,
	toolSearchNameForMode,
} from "./core/tool-search/contracts.ts";
export { writeFileAtomic } from "./core/tools/atomic-write.ts";
export {
	detectLineEnding,
	type EditDiffResult,
	generateDiffString,
	generateUnifiedPatch,
	normalizeToLF,
	restoreLineEndings,
} from "./core/tools/edit-diff.ts";
// Tools
export {
	type BashExecutionOutcome,
	type BashExecutionResult,
	type BashOperations,
	type BashSpawnContext,
	type BashSpawnHook,
	type BashToolDetails,
	type BashToolInput,
	type BashToolOptions,
	type CommandExecutionOutcome,
	type CommandOutputFooter,
	commandOutcomeNotice,
	createAllToolDefinitions,
	createBashToolDefinition,
	createEditToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLocalBashOperations,
	createLocalPowerShellOperations,
	createLsToolDefinition,
	createPowerShellToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	type EditOperations,
	type EditToolDetails,
	type EditToolInput,
	type EditToolOptions,
	type FindOperations,
	type FindToolDetails,
	type FindToolInput,
	type FindToolOptions,
	formatSize,
	type GrepOperations,
	type GrepToolDetails,
	type GrepToolInput,
	type GrepToolOptions,
	isToolCommandFailure,
	type LsOperations,
	type LsToolDetails,
	type LsToolInput,
	type LsToolOptions,
	type PowerShellOperations,
	type PowerShellSpawnContext,
	type PowerShellSpawnHook,
	type PowerShellToolDetails,
	type PowerShellToolInput,
	type PowerShellToolOptions,
	type ReadOperations,
	type ReadToolDetails,
	type ReadToolInput,
	type ReadToolOptions,
	readCommandExecutionOutcome,
	readCommandOutputFooter,
	readToolCommandNotice,
	type ToolName,
	type ToolsOptions,
	type TruncationOptions,
	type TruncationResult,
	truncateHead,
	truncateLine,
	truncateTail,
	type WriteOperations,
	type WriteToolDetails,
	type WriteToolInput,
	type WriteToolOptions,
	withFileMutationQueue,
} from "./core/tools/index.ts";
export { resolveToCwd } from "./core/tools/path-utils.ts";
export { getTextOutput, renderToolPath, replaceTabs } from "./core/tools/render-utils.ts";
export { removeSessionToolArtifacts } from "./core/tools/spool-files.ts";
export {
	getProjectTrustOptions,
	hasTrustRequiringProjectResources,
	type ProjectTrustDecision,
	type ProjectTrustOption,
	ProjectTrustStore,
	type ProjectTrustStoreEntry,
	type ProjectTrustUpdate,
} from "./core/trust-manager.ts";
export {
	applyPatch,
	applyPatchChanges,
	type Hunk,
	type OpaqueWrite,
	opaqueWrites,
	type PatchFileChange,
	parseHunks,
	planTurnRevert,
	type ReadText,
	type RevertFile,
	readTextFile,
	reversePatch,
	revertedText,
	revertTurnChanges,
	type SkippedChange,
	type TurnChange,
	type TurnChangeSet,
	type TurnRevertCode,
	TurnRevertError,
	turnChanges,
	turnFileKey,
	writeRevertedFiles,
} from "./core/turn-changes.ts";
export {
	addUsageToTotals,
	collectSessionUsage,
	createUsageTotals,
	entryUsage,
	getUsageCostBreakdown,
} from "./core/usage-totals.ts";
export { CronExecutionScope, renderCronExecution } from "./features/cron-execution.ts";
export {
	createStepExtension,
	createStepExtensionInline,
	type StepExtensionOptions,
	stepExtension,
	stepExtensionInline,
} from "./features/step.ts";
export { createStepCapabilitiesExtensionInline } from "./features/step-capabilities.ts";
export {
	CRON_MAX_PROMPT_LENGTH,
	CRON_MAX_TITLE_LENGTH,
	type CronCreateOptions,
	type CronCreateResult,
	type CronDelivery,
	CronFileStore,
	type CronFileStoreOptions,
	type CronFiredEvent,
	type CronJob,
	type CronJobStatus,
	type CronRunStatus,
	type CronRuntimeLike,
	type CronStatusReason,
	type CronTaskChange,
	type CronTaskChangedEvent,
	type CronUpdatePatch,
	createStepCronExtension,
	SimpleCronExpression,
	STEP_CRON_FIRED_CHANNEL,
	STEP_CRON_JOBS_CHANNEL,
	STEP_CRON_TASK_CHANGED_CHANNEL,
	type StepCronExtensionOptions,
	StepCronRuntime,
	type StepCronRuntimeOptions,
	stepCronExtensionInline,
} from "./features/step-cron.ts";
// Plan mode and the Ultracode/Ultraloop opt-in are product capabilities the Web
// host has to install alongside the others, so they need the same public entry.
export {
	createStepPlanExtension,
	getStepPlanState,
	type StepPlanState,
	stepPlanExtension,
} from "./features/step-plan.ts";
export {
	createStepProviderConfig,
	isStepProvider,
	isStepProviderId,
	loadStepCatalog,
	STEP_API_PROVIDER_ID,
	STEP_PROVIDER_ID,
	type StepModelConfig,
} from "./features/step-provider/index.ts";
export {
	createStepRuntimeContextExtension,
	type StepRuntimeContextExtensionOptions,
} from "./features/step-runtime-context.ts";
export {
	CreateGoalParams,
	continuationPrompt,
	createStepGoalExtension,
	createStepScheduleExtension,
	GetGoalParams,
	type GoalChangeSource,
	type GoalContinuation,
	type GoalLifecycleChange,
	getStepGoal,
	getStepGoalStatus,
	STEP_GOAL_LIFECYCLE_CHANNEL,
	type StepGoalClearSnapshot,
	type StepGoalExtensionOptions,
	type StepGoalRecord,
	type StepGoalRestoreResult,
	StepGoalRuntime,
	type StepGoalRuntimeOptions,
	type StepGoalSnapshot,
	type StepGoalStatus,
	stepGoalExtensionInline,
	stepScheduleExtensionInline,
	UpdateGoalParams,
} from "./features/step-schedule.ts";
export {
	builtinStepAgents,
	discoverStepAgents,
	formatBuiltinAgentGuidance,
	formatStepAgentCatalog,
	resolveStepAgent,
	type StepAgentConfig,
	type StepAgentDiscoveryOptions,
	type StepAgentDiscoveryResult,
	type StepAgentFileFields,
	type StepAgentScope,
	type StepAgentSource,
	serializeStepAgentMarkdown,
} from "./features/step-subagent-agents.ts";
export {
	readStepSubagentState,
	STEP_SUBAGENT_STATE_FILE,
	type StepSubagentState,
	setStepSubagentEnabled,
	stepSubagentStateId,
} from "./features/step-subagent-state.ts";
export {
	type CompletedSubagentResponse,
	readLaneControl,
	readSubagentLaneSnapshot,
	SUBAGENT_LANE_CHANNEL,
	SUBAGENT_LANE_CONTROL_CHANNEL,
	SUBAGENT_RESPONSE_ENTRY,
	type SubagentLaneControl,
	type SubagentLaneSnapshot,
} from "./features/subagent/lane-events.ts";
// Optional Step Workflow capability. The extension remains feature-gated at
// registration time, while the pure runtime contracts are useful to embedders
// and tests.
export * from "./features/workflow/index.ts";
export { createUltraloopOptInExtension } from "./features/workflow/ultraloop-opt-in.ts";
// Main entry point
export {
	type AcpModeFactoryOptions,
	type MainOptions,
	type MainPreparation,
	main,
	prepareMain,
	resolveAppMode,
	toPrintOutputMode,
} from "./main.ts";
// Run modes for programmatic SDK usage
export {
	type JsonAgentSessionEvent,
	type ModelInfo,
	type PrintModeOptions,
	RpcClient,
	type RpcClientOptions,
	type RpcCommand,
	type RpcEventListener,
	type RpcExtensionUIRequest,
	type RpcExtensionUIResponse,
	type RpcResponse,
	type RpcSessionState,
	type RunAcpModeOptions,
	runAcpMode,
	runPrintMode,
	runRpcMode,
} from "./modes/index.ts";
// Interactive UI contract. The interactive UI itself lives in the product shell
// (@step-harness/cli); this package only describes it so MainOptions and the
// injected startup selectors can be typed without a reverse dependency.
export type {
	ConfigSelectorOptions,
	InteractiveModeOptions,
	InteractiveStartupContext,
	ScopedResolvedPaths,
	SessionsLoader,
	StartupTuiPathOptions,
	StartupUiHooks,
} from "./modes/interactive-contract.ts";
// Render helpers used by extensions and by the moved interactive UI. Re-exported
// directly from ./render/* (which stays in this package) so external barrel
// consumers keep working after the UI components moved to the shell.
export { type RenderDiffOptions, renderDiff } from "./render/diff.ts";
export { DynamicBorder } from "./render/dynamic-border.ts";
export { formatKeyText, keyDisplayText, keyHint, keyText, rawKeyHint } from "./render/keybinding-hints.ts";
export { truncateToVisualLines, type VisualTruncateResult } from "./render/visual-truncate.ts";
export {
	createSessionSearchService,
	parseSearchQueryParams,
	parseSessionListParams,
	SESSION_SEARCH_METHODS,
	type SessionListItemWire,
	type SessionListPageWire,
	type SessionSearchMethod,
	SessionSearchRequestError,
	type SessionSearchService,
} from "./server/session-search-service.ts";
export { applyPatchHunks, parsePatch, patchHeaderPaths, patchTargetPaths } from "./step/apply-patch.ts";
export {
	getLegacyStepAuthPath,
	getStepAuthPath,
	logoutStepCredentials,
	migrateLegacyStepCredential,
} from "./step/auth.ts";
export { readStepBuildIdentity, type StepBuildIdentity } from "./step/build-identity.ts";
export { resolveStepBusinessUrl, STEP_BUSINESS_ENVIRONMENTS } from "./step/business-environments.ts";
export {
	resolveStepClientIdentity,
	resolveStepClientName,
	type StepClientIdentity,
} from "./step/client-identity.ts";
export {
	isStepConfigCommand,
	normalizeStepSessionSelectorArgs,
	parseStepUpdateCommand,
	runStepConfigCommand,
	translateStepCommandArgs,
} from "./step/command-compat.ts";
export {
	ensureStepConfigFile,
	ensureStepGlobalConfig,
	readGlobalStepConfig,
	readGlobalStepDefaults,
	readStepConfig,
	resolveStepConfigPath,
	STEP_CONFIG_FILE_NAME,
	type StepConfigDocument,
	StepConfigTomlError,
	type StepGlobalDefaults,
	type StepMcpServerConfig,
	updateGlobalMcpConfig,
	updateGlobalStepConfig,
} from "./step/config-toml.ts";
export {
	getStepDefaultTheme,
	isStepServicesDisabled,
	STEP_DEFAULT_MODEL,
	STEP_DEFAULT_PROVIDER,
	withStepDefaults,
} from "./step/defaults.ts";
export {
	readOrCreateStepDeviceId,
	readStepDeviceId,
	resolveStepDeviceIdPath,
	resolveStepStorageRoot,
	type StepDeviceIdResult,
} from "./step/device-id.ts";
export {
	applyStepEnvironment,
	getStepSessionDirOverride,
	LEGACY_RENAMED_CONFIG_DIR,
	resolveStepAgentDir,
	resolveStepConfigDir,
	resolveStepConfigRoot,
	resolveStepHomeDir,
	resolveStepSessionDir,
	STEPCODE_CONFIG_DIR,
	type StepEnvironmentOptions,
} from "./step/environment.ts";
export { describeFeedbackBundle, type FeedbackBundleResult } from "./step/feedback/bundle.ts";
export {
	type FeedbackSubmitInput,
	type FeedbackSubmitResult,
	formatFeedbackBundleFailureDetails,
	formatFeedbackBundleSkipMessage,
	formatFeedbackPendingDetails,
	formatFeedbackSubmittedMessage,
	runFeedbackCommand,
	submitFeedback,
} from "./step/feedback/command.ts";
export { readFeedbackUsername } from "./step/feedback/context.ts";
export type { FeedbackDiagnosticsSelection } from "./step/feedback/diagnostics.ts";
export { resolveFeedbackEndpoint } from "./step/feedback/endpoints.ts";
export { type FeedbackEvidence, prepareFeedbackEvidence } from "./step/feedback/evidence.ts";
export type {
	FeedbackRequestProvenance,
	FeedbackRuntimeFacts,
	FeedbackSessionSummary,
} from "./step/feedback/session-summary.ts";
export { resolveFeedbackSettings } from "./step/feedback/settings.ts";
export { FEEDBACK_CATEGORIES, type FeedbackCategory } from "./step/feedback/types.ts";
export { normalizeFeedbackCategory } from "./step/feedback/validate.ts";
export { STEP_INIT_PROMPT } from "./step/init-prompt.ts";
export { prepareStepInstallation } from "./step/installation.ts";
export { maybeUpdateStep, runStepUpdateCommand } from "./step/local-update.ts";
export {
	checkStepPlanBeforeInteractive,
	isStepInteractiveLoginStartup,
	needsStepLoginBeforeInteractive,
	readStepLoginCredential,
	readStepLoginProfile,
	runStepLogin,
	type StepLoginHost,
	type StepLoginOutcome,
	syncStepLoginProfileEndpoint,
} from "./step/login-flow.ts";
export {
	buildStepLoginState,
	clearStepLoginState,
	getStepLoginStatePath,
	getStepLoginToken,
	hasLiveStepLoginSession,
	readStepLoginState,
	type StepLoginState,
	type StepLoginTokenOptions,
	type StepLoginTokenOutcome,
	saveStepLoginState,
} from "./step/login-state.ts";
export {
	getStepLoginStatus,
	type StepApiKeyValidation,
	type StepCredentialValidity,
	type StepLoginMethod,
	type StepLoginSessionStatus,
	type StepLoginStatus,
	validateStepApiKey,
} from "./step/login-status.ts";
export {
	ambiguousPluginServerNames,
	callStepMcpServerTool,
	closeStepMcpPool,
	configureStepMcpPool,
	createStepMcpHostWarmup,
	getStepMcpPoolSnapshot,
	getStepMcpStatuses,
	listStepPluginMcpServers,
	resolveStepMcpServer,
	type StepMcpHostWarmup,
	type StepMcpPoolPolicy,
	StepMcpServerUnavailableError,
	type StepMcpStatus,
	type StepMcpToolCallResult,
	type StepPluginMcpServerEntry,
	verifyStepMcpServer,
} from "./step/mcp.ts";
export { describeStepMcpImportOutcome, runStepMcpImportPrompt } from "./step/mcp-import-prompt.ts";
export {
	getMcpOAuthSupport,
	hasStoredMcpOAuthCredential,
	loginMcpServer,
	logoutMcpServer,
	type McpOAuthInteraction,
	mcpOAuthCredentialRevision,
} from "./step/mcp-oauth.ts";
export {
	createStepModelQueueFactory,
	type StepLimitScope,
	type StepQueueClosedReason,
	stepModelQueueStatusText,
} from "./step/model-queue.ts";
export { resolveStepLoginProfiles, type StepLoginProfile, type StepLoginProfileId } from "./step/onboarding.ts";
export {
	AUTO_RESUME_PROMPT,
	decideStepToolCall,
	FULL_ACCESS_RISK_OPTIONS,
	getStepPermissionPreset,
	isDangerousCommand,
	normalizeAutoResume,
	normalizeStepPermissionMode,
	OUTSIDE_WORKSPACE_REASON_PREFIX,
	publishStepPermissionStatus,
	resolveInitialStepPermissionPreset,
	resolveInitialStepPermissionState,
	STEP_PERMISSION_PRESETS,
	StepAutoResumeController,
	type StepAutoResumeControllerOptions,
	type StepNonInteractiveApproval,
	StepPermissionController,
	type StepPermissionControllerOptions,
	type StepPermissionMode,
	type StepPermissionPreset,
	type StepPermissionPresetId,
	type StepPermissionState,
	type StepToolDecision,
	type StepToolPermissionMode,
	type StepWorkspaceBoundaryContext,
	stepPermissionStateForPreset,
} from "./step/permissions.ts";
export { MAX_PLUGIN_ARCHIVE_BYTES, type PluginFile, PluginInstallError, readPluginZip } from "./step/plugin-archive.ts";
export {
	addMarketplaceSource,
	defaultMarketplaceRoots,
	defaultStepMarketplacesDir,
	defaultStepPluginsDir,
	discoverStepPluginResourcePaths,
	ensureBuiltinMarketplace,
	filterEnabledStepPluginResources,
	type InstalledStepPlugin,
	installMarketplacePlugin,
	listInstalledStepPlugins,
	listMarketplacePlugins,
	listMarketplaceSources,
	type MarketplaceOperationResult,
	type MarketplacePluginEntry,
	type MarketplaceSource,
	refreshInstalledBuiltinPlugins,
	removeMarketplaceSource,
	uninstallPlugin,
	updateMarketplaceSource,
} from "./step/plugins.ts";
export { removePath } from "./step/resource-install.ts";
export {
	type CreateStepAgentSessionOptions,
	type CreateStepAgentSessionServicesOptions,
	createStepAgentSession,
	createStepAgentSessionServices,
	type StepAgentSessionServices,
} from "./step/sdk.ts";
export { type StepRouteMode, type StepRouteRegion, stepSearchWebUrl } from "./step/search-web-tool.ts";
export {
	continueStepSession,
	createStepSessionListCache,
	createStepSessionManager,
	createStepSessionManagerFactory,
	forkStepSession,
	getStepDefaultSessionDir,
	isStepSessionManager,
	listAllStepSessions,
	listStepSessions,
	openStepSession,
	readSessionIndexListSeed,
	type StepOpenSessionOptions,
	type StepSessionListCache,
	type StepSessionListSeed,
	StepSessionManager,
	type StepSessionManagerFacade,
	type StepSessionManagerOptions,
	type StepSessionManagerWrapOptions,
	type StepSessionPathOptions,
	type StepSessionQueryOptions,
	wrapStepSessionManager,
} from "./step/session.ts";
export {
	createStepSettingsManager,
	decorateStepSettingsManager,
	normalizeStepToolSearchMode,
	STEP_TOOL_SEARCH_MODES,
	type StepSettings,
	type StepSettingsDecoratorOptions,
	type StepSettingsManager,
	type StepSettingsManagerCreateOptions,
	type StepSettingsPaths,
} from "./step/settings-manager.ts";
export { ensureStepShellPath } from "./step/shell-path.ts";
export {
	flushStderrDevLog,
	installProcessStderrDevLogCapture,
	setStderrDevLogStorageRootDirectory,
} from "./step/stderr-dev-log.ts";
export type {
	PiHarnessEvent,
	PiHarnessEventBridge,
	PiHarnessEventBridgeOptions,
	PiHarnessEventFrame,
	PiHarnessEventSource,
	PiHarnessInputCommand,
	PiHarnessInputOptions,
	ProtocolFrame,
	SdkStdioFrame,
	SdkStdioFrameKind,
	SdkStdioProtocolError,
	StepFrame,
	StepFrameKind,
	StepJsonValue,
	StepProtocolError,
} from "./step/stdio.ts";
export {
	createPiHarnessEventBridge,
	encodeFrame,
	encodeSdkStdioFrame,
	encodeStepStdioFrame,
	FrameDecoder,
	isSdkStdioFrame,
	isStepStdioFrame,
	SDK_STDIO_MAX_FRAME_BYTES,
	SDK_STDIO_PROTOCOL_NAME,
	SDK_STDIO_PROTOCOL_VERSION,
	SdkStdioFrameDecoder,
	SdkStdioProtocolViolation,
	STEP_LENGTH_PREFIX_BYTES,
	STEP_MAX_FRAME_BYTES,
	STEP_PROTOCOL_NAME,
	STEP_PROTOCOL_VERSION,
	StepStdioFrameDecoder,
	StepStdioProtocolViolation,
} from "./step/stdio.ts";
export { StepStdioHost, type StepStdioHostOptions } from "./step/stdio-host.ts";
export {
	applyStepCodeConfigDefaults,
	createStepCodeProviderInlineExtension,
	decorateStepCodeSettingsManager,
	hasConfiguredStepCodeCredential,
	loadStepCodeConfig,
	type StepCodeConfig,
} from "./step/stepcode-config.ts";
export {
	childRouteEnv,
	readSubagentRoute,
	type StepChildRoute,
	type StepChildRouteChoice,
	SUBAGENT_NO_STEP_ROUTE_ENV,
	SUBAGENT_SEARCH_URL_ENV,
	SUBAGENT_STEP_API_KEY_ENV,
	SUBAGENT_STEP_API_URL_ENV,
} from "./step/subagent-route.ts";
export {
	buildStepSystemPromptAppendix,
	STEP_APP_SYSTEM_PROMPT_PRODUCT,
} from "./step/system-prompt.ts";
export {
	classifyStepEndpoint,
	createStepLifecycleTelemetry,
	createStepModelRequestObserver,
	type StepLifecycleTelemetry,
	type StepLifecycleTelemetryHandlers,
	type StepLifecycleTelemetryOptions,
	type StepModelRequestEventName,
	type StepModelRequestObserverOptions,
	type StepPermissionApprovalTelemetry,
	type StepPermissionDecisionTelemetry,
	type StepTelemetryContextPatch,
	type StepTelemetryEventName,
	type StepTelemetryPrimitive,
	type StepTelemetryProperties,
	type StepTelemetryReporter,
	trackStepTelemetry,
} from "./step/telemetry.ts";
export {
	NOOP_OBSERVABILITY_PROVIDER,
	type StepObservabilityConfig,
	type StepObservabilityProvider,
	type TraceHeaderPolicy,
} from "./step/telemetry-contract.ts";
export {
	isKnownStepTelemetryEvent,
	STEP_TELEMETRY_EVENT_NAMES,
	STEP_TELEMETRY_EVENT_PROPERTY_NAMES,
	type StepTelemetryEventPayloads,
	type StepTelemetryKnownEventName,
} from "./step/telemetry-events.ts";
export {
	createStepSystemMetricsCollector,
	createStepTelemetryRuntime,
	installStepTelemetryCrashHandlers,
	readTelemetryEndpoint,
	redactTelemetryString,
	resolveStepTelemetrySettings,
	type StepResolvedTelemetrySettings,
	type StepSystemMetricsCollector,
	type StepSystemMetricsCollectorOptions,
	type StepTelemetryContext,
	type StepTelemetryCrashHandlers,
	type StepTelemetryDisabledReason,
	type StepTelemetryRecord,
	type StepTelemetryRuntime,
	type StepTelemetryRuntimeOptions,
	trackStepTelemetryCrash,
	trackStepTelemetryError,
} from "./step/telemetry-runtime.ts";
export { buildStepThemeOptions, runStepThemePrompt, type StepThemeOption } from "./step/theme-prompt.ts";
export { createStepToolProfile, type StepToolName, stepToolNames } from "./step/tool-profile.ts";
export { resolveStepTraceHeaderBaseUrls } from "./step/trace-headers.ts";
export { decodePlanUsage, PlanUsageController, resolvePlanUsageAccount } from "./step/usage/account.ts";
export { overviewDates, scanUsageOverview } from "./step/usage/activity.ts";
export type { StepUsageHost } from "./step/usage/commands.ts";
export type {
	AccountUsageState,
	PlanUsageSnapshot,
	UsageOverview,
	UsagePresentation,
	UsageStatus,
} from "./step/usage/types.ts";
export {
	classifyStepUsageEndpoint,
	createStepUsageObservabilityProvider,
	processStartAt,
	readInternalProviderHosts,
	resolveStepUsageClient,
	STEP_USAGE_TELEMETRY_EVENTS,
	type StepUsageClient,
	type StepUsageEndpointClassification,
	type StepUsageObservabilityOptions,
	type StepUsageObservabilityProvider,
	type StepUsageUserType,
	stepUsageLocalDay,
} from "./step/usage-telemetry.ts";
export {
	resolveStepCodeVersion,
	STEPCODE_BUILD_VERSION_ENV,
	STEPCODE_VERSION,
	STEPCODE_VERSION_OVERRIDE_ENV,
	type StepCodeVersion,
} from "./step/version.ts";
// Step product facade. It delegates lifecycle and input handling to pi.
export {
	createStepCode,
	type StepCode,
	type StepCodeSession,
} from "./stepcode-runtime.ts";
// Theme utilities for custom tools and extensions
export {
	detectTerminalBackgroundFromEnv,
	detectTerminalThemeForAuto,
	getAvailableThemes,
	getAvailableThemesWithPaths,
	getEditorTheme,
	getLanguageFromPath,
	getMarkdownTheme,
	getSelectListTheme,
	getSettingsListTheme,
	getThemeByName,
	highlightCode,
	initTheme,
	loadThemeFromPath,
	onThemeChange,
	PlainTheme,
	parseAutoThemeSetting,
	plainTheme,
	resolveThemeSetting,
	setRegisteredThemes,
	setTheme,
	setThemeStorageDir,
	stopThemeWatcher,
	type TerminalTheme,
	Theme,
	type ThemeColor,
	theme,
} from "./theme/theme.ts";
export { InteractiveThemeController } from "./theme/theme-controller.ts";
export { raceWithAbortSignal } from "./utils/abort.ts";
export { stripAnsi } from "./utils/ansi.ts";
export { getChangelogPath, getNewEntries, normalizeChangelogLinks, parseChangelog } from "./utils/changelog.ts";
// Clipboard utilities
export { copyToClipboard, readClipboardText } from "./utils/clipboard.ts";
export {
	cleanPastedPath,
	extensionForImageMimeType,
	isImageFilePath,
	isWindowsPath,
	readClipboardImage,
	readClipboardImagePath,
	wslPathToPosix,
} from "./utils/clipboard-image.ts";
// Shell utilities
export { parseFrontmatter, stripFrontmatter } from "./utils/frontmatter.ts";
export { parseGitUrl } from "./utils/git.ts";
export { gitRunEnv } from "./utils/git-env.ts";
export { convertToPng } from "./utils/image-convert.ts";
export { imageFileToContent } from "./utils/image-process.ts";
export {
	formatDimensionNote,
	type ResizedImage,
	resizeImage,
} from "./utils/image-resize.ts";
export { detectSupportedImageMimeTypeFromFile } from "./utils/mime.ts";
export { openBrowser } from "./utils/open-browser.ts";
export {
	armParentDeathGuard,
	type ParentDeathGuard,
	type ParentDeathGuardShutdown,
	shutdownParentDeathGuard,
} from "./utils/parent-death-guard.ts";
export { canonicalizePath, getCwdRelativePath, isLocalPath, resolvePath } from "./utils/paths.ts";
export { getPowerShellConfig, getShellConfig, killTrackedDetachedChildren } from "./utils/shell.ts";
export { loadAllHighlightLanguages } from "./utils/syntax-highlight.ts";
export { stripBom } from "./utils/text.ts";
export { formatElapsedTime } from "./utils/time.ts";
export { ensureTool, type ToolStatus } from "./utils/tools-manager.ts";
