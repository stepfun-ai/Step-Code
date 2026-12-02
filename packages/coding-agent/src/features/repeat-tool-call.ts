import { shortContentHash } from "@step-harness/agent-core";
import type { ExtensionAPI } from "../core/extensions/types.ts";
import type { CustomMessage } from "../core/messages.ts";

export const REPEAT_TOOL_CALL_NOTICE = "step-repeat-tool-call";

/**
 * Tools whose repeated call writes the same bytes again.
 *
 * A repeat of these cannot express new work: the file either already holds that
 * content or the earlier call failed, and a failed call resets the streak. The
 * set only selects the wording — every tool is held to the same limits. Shell
 * tools stay out because their side effects cannot be read off the arguments.
 */
const MUTATING_TOOL_NAMES = new Set(["write", "edit", "write_file", "edit_file"]);

/**
 * Consecutive identical successful calls before the model is told, and before
 * the loop is stopped. Stopping is deliberately far away: repeats can be
 * legitimate (polling a command, re-reading a file that another process may
 * have changed), so the first notice invites a correction and only an
 * unrecoverable loop is cut.
 */
export const REPEAT_REMINDER_LIMIT = 3;
export const REPEAT_STOP_LIMIT = 10;

/**
 * Period detection for a loop that alternates instead of repeating one call.
 *
 * `ABAB` and `ABCABC` never extend a same-call streak, so the limit above cannot
 * see them. They are still a loop: the same few calls, in the same order, with
 * identical arguments each time.
 *
 * The shorter period bound is what separates a loop from ordinary work. An
 * `edit` that changes something and a `test` that checks it is `ABCB` — keyed by
 * arguments, the second edit differs from the first — so a real edit/test cycle
 * does not match. Only a cycle reissuing the exact same calls does, and even then
 * it is reported rather than stopped: a repeat cycle can be a legitimate retry
 * loop over external state, and a notice is cheap where a stop is not.
 */
export const CYCLE_MIN_PERIOD = 2;
export const CYCLE_MAX_PERIOD = 4;
/** Full periods that must repeat before the cycle is reported. */
export const CYCLE_REPEATS = 3;

/** Unfinished calls kept for pairing; a run that never settles one must not grow the map. */
export const MAX_TRACKED_CALLS = 64;
/** Successful calls kept for cycle detection: enough for the longest reported period. */
const CYCLE_HISTORY_SIZE = CYCLE_MAX_PERIOD * CYCLE_REPEATS + CYCLE_MAX_PERIOD;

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

/**
 * Identify one call: the tool, its canonical length, and a digest of the
 * canonical JSON. Comparing fixed-size digests keeps a large argument — a
 * written file body — out of memory while two calls are told apart. A digest
 * collision within one streak is a 2^-64 event, and the length has to match too.
 */
function callKey(toolName: string, args: unknown): string {
	const canonical = stableJson(args);
	return `${toolName}\u0000${canonical.length}\u0000${shortContentHash(canonical)}`;
}

function noticeContent(toolName: string, count: number): string {
	// No other tool ran in between, so a read-only call sees the same workspace and
	// a write overwrites what it already wrote. Not "no new information": a shell
	// command can legitimately report different state each run.
	const shared = `[Step runtime notice] ${toolName} has now run ${count} times in a row with exactly the same arguments, and no other tool ran in between.`;
	return MUTATING_TOOL_NAMES.has(toolName)
		? `${shared} The earlier call already wrote this exact content, so this repetition changes nothing.`
		: `${shared} Change the arguments to make progress, or stop and report what is blocking you.`;
}

function stopReason(toolName: string, count: number): string {
	return (
		`${toolName} was called ${count} times in a row with exactly the same arguments and no other tool ran in between, ` +
		"so it was stopped instead of running again. Report what is blocking, and change the approach rather than repeating this call."
	);
}

/**
 * The shortest period that repeats at the end of `history`, if any.
 *
 * "Repeats" means the last `period * CYCLE_REPEATS` entries are the same
 * `period` entries over and over, compared by call identity. A tail of one
 * distinct call is left to the same-call streak, which owns that case and has a
 * stronger response, so `AAAAAA` is never reported as an `ABAB`-shaped cycle.
 */
export function detectCycle(history: readonly string[]): { period: number } | undefined {
	for (let period = CYCLE_MIN_PERIOD; period <= CYCLE_MAX_PERIOD; period++) {
		const span = period * CYCLE_REPEATS;
		if (history.length < span) continue;
		const tail = history.slice(history.length - span);
		// One distinct call repeating is a streak, not a cycle; the streak path
		// reports it with wording and a stop limit that fit it.
		if (new Set(tail).size < 2) continue;
		let repeats = true;
		for (let index = period; index < span; index++) {
			if (tail[index] !== tail[index - period]) {
				repeats = false;
				break;
			}
		}
		if (repeats) return { period };
	}
	return undefined;
}

function cycleNoticeContent(period: number, toolNames: readonly string[]): string {
	const sequence = toolNames.join(" -> ");
	return (
		`[Step runtime notice] The last ${period * CYCLE_REPEATS} calls were the same ${period} calls repeating in the same order ` +
		`with exactly the same arguments: ${sequence}. Repeating the cycle cannot produce new information. ` +
		"Change what you pass to at least one of them, or stop and report what is blocking you."
	);
}

