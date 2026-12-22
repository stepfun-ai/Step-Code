/**
 * Step's permission presets layered on top of pi's native tool-call hook.
 *
 * The agent loop and tool executor remain pi-owned. This module only decides
 * whether a prepared call is allowed, needs a UI confirmation, or is blocked,
 * and schedules the optional autopilot continuation after a failed run.
 */

import path from "node:path";
import type { AgentMessage } from "@step-harness/agent-core";
import { type AssistantMessage, isRetryableAssistantError } from "@step-harness/providers";
import type {
	AgentEndEvent,
	ExtensionContext,
	ExtensionUIContext,
	ToolCallEvent,
	ToolCallEventResult,
} from "../core/extensions/types.ts";
import { normalizePath } from "../utils/paths.ts";
import { getShellConfig } from "../utils/shell.ts";
import { patchTargetPaths } from "./apply-patch.ts";

import { analyzeCommandPolicy, type CommandPolicyAnalysis } from "./command-policy.ts";
import { getThenRunCommand } from "./then-run.ts";
import { findOutsideWorkspacePaths, withOutsideWorkspaceLine } from "./workspace-boundary.ts";

export { containsDangerousLifecycleCommand, isDangerousCommand } from "./command-policy.ts";
export { OUTSIDE_WORKSPACE_REASON_PREFIX } from "./workspace-boundary.ts";

export type StepPermissionPresetId = "ask" | "approve-for-me" | "full-access";
export type StepPermissionMode = "confirm" | "auto";
export type StepNonInteractiveApproval = "allow" | "deny";
export type StepNonInteractiveDenial = "terminate" | "continue";
export type StepToolPermissionMode = "allow" | "confirm" | "deny";

export interface StepPermissionPreset {
	id: StepPermissionPresetId;
	label: string;
	description: string;
	mode: StepPermissionMode;
	nonInteractiveApproval: StepNonInteractiveApproval;
	autoResume: boolean;
	/**
	 * Full Access only: detected dangerous commands and commands whose analysis
	 * is incomplete run without confirmation. This flag is the entire behavioral
	 * difference between Approve for Me and Full Access; every other policy
	 * (ordinary approvals, per-tool overrides, unattended fallback) is shared.
	 */
	skipCommandPolicy?: boolean;
}

export const STEP_PERMISSION_PRESETS: readonly StepPermissionPreset[] = [
	{
		id: "ask",
		label: "Ask",
		description: "Ask before modifying files or running commands",
		mode: "confirm",
		nonInteractiveApproval: "deny",
		autoResume: false,
	},
	{
		id: "approve-for-me",
		label: "Approve for Me",
		description:
			"Routine actions run automatically; actions detected as potentially unsafe, writes outside the workspace and /tmp, and key decisions ask",
		mode: "auto",
		nonInteractiveApproval: "allow",
		autoResume: true,
	},
	{
		id: "full-access",
		label: "Full Access",
		description: "Every action runs without confirmation, including dangerous commands; trusted environments only",
		mode: "auto",
		nonInteractiveApproval: "allow",
		autoResume: true,
		skipCommandPolicy: true,
	},
];

const STEP_PERMISSION_PRESET_IDS = new Set<StepPermissionPresetId>(STEP_PERMISSION_PRESETS.map((preset) => preset.id));

/** Tools which do not mutate the workspace or start an external process. */
const READ_ONLY_TOOLS = new Set([
	"list_directory",
	"find_files",
	"search_files",
	"search_web",
	"read_file",
	"find_tools",
	"clarify_user",
	// Keep native names safe when a caller explicitly enables a native tool.
	"ls",
	"find",
	"grep",
	"read",
]);

const WRITE_OR_EXECUTE_TOOLS = new Set([
	"write_file",
	"edit_file",
	"apply_patch",
	"run_command",
	"write",
	"edit",
	"bash",
	"powershell",
	"user_bash",
]);

/** Tools whose `path` input names the file they create or modify. */
const FILE_WRITE_TOOLS = new Set(["write_file", "edit_file", "write", "edit"]);

/** Backoff shared with the previous Step gateway host (5s, 15s, 45s, 2m, 5m). */
const DEFAULT_AUTO_RESUME_DELAYS_MS = [5_000, 15_000, 45_000, 120_000, 300_000] as const;
/** Unattended continuations are deliberately capped even when the ladder is extended. */
export const MAX_AUTO_RESUME_ATTEMPTS = 3;

export interface StepPermissionState {
	preset: StepPermissionPresetId;
	mode: StepPermissionMode;
	nonInteractiveApproval: StepNonInteractiveApproval;
	autoResume: boolean;
	/**
	 * True when nothing selected this policy: no CLI flag, no `STEP_*` env var,
	 * no persisted or trusted-project preset. Only the interactive default is
	 * permissive, so a run without a UI must not inherit it.
	 */
	defaulted?: boolean;
	/**
	 * Full Access only: dangerous-command and incomplete-analysis gates no
	 * longer confirm or deny. Always accompanied by an acknowledged risk
	 * confirmation (see confirmFullAccessRisk); never set by a default.
	 */
	skipCommandPolicy?: boolean;
	/** Per-tool policy overrides supplied by the StepCode or an embedding host. */
	toolOverrides?: Readonly<Record<string, StepToolPermissionMode>>;
}

export interface StepToolDecision {
	action: "allow" | "confirm" | "deny";
	hazardous: boolean;
	/** Analysis uncertainty requires a human decision without claiming a dangerous rule matched. */
	analysisIncomplete?: true;
	/** Machine-readable reason for an incomplete command analysis. */
	analysisReason?: string;
	/**
	 * Write targets outside the writable roots. The reason then carries an
	 * `Outside the workspace: …` line (OUTSIDE_WORKSPACE_REASON_PREFIX).
	 */
	outsideWorkspace?: readonly string[];
	reason: string;
}

