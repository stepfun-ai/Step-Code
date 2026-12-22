/**
 * How a goal recovers from a model failure that is transient rather than final.
 *
 * A run ends when the session's own retries are exhausted. Before this module,
 * every failure that was not a usage or credit limit ended the goal as
 * `blocked`, so a network outage longer than the retry budget turned a long
 * task into a dead one: the transcript and the work on disk survived, but
 * nothing continued them. The classification and the schedule live here, apart
 * from the runtime that owns the timer, so both are testable without a session
 * and neither drifts from the other.
 *
 * The window counts time, not attempts, from the first transient failure of an
 * episode. One successful round ends the episode: a goal that keeps working is
 * never penalised for an outage it already survived.
 */

import { isRetryableAssistantError, type ProviderErrorKind } from "@step-harness/providers";

/**
 * Delay before each automatic continuation, then the episode ends.
 *
 * Each continuation is itself a run whose model requests retry for up to the session's `retry.maxElapsedMs`
 * (10 minutes by default) before it fails. With that default, the episode's continuations start about 1, 13 and 28
 * minutes after the first failure and the last one fails by about 38 minutes — three tiers is what fits the
 * 30-minute window. Longer delays were listed here once and never reached.
 */
const RECOVERY_DELAYS_MS = [60_000, 120_000, 300_000] as const;

/** Longest an episode may run, measured from its first transient failure. */
export const GOAL_RECOVERY_WINDOW_MS = 30 * 60_000;

/**
 * How a run's failure is treated. Nothing else: a goal's own `blocked` decision,
 * a token budget, and a user pause are all separate.
 */
export type GoalFailureKind =
	/** Transport, timeout, 5xx, throttling, or a closed model queue: worth continuing later. */
	| "transient"
	/** Usage, credit, or quota exhaustion: resuming after a top-up is the fix. */
	| "usage_limit"
	/** Auth, a rejected request, or anything unclassified: continuing repeats it. */
	| "fatal";

/** The failure facts a settled run reports; a subset of the assistant message. */
export interface GoalFailureFacts {
	readonly errorKind?: ProviderErrorKind;
	readonly errorMessage?: string;
}

/**
 * What the failure text says when the provider attached no structured kind:
 * the account cannot pay, so waiting changes nothing until the person tops up.
 * Kept to money and plan limits — overload, capacity and throttling are
 * temporary conditions and belong to the transient set.
 */
const USAGE_LIMIT_PATTERN =
	/quota|credit|balance|billing|insufficient\s+(?:funds|balance)|payment\s+required|usage\s+limit|plan\s+limit|\b402\b/iu;

/**
 * The closed-place answers Step's model queue synthesizes
 * (`step/model-queue.ts`): a 410 carrying `code: "queue_closed"` and one of the
 * reason texts below.
 *
 * They must be recognised before the structured kind, because that kind is
 * `invalid_request` — the queue answers 410, and every 4xx other than the
 * classified ones reads as a rejected request. Nothing about the request is
 * wrong in that case: the place in line ended (the pool was full, this user had
 * too many requests waiting, or the wait outlasted its bound), and a goal should
 * wait for the next attempt rather than conclude the work cannot be done.
 *
 * The session deliberately does not retry these, and that stays right: resending
 * immediately re-enters the queue under a fresh id. Waiting a minute and starting
 * a new goal round is a different thing from retrying the same request.
 */
const QUEUE_CLOSED_PATTERN =
	/queue_closed|request\s+queue|left\s+the\s+queue|waiting\s+in\s+line|waited\s+in\s+line|queue\s+status\s+request\s+failed/iu;

/**
 * Classify a settled run's failure.
 *
 * A closed queue is recognised first (see {@link QUEUE_CLOSED_PATTERN}). A quota is a usage limit, by kind or, when
 * the provider gave none, by its text. Everything else is transient exactly when the session would have retried it
 * (`isRetryableAssistantError`), and fatal otherwise.
 *
 * Using the session's own predicate is the point. This module once kept a copy of it, which drifted: an unclassified
 * `500 Internal Server Error` was retried by the session yet ended the goal as `blocked`, and a `400` whose text held
 * "5020" counted as transient. The drift also stranded the run: Autopilot resumes exactly the failures that predicate
 * accepts and yields to an active goal, so a failure the session retried but the goal called fatal was continued by
 * neither. With one predicate, every failure Autopilot would resume is one the goal owns.
 */
export function classifyGoalFailure(facts: GoalFailureFacts | undefined): GoalFailureKind {
	if (!facts) return "fatal";
	const message = facts.errorMessage ?? "";
	if (message && QUEUE_CLOSED_PATTERN.test(message)) return "transient";
	if (facts.errorKind === "quota") return "usage_limit";
	if (facts.errorKind === undefined && message && USAGE_LIMIT_PATTERN.test(message)) return "usage_limit";
	const retryable = isRetryableAssistantError({
		stopReason: "error",
		...(facts.errorKind === undefined ? {} : { errorKind: facts.errorKind }),
		...(message ? { errorMessage: message } : {}),
	});
	return retryable ? "transient" : "fatal";
}

/** How many continuations one episode may schedule. */
export const GOAL_RECOVERY_MAX_ATTEMPTS = RECOVERY_DELAYS_MS.length;

/**
 * How long to wait before continuation number `completed + 1`, or `undefined`
 * when the episode is over: every delay spent, or the window elapsed.
 *
 * @param completed continuations already scheduled in this episode (0-based count)
 * @param windowStartedAt epoch milliseconds of the episode's first transient failure
 * @param now epoch milliseconds
 */
export function nextRecoveryDelay(completed: number, windowStartedAt: number, now: number): number | undefined {
	if (!Number.isFinite(completed) || completed < 0) return undefined;
	if (!Number.isFinite(windowStartedAt) || !Number.isFinite(now)) return undefined;
	if (Math.floor(completed) >= RECOVERY_DELAYS_MS.length) return undefined;
	// A clock that moved backwards (a wall-clock correction) must not postpone the
	// decision forever; elapsed time is floored at zero.
	const elapsed = Math.max(0, now - windowStartedAt);
	if (elapsed >= GOAL_RECOVERY_WINDOW_MS) return undefined;
	const delay = RECOVERY_DELAYS_MS[Math.floor(completed)] as number;
	// The last continuation is allowed to run into the boundary, but not to
	// start after it.
	return elapsed + delay > GOAL_RECOVERY_WINDOW_MS ? undefined : delay;
}

/** What to tell the person when the episode ends without a recovery. */
export const GOAL_RECOVERY_EXHAUSTED_HINT =
	"Network or service errors persisted. Automatic recovery stopped; run /goal resume once you are back online.";

/** What to tell the person when a continuation is scheduled. */
export function recoveryScheduledHint(attempt: number, delayMs: number): string {
	const seconds = Math.round(delayMs / 1000);
	return `Model request failed (network or service error). Retrying automatically in ${seconds}s (${attempt}/${GOAL_RECOVERY_MAX_ATTEMPTS}).`;
}
