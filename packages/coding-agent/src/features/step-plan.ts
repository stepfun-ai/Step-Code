/**
 * Step's plan-mode extension.
 *
 * The implementation follows Pi's plan-mode example, but uses Step's
 * model-facing tool names. State and interaction still go through Pi's
 * ExtensionAPI; there is no parallel plan state machine in the Step layer.
 *
 * Only the user enters plan mode (/plan or --plan). The mode is announced to
 * the model by appending a collaboration-mode block when it changes, never by
 * editing the system prompt or tool list, so the cached prefix survives a plan
 * cycle.
 */

import { existsSync, readFileSync } from "node:fs";
import type { AgentMessage } from "@step-harness/agent-core";
import type { EventBus } from "../core/event-bus.ts";
import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionFactory,
	ToolCallEventResult,
} from "../core/extensions/types.ts";
import type { CustomMessage } from "../core/messages.ts";
import { type SessionEntry, sessionEntryToContextMessages } from "../core/session-manager.ts";
import { resolveToCwd } from "../core/tools/path-utils.ts";
import { patchTargetPaths } from "../step/apply-patch.ts";
import { type StepTelemetryReporter, trackStepTelemetry } from "../step/telemetry.ts";
import { getThenRunCommand } from "../step/then-run.ts";
import { findLegacyUnansweredHandoff } from "./plan-handoff.ts";
import { type LegacyPlanTodoFields, migrateLegacyPlanTodos } from "./plan-mode-migration.ts";
import {
	buildDefaultModePrompt,
	buildPlanModePrompt,
	PLAN_MODE_BLOCK_VERSION,
	PLAN_MODE_MESSAGE_TYPE,
} from "./plan-mode-prompt.ts";
import {
	getPlanFilePath,
	hashPlanContents,
	registerPlanModeTools,
	type StepPlanExitOutcome,
	type StepPlanModeController,
} from "./plan-mode-tools.ts";

const PLAN_TOOLS = [
	"read_file",
	"find_files",
	"search_files",
	"list_directory",
	"run_command",
	"clarify_user",
	"write_file",
	"edit_file",
	"apply_patch",
	"exit_plan_mode",
];
const MUTATING_TOOLS = new Set(["write_file", "edit_file", "apply_patch", "write", "edit"]);
const PLAN_TASK_TOOLS = new Set(["exit_plan_mode", "task_create", "task_update", "task_get", "task_list"]);

/**
 * Who put the session into plan mode. Only the user can now; "agent" is kept so
 * sessions written while the enter_plan_mode tool existed still restore.
 */
export type StepPlanSource = "user" | "agent" | "unknown";

interface PlanState {
	/**
	 * Format of this entry. 2 marks an entry that never narrowed the tool list;
	 * 3 also records the decision fact, so a wait left by an older build — which
	 * only the transcript could describe — is migrated once at restore.
	 */
	version?: 2 | 3;
	enabled: boolean;
	/**
	 * Legacy only: the list a narrowing entry replaced. Older builds dropped the
	 * editing tools on entry and could only restore by replaying this snapshot,
	 * so sessions written by them still rely on it. This build appends only the
	 * plan tools a profile lacks and remembers just those additions.
	 */
	toolsBeforePlanMode?: string[];
	planFilePath?: string;
	/**
	 * Hash of the proposal waiting for the user's answer.
	 *
	 * A decision fact, not a projection: set by the handoff, cleared by approval,
	 * revision, or leaving. Absent means nothing is waiting.
	 */
	pendingProposalHash?: string;
	/** "user" for /plan or --plan; "agent" only in sessions from the enter_plan_mode era. */
	planSource?: StepPlanSource;
}

/** The mode a collaboration-mode block told the model about. */
interface PlanModeAnnouncement {
	mode: "plan" | "default";
	planFilePath?: string;
	/** Content version of a Plan block; absent in blocks written before it. */
	version?: number;
}

interface AnnouncementRecord {
	customType?: string;
	details?: unknown;
}

/** The mode a recorded `step-plan-mode` block announced, or undefined if it is not one. */
function announcementOf(details: unknown): PlanModeAnnouncement | undefined {
	if (!details || typeof details !== "object" || !("mode" in details)) return undefined;
	if (details.mode === "default") return { mode: "default" };
	if (details.mode !== "plan") return undefined;
	const planFilePath =
		"planFilePath" in details && typeof details.planFilePath === "string" ? details.planFilePath : undefined;
	const version = "version" in details && typeof details.version === "number" ? details.version : undefined;
	return { mode: "plan", planFilePath, ...(version === undefined ? {} : { version }) };
}

/** Last announcement among these records; only runtime-authored custom messages count. */
function lastAnnouncement(records: readonly AnnouncementRecord[]): PlanModeAnnouncement | undefined {
	for (let index = records.length - 1; index >= 0; index--) {
		const record = records[index]!;
		if (record.customType !== PLAN_MODE_MESSAGE_TYPE) continue;
		const announcement = announcementOf(record.details);
		if (announcement) return announcement;
	}
	return undefined;
}

/** A collaboration-mode block a request has to carry, and where it belongs. */
interface ModeBlock {
	/**
	 * Messages that precede it in `ModeProjection.history`. A recorded block sits
	 * at the boundary of its own entry; a repaired one sits after the last entry
	 * that changed the mode or rewrote the history. A request that already carries
	 * the block keeps it where the session put it — this index only places a block
	 * the request is missing.
	 */
	index: number;
	message: CustomMessage;
}

/** What a request derives from the mode's durable record. */
interface ModeProjection {
	/** The transcript as messages, in order. A request need not carry all of them. */
	history: AgentMessage[];
	/** Blocks the transcript records, each at its own boundary. */
	recorded: ModeBlock[];
	/** The one block a request has to add because the transcript lost it. */
	owed: ModeBlock | undefined;
}

function isModeBlock(message: AgentMessage): boolean {
	return message.role === "custom" && message.customType === PLAN_MODE_MESSAGE_TYPE;
}

/**
 * The identity a projection does not rewrite: who wrote a message, when, and what
 * kind it is. Content can be rewritten by a checkpoint; these cannot.
 */