/** Where a call runs and which directories it may write without confirmation. */
export interface StepWorkspaceBoundaryContext {
	/** Session working directory; relative paths and the workspace root resolve from it. */
	cwd: string;
	/** Writable directories beyond the workspace, its git worktrees, and the temp directories. */
	additionalWritableRoots?: readonly string[];
}

export interface StepPermissionControllerOptions {
	/** Shell settings used by the command tool; resolved at the same product boundary. */
	shellContext?: () => ShellExecutionContext;
	initialPreset?: StepPermissionPresetId;
	/** Explicit approval mode (CLI `--approval-mode` takes precedence over env). */
	approvalMode?: StepPermissionMode;
	/** Fallback for confirmation requests when no interactive UI exists. */
	nonInteractiveApproval?: StepNonInteractiveApproval;
	/**
	 * What an unapprovable confirmation does to an unattended run: `terminate`
	 * (default) ends the run after the blocked batch, `continue` reports the
	 * block as a failed tool result and lets the agent keep working. The command
	 * itself is never executed either way.
	 */
	nonInteractiveDenial?: StepNonInteractiveDenial;
	/** Enables the bounded continuation ladder when the mode permits it. */
	autoResume?: boolean;
	/** Per-tool overrides (CLI `--tool-override` is merged here). */
	toolOverrides?: Record<string, StepToolPermissionMode>;
	/** Extra writable directories for the Approve for Me workspace boundary. No UI sets this yet. */
	additionalWritableRoots?: readonly string[];
	env?: Record<string, string | undefined>;
}

interface ShellExecutionContext {
	shellPath?: string;
	commandPrefix?: string;
}

export function getStepPermissionPreset(id: string | undefined): StepPermissionPreset | undefined {
	const normalized = normalizeStepPermissionPresetId(id);
	if (!normalized || !STEP_PERMISSION_PRESET_IDS.has(normalized)) return undefined;
	return STEP_PERMISSION_PRESETS.find((preset) => preset.id === normalized);
}

/**
 * Normalize the mode vocabulary used by older Step clients and pi hosts.
 * The retired read-only tier maps onto Ask, the strongest remaining tier.
 */
export function normalizeStepPermissionPresetId(value: string | undefined): StepPermissionPresetId | undefined {
	switch (value?.trim().toLowerCase()) {
		case "ask":
		case "confirm":
			return "ask";
		case "approve-for-me":
		case "approve":
		case "approveforme":
			return "approve-for-me";
		// Retired tiers require the user to choose a new permission tier.
		case "bypass":
		case "auto":
		case "autopilot":
		case "bypasspermissions":
			return "ask";
		case "full-access":
		case "fullaccess":
		case "full":
		case "yolo":
		case "never-ask":
			return "full-access";
		// The retired Read Only tier degrades to Ask rather than to a tier that
		// would silently execute writes.
		case "read-only":
		case "readonly":
		case "strict":
		case "plan":
			return "ask";
		default:
			return undefined;
	}
}

/** Normalize the low-level approval-mode vocabulary used by Step runtime options. */
export function normalizeStepPermissionMode(value: string | undefined): StepPermissionMode | undefined {
	switch (value?.trim().toLowerCase()) {
		case "confirm":
		case "ask":
		case "default":
		case "acceptedits":
		// Retired with the read-only tier; treated as the nearest remaining tier.
		case "strict":
		case "read-only":
		case "readonly":
		case "plan":
			return "confirm";
		case "auto":
		case "bypass":
		case "bypasspermissions":
			return "auto";
		default:
			return undefined;
	}
}

/** Resolve an initial product preset without changing pi's settings format. */
export function resolveInitialStepPermissionPreset(
	options: StepPermissionControllerOptions = {},
): StepPermissionPresetId {
	return resolveStepPermissionPresetWithProvenance(options).preset;
}

interface ResolvedStepPermissionPreset {
	preset: StepPermissionPresetId;
	/** True only for the final fallback, where nothing selected a policy. */
	defaulted: boolean;
}

function resolveStepPermissionPresetWithProvenance(
	options: StepPermissionControllerOptions = {},
): ResolvedStepPermissionPreset {
	if (options.initialPreset && getStepPermissionPreset(options.initialPreset)) {
		return { preset: getStepPermissionPreset(options.initialPreset)!.id, defaulted: false };
	}

	const env = options.env ?? process.env;
	// `STEP_APPROVAL_MODE` is the explicit low-level override. Preserve the
	// existing preset-first behavior for the older `STEP_PERMISSION_MODE` alias.
	const explicitMode = options.approvalMode ?? normalizeStepPermissionMode(env.STEP_APPROVAL_MODE);
	if (explicitMode) {
		// Low-level modes select Approve for Me at most: Full Access is only
		// reachable through an explicit preset id, because it additionally
		// requires the risk acknowledgment.
		if (explicitMode === "auto") return { preset: "approve-for-me", defaulted: false };
		return { preset: "ask", defaulted: false };
	}
	const explicitPreset = env.STEP_PERMISSION_PRESET?.trim().toLowerCase();
	const normalizedExplicitPreset = normalizeStepPermissionPresetId(explicitPreset);
	if (normalizedExplicitPreset) {
		return {
			preset: normalizedExplicitPreset,
			defaulted: false,
		};
	}

	const mode = env.STEP_PERMISSION_MODE?.trim().toLowerCase();
	if (mode === "strict" || mode === "read-only" || mode === "readonly" || mode === "plan") {
		return { preset: "ask", defaulted: false };
	}
	if (mode === "auto" || mode === "bypass" || mode === "bypasspermissions") {
		return { preset: "ask", defaulted: false };
	}
	if (mode === "confirm" || mode === "ask") return { preset: "ask", defaulted: false };
	if (isTruthy(env.STEP_AUTOPILOT)) {
		return { preset: "ask", defaulted: false };
	}
	// Default to Approve for Me: routine tools run without approval prompts.
	// Explicit CLI flags, STEP_* env vars, and any persisted preset are all
	// resolved above this line, so they continue to override the default.
	// Dangerous commands (see decideStepToolCall / isDangerousCommand) still
	// require confirmation, and a run with no UI refuses the defaulted policy
	// outright (see StepPermissionController.handleToolCall).
	return { preset: "approve-for-me", defaulted: true };
}

