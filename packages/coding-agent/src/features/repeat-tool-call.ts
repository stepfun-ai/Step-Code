import { shortContentHash } from "@step-harness/agent-core";
import type { ImageContent, TextContent } from "@step-harness/providers";
import type { ExtensionAPI, ExtensionContext, ToolCallEventResult } from "../core/extensions/types.ts";

/**
 * Consecutive identical outputs of one call before its result carries a notice.
 * A second identical output is ordinary — a re-read to confirm, a poll that has
 * not moved yet — so the notice waits for the third.
 */
export const REPEAT_NOTICE_AFTER = 3;

/**
 * Identical runs of one batch before the next issue of it is refused.
 *
 * Measured on recorded sessions, a batch that later returned something new — in
 * every case a poll of a background job with no wait between polls — had
 * repeated identically 1–2 times in almost every case, while batches that never
 * changed ran on to 10–79 identical runs. An interactive run asks before refusing
 * the batch, so the person can exempt a legitimate repeat. Without a UI, the
 * first refusal gives the model another turn and only re-issuing the refused
 * batch unchanged ends the run.
 */
export const REPEAT_REFUSE_AFTER = 3;

/** Recorded in the session's execution trace for a call this guard refused. */
export const REPEAT_BLOCKED_BY = "repeat_call_guard";

/** Opens every text the guard adds to a tool result or a refusal. */
export const REPEAT_NOTICE_PREFIX = "[Step runtime notice]";

/** Call and batch identities kept for comparison; a long run must not grow without bound. */
const MAX_TRACKED_IDENTITIES = 512;

/** Stands in for a retention path the product generated, which differs on every run of the same output. */
const RETAINED_OUTPUT_PATH = "<retained output>";

/**
 * Canonical JSON, so key order cannot make one call look different from itself.
 * Input arrives from `JSON.parse`, so it holds no cycle and no BigInt; the catch
 * only keeps a malformed host payload from throwing inside a tool hook.
 */
function stableJson(value: unknown): string {
	const canonical = (entry: unknown): unknown => {
		if (Array.isArray(entry)) return entry.map(canonical);
		if (entry !== null && typeof entry === "object") {
			const source = entry as Record<string, unknown>;
			return Object.fromEntries(
				Object.keys(source)
					.sort()
					.map((key) => [key, canonical(source[key])]),
			);
		}
		return entry;
	};
	try {
		return JSON.stringify(canonical(value)) ?? "";
	} catch {
		return "";
	}
}

/** Fixed-size identity of a string: its length plus a 64-bit digest, so large bodies are not retained. */
function digest(text: string): string {
	return `${text.length}:${shortContentHash(text)}`;
}

/** Identify one call by tool name and complete canonical arguments, as the model issued them. */
export function callIdentity(toolName: string, args: unknown): string {
	return `${toolName}\u0000${digest(stableJson(args))}`;
}

/**
 * Identify what a call returned: every content part, and whether it failed.
 *
 * A tool that retains oversized output names a fresh file each run, so the same
 * output would never compare equal. That path is a value the product generated
 * and reports in `details.fullOutputPath`; it is replaced exactly, by value, and
 * nothing else in the output is touched.
 */
export function outputIdentity(
	content: readonly (TextContent | ImageContent)[],
	isError: boolean,
	details?: unknown,
): string {
	const retained =
		details !== null && typeof details === "object"
			? (details as { fullOutputPath?: unknown }).fullOutputPath
			: undefined;
	const stable = (text: string): string =>
		typeof retained === "string" && retained.length > 0 ? text.split(retained).join(RETAINED_OUTPUT_PATH) : text;
	// A non-text part is compared whole: its fields vary by producer (inline data,
	// or a stored attachment reference), and none of them may be assumed present.
	const parts = (Array.isArray(content) ? content : []).map((part) =>
		part?.type === "text" ? `t${digest(stable(part.text))}` : `p${digest(stableJson(part))}`,
	);
	return `${isError ? "error" : "ok"}|${parts.join("|")}`;
}

/**
 * Identify one assistant turn's calls as a multiset: order is ignored, so
 * parallel completion cannot matter, and any number of calls is one batch.
 */
export function batchIdentity(callIdentities: readonly string[]): string {
	return [...callIdentities].sort().join("\u0001");
}

function toolNamesOf(identities: Iterable<string>): string {
	return [...new Set([...identities].map((identity) => identity.slice(0, identity.indexOf("\u0000"))))].join(", ");
}

/** A fact about this one call, so it holds whatever its sibling calls returned. */
function repeatNotice(toolName: string, times: number): string {
	return (
		`${REPEAT_NOTICE_PREFIX} This ${toolName} call has returned exactly the same output for exactly the same ` +
		`arguments ${times} times in a row. If you are waiting for something to change, wait inside one command ` +
		"before checking again; otherwise use the output you already have, change what you check, or report what " +
		`is blocking you. A turn that issues the same calls again after they returned unchanged output ` +
		`${REPEAT_REFUSE_AFTER} times asks for a user decision in an interactive session and is refused without one.`
	);
}