function messageKey(message: AgentMessage): string {
	if (message.role === "custom") return `custom:${message.entryId ?? `${message.customType}:${message.timestamp}`}`;
	if (message.role === "toolResult") return `toolResult:${message.toolCallId}:${message.timestamp}`;
	return `${message.role}:${message.timestamp}`;
}

/**
 * Which history message each request message stands for.
 *
 * A request is neither a prefix nor a subsequence of the history: extensions add
 * messages of their own (runtime context, task state) and a projection can drop
 * history the transcript still has (live-context elision). Matching both lists on
 * identity tells the two apart, so a boundary can be placed in the request itself
 * instead of counted in the history and hoped to line up. A request-only message
 * maps to `undefined`.
 */
function alignRequest(messages: readonly AgentMessage[], history: readonly AgentMessage[]): Array<number | undefined> {
	// How many history messages still carry this identity. A request message whose
	// identity is used up here did not come from the history.
	const remaining = new Map<string, number>();
	for (const message of history) {
		const key = messageKey(message);
		remaining.set(key, (remaining.get(key) ?? 0) + 1);
	}
	const mapped: Array<number | undefined> = [];
	let index = 0;
	for (const message of messages) {
		const key = messageKey(message);
		const left = remaining.get(key) ?? 0;
		if (left === 0) {
			mapped.push(undefined);
			continue;
		}
		// Skip history messages the request does not carry.
		while (index < history.length && messageKey(history[index]!) !== key) index += 1;
		if (index >= history.length) {
			mapped.push(undefined);
			continue;
		}
		mapped.push(index);
		remaining.set(key, left - 1);
		index += 1;
	}
	return mapped;
}

/**
 * Where a history boundary falls in the request: before the first request message
 * that stands at or after it. That keeps a block after the request-only messages
 * that were added in front of it, and before everything the transcript puts after.
 */
function boundaryPosition(alignment: readonly (number | undefined)[], boundary: number, length: number): number {
	for (let position = 0; position < alignment.length; position++) {
		const index = alignment[position];
		if (index !== undefined && index >= boundary) return position;
	}
	return length;
}

/**
 * The identity the session wrote a block with: the entry it was written as. A
 * request carries the same message only when the identities agree, and the two
 * blocks of a repeated mode differ here even though they say the same thing.
 *
 * A message that never became an entry — one an extension handed to the turn it
 * started — has no entry to point at, so it falls back to its type and clock.
 */
function blockIdentity(message: AgentMessage): string {
	const block = message as CustomMessage;
	if (block.entryId) return `entry:${block.entryId}`;
	return `${block.customType}:${block.timestamp}`;
}

/**
 * What a block says, independent of when it was written.
 *
 * The details carry the mode, the plan path and the block version, and the
 * content is built from them, so two blocks with the same key are the same
 * announcement. Only a repair is matched this way: the transcript has no copy of
 * it, so a request that already says the same thing does not need it again.
 */
function modeBlockKey(message: AgentMessage): string {
	const announcement = announcementOf((message as { details?: unknown }).details);
	return announcement ? JSON.stringify(announcement) : "null";
}

/**
 * Hidden meta messages older builds wrote into the transcript. The request never
 * carries them, so the position of a block must not count them.
 */
const SCRUBBED_MESSAGE_TYPES = new Set(["step-plan-context", "step-plan-execution-context"]);

function isScrubbedMessage(message: AgentMessage & { customType?: string }): boolean {
	return message.customType !== undefined && SCRUBBED_MESSAGE_TYPES.has(message.customType);
}