export function stepPermissionStateForPreset(presetId: StepPermissionPresetId): StepPermissionState {
	const preset = getStepPermissionPreset(presetId) ?? STEP_PERMISSION_PRESETS[0]!;
	return {
		preset: preset.id,
		mode: preset.mode,
		nonInteractiveApproval: preset.nonInteractiveApproval,
		autoResume: preset.autoResume,
		...(preset.skipCommandPolicy ? { skipCommandPolicy: true } : {}),
	};
}

/** Auto-resume is meaningful only when ordinary confirmations can run unattended. */
export function normalizeAutoResume(
	mode: StepPermissionMode,
	nonInteractiveApproval: StepNonInteractiveApproval,
	autoResume: boolean | undefined,
): boolean {
	return mode === "auto" && nonInteractiveApproval === "allow" && autoResume === true;
}

/**
 * Both automatic tiers enable model-error continuation by default. Explicit
 * options or STEP_AUTO_RESUME can disable it; this never selects a permission tier.
 */
export function resolveAutoResumeRequest(options: StepPermissionControllerOptions = {}): boolean {
	const env = options.env ?? process.env;
	return options.autoResume ?? (env.STEP_AUTO_RESUME?.trim() ? isTruthy(env.STEP_AUTO_RESUME) : true);
}

/**
 * Resolve the complete policy triple. The old Step runtime accepted the mode,
 * non-interactive fallback, and auto-resume flag independently; keep that
 * expressiveness while exposing the nearest preset for the TUI footer.
 */
export function resolveInitialStepPermissionState(options: StepPermissionControllerOptions = {}): StepPermissionState {
	const env = options.env ?? process.env;
	const presetResolution = resolveStepPermissionPresetWithProvenance(options);
	const preset = stepPermissionStateForPreset(presetResolution.preset);
	const mode = options.approvalMode ?? normalizeStepPermissionMode(env.STEP_APPROVAL_MODE);
	const rawNonInteractive =
		options.nonInteractiveApproval ??
		(env.STEP_NON_INTERACTIVE_APPROVAL ?? env.STEP_NONINTERACTIVE_APPROVAL)?.trim().toLowerCase();
	const nonInteractiveApproval: StepNonInteractiveApproval =
		rawNonInteractive === "allow" || rawNonInteractive === "deny" ? rawNonInteractive : preset.nonInteractiveApproval;
	const effectiveMode = mode ?? preset.mode;
	const requestedAutoResume = resolveAutoResumeRequest(options);
	const autoResume = normalizeAutoResume(effectiveMode, nonInteractiveApproval, requestedAutoResume);
	const resolved: StepPermissionState = {
		preset: preset.preset,
		mode: effectiveMode,
		nonInteractiveApproval,
		autoResume,
		...(preset.skipCommandPolicy ? { skipCommandPolicy: true } : {}),
	};
	// Approve for Me and Full Access share the (mode, approval, resume) triple,
	// so skipCommandPolicy must participate in the relabeling match; otherwise a
	// Full Access state with a requested auto-resume (or an explicit unattended
	// deny) would be renamed to Approve for Me while still skipping the command
	// policy, and the footer would understate the active tier. The mode-only
	// fallback keeps the legacy mixed-triple relabeling, still tier-aware.
	const matchingPreset =
		STEP_PERMISSION_PRESETS.find(
			(candidate) =>
				candidate.mode === resolved.mode &&
				candidate.nonInteractiveApproval === resolved.nonInteractiveApproval &&
				candidate.autoResume === resolved.autoResume &&
				(candidate.skipCommandPolicy ?? false) === (resolved.skipCommandPolicy ?? false),
		) ??
		STEP_PERMISSION_PRESETS.find(
			(candidate) =>
				candidate.mode === resolved.mode &&
				(candidate.skipCommandPolicy ?? false) === (resolved.skipCommandPolicy ?? false),
		);
	if (matchingPreset) resolved.preset = matchingPreset.id;
	// Only a grant counts as configuring the policy. An explicit `deny` asks for
	// less access, so it must not move the policy out of the defaulted bucket and
	// re-enable the permissive default.
	if (presetResolution.defaulted && mode === undefined && rawNonInteractive !== "allow") {
		resolved.defaulted = true;
	}
	if (options.toolOverrides && Object.keys(options.toolOverrides).length > 0) {
		resolved.toolOverrides = cloneToolOverrides(options.toolOverrides);
	}
	return resolved;
}

const DECISION_RANK = { allow: 0, confirm: 1, deny: 2 } as const;

/**
 * A then_run command is an embedded run_command call: the fused call takes the
 * stricter of the two decisions, and a confirmation names the command because
 * the dialog's input summary may clip it behind a large file payload.
 */
function combineThenRunDecisions(
	mutation: StepToolDecision,
	verification: StepToolDecision,
	command: string,
): StepToolDecision {
	const flagged = (decision: StepToolDecision) => decision.hazardous || decision.analysisIncomplete === true;
	const verificationRank = DECISION_RANK[verification.action];
	const mutationRank = DECISION_RANK[mutation.action];
	const verificationLeads =
		verificationRank > mutationRank ||
		(verificationRank === mutationRank && flagged(verification) && !flagged(mutation));
	const lead = verificationLeads ? verification : mutation;
	const baseReason = verificationLeads ? `then_run (run_command): ${verification.reason}` : mutation.reason;
	const reason = lead.action === "confirm" ? `${baseReason}\nthen_run: ${command}` : baseReason;
	// Both halves' out-of-workspace targets are named, whichever half leads.
	const outside = [...new Set([...(mutation.outsideWorkspace ?? []), ...(verification.outsideWorkspace ?? [])])];
	return {
		action: lead.action,
		hazardous: mutation.hazardous || verification.hazardous,
		...(mutation.analysisIncomplete || verification.analysisIncomplete ? { analysisIncomplete: true as const } : {}),
		...(outside.length > 0 && lead.action === "confirm" ? { outsideWorkspace: outside } : {}),
		reason: outside.length > 0 && lead.action === "confirm" ? withOutsideWorkspaceLine(reason, outside) : reason,
	};
}