function refusalReason(toolNames: string, times: number, final: boolean): string {
	const facts =
		`${REPEAT_NOTICE_PREFIX} Not run: this turn issued exactly the same calls (${toolNames}) that already returned ` +
		`unchanged output ${times} times in a row, and no call has returned anything new since. `;
	return final
		? `${facts}They were refused once already, so the run is stopped. Report what is blocking you.`
		: `${facts}Their output is already in the conversation, so use it. If you are waiting for something to change, ` +
				"wait inside one command before checking again instead of re-issuing the same check. " +
				"Issuing these calls unchanged again stops the run.";
}

function userStopReason(toolNames: string, times: number): string {
	return (
		`${REPEAT_NOTICE_PREFIX} Not run: this turn issued exactly the same calls (${toolNames}) that already returned ` +
		`unchanged output ${times} times in a row. The user chose to stop the task.`
	);
}

/** Insertion-ordered map that drops its least recently set entry past a bound. */
class BoundedMap<V> extends Map<string, V> {
	override set(key: string, value: V): this {
		this.delete(key);
		super.set(key, value);
		if (this.size > MAX_TRACKED_IDENTITIES) {
			const oldest = this.keys().next().value;
			if (oldest !== undefined) this.delete(oldest);
		}
		return this;
	}
}

interface BatchState {
	/** Every call's identity and output, so "identical" means the whole batch. */
	output: string;
	/** Consecutive identical runs with nothing new learned anywhere in between. */
	times: number;
	/** A refusal was delivered since the last new evidence or user message. */
	refused: boolean;
}

export interface RepeatToolCallClarification {
	toolNames: string;
	times: number;
}

export type RepeatToolCallClarificationResult = "stop" | "continue" | undefined;

export interface RepeatToolCallOptions {
	/**
	 * Read on every event so a settings change takes effect without a new session.
	 * Defaults to enabled.
	 */
	enabled?: () => boolean;
	/**
	 * Ask the person before refusing a repeated batch. Returning `undefined`
	 * keeps the non-interactive refusal behavior; `continue` exempts this batch.
	 */
	clarify?: (
		request: RepeatToolCallClarification,
		ctx: ExtensionContext,
		signal: AbortSignal,
	) => RepeatToolCallClarificationResult | Promise<RepeatToolCallClarificationResult>;
}

export interface RepeatToolCallGuard {
	/** The decision for one call without a clarification UI; undefined allows it. */
	decide(toolCallId: string): ToolCallEventResult | undefined;
	/** The decision for one call, asking once per batch when a UI is available. */
	decide(toolCallId: string, ctx: ExtensionContext): Promise<ToolCallEventResult | undefined>;
	/** Refuse the armed batch when no valid tool_call will reach the policy hook. */
	decideCurrentBatch(): ToolCallEventResult | undefined;
	/** Whether the current assistant turn has an armed repeated-batch refusal. */
	hasPendingDecision(): boolean;
	/** Describe the armed refusal without asking or mutating state. */
	describePendingDecision(): RepeatToolCallClarification | undefined;
	/** Exempt the current batch after an external coordinator chose Continue. */
	continueCurrentTurn(): void;
	/** Forget everything, for a new or switched session. */
	reset(): void;
}

/**
 * Stop a run that keeps issuing the same calls and getting the same answers.
 *
 * The signal is two facts the client observes directly, not a guess about how
 * repetitive the model's wording looks:
 * - the calls of one assistant turn, as tool name plus canonical arguments,
 *   compared as a multiset so completion order and batch size do not matter, and
 * - what every one of those calls returned, including calls that never ran.
 *
 * Identical arguments with different output are new information — a log that
 * grew, a test rerun after an edit — and any call returning something new drops
 * every batch's count, because the workspace or the model's knowledge moved.
 * A real user message does the same: the user may be asking for the same check
 * on purpose. Compaction and session changes forget everything, because the
 * model can no longer see the output that made a repeat redundant.
 *
 * Escalation:
 * - a call's third consecutive identical output carries a notice, first in its
 *   result so it survives retention and stays in the transcript;
 * - the next issue of a batch after three identical runs asks the person to stop
 *   or continue when an interactive clarification UI is available;
 * - continuing exempts that batch and restarts its count; stopping refuses every
 *   call in the batch and ends the run;
 * - without a clarification UI, the first refusal gives the model another turn
 *   and issuing the batch again after that refusal ends the run.
 *
 * The decision is returned rather than registered so the owner places it in its
 * own policy chain, ahead of any approval prompt: a call about to be refused must
 * not ask the user first, and handler registration order is not a contract.
 *
 * Limits: a loop that changes any argument, or adds a call whose output changes
 * every turn, is not a byte-identical repeat and is not recognised. The
 * non-interactive all-results termination hint still depends on every call
 * reaching the policy hook; an interactive user stop uses the stronger
 * batch-wide `stopTurn` signal and does not.
 */