function timestampOf(entry: SessionEntry): number {
	const parsed = Date.parse(entry.timestamp);
	return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * The block to append so the model's view matches the live mode, or undefined
 * when it already does. `planFilePath` is defined exactly when plan mode is on.
 *
 * `visible` is the last announcement the request still carries; `recorded` is
 * the last one in the branch history, including any that compaction summarized
 * away. An active mode must be visible, so a compacted Plan block is restored.
 * Leaving the mode is owed a Default block whenever Plan was the last recorded
 * announcement, even if that block was compacted: the summary can still carry
 * its rules. A visible Plan also needs retraction when no Default was recorded.
 * A branch that never announced plan mode needs no Default block.
 */
function announcementFor(
	planFilePath: string | undefined,
	visible: PlanModeAnnouncement | undefined,
	recorded: PlanModeAnnouncement | undefined,
) {
	if (planFilePath !== undefined) {
		// A block written by an older build states older rules; resuming it keeps
		// the model on those rules until a new turn appends the current one.
		const current = visible?.version === PLAN_MODE_BLOCK_VERSION;
		if (visible?.mode === "plan" && visible.planFilePath === planFilePath && current) return undefined;
		const details: PlanModeAnnouncement = {
			mode: "plan",
			planFilePath,
			version: PLAN_MODE_BLOCK_VERSION,
		};
		return {
			customType: PLAN_MODE_MESSAGE_TYPE,
			content: buildPlanModePrompt(planFilePath),
			display: false,
			details,
		};
	}
	if (visible?.mode === "default" || (visible?.mode !== "plan" && recorded?.mode !== "plan")) return undefined;
	const details: PlanModeAnnouncement = { mode: "default" };
	return { customType: PLAN_MODE_MESSAGE_TYPE, content: buildDefaultModePrompt(), display: false, details };
}

/**
 * What this request carries from the mode's durable record.
 *
 * Every `step-plan` entry is the boundary where the mode changed, and every
 * recorded block is the message that announced it, so both are rebuilt here from
 * the transcript rather than remembered in memory: a resumed runtime computes the
 * same request the first runtime sent.
 *
 * `recorded` are the blocks the transcript carries. A request that already holds
 * one keeps it exactly where the session put it; only a request built before the
 * block was recorded gets it added here — the Agent appends a block delivered
 * mid-run to session state but not to the running loop.
 *
 * `owed` is the case the transcript cannot replay: compaction summarized the
 * block away, or a session was resumed without one. It belongs after the last
 * entry that rewrote the history or changed the mode, so the next request places
 * it where this one did.
 */
function planModeProjection(context: {
	entries: readonly SessionEntry[];
	branch: readonly SessionEntry[];
	planFilePath: string | undefined;
}): ModeProjection {
	const history: AgentMessage[] = [];
	const recorded: ModeBlock[] = [];
	const announced: AnnouncementRecord[] = [];
	/** Messages before the last entry that changed the mode or rewrote the history. */
	let boundary = 0;
	let boundaryTimestamp = 0;
	for (const entry of context.entries) {
		// Scrubbed entries never reach the request, so they take no position in it.
		if (entry.type === "custom_message" && SCRUBBED_MESSAGE_TYPES.has(entry.customType)) continue;
		if (entry.type === "custom_message" && entry.customType === PLAN_MODE_MESSAGE_TYPE) {
			if (announcementOf(entry.details)) {
				const message: CustomMessage = {
					role: "custom",
					customType: PLAN_MODE_MESSAGE_TYPE,
					content: entry.content ?? [],
					display: entry.display ?? false,
					details: entry.details,
					timestamp: timestampOf(entry),
					entryId: entry.id,
				};
				announced.push({ customType: entry.customType, details: entry.details });
				recorded.push({ index: history.length, message });
				// The block is a message the request carries like any other, so aligning
				// a later boundary has to count it.
				history.push(message);
			}
			continue;
		}
		if (entry.type === "compaction" || entry.type === "branch_summary") {
			boundaryTimestamp = timestampOf(entry);
			history.push(...sessionEntryToContextMessages(entry));
			// A rewritten history continues after its summary, not before it.
			boundary = history.length;
			continue;
		}
		if (entry.type === "custom" && entry.customType === "step-plan") {
			boundary = history.length;
			boundaryTimestamp = timestampOf(entry);
		}
		history.push(...sessionEntryToContextMessages(entry));
	}
	// Only runtime-authored custom messages count, and only within the branch.
	const announcements = context.branch.flatMap((entry) =>
		entry.type === "custom_message" ? [{ customType: entry.customType, details: entry.details }] : [],
	);
	const announcement = announcementFor(
		context.planFilePath,
		lastAnnouncement(announced),
		lastAnnouncement(announcements),
	);
	return {
		history,
		recorded,
		owed: announcement
			? { index: boundary, message: { role: "custom", ...announcement, timestamp: boundaryTimestamp } }
			: undefined,
	};
}

function unique(values: readonly string[]): string[] {
	return [...new Set(values)];
}

/** True when both lists hold the same tool names in the same order. */
function sameToolOrder(left: readonly string[], right: readonly string[]): boolean {
	return left.length === right.length && left.every((name, index) => name === right[index]);
}

const publishedPlanModes = new WeakMap<object, boolean>();
/** Plan path the live mode owns, so an in-memory override wins over the branch. */
const publishedPlanPaths = new WeakMap<object, string>();
/** Sessions whose host loaded this extension, so the permission pre-check can opt in. */
const planExtensionSessions = new WeakSet<object>();

export function markPlanExtensionMounted(sessionManager: object): void {
	planExtensionSessions.add(sessionManager);
}

export function isPlanExtensionMounted(sessionManager: object): boolean {
	return planExtensionSessions.has(sessionManager);
}
export function getStepPlanMode(manager: object): string {
	const value = publishedPlanModes.get(manager);
	return value === undefined ? "Unknown" : value ? "Plan" : "Default";
}

/** Latest plan state recorded on the branch, for hosts and guards. */
export interface StepPlanState {
	enabled: boolean;
	planFilePath?: string;
	planSource: StepPlanSource;
	/** Hash of the proposal waiting for the user's answer, when one is. */
	pendingProposalHash?: string;
}

/**
 * Plan mode as of the latest `step-plan` entry on the branch.
 *
 * Reads persisted state rather than the in-memory marker, so a guard that runs
 * before this process replayed `session_start` still sees the right answer.
 */
export function getStepPlanState(
	entries: readonly { type: string; customType?: string; data?: unknown }[],
): StepPlanState | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index]!;
		if (entry.type !== "custom" || entry.customType !== "step-plan") continue;
		const data = entry.data;
		if (!data || typeof data !== "object" || !("enabled" in data) || typeof data.enabled !== "boolean") continue;
		const source = "planSource" in data ? data.planSource : undefined;
		return {
			enabled: data.enabled,
			planSource: source === "user" || source === "agent" ? source : "unknown",
			...("planFilePath" in data && typeof data.planFilePath === "string"
				? { planFilePath: data.planFilePath }
				: {}),
			...("pendingProposalHash" in data && typeof data.pendingProposalHash === "string"
				? { pendingProposalHash: data.pendingProposalHash }
				: {}),
		};
	}
	return undefined;
}

/**
 * The wait recorded on a session's branch, tolerating a session without one.
 *
 * The protocol hosts accept lightweight session facades in tests and embeds, and
 * a reply they owe the caller must not be the thing a missing branch breaks.
 */
export function pendingProposalOf(session: {
	sessionManager?: { getBranch?: () => readonly { type: string; customType?: string; data?: unknown }[] };
}): { pendingProposalHash?: string } | undefined {
	let branch: readonly { type: string; customType?: string; data?: unknown }[];
	try {
		branch = session.sessionManager?.getBranch?.() ?? [];
	} catch {
		// A session that cannot report its branch has no recorded wait.
		return undefined;
	}
	return getStepPlanState(branch);
}

export interface PlanModeToolCallDecision {
	planFilePath: string;
	targetPath: string;
	targetsPlanFile: boolean;
	block?: ToolCallEventResult;
}

/**
 * Plan mode's verdict on one tool call, or undefined when it decides nothing.
 *
 * The single source of truth for the plan-file boundary, shared by the Step
 * permission pre-check and this extension's own guard. Two spellings would
 * drift, and the drift is silent: a path one side accepts and the other blocks
 * is an edit the user is asked to approve and then refused.
 *
 * The live marker is authoritative when this process has published one: it is
 * only set after the matching state was persisted, so the common hot path costs
 * one WeakMap read instead of walking the branch. A process that has not seen
 * the session yet falls back to the branch.
 */