/**
 * Make a path absolute against `cwd` the way the file tools do (`~`, `@`,
 * Unicode spaces), without lexical `..` normalization: the boundary check
 * must resolve each component through symlinks before stepping out of it.
 */
function absoluteToolPath(value: string, cwd: string): string {
	const normalized = normalizePath(value, { normalizeUnicodeSpaces: true, stripAtPrefix: true });
	if (path.isAbsolute(normalized)) return normalized;
	return cwd.endsWith(path.sep) ? `${cwd}${normalized}` : `${cwd}${path.sep}${normalized}`;
}

/**
 * Decide a tool call without involving the terminal. This is intentionally
 * conservative for unknown tools: ask mode confirms them, Approve for Me
 * permits them unless the call is hazardous, its analysis is incomplete, or it
 * writes outside the workspace, and Full Access permits everything (see
 * skipCommandPolicy).
 *
 * `workspace` names the session working directory; it defaults to the process
 * directory for callers that predate the workspace boundary.
 */
export function decideStepToolCall(
	toolName: string,
	input: Record<string, unknown>,
	state: StepPermissionState,
	overrides: Readonly<Record<string, StepToolPermissionMode>> | undefined = state.toolOverrides,
	shellContext?: ShellExecutionContext,
	workspace: StepWorkspaceBoundaryContext = { cwd: process.cwd() },
): StepToolDecision {
	const thenRun = getThenRunCommand(toolName, input);
	if (thenRun !== undefined) {
		const { then_run: _thenRun, ...mutationInput } = input;
		const mutation = decideStepToolCall(toolName, mutationInput, state, overrides, shellContext, workspace);
		// then_run uses the initial working directory, like a run_command without `cwd`.
		const verification = decideStepToolCall(
			"run_command",
			{ command: thenRun },
			state,
			overrides,
			shellContext,
			workspace,
		);
		return combineThenRunDecisions(mutation, verification, thenRun);
	}
	const normalizedName = toolName.trim().toLowerCase();
	const command = extractCommand(input);
	// run_command's own `cwd` input changes where relative write targets land.
	const commandCwd =
		normalizedName === "run_command" && typeof input.cwd === "string" && input.cwd.trim()
			? absoluteToolPath(input.cwd, workspace.cwd)
			: workspace.cwd;
	let analysis: CommandPolicyAnalysis | undefined;
	if (command !== undefined) {
		try {
			const shell = normalizedName === "powershell" ? "powershell" : getShellConfig(shellContext?.shellPath).shell;
			const name = shell.split(/[\\/]/u).at(-1)?.toLowerCase();
			const prefix =
				normalizedName === "powershell" || (normalizedName === "run_command" && input.run_in_background === true)
					? undefined
					: shellContext?.commandPrefix;
			const script = prefix ? `${prefix}\n${command}` : command;
			analysis = analyzeCommandPolicy(script, name === "bash" || name === "bash.exe" ? "bash" : "unsupported", {
				cwd: commandCwd,
			});
		} catch {
			analysis = { kind: "unresolved", reason: "shell-configuration" };
		}
	}
	const commandRule = analysis?.kind === "matched" ? analysis.ruleId : undefined;
	const override = findToolOverride(normalizedName, overrides);
	// Full Access only: the dangerous-command and incomplete-analysis gates are
	// the sole difference from Approve for Me, so they are skipped together.
	// Explicit per-tool denials are user-configured blocks, not confirmations,
	// and still apply below.
	const enforceCommandPolicy = state.skipCommandPolicy !== true;

	if (override === "deny") {
		return {
			action: "deny",
			hazardous: commandRule !== undefined,
			reason: `Policy override for ${toolName}: deny`,
		};
	}

	if (commandRule && enforceCommandPolicy) {
		return {
			action: "confirm",
			hazardous: true,
			reason: `Dangerous command requires confirmation (${commandRule}): ${summarizeToolInput(toolName, input)}`,
		};
	}

	if (analysis?.kind === "unresolved" && enforceCommandPolicy) {
		return {
			action: "confirm",
			hazardous: false,
			analysisIncomplete: true,
			analysisReason: analysis.reason,
			reason: `Shell command could not be fully analyzed (${analysis.reason}); explicit approval is required.`,
		};
	}

	// Workspace boundary: in Approve for Me a write
	// outside the writable roots needs a person; in Ask the confirmation names
	// it. Full Access skips it together with the command gates above. It runs
	// before per-tool overrides so an `allow` override cannot widen it.
	const outsideWorkspace = enforceCommandPolicy
		? findOutsideWorkspacePaths(writeTargets(normalizedName, input, workspace.cwd, analysis), {
				workspace: workspace.cwd,
				...(workspace.additionalWritableRoots
					? { additionalWritableRoots: workspace.additionalWritableRoots }
					: {}),
			})
		: [];
	if (outsideWorkspace.length > 0) {
		const base =
			state.mode === "auto"
				? `${toolName} writes outside the workspace; explicit approval is required.`
				: `${toolName} can modify the workspace or execute a command`;
		return {
			action: "confirm",
			hazardous: false,
			outsideWorkspace,
			reason: withOutsideWorkspaceLine(base, outsideWorkspace),
		};
	}

	if (override) {
		return {
			action: override,
			hazardous: false,
			reason: `Policy override for ${toolName}: ${override}`,
		};
	}

	const mutating = WRITE_OR_EXECUTE_TOOLS.has(normalizedName) || !READ_ONLY_TOOLS.has(normalizedName);
	if (state.mode === "auto") {
		return {
			action: "allow",
			hazardous: false,
			reason: "Automatic approval mode is enabled",
		};
	}
	if (!mutating) {
		return {
			action: "allow",
			hazardous: false,
			reason: "Read-only tool",
		};
	}
	return {
		action: "confirm",
		hazardous: false,
		reason: `${toolName} can modify the workspace or execute a command`,
	};
}

