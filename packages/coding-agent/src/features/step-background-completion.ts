/**
 * Report a finished background command to the session that started it.
 *
 * Why: `run_command(run_in_background)` returns at once, and the only signal
 * that the command is over used to be the model reading the log again. Recorded
 * sessions show what that costs — `bash_list` was 93% redundant and commands
 * were followed by `sleep`-then-check loops — because the tool instructions
 * asked for exactly that. The profile now publishes an exit event
 * (`step/background-command-completions.ts`); this extension turns it into a
 * message, so the result arrives once instead of being polled.
 *
 * Delivery: a completion while the session is idle starts a turn, the way a
 * delegate finishing does. Completions may also be the tail of a user's own
 * long task, so a plain user message resets the wake allowance and a burst of
 * exits degrades to context instead of chaining turns forever.
 */

import { lstat, open } from "node:fs/promises";
import type { ExtensionAPI, ExtensionContext, ExtensionFactory } from "../core/extensions/types.ts";
import {
	type BackgroundCommandCompletion,
	subscribeToBackgroundCommandCompletions,
} from "../step/background-command-completions.ts";
import { escapeXmlAttr } from "./subagent/lane-events.ts";

/** Custom type of the injected notice; the UI renders it as a session entry. */
export const BACKGROUND_COMPLETION_CUSTOM_TYPE = "background-command-completion";

/**
 * Turns opened by completions before a further completion lands as context.
 *
 * A command that starts another background command can otherwise wake its own
 * parent forever. Three is enough for the fan-out a real task has (a build, then
 * its tests) while a cascade stops costing turns.
 */
export const MAX_COMPLETION_WAKES = 3;

/** Bytes of the log tail the notice carries. Enough for the last test failures, not the whole build. */
const LOG_TAIL_BYTES = 4_096;

/** Lines of log tail the notice carries; the byte window is cut to this many trailing lines. */
const LOG_TAIL_LINES = 24;

/** One finished command as the model reads it: status, log path, and the tail that answers "what happened". */
export function backgroundCompletionNotice(completion: BackgroundCommandCompletion, tail: string | undefined): string {
	const status =
		completion.exitCode === null
			? `terminated by ${completion.signal ?? "a signal"}`
			: completion.exitCode === 0
				? "0 (completed)"
				: `${completion.exitCode} (failed)`;
	const lines = [
		`<background-command-notice${completion.pid !== undefined ? ` pid="${completion.pid}"` : ""}>`,
		`Background command finished: ${escapeXmlAttr(completion.label)}`,
		`Exit status: ${status}`,
		`Directory: ${escapeXmlAttr(completion.cwd)}`,
		`Log: ${escapeXmlAttr(completion.logPath)}`,
	];
	const body = tail?.trim();
	// The tail is best-effort: on Windows the parent drains the child's pipes into
	// the log, so the last chunk can still be in flight when the exit is reported.
	// The exit status is the fact this notice exists to carry; never claim the log
	// is empty, only that nothing was captured yet.
	lines.push(
		body
			? `Last output:\n${escapeXmlAttr(body)}`
			: "Last output: (nothing captured yet — read the log if you need it)",
	);
	lines.push(
		"This notice is that command's result: do not poll its log, its pid, or bash_list to confirm it. Read the log only if you need output beyond the tail above.",
		"</background-command-notice>",
	);
	return lines.join("\n");
}

/**
 * The last lines of a log, read positionally so a large log is never loaded whole.
 *
 * A log that vanished or cannot be read is not an error: the exit status is the
 * fact this notice exists to carry, and the path is printed either way.
 */
export async function readLogTail(logPath: string): Promise<string | undefined> {
	const stats = await lstat(logPath).catch(() => undefined);
	if (!stats?.isFile() || stats.size === 0) return undefined;
	const handle = await open(logPath, "r").catch(() => undefined);
	if (!handle) return undefined;
	try {
		const length = Math.min(stats.size, LOG_TAIL_BYTES);
		const position = stats.size - length;
		const buffer = Buffer.alloc(length);
		const { bytesRead } = await handle.read(buffer, 0, length, position);
		const text = buffer.subarray(0, bytesRead).toString("utf8");
		// A window that starts mid-line starts with a partial line; drop it so the
		// tail never presents half a stack trace as the whole one.
		const lines = text.split("\n");
		if (position > 0) lines.shift();
		return lines.slice(-LOG_TAIL_LINES).join("\n");
	} catch {
		return undefined;
	} finally {
		await handle.close().catch(() => undefined);
	}
}

/** Options for {@link createStepBackgroundCompletionExtension}. */
export interface StepBackgroundCompletionOptions {
	/** Read on every completion so a settings change applies without a new session. Defaults to enabled. */
	enabled?: () => boolean;
	/** Tail reader, injectable for tests. */
	readTail?: (logPath: string) => Promise<string | undefined>;
}

/**
 * Deliver background-command completions to the session that started them.
 *
 * The subscription outlives no conversation: it is dropped when this extension
 * runtime is torn down, so a replaced session never receives another session's
 * notices. Within one host process, `ownerId` is what separates them.
 */
export function createStepBackgroundCompletionExtension(
	options: StepBackgroundCompletionOptions = {},
): ExtensionFactory {
	return (pi: ExtensionAPI): void => {
		const enabled = (): boolean => options.enabled?.() ?? true;
		const readTail = options.readTail ?? readLogTail;
		/** The conversation these notices belong to; unset until the session reports itself. */
		let ownerId: string | undefined;
		/** Completion-opened turns since the last message a person wrote. */
		let completionWakes = 0;

		const currentOwner = (ctx: ExtensionContext | undefined): string | undefined => {
			if (!ctx) return undefined;
			try {
				return ctx.sessionManager.getSessionId();
			} catch {
				// A context from a replaced session throws on read; it names no owner.
				return undefined;
			}
		};

		const unsubscribe = subscribeToBackgroundCommandCompletions((completion) => {
			if (!enabled() || ownerId === undefined || completion.ownerId !== ownerId) return;
			void (async () => {
				const tail = await readTail(completion.logPath);
				// The world may have moved while the tail was read: a teardown that
				// replaced this session must not receive the notice, and a stale
				// generation throws on the next call in.
				const wake = completionWakes < MAX_COMPLETION_WAKES;
				try {
					pi.sendMessage(
						{
							customType: BACKGROUND_COMPLETION_CUSTOM_TYPE,
							content: backgroundCompletionNotice(completion, tail),
							display: true,
						},
						{ deliverAs: "followUp", triggerTurn: wake },
					);
				} catch {
					return;
				}
				if (wake) completionWakes += 1;
			})();
		});

		pi.on("session_start", (_event, ctx) => {
			ownerId = currentOwner(ctx);
			completionWakes = 0;
		});
		// A person writing resets the allowance: the burst is over, and their next
		// command's completions should be able to wake again.
		pi.on("message_start", (event) => {
			if (event.message.role === "user" && event.fromUser === true) completionWakes = 0;
		});
		pi.on("session_shutdown", () => unsubscribe());
	};
}