export function planModeToolCallDecision(options: {
	manager: { getBranch(): readonly { type: string; customType?: string; data?: unknown }[]; getSessionId(): string };
	cwd: string;
	toolName: string;
	input: unknown;
}): PlanModeToolCallDecision | undefined {
	if (!MUTATING_TOOLS.has(options.toolName)) return undefined;
	const live = publishedPlanModes.get(options.manager);
	if (live === false) return undefined;
	const state = live === true ? undefined : getStepPlanState(options.manager.getBranch());
	if (live !== true && !state?.enabled) return undefined;
	const planFilePath =
		publishedPlanPaths.get(options.manager) ??
		state?.planFilePath ??
		getPlanFilePath(options.manager.getSessionId(), options.cwd);
	const input = options.input;
	const declaredPath =
		input && typeof input === "object" && "path" in input && typeof input.path === "string" ? input.path : "";
	// A patch names its files in its own text. A patch that does not parse names none, and the
	// executor refuses it anyway, so it can never write the plan file either.
	const patchPaths =
		options.toolName === "apply_patch"
			? patchTargetPaths(input && typeof input === "object" && "input" in input ? input.input : undefined)
			: undefined;
	const targetPaths = patchPaths ?? (declaredPath ? [declaredPath] : []);
	const targetPath = targetPaths[0] ?? "";
	const planAbsolutePath = resolveToCwd(planFilePath, options.cwd);
	const thenRun = getThenRunCommand(options.toolName, input);
	if (
		targetPaths.length > 0 &&
		targetPaths.every((target) => resolveToCwd(target, options.cwd) === planAbsolutePath)
	) {
		// `then_run` is a shell command fused into the mutation, and gates elsewhere
		// already treat it as an embedded `run_command`. Writing the plan file is
		// allowed; the command that would run with it is not, or plan mode would
		// hand out arbitrary file writes through the one path it permits.
		if (thenRun !== undefined) {
			return {
				planFilePath,
				targetPath,
				targetsPlanFile: true,
				block: {
					block: true,
					blockedBy: "plan_mode",
					reason: [
						"Plan mode is active, so this file mutation was blocked: `then_run` runs a shell command, which is not part of writing the plan.",
						`Target: ${targetPath}`,
						`Command: ${thenRun}`,
						"Write the plan file without `then_run`; verify the plan after the user approves it.",
					].join("\n"),
				},
			};
		}
		return { planFilePath, targetPath, targetsPlanFile: true };
	}
	if (thenRun !== undefined) {
		return {
			planFilePath,
			targetPath,
			targetsPlanFile: false,
			block: {
				block: true,
				blockedBy: "plan_mode",
				reason: [
					`Plan mode is active, so this file mutation was blocked. Only the plan file may be written: ${planFilePath}`,
					`Target: ${targetPaths.join(", ") || "(no path provided)"}`,
					`Command: ${thenRun}`,
					"Plan mode is a permission restriction, not a missing tool: do not retry this edit or rephrase the path.",
					"Write the implementation proposal to the plan file with write_file, then call exit_plan_mode to submit it for review.",
				].join("\n"),
			},
		};
	}
	return {
		planFilePath,
		targetPath,
		targetsPlanFile: false,
		block: {
			block: true,
			blockedBy: "plan_mode",
			reason: [
				`Plan mode is active, so this file mutation was blocked. Only the plan file may be written: ${planFilePath}`,
				`Target: ${targetPaths.join(", ") || "(no path provided)"}`,
				"Plan mode is a permission restriction, not a missing tool: do not retry this edit or rephrase the path.",
				"run_command keeps its normal permissions, but stay read-only while planning: do not use it to write or patch files.",
				"Write the implementation proposal to the plan file with write_file, then call exit_plan_mode to submit it for review.",
			].join("\n"),
		},
	};
}

/**
 * Status-bar chip: "Planning (user|agent|unknown)" while plan mode is on,
 * cleared (normal) otherwise.
 */
function updateStatus(
	ctx: ExtensionContext,
	enabled: boolean,
	planSource: StepPlanSource | undefined,
	planFilePath?: string,
): void {
	publishedPlanModes.set(ctx.sessionManager, enabled);
	if (enabled && planFilePath) publishedPlanPaths.set(ctx.sessionManager, planFilePath);
	else publishedPlanPaths.delete(ctx.sessionManager);
	if (enabled) {
		const label = `Planning (${planSource ?? "unknown"})`;
		// Styling is a presentation nicety: a host without a terminal theme must
		// still get the chip, not a crash inside its status update.
		const theme = ctx.ui.theme;
		ctx.ui.setStatus("plan-mode", theme ? theme.fg("warning", label) : label);
	} else {
		ctx.ui.setStatus("plan-mode", undefined);
	}
}

function recordPlanEnter(telemetry: StepTelemetryReporter | undefined, source: StepPlanSource): void {
	if (!telemetry) return;
	trackStepTelemetry(telemetry, "plan_mode_entered", { source });
}

function recordPlanExit(
	telemetry: StepTelemetryReporter | undefined,
	source: StepPlanSource | undefined,
	outcome: StepPlanExitOutcome,
): void {
	if (!telemetry) return;
	trackStepTelemetry(telemetry, "plan_mode_exited", { source: source ?? "unknown", outcome });
}

function recordPlanUpdate(
	telemetry: StepTelemetryReporter | undefined,
	source: StepPlanSource | undefined,
	created: boolean,
): void {
	if (!telemetry) return;
	trackStepTelemetry(telemetry, "plan_updated", { source: source ?? "unknown", created });
}