/**
 * Locations a call writes, as far as the permission layer can see: a file
 * tool's `path`, or the statically detected targets of an analyzed command.
 */
function writeTargets(
	toolName: string,
	input: Record<string, unknown>,
	cwd: string,
	analysis: CommandPolicyAnalysis | undefined,
): string[] {
	// A patch names its files in the text, so its targets come from the same parser the executor
	// uses. Text that does not parse changes nothing, and the executor refuses it.
	if (toolName === "apply_patch") {
		return (patchTargetPaths(input.input) ?? []).map((target) => absoluteToolPath(target, cwd));
	}
	if (FILE_WRITE_TOOLS.has(toolName)) {
		const target = input.path;
		return typeof target === "string" && target.trim() ? [absoluteToolPath(target, cwd)] : [];
	}
	return analysis?.kind === "ordinary" ? (analysis.writeTargets ?? []) : [];
}

/** Why a tool call cannot fall back to unattended approval. */
interface UnattendedCause {
	/** The policy explicitly refuses unattended approvals. */
	refused: boolean;
	/** Nothing selected a policy, so only the permissive default applies. */
	unconfigured: boolean;
}

/** Mutable policy state used by the Step extension instance for one session. */
export class StepPermissionController {
	private state: StepPermissionState;
	private toolOverrides: Record<string, StepToolPermissionMode>;
	private readonly shellContext: () => ShellExecutionContext;
	private readonly nonInteractiveDenial: StepNonInteractiveDenial;
	private readonly additionalWritableRoots: readonly string[] | undefined;

	constructor(options: StepPermissionControllerOptions = {}) {
		this.shellContext = options.shellContext ?? (() => ({}));
		this.additionalWritableRoots = options.additionalWritableRoots ? [...options.additionalWritableRoots] : undefined;
		this.state = resolveInitialStepPermissionState(options);
		this.toolOverrides = cloneToolOverrides(options.toolOverrides ?? {});
		this.nonInteractiveDenial = resolveNonInteractiveDenial(options);
		if (Object.keys(this.toolOverrides).length > 0) this.state.toolOverrides = { ...this.toolOverrides };
	}

	getState(): StepPermissionState {
		return {
			...this.state,
			...(Object.keys(this.toolOverrides).length > 0 ? { toolOverrides: { ...this.toolOverrides } } : {}),
		};
	}

	setPreset(presetId: string): StepPermissionState | undefined {
		const preset = getStepPermissionPreset(presetId);
		if (!preset) return undefined;
		const next = stepPermissionStateForPreset(preset.id);
		// A deliberate tier selection uses its defaults, rather than carrying
		// the disabled autoResume field saved by an older Ask/Bypass preset.
		this.state = next;
		return this.getState();
	}

	cycle(): StepPermissionState {
		return this.setPreset(this.nextPresetId())!;
	}

	/** The preset `cycle()` would move to, without applying it. */
	nextPresetId(): StepPermissionPresetId {
		const index = STEP_PERMISSION_PRESETS.findIndex((preset) => preset.id === this.state.preset);
		return STEP_PERMISSION_PRESETS[(index + 1) % STEP_PERMISSION_PRESETS.length]!.id;
	}

	/**
	 * Decide a call the way `handleToolCall` will decide it.
	 *
	 * `hasUI` has to be supplied by the caller, because the effective policy
	 * differs without a terminal (see unattendedCause). A caller that omits it
	 * asks for the interactive policy. `cwd` is the session working directory
	 * the workspace boundary is measured from.
	 */
	decide(toolName: string, input: Record<string, unknown>, hasUI = true, cwd = process.cwd()): StepToolDecision {
		const cause = this.unattendedCause(hasUI);
		return decideStepToolCall(
			toolName,
			input,
			this.effectiveState(cause),
			this.toolOverrides,
			this.shellContext(),
			this.workspace(cwd),
		);
	}

	private workspace(cwd: string): StepWorkspaceBoundaryContext {
		return this.additionalWritableRoots ? { cwd, additionalWritableRoots: this.additionalWritableRoots } : { cwd };
	}

	getOverrides(): Record<string, StepToolPermissionMode> {
		return { ...this.toolOverrides };
	}

	setOverride(toolName: string, mode: StepToolPermissionMode): void {
		const normalizedName = toolName.trim();
		if (!normalizedName || (mode !== "allow" && mode !== "confirm" && mode !== "deny")) return;
		this.toolOverrides[normalizedName.toLowerCase()] = mode;
		this.state.toolOverrides = { ...this.toolOverrides };
	}

	clearOverride(toolName: string): void {
		delete this.toolOverrides[toolName.trim().toLowerCase()];
		if (Object.keys(this.toolOverrides).length === 0) delete this.state.toolOverrides;
		else this.state.toolOverrides = { ...this.toolOverrides };
	}

	/**
	 * Why a call may not run unattended. Two cases qualify:
	 *
	 *   - nothing selected the policy at all, so the call would inherit the
	 *     interactive Approve for Me default with nobody watching;
	 *   - the caller explicitly refused unattended approvals.
	 *
	 * Feedback issue-287bfff1a5fe7668.
	 */
	private unattendedCause(hasUI: boolean): UnattendedCause {
		if (hasUI) return { refused: false, unconfigured: false };
		return {
			refused: this.state.nonInteractiveApproval === "deny",
			unconfigured: this.state.defaulted === true,
		};
	}