/**
 * Notice a model that keeps issuing the same call, and stop an unrecoverable loop.
 *
 * Two shapes are recognised, and the response differs by how unusual each is:
 * - One call repeating (`AAAA`) is almost certainly stuck, so it is reported at
 *   three and stopped at ten.
 * - A short cycle of distinct calls (`ABAB`, `ABCABC`) can be legitimate work, so
 *   it is only reported — never stopped — once it has repeated three times.
 *
 * Both signals are exact: tool name plus canonical arguments. That is a fact
 * about the request the client sent, not a guess about how repetitive the wording
 * looks, so no ordinary answer can trip either. The notice joins at most one
 * request per turn — repeating it would cost prompt space without adding
 * information.
 */
export interface RepeatToolCallOptions {
	/**
	 * Read once per call so a settings change takes effect without a new session.
	 * Defaults to enabled.
	 */
	enabled?: () => boolean;
}

export function registerRepeatToolCallNotice(pi: ExtensionAPI, options: RepeatToolCallOptions = {}): void {
	const enabled = (): boolean => options.enabled?.() ?? true;

	/**
	 * Every started call's arguments, keyed by id until its result lands. Started
	 * calls include ones a policy later blocks, and the arguments here are the
	 * request's, before any approval-time rewrite.
	 */
	const issued = new Map<string, { toolName: string; key: string }>();
	/** Consecutive identical *successful* calls. */
	let streak: { key: string; count: number } = { key: "", count: 0 };
	/** Recent successful calls, for spotting a cycle that a streak cannot see. */
	let history: string[] = [];
	/** A notice waiting for the next request; consumed once to keep prompts small. */
	let pending: CustomMessage | undefined;
	/** The current turn already spent its one notice. */
	let noticeSentThisTurn = false;

	const resetStreak = (): void => {
		streak = { key: "", count: 0 };
		history = [];
		pending = undefined;
		noticeSentThisTurn = false;
	};

	const queueNotice = (message: CustomMessage): void => {
		if (noticeSentThisTurn) return;
		noticeSentThisTurn = true;
		pending = message;
	};

	const remember = (toolCallId: string, toolName: string, args: unknown): void => {
		issued.set(toolCallId, { toolName, key: callKey(toolName, args) });
		// An aborted or crashed run may never deliver the matching end. Keep the
		// map bounded rather than holding one entry per unfinished call forever.
		if (issued.size > MAX_TRACKED_CALLS) {
			const oldest = issued.keys().next().value;
			if (oldest !== undefined) issued.delete(oldest);
		}
	};

	pi.on("tool_execution_start", (event) => {
		if (!enabled()) return;
		remember(event.toolCallId, event.toolName, event.args);
	});

	pi.on("tool_call", (event) => {
		if (!enabled()) return;
		// The start event normally arrived first; a host that dispatches the policy
		// hook first still gets a decision from the arguments themselves.
		const call = issued.get(event.toolCallId) ?? {
			toolName: event.toolName,
			key: callKey(event.toolName, event.input),
		};
		const prospective = call.key === streak.key ? streak.count + 1 : 1;
		if (prospective < REPEAT_STOP_LIMIT) return;
		return { block: true, terminate: true, reason: stopReason(call.toolName, prospective) };
	});

	pi.on("tool_execution_end", (event) => {
		if (!enabled()) return;
		const call = issued.get(event.toolCallId);
		issued.delete(event.toolCallId);
		if (!call) return;
		// A call that never ran, or that failed, cannot be repeated work: the next
		// identical call is the model trying again after an error. A failure also
		// breaks any cycle: the same calls returning different results is progress.
		if (event.executed === false || event.isError) {
			streak = { key: "", count: 0 };
			history = [];
			return;
		}

		streak = call.key === streak.key ? { key: call.key, count: streak.count + 1 } : { key: call.key, count: 1 };
		// Every successful call joins the cycle history before either check runs, so
		// an entry that also spends the streak's notice is not a gap in the sequence.
		history.push(call.key);
		if (history.length > CYCLE_HISTORY_SIZE) history = history.slice(history.length - CYCLE_HISTORY_SIZE);

		if (streak.count === REPEAT_REMINDER_LIMIT) {
			queueNotice({
				role: "custom",
				customType: REPEAT_TOOL_CALL_NOTICE,
				content: noticeContent(call.toolName, streak.count),
				display: false,
				details: { toolName: call.toolName, count: streak.count },
				timestamp: Date.now(),
			});
			return;
		}

		const cycle = detectCycle(history);
		if (!cycle) return;
		const toolNames = history.slice(history.length - cycle.period).map((key) => key.slice(0, key.indexOf("\u0000")));
		queueNotice({
			role: "custom",
			customType: REPEAT_TOOL_CALL_NOTICE,
			content: cycleNoticeContent(cycle.period, toolNames),
			display: false,
			details: { period: cycle.period, toolNames },
			timestamp: Date.now(),
		});
	});

	pi.on("context", (event) => {
		if (!pending) return;
		const message = pending;
		pending = undefined;
		// The request view only: the notice is never appended to the transcript.
		return { messages: [...event.messages, message] };
	});

	// A new turn may spend one notice again. The streak and the cycle history
	// survive it: a loop does not care where a turn boundary falls.
	pi.on("turn_start", () => {
		noticeSentThisTurn = false;
	});
	// A new instruction starts a new count: repeating across it is a new task.
	pi.on("input", resetStreak);
}