/** Create Step's native plan extension. */
export const createStepPlanExtension =
	(options: { telemetry?: StepTelemetryReporter } = {}): ExtensionFactory =>
	(pi: ExtensionAPI): void => {
		let enabled = false;
		/** Plan tools this process appended on entry; the only thing exit removes. */
		let planModeAddedTools: string[] | undefined;
		let planFilePath: string | undefined;
		let planSource: StepPlanSource | undefined;
		/**
		 * Hash of the proposal waiting for this user's answer.
		 *
		 * Set when the handoff records the reviewed snapshot, cleared by every
		 * decision. It is the one answer to "is a human decision pending", so the
		 * automatic-turn guard and the hosts read it instead of scanning the
		 * transcript for shape.
		 */
		let pendingProposal: string | undefined;
		// The event bus is optional so minimal embedder/test harnesses that stub
		// ExtensionAPI keep working without one.
		const events = (pi as { events?: EventBus }).events;

		/**
		 * Persist the branch's plan state.
		 *
		 * `carriesLegacyTools` is only set when rewriting a legacy entry during
		 * migration: the entry it replaces is the sole record of the list plan mode
		 * narrowed, so dropping it would strand that session on the next restore.
		 * Ordinary entries never carry a snapshot — this build appends tools
		 * instead of replacing the list.
		 */
		const persistPlanState = (carriesLegacyTools?: string[], nextEnabled = enabled): void => {
			pi.appendEntry("step-plan", {
				version: 3,
				enabled: nextEnabled,
				planFilePath,
				planSource: nextEnabled ? planSource : undefined,
				...(pendingProposal ? { pendingProposalHash: pendingProposal } : {}),
				...(carriesLegacyTools ? { toolsBeforePlanMode: carriesLegacyTools } : {}),
			});
		};
		/**
		 * Plan mode is a permission narrowing, not a capability change.
		 *
		 * The model keeps every tool it already had; the `tool_call` hook below
		 * denies mutations outside the plan file. Rebuilding the list would rewrite
		 * the request's tool block, which the provider serializes ahead of the
		 * system prompt and messages: one such edit invalidates the cached prefix
		 * for the whole conversation, so a single plan entry can re-bill hundreds of
		 * thousands of prompt tokens.
		 *
		 * A session that does not already offer every plan tool still has to gain
		 * them (a Pi-native profile lacks the Step aliases). Append only what is
		 * missing and keep the existing order, so the common Step profile — which
		 * already offers all of them — leaves the tool block byte-identical.
		 */
		const enable = (): void => {
			const active = pi.getActiveTools();
			const missing = PLAN_TOOLS.filter((name) => !active.includes(name));
			if (missing.length === 0) return;
			planModeAddedTools = missing;
			pi.setActiveTools([...active, ...missing]);
		};
		const restoreTools = (): void => {
			const added = planModeAddedTools;
			planModeAddedTools = undefined;
			if (!added || added.length === 0) return;
			// Remove only what entering added, so tools activated in the meantime
			// (a late MCP catalog, find_tools) keep their place in the list.
			const live = pi.getActiveTools();
			const remaining = live.filter((name) => !added.includes(name));
			if (remaining.length !== live.length) pi.setActiveTools(remaining);
		};
		const resolvePlanFilePath = (ctx: ExtensionContext): string =>
			planFilePath ?? getPlanFilePath(ctx.sessionManager.getSessionId(), ctx.cwd);
		/** What a request built from this transcript has to say about the mode. */
		const projectMode = (ctx: ExtensionContext): ModeProjection =>
			planModeProjection({
				entries: ctx.sessionManager.buildContextEntries(),
				branch: ctx.sessionManager.getBranch(),
				planFilePath: enabled ? resolvePlanFilePath(ctx) : undefined,
			});
		/**
		 * Record the live mode in the transcript.
		 *
		 * `triggerTurn: false` is the session's append path, not its turn path: a
		 * change between turns is appended right away, and one made during a run is
		 * appended when that turn ends — after its tool results, before the next
		 * request. Either way the block becomes a transcript entry at the position
		 * the model reads it, so the request and the session file say the same
		 * thing and a reopened session replays the announcement instead of
		 * repeating it at a new tail. Steering would look similar but is a queue:
		 * a run that ends before draining it would record the block twice.
		 */
		const announceMode = (ctx: ExtensionContext): void => {
			const block = projectMode(ctx).owed;
			if (block) pi.sendMessage(block.message, { triggerTurn: false });
		};
		const enter = (ctx: ExtensionContext): void => {
			markPlanExtensionMounted(ctx.sessionManager);
			const previousPath = planFilePath;
			// Entering is not a decision on a proposal from an earlier round. A fact
			// left by a caller handoff would otherwise be approvable against a
			// snapshot the user is no longer looking at.
			const previousPending = pendingProposal;
			pendingProposal = undefined;
			enabled = true;
			planSource = "user";
			planFilePath = resolvePlanFilePath(ctx);
			// Persist before publishing the live marker: a failed write must leave the
			// session exactly as it was, not enter a mode that resume cannot see.
			try {
				persistPlanState();
			} catch (error) {
				enabled = false;
				planSource = undefined;
				planFilePath = previousPath;
				pendingProposal = previousPending;
				throw error;
			}
			enable();
			recordPlanEnter(options.telemetry, planSource);
			updateStatus(ctx, enabled, planSource, planFilePath);
			announceMode(ctx);
			// Presentation state, not a transcript answer: a host that draws notices as
			// rows would otherwise add one every time the mode is turned on.
			ctx.ui.notify(
				`Plan mode enabled. Draft your proposal at ${planFilePath}; file-editing tools are limited to this path. Commands still use normal permissions.`,
				"info",
				{ transient: true },
			);
		};
		/**
		 * Leave plan mode because its decision is over.
		 *
		 * Only a user decision comes through here — approval, or leaving. A caller
		 * handoff leaves through {@link handOffProposal}, which keeps the wait.
		 */
		const exit = (outcome: StepPlanExitOutcome, ctx: ExtensionContext): void => {
			if (!enabled) return;
			const previousPending = pendingProposal;
			pendingProposal = undefined;
			try {
				// Persist before lifting the live restriction: a failed write must leave
				// the session in plan mode, not strand the branch saying it is still on.
				persistPlanState(undefined, false);
			} catch (error) {
				// The write is the record; without it the decision never happened, so
				// the in-memory wait has to stay with the mode.
				pendingProposal = previousPending;
				throw error;
			}
			recordPlanExit(options.telemetry, planSource, outcome);
			enabled = false;
			planSource = undefined;
			restoreTools();
			updateStatus(ctx, enabled, planSource);
			announceMode(ctx);
		};
		/**
		 * Leave plan mode because the user said so.
		 *
		 * Nothing else tells the model: the Default announcement only reaches its
		 * next request, so a run still streaming would keep going and, with the
		 * boundary lifted, start implementing the plan the user just rejected. End
		 * that work here instead of leaving it to read the mode change.
		 */
		const leaveByUser = (outcome: StepPlanExitOutcome, ctx: ExtensionContext): void => {
			// `exit` is a no-op outside the mode, and stopping a run the user never
			// put into plan mode would cut an ordinary answer short.
			if (!enabled) return;
			exit(outcome, ctx);
			if (!ctx.isIdle()) ctx.abort();
		};
		/**
		 * Late decisions must not be applied to the wrong proposal.
		 *
		 * The fact is written with the mode. A failed write leaves the branch
		 * saying something else, so the memory cannot keep the new value: a wait
		 * nobody recorded would hold every automatic turn back with no way to see
		 * why, and a decision nobody recorded would let work past a plan the user
		 * never approved.
		 */
		const writePendingProposal = (next: string | undefined): void => {
			const previous = pendingProposal;
			pendingProposal = next;
			try {
				persistPlanState();
			} catch (error) {
				pendingProposal = previous;
				throw error;
			}
		};
		const recordPendingProposal = (planHash: string): void => writePendingProposal(planHash);
		/**
		 * Record the wait and leave the mode in one write.
		 *
		 * Two writes would leave a window where the branch says a proposal waits
		 * but the caller never received one, or the reverse. The exit path is the
		 * only place that can publish the mode change, so it is inlined here rather
		 * than layered on top of `exit`.
		 */
		const handOffProposal = (planHash: string, outcome: StepPlanExitOutcome, ctx: ExtensionContext): void => {
			if (!enabled) {
				writePendingProposal(planHash);
				return;
			}
			const previousPending = pendingProposal;
			const previousSource = planSource;
			pendingProposal = planHash;
			enabled = false;
			planSource = undefined;
			try {
				persistPlanState(undefined, false);
			} catch (error) {
				pendingProposal = previousPending;
				enabled = true;
				planSource = previousSource;
				throw error;
			}
			recordPlanExit(options.telemetry, previousSource, outcome);
			restoreTools();
			updateStatus(ctx, enabled, planSource);
			announceMode(ctx);
		};
		const clearPendingProposal = (): void => {
			if (pendingProposal === undefined) return;
			writePendingProposal(undefined);
		};
		const planModeController: StepPlanModeController = {
			isPlanModeActive: () => enabled,
			exitPlanMode: exit,
			resolvePlanFilePath,
			recordPendingProposal,
			handOffProposal,
			clearPendingProposal,
		};

		pi.registerFlag("plan", {
			description: "Start in plan mode (draft a proposal for approval)",
			type: "boolean",
			default: false,
		});
		pi.registerCommand("plan", {
			description:
				"Toggle plan mode with `/plan`, or `/plan on` and `/plan off` to state it outright. `/plan <task>` plans a task, `/plan approve [hash]` accepts a submitted proposal",
			handler: async (args, ctx) => {
				const prompt = args.trim();
				if (!prompt) {
					// The host draws the mode; a notice for it would be a row nobody
					// typed, on the screen the user is already reading.
					if (enabled) leaveByUser("toggled_off", ctx);
					else enter(ctx);
					return;
				}
				// Absolute verbs, so a host that can only send text can express
				// "leave" and "approve" without racing a toggle. A queued `/plan`
				// would otherwise flip whatever state the turn left behind.
				//
				// Matched without case: a host may capitalize what it forwards, and a verb
				// it did not recognize would fall through to "plan this text", clearing the
				// wait it meant to answer.
				const verb = prompt.toLowerCase();
				if (verb === "on") {
					// The absolute counterpart of `off`, so a host never sends a toggle
					// whose effect depends on the state a turn left behind.
					if (!enabled) enter(ctx);
					return;
				}
				if (verb === "off") {
					// Leaving is a decision even when the mode already ended: a caller
					// handoff leaves the proposal waiting, and the user saying "off" is
					// the answer that releases it.
					if (enabled) leaveByUser("toggled_off", ctx);
					else clearPendingProposal();
					return;
				}
				// `/plan approve` answers the proposal, `/plan approve <hash>` answers
				// that one. The verb claims the whole input: a host that sends a
				// truncated or upper-cased hash must not have its text read as a task to
				// plan — that would drop the wait it meant to answer and hand the broken
				// hash to the model.
				const approveMatch = /^approve(?:\s+(.*))?$/s.exec(verb);
				if (approveMatch) {
					// `verb` is already lowercased, so the argument matches a hash whichever
					// case the host sent.
					const namedProposal = approveMatch[1]?.trim();
					// An empty argument answers whatever is waiting. A named one has to be
					// the snapshot hash exactly: anything else is not a decision.
					if (namedProposal !== undefined && !/^[0-9a-f]{64}$/.test(namedProposal)) {
						ctx.ui.notify(
							"That is not a proposal hash. Use `/plan approve`, `/plan approve <hash>`, or `/plan <task>` to plan something else.",
							"warning",
							{ transient: true },
						);
						return;
					}
					// The user accepted the proposal the host showed them. Leaving the
					// mode and starting the implementation turn are one decision: the
					// only way this turn runs with file mutations enabled.
					//
					// The verb may name the proposal it answers. A host that draws the
					// card knows which snapshot the user clicked, and a decision that
					// arrives after a newer submission must not approve that one — the
					// file being current says nothing about which proposal was on screen.
					if (pendingProposal === undefined) {
						ctx.ui.notify("No plan is waiting for approval.", "warning", { transient: true });
						return;
					}
					if (namedProposal !== undefined && namedProposal !== pendingProposal) {
						ctx.ui.notify("That proposal is no longer waiting for approval.", "warning", {
							transient: true,
						});
						return;
					}
					// The approval belongs to the snapshot the user read. A file edited
					// after the review cannot be approved by a click that approved other
					// text, so reread it and compare — the same rule the terminal applies.
					let current: string | undefined;
					try {
						current = hashPlanContents(readFileSync(resolvePlanFilePath(ctx), "utf8"));
					} catch {
						// Deleted or unreadable: not the reviewed snapshot either.
					}
					if (current !== pendingProposal) {
						// Nothing was decided: the wait stays, so automatic work keeps
						// holding until someone reviews the text that is on disk now. Leaving
						// is the way out when the text will not be reviewed again.
						ctx.ui.notify(
							"The plan changed since it was submitted; ask for a new review, or use `/plan off` to leave plan mode.",
							"warning",
							{ transient: true },
						);
						return;
					}
					// A caller handoff already left the mode; the caller answering in
					// text is the decision it was waiting for.
					if (enabled) exit("approved", ctx);
					else clearPendingProposal();
					// The decision itself is the command; this is only the instruction it
					// carries. As a user message it would read as a second thing the user
					// said, next to the command row they actually sent.
					pi.sendMessage(
						{
							customType: "step-plan-approved",
							display: false,
							content:
								"The user approved the plan. Plan mode is off and file mutations are re-enabled. Implement it now, using the plan file as the reference; do not silently diverge from it.",
						},
						{ triggerTurn: true },
					);
					return;
				}
				// `/plan <task>` is "plan this", never "toggle": make sure plan mode is
				// on, then hand the task to the model as an ordinary user turn. Slash
				// commands run even mid-stream; queue the task behind the current turn
				// in that case instead of throwing.
				//
				// A note on a proposal under review replaces it: the old snapshot is no
				// longer waiting for an answer, so the session does not hold a gate for
				// a proposal nobody is looking at. The notes are the whole message —
				// plan mode already tells the model that changes mean updating the plan
				// file and submitting again. A second, hidden instruction could not be
				// kept in the same request as the notes: the follow-up queue delivers
				// one message per request by default, so it would arrive on its own and
				// could send the model back to submit a plan it had not revised.
				if (!enabled) enter(ctx);
				clearPendingProposal();
				// Expand a leading `/skill:` or prompt template in the task, as the same
				// text sent without `/plan` would be (the web composer puts its plan
				// prefix in front of a picked skill).
				//
				// The words are the user's, forwarded: a proposal submitted by the turn
				// this waited behind must not turn their request for changes into
				// extension traffic that the pending-decision guard then holds back. The
				// session already knows who typed the command, so this forwards it rather
				// than guessing from the transport.
				pi.sendUserMessage(prompt, {
					expandPromptTemplates: true,
					...(ctx.isIdle() ? {} : { deliverAs: "followUp" as const }),
				});
			},
		});
		registerPlanModeTools(pi, planModeController);
		pi.on("tool_call", async (event, ctx) => {
			const decision = planModeToolCallDecision({
				manager: ctx.sessionManager,
				cwd: ctx.cwd,
				toolName: event.toolName,
				input: event.input,
			});
			if (decision?.targetsPlanFile && !decision.block) {
				// Allowed: the mutation targets the plan file itself. This runs
				// before the write lands, so a missing file marks the plan's creation.
				recordPlanUpdate(options.telemetry, planSource, !existsSync(decision.planFilePath));
			}
			return decision?.block;
		});

		// A proposal the caller was handed has no surface left to answer it, even on a
		// host that has one: opening such a session in the app must not lock it, so the
		// next user turn is the decision. A host with a review surface asks its user
		// while the mode is on, so there the fact stays until an explicit verb — a
		// question is not consent.
		pi.on("before_agent_start", async (_event, ctx) => {
			if (pendingProposal !== undefined && (!enabled || !ctx.planReviewSurface)) clearPendingProposal();
		});

		// A person's message settles a wait only where that wait has no other channel.
		//
		// A host with a review surface asks its user while the mode is on, so there
		// the fact stays until an explicit verb — a question is not consent. But a
		// proposal the caller was handed (`enabled` already false) has no surface
		// left to answer it, even on this host: opening such a session in the app
		// must not lock it, so the next thing the person says is the decision.
		//
		// Judged at delivery rather than when a prompt is submitted: a message
		// queued behind the submitting turn arrives without a new `prompt`, and that
		// delivery is the only channel a caller handoff has.
		pi.on("message_start", (event, ctx) => {
			if (!event.fromUser) return;
			if (pendingProposal === undefined) return;
			if (enabled && ctx.planReviewSurface) return;
			clearPendingProposal();
		});

		// The context hook keeps the request view equal to what the transcript says.
		// A block the request already carries stays exactly where the session put it,
		// so a resumed runtime replays the same prefix the previous one sent instead
		// of recomputing a position. The hook only adds what the request cannot carry
		// yet — a block recorded after this request was built, or one a compaction
		// summarized away — and scrubs hidden meta messages persisted by sessions from
		// older versions of this extension.
		//
		// A repair is placed here and nowhere else. Delivering it as a turn's own
		// message instead would write it into the transcript after that turn's user
		// message, so the next request would carry the same rules at a new position
		// and the prefix would break — the failure this whole change exists to stop.
		pi.on("context", async (event, ctx) => {
			const messages = event.messages.filter(
				(message) => !isScrubbedMessage(message as AgentMessage & { customType?: string }),
			);
			const projection = projectMode(ctx);
			if (projection.recorded.length === 0 && !projection.owed) return { messages };
			// A recorded block is the message the transcript wrote, so a request carries
			// it only when that message is there. What a block says cannot stand in for
			// it: a mode that cycled writes blocks that say the same thing, and one copy
			// must not excuse another the request left out.
			const carried = new Map<string, number>();
			for (const message of messages) {
				if (!isModeBlock(message)) continue;
				const identity = blockIdentity(message);
				carried.set(identity, (carried.get(identity) ?? 0) + 1);
			}
			const requestMessages: AgentMessage[] = [...messages];
			let alignment: Array<number | undefined> | undefined;
			let inserted = 0;
			for (const block of projection.recorded) {
				const identity = blockIdentity(block.message);
				const count = carried.get(identity) ?? 0;
				if (count > 0) {
					carried.set(identity, count - 1);
					continue;
				}
				// Where the entry's boundary falls in this request, not in the whole
				// history: a request can add messages of its own and leave out history the
				// transcript still has, and a block must land in the same place from one
				// request to the next.
				alignment ??= alignRequest(messages, projection.history);
				const position = boundaryPosition(alignment, block.index, messages.length);
				requestMessages.splice(Math.min(position + inserted, requestMessages.length), 0, block.message);
				inserted += 1;
			}
			const owed = projection.owed;
			// A repair restates the mode as it is now, so it comes after everything the
			// request already says about the mode — including a block an older build
			// wrote, and one whose boundary this request no longer carries. Placing it at
			// its entry's boundary alone would put the current rules ahead of the stale
			// ones it is meant to replace.
			if (owed) {
				alignment ??= alignRequest(messages, projection.history);
				const position = boundaryPosition(alignment, owed.index, messages.length);
				let after = -1;
				for (let index = 0; index < requestMessages.length; index++) {
					if (isModeBlock(requestMessages[index]!)) after = index;
				}
				// Only the last thing the request says about the mode decides whether the
				// repair is already there. An older block that happens to say the same
				// thing cannot stand in for it: what the model reads last is the mode.
				const current = after >= 0 ? requestMessages[after] : undefined;
				if (!current || modeBlockKey(current) !== modeBlockKey(owed.message)) {
					requestMessages.splice(
						Math.max(Math.min(position + inserted, requestMessages.length), after + 1),
						0,
						owed.message,
					);
				}
			}
			return { messages: requestMessages };
		});

		const restorePlanState = (ctx: ExtensionContext, startWithPlan = false): void => {
			// Legacy tool lists predate these capabilities. Preserve only the ones
			// already active; ordinary tools still follow the saved branch selection.
			const activePlanTaskTools = pi.getActiveTools().filter((name) => PLAN_TASK_TOOLS.has(name));
			// Undo whatever the previous branch's entry applied before reading the next.
			restoreTools();
			const planStates = [...ctx.sessionManager.getBranch()].reverse().flatMap((entry) => {
				if (entry.type !== "custom" || entry.customType !== "step-plan") return [];
				const data = entry.data;
				// Skip malformed entries the same way `getStepPlanState` does, so a
				// branch and its live marker never disagree about the same history.
				if (!data || typeof data !== "object" || !("enabled" in data) || typeof data.enabled !== "boolean") {
					return [];
				}
				return [data as PlanState & LegacyPlanTodoFields];
			});
			const restoredPlanState = planStates[0];
			// The list to undo belongs to whichever entry narrowed it. An on-entry
			// wins over an older carried snapshot, so a newer plan session never
			// replays an earlier one's list; an off branch falls back to the last
			// entry that recorded one. This build records nothing on entry, so its
			// own entries only reach here after carrying a legacy list forward.
			const governingEntry = planStates.find((state) => state?.enabled || state?.toolsBeforePlanMode !== undefined);
			const legacyBaseline = governingEntry?.toolsBeforePlanMode;
			enabled = restoredPlanState?.enabled ?? false;
			planFilePath = restoredPlanState?.planFilePath;
			planSource = enabled ? (restoredPlanState?.planSource ?? "unknown") : undefined;
			// A proposal still waiting survives a restart, including a caller handoff
			// that already left the mode: the guard must keep holding work until
			// someone answers it, and only the answer clears this.
			const recordedPending = restoredPlanState?.pendingProposalHash;
			pendingProposal = typeof recordedPending === "string" ? recordedPending : undefined;
			// An entry older than the fact recorded the wait only in the transcript.
			// Migrate it once, so upgrading does not silently lift the gate on a
			// session whose proposal nobody has answered.
			//
			// Only when the entry carries no fact of its own: a build that wrote the
			// hash under an older entry version already answered this, and the
			// transcript scan would drop it — a question typed past a proposal makes
			// the scan report none, which is exactly the wait that build keeps.
			if (restoredPlanState && pendingProposal === undefined && (restoredPlanState.version ?? 2) < 3) {
				pendingProposal = findLegacyUnansweredHandoff(ctx.sessionManager)?.planHash;
				// Written back once, so every reader of the branch — the automatic-turn
				// guard, the RPC and SDK replies, a host's card — sees one fact rather
				// than a migrated memory next to an entry that still lacks it.
				if (pendingProposal !== undefined) {
					try {
						persistPlanState();
					} catch {
						// The wait still holds this process; the next restore retries the
						// migration because the entry stays below version 3.
					}
				}
			}
			if (legacyBaseline) {
				const baseline = unique([...legacyBaseline, ...activePlanTaskTools]);
				if (!sameToolOrder(pi.getActiveTools(), baseline)) pi.setActiveTools(baseline);
			}
			if (enabled) {
				planFilePath = resolvePlanFilePath(ctx);
				enable();
			}
			if (restoredPlanState) {
				migrateLegacyPlanTodos({
					persistedPlanState: restoredPlanState,
					events,
					extensionContext: ctx,
					persistMigratedPlanState: () => persistPlanState(legacyBaseline),
				});
			}
			if (startWithPlan && !enabled) {
				enter(ctx);
				return;
			}
			updateStatus(ctx, enabled, planSource, planFilePath);
		};
		pi.on("session_start", async (event, ctx) => {
			// Two extensions in one runner receive different API objects, so the
			// presence marker is keyed by the session the pre-check also reads.
			markPlanExtensionMounted(ctx.sessionManager);
			// A proposal nobody has answered must not be continued past by an
			// automatic turn starter. The session asks this before any of them, so
			// each feature does not need its own copy of the rule. The answer comes
			// from the session fact the handoff records, not from the transcript: a
			// scan cannot tell an answer from a question, and cannot see a decision
			// that wrote no user message (`/plan off`).
			ctx.registerAutomaticTurnGuard?.(() => pendingProposal !== undefined);
			restorePlanState(ctx, event.reason === "startup" && pi.getFlag("plan") === true);
		});
		pi.on("session_tree", async (_event, ctx) => {
			markPlanExtensionMounted(ctx.sessionManager);
			restorePlanState(ctx);
		});
	};

export const stepPlanExtension = createStepPlanExtension();