	/**
	 * The policy one call is actually decided under.
	 *
	 * An unattended cause needs the mode downgraded rather than just the no-UI
	 * fallback consulted, because `auto` decides every call as `allow` and
	 * returns before the fallback is reached. Without this,
	 * `--non-interactive-approval deny` silently does nothing. Only `auto` needs
	 * it: `confirm` already routes through the fallback with its own reason.
	 */
	private effectiveState(cause: UnattendedCause): StepPermissionState {
		if (this.state.mode !== "auto" || !(cause.refused || cause.unconfigured)) return this.state;
		return { ...this.state, mode: "confirm", nonInteractiveApproval: "deny" };
	}

	/** Apply the policy through Pi's before-tool-call result contract. */
	async handleToolCall(
		event: ToolCallEvent,
		context: ExtensionContext,
		onDecision?: (decision: Readonly<StepToolDecision>) => void,
	): Promise<ToolCallEventResult | undefined> {
		const input = event.input;
		const cause = this.unattendedCause(context.hasUI);
		const state = this.effectiveState(cause);
		// Embedders and tests may hand a partial context; fall back to the process directory.
		const cwd = typeof context.cwd === "string" && context.cwd ? context.cwd : process.cwd();
		const decision = decideStepToolCall(
			event.toolName,
			input,
			state,
			this.toolOverrides,
			this.shellContext(),
			this.workspace(cwd),
		);
		try {
			onDecision?.(decision);
		} catch {
			// A diagnostic observer must never change approval or execution behavior.
		}
		if (decision.action === "allow") return undefined;

		if (decision.action === "deny") {
			return { block: true, terminate: true, reason: decision.reason, blockedBy: "permission_rule" };
		}

		if (!context.hasUI) {
			// Match the old Step policy: an explicit non-interactive `allow` can
			// approve an ordinary confirmation once, while hazardous commands always
			// fail closed. The default remains deny.
			if (!decision.hazardous && !decision.analysisIncomplete && state.nonInteractiveApproval === "allow")
				return undefined;
			// Opt-in recovery: the call stays blocked, but the block is reported as
			// a failed tool result instead of ending the run, so the agent can take
			// a safer route. Explicit `deny` decisions above keep terminating.
			if (this.nonInteractiveDenial === "continue" && !isEnvironmentAnalysisFailure(decision)) {
				return { block: true, reason: formatDenialRecoveryReason(decision, cause), blockedBy: "no_approver" };
			}
			return {
				block: true,
				terminate: true,
				reason: formatUnattendedBlockReason(decision, cause),
				blockedBy: "no_approver",
			};
		}

		const approved = await context.ui.confirm(
			`${decision.hazardous ? "Dangerous" : "Approve"} ${event.toolName} [${event.toolCallId.slice(-8)}]`,
			`Call: ${event.toolCallId}\n${decision.reason}\n\n${summarizeToolInput(event.toolName, input)}\n\nBatch calls may ask separately\nbefore approved tools begin running.`,
			{ signal: context.signal, overlay: true, mirror: true, toolCallId: event.toolCallId },
		);
		if (approved) return undefined;
		// `user`: someone saw the prompt and refused it, which the trace records as a denial.
		return { block: true, reason: `Tool call denied: ${event.toolName}`, blockedBy: "user" };
	}
}

/**
 * Explain a block that happened without a UI, and say how to permit it.
 *
 * The three cases need different advice. A hazardous command is never permitted
 * unattended, so pointing at `--approval-mode auto` there would be wrong: it
 * still confirms. Otherwise the caller either configured no policy at all or
 * configured one that refuses unattended approvals, and each has its own
 * shortest way out.
 */
function formatUnattendedBlockReason(decision: StepToolDecision, cause: UnattendedCause): string {
	if (decision.analysisIncomplete) {
		return (
			decision.reason +
			" No interactive approval is available. Use a supported literal command or review it in an interactive session."
		);
	}
	if (decision.hazardous) {
		return (
			`${decision.reason} (no interactive approval is available). Dangerous commands always require ` +
			"interactive confirmation; no flag or preset overrides that. Run it in an interactive session."
		);
	}
	// A policy that refuses unattended approvals is a deliberate setting, so say
	// that rather than "nothing is configured" — the caller already knows what
	// they chose and needs the way back, not a description of an empty config.
	if (cause.refused) {
		return (
			`${decision.reason} (no interactive approval is available, and this run's policy denies unattended ` +
			`approvals). Permit them with --non-interactive-approval allow or --approval-mode auto.`
		);
	}
	if (cause.unconfigured) {
		return (
			`${decision.reason} (no interactive approval is available and no permission preset is configured). ` +
			`Permit unattended writes with --non-interactive-approval allow or --approval-mode auto.`
		);
	}
	return `${decision.reason} (no interactive approval is available).`;
}

/**
 * These failures describe the execution environment rather than the submitted
 * command. Letting the model retry cannot make an unsupported or missing shell
 * analyzable, so an unattended run must terminate and surface the diagnosis.
 */
function isEnvironmentAnalysisFailure(decision: StepToolDecision): boolean {
	return decision.analysisReason === "unsupported-shell" || decision.analysisReason === "shell-configuration";
}

/**
 * Explain a non-terminating unattended block to the model.
 *
 * The audience differs from formatUnattendedBlockReason: recovery mode feeds
 * this text back as a failed tool result, so it needs "what to do instead"
 * guidance rather than CLI flags the model cannot change.
 */
function formatDenialRecoveryReason(decision: StepToolDecision, cause: UnattendedCause): string {
	const hint = formatUnattendedRecoveryHint(decision, cause);
	return [
		`${decision.reason} No interactive approval is available in this run, so the call was not executed.`,
		hint,
		"Do not retry it verbatim; use a safer equivalent or continue the task without it.",
	]
		.filter(Boolean)
		.join(" ");
}

