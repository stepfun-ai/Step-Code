/**
 * Background-command completions, from the tool that started the command to the
 * session that should hear about it.
 *
 * The profile starts a detached command and returns at once, so the only place
 * that knows the command is over is the child's `exit` listener. That listener
 * runs long after the tool call returned and has no session context of its own,
 * so it publishes here; a feature extension subscribed through `pi` turns the
 * event into a message. The owner id keeps a host that runs several sessions in
 * one process from delivering a command's outcome to the wrong conversation.
 */

/** One background command that stopped running. */
export interface BackgroundCommandCompletion {
	/** Session that started the command, as `getOwnerId` reports it. */
	ownerId: string;
	/** Process id of the wrapper shell, when the spawn reported one. */
	pid?: number;
	/** First line of the command, bounded, as the process registry labels it. */
	label: string;
	/** Log file the command's stdout and stderr were written to. */
	logPath: string;
	/** Working directory the command ran in. */
	cwd: string;
	/** Exit code, or null when a signal ended the process. */
	exitCode: number | null;
	/** Signal that ended the process, when one did. */
	signal: string | null;
}

type CompletionListener = (completion: BackgroundCommandCompletion) => void;

const listeners = new Set<CompletionListener>();

/**
 * Listen for command completions. Returns the unsubscribe function.
 *
 * Every subscriber sees every owner's event and filters on `ownerId`: the hub
 * has no notion of a session, and a subscriber that dropped events for other
 * owners would have to know them all.
 */
export function subscribeToBackgroundCommandCompletions(listener: CompletionListener): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

/** Report one finished command. A throwing subscriber must not fail the child's exit handler. */
export function publishBackgroundCommandCompletion(completion: BackgroundCommandCompletion): void {
	for (const listener of listeners) {
		try {
			listener(completion);
		} catch {
			// A subscriber's failure is its own: the command already finished, and the
			// remaining subscribers still need their turn.
		}
	}
}
