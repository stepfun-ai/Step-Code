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

/** Unfinished calls kept for pairing; a run that never settles one must not grow the map. */
export const MAX_TRACKED_CALLS = 64;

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
 * Notice a model that keeps issuing the same call, and stop an unrecoverable loop.
 *
 * The signal is deliberately exact: tool name plus canonical arguments. That is
 * a fact about the request the client sent, not a guess about how repetitive the
 * wording looks, so no ordinary answer can trip it. The notice joins at most one
 * request per turn — repeating it would cost prompt space without adding
 * information — and only a run that keeps going is stopped.
 */
export function registerRepeatToolCallNotice(pi: ExtensionAPI): void {
	/**
	 * Every started call's arguments, keyed by id until its result lands. Started
	 * calls include ones a policy later blocks, and the arguments here are the
	 * request's, before any approval-time rewrite.
	 */
	const issued = new Map<string, { toolName: string; key: string }>();
	/** Consecutive identical *successful* calls. */
	let streak: { key: string; count: number } = { key: "", count: 0 };
	/** A notice waiting for the next request; consumed once to keep prompts small. */
	let pending: CustomMessage | undefined;
	/** The current turn already spent its one notice. */
	let noticeSentThisTurn = false;

	const resetStreak = (): void => {
		streak = { key: "", count: 0 };
		pending = undefined;
		noticeSentThisTurn = false;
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
		remember(event.toolCallId, event.toolName, event.args);
	});

	pi.on("tool_call", (event) => {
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
		const call = issued.get(event.toolCallId);
		issued.delete(event.toolCallId);
		if (!call) return;
		// A call that never ran, or that failed, cannot be repeated work: the next
		// identical call is the model trying again after an error.
		if (event.executed === false || event.isError) {
			streak = { key: "", count: 0 };
			return;
		}
		streak = call.key === streak.key ? { key: call.key, count: streak.count + 1 } : { key: call.key, count: 1 };
		if (streak.count !== REPEAT_REMINDER_LIMIT || noticeSentThisTurn) return;
		noticeSentThisTurn = true;
		pending = {
			role: "custom",
			customType: REPEAT_TOOL_CALL_NOTICE,
			content: noticeContent(call.toolName, streak.count),
			display: false,
			details: { toolName: call.toolName, count: streak.count },
			timestamp: Date.now(),
		};
	});

	pi.on("context", (event) => {
		if (!pending) return;
		const message = pending;
		pending = undefined;
		// The request view only: the notice is never appended to the transcript.
		return { messages: [...event.messages, message] };
	});

	// One notice per turn, and a new instruction restarts the count: repeating
	// across it is a new task. In-flight calls stay tracked — they belong to the
	// run, not to the streak.
	pi.on("turn_start", () => {
		noticeSentThisTurn = false;
	});
	pi.on("input", resetStreak);
}