function formatUnattendedRecoveryHint(decision: StepToolDecision, cause: UnattendedCause): string {
	if (decision.analysisIncomplete || decision.hazardous) return "";
	if (cause.refused) {
		return "Permit ordinary unattended approvals with --non-interactive-approval allow or --approval-mode auto.";
	}
	if (cause.unconfigured) {
		return "Configure a permission preset, or permit unattended writes with --non-interactive-approval allow or --approval-mode auto.";
	}
	return "";
}

/** Resolve the unattended denial outcome from options, then the environment. */
function resolveNonInteractiveDenial(options: StepPermissionControllerOptions): StepNonInteractiveDenial {
	if (options.nonInteractiveDenial === "terminate" || options.nonInteractiveDenial === "continue") {
		return options.nonInteractiveDenial;
	}
	const env = options.env ?? process.env;
	return env.STEP_NON_INTERACTIVE_DENIAL?.trim().toLowerCase() === "continue" ? "continue" : "terminate";
}

function cloneToolOverrides(overrides: Record<string, StepToolPermissionMode>): Record<string, StepToolPermissionMode> {
	const result: Record<string, StepToolPermissionMode> = {};
	for (const [name, mode] of Object.entries(overrides)) {
		const normalizedName = name.trim().toLowerCase();
		if (!normalizedName || (mode !== "allow" && mode !== "confirm" && mode !== "deny")) continue;
		result[normalizedName] = mode;
	}
	return result;
}

function findToolOverride(
	toolName: string,
	overrides: Readonly<Record<string, StepToolPermissionMode>> | undefined,
): StepToolPermissionMode | undefined {
	if (!overrides) return undefined;
	const direct = overrides[toolName];
	if (direct === "allow" || direct === "confirm" || direct === "deny") return direct;
	return undefined;
}

function extractCommand(input: Record<string, unknown>): string | undefined {
	for (const key of ["command", "cmd", "script"]) {
		const value = input[key];
		if (typeof value === "string") return value;
	}
	return undefined;
}

function summarizeToolInput(toolName: string, input: Record<string, unknown>): string {
	// A patch is mostly file content; the confirmation names the files it changes instead.
	const patched = toolName === "apply_patch" ? patchTargetPaths(input.input) : undefined;
	if (patched !== undefined) {
		const listed =
			patched.length > 3 ? `${patched.slice(0, 3).join(", ")} +${patched.length - 3} more` : patched.join(", ");
		return patched.length === 0 ? toolName : `${toolName} ${listed}`;
	}
	const serialized = Object.entries(input)
		.map(([key, value]) => `${key}=${typeof value === "string" ? value : JSON.stringify(value)}`)
		.join(" ");
	const compact = serialized
		.replace(/[\r\n\t]+/gu, " ")
		.replace(/ +/gu, " ")
		.trim();
	const clipped = compact.length > 240 ? `${compact.slice(0, 237)}...` : compact;
	return clipped.length > 0 ? `${toolName} ${clipped}` : toolName;
}

function isTruthy(value: string | undefined): boolean {
	if (!value) return false;
	return value === "1" || value.toLowerCase() === "true" || value.toLowerCase() === "yes";
}

export interface StepAutoResumeControllerOptions {
	isEnabled: () => boolean;
	canResume: () => boolean;
	resume: (prompt: string) => void | Promise<void>;
	announce?: (message: string) => void;
	/** Product telemetry projection; receives no provider error text. */
	onTelemetry?: (event: StepAutoResumeTelemetry) => void;
	delaysMs?: readonly number[];
	setTimer?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
	clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
}

export interface StepAutoResumeTelemetry {
	outcome: "resumed" | "gave_up";
	trigger: string;
	probeStatus: string;
	probeAttempts: number;
	consecutiveResumes: number;
	giveUpReason: string;
}

/**
 * Bounded, abortable continuation scheduler for Step's auto-resume tier.
 * Pi's own retry loop runs first; this controller handles a final settled
 * transport/model failure and resumes with a context-aware instruction.
 */
export class StepAutoResumeController {
	private readonly options: Required<Pick<StepAutoResumeControllerOptions, "isEnabled" | "canResume" | "resume">> &
		Omit<StepAutoResumeControllerOptions, "isEnabled" | "canResume" | "resume">;
	private readonly delaysMs: readonly number[];
	private readonly setTimer: NonNullable<StepAutoResumeControllerOptions["setTimer"]>;
	private readonly clearTimer: NonNullable<StepAutoResumeControllerOptions["clearTimer"]>;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private generation = 0;
	private attempts = 0;
	private lastFailure = "";