export function createRepeatToolCallGuard(pi: ExtensionAPI, options: RepeatToolCallOptions = {}): RepeatToolCallGuard {
	const enabled = (): boolean => options.enabled?.() ?? true;

	/** Last output and consecutive identical count per call identity. */
	const calls = new BoundedMap<{ output: string; times: number }>();
	const batches = new BoundedMap<BatchState>();
	/** The current assistant turn: call identity by tool call id. */
	let turnCalls = new Map<string, string>();
	/** The current turn's batch identity, and its state before this turn ran. */
	let turnBatch: { identity: string; before: BatchState | undefined } | undefined;
	/** Output identity of each call of the current turn, as the tool or the loop returned it. */
	let turnOutputs = new Map<string, string>();
	/** A call this turn returned something its identity had not returned last time. */
	let turnLearned = false;
	/** The refusal armed for the current turn, if its batch is stale. */
	let refusal: { reason: string; terminate: boolean } | undefined;
	/** One clarification decision shared by every call in a parallel batch. */
	let turnDecision: Promise<ToolCallEventResult | undefined> | undefined;
	/** Cancels a pending clarification when its turn or session goes away. */
	let turnDecisionAbort: AbortController | undefined;
	/** Invalidates a pending clarification after a turn or session reset. */
	let turnGeneration = 0;
	/** The guard refused a call this turn, so the turn is not evidence. */
	let turnRefused = false;

	const startTurn = (): void => {
		turnGeneration++;
		turnDecisionAbort?.abort();
		turnDecisionAbort = undefined;
		turnCalls = new Map();
		turnBatch = undefined;
		turnOutputs = new Map();
		turnLearned = false;
		refusal = undefined;
		turnDecision = undefined;
		turnRefused = false;
	};
	const forget = (): void => {
		calls.clear();
		batches.clear();
		startTurn();
	};
	/** New evidence: what was stale may not be any more, but identical output still counts from one. */
	const relearn = (): void => {
		for (const state of batches.values()) {
			state.times = Math.min(state.times, 1);
			state.refused = false;
		}
	};
	const continueCurrentTurn = (): void => {
		for (const identity of turnCalls.values()) calls.delete(identity);
		if (turnBatch) batches.delete(turnBatch.identity);
		refusal = undefined;
		turnDecision = undefined;
		turnRefused = false;
	};

	pi.on("message_end", (event) => {
		if (event.message.role !== "assistant") return;
		startTurn();
		if (!enabled()) {
			forget();
			return;
		}
		for (const block of event.message.content) {
			if (block.type === "toolCall") turnCalls.set(block.id, callIdentity(block.name, block.arguments));
		}
		if (turnCalls.size === 0) return;
		const identity = batchIdentity([...turnCalls.values()]);
		const before = batches.get(identity);
		turnBatch = { identity, before };
		if (!before || before.times < REPEAT_REFUSE_AFTER) return;
		// Armed only: a turn that never reaches the policy hook (an aborted or
		// truncated reply) must not count as having been refused.
		refusal = {
			reason: refusalReason(toolNamesOf(turnCalls.values()), before.times, before.refused),
			terminate: before.refused,
		};
	});

	const record = (toolCallId: string, output: string, learned = true): boolean => {
		const identity = turnCalls.get(toolCallId);
		if (!identity) return false;
		turnOutputs.set(toolCallId, output);
		const previous = calls.get(identity);
		const times = previous?.output === output ? previous.times + 1 : 1;
		calls.set(identity, { output, times });
		if (learned && times === 1 && !turnLearned) {
			turnLearned = true;
			// Cleared at once, so a turn that is aborted or partly skipped afterwards
			// still leaves nothing stale behind.
			relearn();
		}
		return times >= REPEAT_NOTICE_AFTER;
	};

	pi.on("tool_result", (event) => {
		if (!enabled()) return;
		// Identity of the output the tool produced, before this guard or retention adds to it.
		const output = outputIdentity(event.content, event.isError, event.details);
		if (!record(event.toolCallId, output)) return;
		const times = calls.get(turnCalls.get(event.toolCallId)!)!.times;
		return { content: [{ type: "text", text: repeatNotice(event.toolName, times) }, ...event.content] };
	});

	pi.on("tool_execution_end", (event) => {
		// A call that never ran has no `tool_result`; its error is still what the
		// model saw, so the same rejected call repeated is a repeat too.
		if (!enabled() || event.executed !== false || turnOutputs.has(event.toolCallId) || turnRefused) return;
		const content = (event.result as { content?: (TextContent | ImageContent)[] } | undefined)?.content ?? [];
		record(event.toolCallId, outputIdentity(content, true), false);
	});

	pi.on("turn_end", () => {
		if (!enabled() || !turnBatch || turnRefused) return;
		// A call skipped without any result is not evidence either way.
		if (turnOutputs.size !== turnCalls.size) return;
		const output = [...turnCalls]
			.map(([id, identity]) => `${identity}=${turnOutputs.get(id)}`)
			.sort()
			.join("\u0001");
		const before = turnLearned ? undefined : batches.get(turnBatch.identity);
		batches.set(
			turnBatch.identity,
			before?.output === output
				? { output, times: before.times + 1, refused: before.refused }
				: { output, times: 1, refused: false },
		);
	});

	pi.on("message_start", (event) => {
		if (event.message.role === "user" && event.fromUser === true) relearn();
	});
	pi.on("session_compact", forget);
	pi.on("session_tree", forget);
	pi.on("session_shutdown", forget);

	const refuse = (terminate: boolean, reason: string, stopTurn = false): ToolCallEventResult => {
		if (!turnRefused && turnBatch) {
			turnRefused = true;
			const state = batches.get(turnBatch.identity);
			if (state) state.refused = true;
		}
		return { block: true, terminate, ...(stopTurn ? { stopTurn: true } : {}), reason, blockedBy: REPEAT_BLOCKED_BY };
	};

	function decide(toolCallId: string): ToolCallEventResult | undefined;
	function decide(toolCallId: string, ctx: ExtensionContext): Promise<ToolCallEventResult | undefined>;
	function decide(
		toolCallId: string,
		ctx?: ExtensionContext,
	): ToolCallEventResult | Promise<ToolCallEventResult | undefined> | undefined {
		if (!enabled() || !refusal || !turnCalls.has(toolCallId)) {
			return ctx ? Promise.resolve(undefined) : undefined;
		}
		if (!ctx || !options.clarify) {
			const decision = refuse(refusal.terminate, refusal.reason);
			return ctx ? Promise.resolve(decision) : decision;
		}
		if (turnDecision) return turnDecision;

		const generation = turnGeneration;
		const toolNames = toolNamesOf(turnCalls.values());
		const times = turnBatch?.before?.times ?? REPEAT_REFUSE_AFTER;
		const controller = new AbortController();
		turnDecisionAbort = controller;
		const contextSignal = ctx.signal;
		const abortFromContext = () => controller.abort();
		if (contextSignal?.aborted) controller.abort();
		else contextSignal?.addEventListener("abort", abortFromContext, { once: true });
		turnDecision = (async () => {
			let choice: RepeatToolCallClarificationResult;
			try {
				choice = await options.clarify!({ toolNames, times }, ctx, controller.signal);
			} catch {
				// A failed dialog must not turn into silent permission to repeat.
				choice = undefined;
			} finally {
				contextSignal?.removeEventListener("abort", abortFromContext);
				if (turnDecisionAbort === controller) turnDecisionAbort = undefined;
			}
			if (generation !== turnGeneration) {
				return {
					block: true,
					terminate: true,
					stopTurn: true,
					reason: `${REPEAT_NOTICE_PREFIX} Not run: the session changed before the repeat decision resolved.`,
					blockedBy: REPEAT_BLOCKED_BY,
				};
			}
			if (choice === "stop") return refuse(true, userStopReason(toolNames, times), true);
			if (choice === "continue") {
				// The person explicitly accepted this batch. Do not ask again on the
				// next identical turn until it has repeated enough to become stale.
				continueCurrentTurn();
				return undefined;
			}
			if (!enabled()) return undefined;
			return refuse(refusal.terminate, refusal.reason);
		})();
		return turnDecision;
	}

	return {
		decide,
		decideCurrentBatch: () => {
			if (!enabled() || !refusal) return undefined;
			return refuse(refusal.terminate, refusal.reason);
		},
		hasPendingDecision: () => enabled() && refusal !== undefined,
		describePendingDecision: () => {
			if (!enabled() || !refusal) return undefined;
			return {
				toolNames: toolNamesOf(turnCalls.values()),
				times: turnBatch?.before?.times ?? REPEAT_REFUSE_AFTER,
			};
		},
		continueCurrentTurn,
		reset: forget,
	};
}

/** Register the guard as a whole, for a host whose policy chain has no other member. */
export function registerRepeatToolCallNotice(pi: ExtensionAPI, options: RepeatToolCallOptions = {}): void {
	const guard = createRepeatToolCallGuard(pi, options);
	pi.on("tool_call", (event, ctx) => guard.decide(event.toolCallId, ctx));
	pi.on("session_start", () => guard.reset());
}