	constructor(options: StepAutoResumeControllerOptions) {
		this.options = options;
		this.delaysMs = options.delaysMs ?? DEFAULT_AUTO_RESUME_DELAYS_MS;
		this.setTimer = options.setTimer ?? ((callback, delayMs) => setTimeout(callback, delayMs));
		this.clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer));
	}

	/**
	 * Remember a retryable failure for `handleAgentSettled`, or end the series.
	 *
	 * A repeated failure does not end the series on its own. Everything kept here
	 * passed `isRetryableAssistantError` — transient transport, server and throttle
	 * failures — so identical text on the next attempt means an outage still going
	 * ("Connection error." every time), and stopping on it made the ladder's later
	 * steps unreachable during the one failure they exist for. The resume cap, the
	 * user's own input and `retry.maxElapsedMs` bound the series.
	 */
	handleAgentEnd(event: AgentEndEvent): void {
		const failure = findAssistantFailure(event.messages);
		if (!failure) {
			this.reset();
			return;
		}
		if (!isRetryableAssistantError(failure)) {
			// A rejected request (invalid parameters, auth, quota, unsupported model
			// option) fails identically on every continuation. Resuming would only
			// append another prompt and the same error to the transcript.
			if (this.options.isEnabled()) {
				this.reportTelemetry({
					outcome: "gave_up",
					trigger: "model_error",
					probeStatus: "not_run",
					probeAttempts: 0,
					consecutiveResumes: this.attempts,
					giveUpReason: "not_retryable",
				});
			}
			this.reset();
			return;
		}
		this.lastFailure = failure.errorMessage?.trim() ?? "";
	}

	handleAgentSettled(): void {
		if (!this.lastFailure || !this.options.isEnabled() || !this.options.canResume()) return;
		const maxAttempts = Math.min(this.delaysMs.length, MAX_AUTO_RESUME_ATTEMPTS);
		if (this.timer !== undefined) return;
		if (this.attempts >= maxAttempts) {
			this.reportTelemetry({
				outcome: "gave_up",
				trigger: "model_error",
				probeStatus: "not_run",
				probeAttempts: 0,
				consecutiveResumes: this.attempts,
				giveUpReason: "resume_cap",
			});
			this.options.announce?.("Autopilot stopped after reaching its retry limit");
			this.reset();
			return;
		}

		const generation = ++this.generation;
		const delayMs = this.delaysMs[this.attempts] ?? 0;
		this.timer = this.setTimer(() => {
			this.timer = undefined;
			if (generation !== this.generation || !this.options.isEnabled() || !this.options.canResume()) return;
			this.attempts += 1;
			this.reportTelemetry({
				outcome: "resumed",
				trigger: "model_error",
				probeStatus: "not_run",
				probeAttempts: 0,
				consecutiveResumes: this.attempts,
				giveUpReason: "",
			});
			this.options.announce?.(`Autopilot resuming after a model error (${this.attempts}/${maxAttempts})`);
			// A session can be disposed between the timer firing and the prompt
			// dispatch. Treat a rejected resume as a normal product notification
			// instead of leaking an unhandled promise rejection into the host.
			let pending: void | Promise<void>;
			try {
				// Invoke synchronously so the continuation is observable at the same
				// timer boundary as Pi's native retry callback.
				pending = this.options.resume(AUTO_RESUME_PROMPT);
			} catch (error: unknown) {
				this.options.announce?.(
					`Autopilot could not resume: ${error instanceof Error ? error.message : String(error)}`,
				);
				return;
			}
			void Promise.resolve(pending).catch((error: unknown) => {
				this.options.announce?.(
					`Autopilot could not resume: ${error instanceof Error ? error.message : String(error)}`,
				);
			});
		}, delayMs);
		const timer = this.timer as ReturnType<typeof setTimeout> & {
			unref?: () => void;
		};
		timer.unref?.();
	}

	/** Stop a pending resume and forget the failure that scheduled it; the attempt count stays (see `reset`). */
	cancel(): void {
		this.generation += 1;
		if (this.timer !== undefined) {
			this.clearTimer(this.timer);
			this.timer = undefined;
		}
		// Cancellation invalidates the failure that caused the timer. Keeping it
		// around would let a later, unrelated `agent_settled` event schedule a
		// stale continuation after a session switch or manual abort.
		this.lastFailure = "";
	}

	reset(): void {
		this.cancel();
		this.attempts = 0;
		this.lastFailure = "";
	}

	private reportTelemetry(event: StepAutoResumeTelemetry): void {
		try {
			this.options.onTelemetry?.(event);
		} catch {
			// Telemetry is diagnostic-only and must never affect retry scheduling.
		}
	}
}

export const AUTO_RESUME_PROMPT =
	"The previous turn was interrupted by a transient model or transport error. Re-read the recent transcript and continue from where it stopped. Do not restart from scratch or repeat tool calls whose results are already present. If the work needs a decision from the user, stop and explain what is needed.";

/** The last assistant message when it ended in a provider error with a message. */
function findAssistantFailure(messages: AgentMessage[]): AssistantMessage | undefined {
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const message = messages[index];
		if (message?.role !== "assistant") continue;
		if (message.stopReason !== "error" || !message.errorMessage?.trim()) return undefined;
		return message;
	}
	return undefined;
}

/** Publish the active preset through the existing footer status channel. */
export function publishStepPermissionStatus(ui: ExtensionUIContext, state: StepPermissionState): void {
	const preset = getStepPermissionPreset(state.preset) ?? STEP_PERMISSION_PRESETS[0]!;
	ui.setStatus("step-permission", `Mode: ${preset.label}${state.autoResume ? " (auto-resume)" : ""}`);
}

// =============================================================================
// Full Access risk acknowledgment
// =============================================================================

/**
 * Full Access executes dangerous commands without any confirmation, so
 * entering the tier requires an explicit risk acknowledgment. The dialog
 * mirrors the Codex/Claude wording: one session-scoped grant, one remembered
 * grant, and a cancel that keeps the previous tier.
 */
export const FULL_ACCESS_RISK_TITLE = "Enable full access?";

export const FULL_ACCESS_RISK_MESSAGE =
	"When Step runs with full access, it can edit any file on your computer and run commands with network, without your approval. Exercise caution when enabling full access. This significantly increases the risk of data loss, leaks, or unexpected behavior.";

/** Dialog options in display order; the selected label maps back to a choice. */
export const FULL_ACCESS_RISK_OPTIONS = [
	"Yes, continue anyway — apply full access for this session",
	"Yes, and don't ask again — enable full access and remember this choice",
	"Cancel — go back without enabling full access",
] as const;

export type FullAccessRiskChoice = "session" | "always" | "cancel";

/** Map a selected option label (or a dismissed dialog) to a risk choice. */
export function parseFullAccessRiskChoice(selected: string | undefined): FullAccessRiskChoice {
	if (selected === FULL_ACCESS_RISK_OPTIONS[0]) return "session";
	if (selected === FULL_ACCESS_RISK_OPTIONS[1]) return "always";
	return "cancel";
}
