import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import type { Tool as McpTool } from "@modelcontextprotocol/sdk/types.js";

/**
 * Process-wide MCP connection pool.
 *
 * Every Step session in one process (the TUI after `/new` or `/resume`, or
 * multiple sessions in an embedded host) discovers the same configured servers. Connecting per
 * session spawned one stdio child per server per open chat; the pool keeps one
 * connection per server identity and hands sessions leases on it instead.
 *
 * Ownership:
 * - The pool owns each connection, its catalog refreshes and its close.
 * - A session owns only its lease: it publishes the shared catalog into its own
 *   tool registry and releases the lease on `session_shutdown`.
 * - A connection whose last lease is released closes immediately for a quit
 *   (the process or session is going away) or after an idle grace for a session
 *   replacement, so the next session in the same process reuses it.
 *
 * A closed connection leaves the pool at once. A failed start leaves it too, so
 * the next session connects again rather than inheriting the failure, unless a
 * lease that keeps the server available (a long-running host's, see
 * `StepMcpRetryPolicy`) still holds it: then the entry stays, reconnects in the
 * background with backoff, and later leases see it as recovering at once instead
 * of starting and waiting for another attempt of their own.
 * Separate processes (subagent RPC children, a second `step`) keep separate pools.
 */

/** The part of a connection the pool needs to manage it. */
export interface StepMcpPoolConnection {
	/** Aborts when the connection closes, for any reason. */
	readonly signal: AbortSignal;
	/** The current, already filtered catalog. The pool replaces it on refresh. */
	tools: McpTool[];
}

export interface StepMcpPoolAdapter<TItem, TConnection extends StepMcpPoolConnection> {
	/** Identity of a server; equal keys share one connection. */
	key(item: TItem): string;
	/** Connect and list the initial catalog; `signal` is the pool-owned lifetime. */
	connect(item: TItem, signal: AbortSignal, onToolsChanged: () => void): Promise<TConnection>;
	/** List the filtered catalog again after a `tools/list_changed` notification. */
	listTools(connection: TConnection, item: TItem): Promise<McpTool[]>;
	close(connection: TConnection): Promise<void>;
}

/** Callbacks one lease receives about its shared connection. */
export interface StepMcpLeaseListener {
	/** The catalog changed; `previous` is what the lease last saw. */
	onToolsChanged?(tools: readonly McpTool[], previous: readonly McpTool[]): void;
	/** A catalog refresh failed; the previous tools stay published. */
	onRefreshFailed?(error: unknown): void;
	/** The connection closed while this lease held it. */
	onClosed?(): void;
}

/**
 * How a holder that keeps a server available retries its failed starts. While
 * such a lease holds a server, a retriable failure keeps the pool entry: it
 * reconnects after `initialDelayMs`, doubling up to `maxDelayMs`. After
 * `maxAttempts` consecutive failures it stops retrying on its own and tries once
 * more whenever a new lease arrives or a holder calls `reconnect()`, so a server
 * that stays down costs nothing while nobody asks for it.
 */
export interface StepMcpRetryPolicy {
	readonly initialDelayMs: number;
	readonly maxDelayMs: number;
	readonly maxAttempts: number;
	/** Whether another attempt can succeed without the user acting (an authentication failure cannot). */
	retriable(error: unknown): boolean;
}

/**
 * Where a lease's server stands once its first attempt finished: `connected`;
 * `recovering`, failed and retrying in the background (`ready()` resolves when an
 * attempt succeeds); or `failed`, which `ready()` reports as its rejection too.
 */
export type StepMcpLeaseOutcome =
	| { readonly status: "connected" }
	| { readonly status: "recovering" | "failed"; readonly error: unknown };

export interface StepMcpLease<TConnection> {
	/**
	 * Settles with the shared connection, or its startup failure. A recovering
	 * server resolves when a background attempt connects instead. Aborting
	 * `signal` only stops this wait.
	 */
	ready(signal?: AbortSignal): Promise<TConnection>;
	/**
	 * Settles once the server's first attempt has finished, at once for a server
	 * that is connected or already recovering: a caller that must not wait for a
	 * server known to be down reads this before `ready()`.
	 */
	settled(signal?: AbortSignal): Promise<StepMcpLeaseOutcome>;
	/** Try a recovering server again now, restarting its backoff. Other states ignore it. */
	reconnect(): void;
	/**
	 * Settle with the result of a current attempt: wait for one in flight and, if
	 * the server is still recovering, run one more now. Unlike `ready()`, this
	 * reports a failed attempt even while another holder keeps the server retrying.
	 */
	probe(signal?: AbortSignal): Promise<StepMcpLeaseOutcome>;
	/**
	 * Drop this lease. `immediate` closes a connection no other lease holds now;
	 * otherwise it idles for the pool's grace period first. Settles once a
	 * close it caused has finished. Releasing twice is a no-op.
	 */
	release(options?: { immediate?: boolean }): Promise<void>;
}

/** How long a connection with no leases stays open for the next session. */
export const DEFAULT_STEP_MCP_IDLE_MS = 30_000;

interface PoolEntry<TItem, TConnection extends StepMcpPoolConnection> {
	readonly key: string;
	readonly item: TItem;
	/** The pool-owned lifetime of every attempt; aborted when the entry closes. */
	readonly controller: AbortController;
	/** Resolves with the first connection any attempt makes; rejects once the entry gives up. */
	readonly ready: Promise<TConnection>;
	readonly resolveReady: (connection: TConnection) => void;
	readonly rejectReady: (error: unknown) => void;
	/** Settles, never rejects, once the first attempt has finished. */
	firstAttempt: Promise<void>;
	readonly listeners: Set<StepMcpLeaseListener>;
	/** Leases that keep this server available, with their retry policy. */
	readonly retainers: Map<StepMcpLeaseListener, StepMcpRetryPolicy>;
	/** The attempt in flight, if any; settles, never rejects. */
	attempt?: Promise<void>;
	/** Set while the server failed and a retainer keeps it retrying. */
	recovery?: { error: unknown; failures: number; timer?: NodeJS.Timeout };
	/** Why the entry gave up, for `settled()`. */
	failure?: unknown;
	connection?: TConnection;
	idleTimer?: NodeJS.Timeout;
	closing?: Promise<void>;
	refreshPending: boolean;
	refreshing: boolean;
}

export class StepMcpPool<TItem, TConnection extends StepMcpPoolConnection> {
	private readonly adapter: StepMcpPoolAdapter<TItem, TConnection>;
	private readonly entries = new Map<string, PoolEntry<TItem, TConnection>>();
	private idleMs: number;

	constructor(adapter: StepMcpPoolAdapter<TItem, TConnection>, options: { idleMs?: number } = {}) {
		this.adapter = adapter;
		this.idleMs = options.idleMs ?? DEFAULT_STEP_MCP_IDLE_MS;
	}

	/** Change the idle grace; applies to connections that become idle afterwards. */
	setIdleMs(ms: number): void {
		this.idleMs = Math.max(0, ms);
	}

	/** Number of live (connecting, connected or recovering) pooled connections. */
	get size(): number {
		return this.entries.size;
	}

	/** Keys of live pooled connections with their lease counts, for diagnostics and tests. */
	snapshot(): Array<{ key: string; leases: number; connected: boolean }> {
		return [...this.entries.values()].map((entry) => ({
			key: entry.key,
			leases: entry.listeners.size,
			connected: entry.connection !== undefined,
		}));
	}

	/**
	 * Lease the server's shared connection, opening it when none is live. `retry`
	 * makes this lease keep the server available: while it holds the entry, a
	 * retriable start failure keeps it in the pool and reconnects it in the
	 * background (see `StepMcpRetryPolicy`). `lostWith` opens a missing entry as
	 * already recovering from that error: a holder reconnecting a server that just
	 * dropped, so other leases do not wait for its first attempt.
	 */
	acquire(
		item: TItem,
		listener: StepMcpLeaseListener = {},
		options: { retry?: StepMcpRetryPolicy; lostWith?: unknown } = {},
	): StepMcpLease<TConnection> {
		const key = this.adapter.key(item);
		let entry = this.entries.get(key);
		if (!entry || entry.closing) entry = this.open(key, item, options.lostWith);
		if (entry.idleTimer) {
			clearTimeout(entry.idleTimer);
			entry.idleTimer = undefined;
		}
		// A distinct object per lease, so one listener shared by two leases still counts twice.
		const own: StepMcpLeaseListener = {
			onToolsChanged: listener.onToolsChanged?.bind(listener),
			onRefreshFailed: listener.onRefreshFailed?.bind(listener),
			onClosed: listener.onClosed?.bind(listener),
		};
		entry.listeners.add(own);
		if (options.retry) entry.retainers.set(own, options.retry);
		// A recovering server that stopped retrying on its own tries again for a new holder,
		// in the background: the holder reads it as recovering and does not wait.
		if (entry.recovery && !entry.attempt && !entry.recovery.timer) this.startAttempt(entry);
		const held = entry;
		let released = false;
		const outcome = (): StepMcpLeaseOutcome => {
			if (held.connection && !held.connection.signal.aborted) return { status: "connected" };
			if (held.recovery) return { status: "recovering", error: held.recovery.error };
			return { status: "failed", error: held.failure ?? new Error("MCP connection closed") };
		};
		const reconnect = (): void => {
			const recovery = held.recovery;
			if (released || !recovery || held.attempt || held.closing) return;
			if (recovery.timer) clearTimeout(recovery.timer);
			recovery.timer = undefined;
			// Restart the backoff: a user asked, so the next failure waits the shortest delay.
			recovery.failures = 0;
			this.startAttempt(held);
		};
		return {
			ready: (signal) => raceAbort(held.ready, signal),
			settled: async (signal) => {
				await raceAbort(held.firstAttempt, signal);
				return outcome();
			},
			reconnect,
			probe: async (signal) => {
				await raceAbort(held.firstAttempt, signal);
				// An attempt already running may have started before the server became startable.
				if (held.attempt) await raceAbort(held.attempt, signal);
				reconnect();
				if (held.attempt) await raceAbort(held.attempt, signal);
				return outcome();
			},
			release: async (options = {}) => {
				if (released) return;
				released = true;
				held.listeners.delete(own);
				held.retainers.delete(own);
				if (held.listeners.size > 0 || held.closing) {
					// Nobody keeps the server available any more: stop retrying. An attempt in
					// flight still settles it; a failure then rejects the remaining holders.
					if (held.retainers.size === 0 && held.recovery && !held.attempt) this.giveUp(held, held.recovery.error);
					return held.closing;
				}
				// A recovering server has no connection to keep for the next session: stop its retries now.
				if (options.immediate || this.idleMs === 0 || held.recovery) return this.closeEntry(held);
				held.idleTimer = setTimeout(() => {
					held.idleTimer = undefined;
					if (held.listeners.size === 0) void this.closeEntry(held);
				}, this.idleMs);
				// An idle connection must not keep the process alive on its own.
				held.idleTimer.unref?.();
			},
		};
	}

	/**
	 * Close connections no lease holds, without waiting for their idle grace.
	 * A quitting CLI session uses this so servers left idle by an earlier `/new`
	 * close gracefully before the process exits; held connections are untouched.
	 */
	async closeIdle(): Promise<void> {
		const idle = [...this.entries.values()].filter((entry) => entry.listeners.size === 0);
		await Promise.all(idle.map((entry) => this.closeEntry(entry)));
	}

	/** Close every pooled connection; hosts call this on process shutdown. */
	async closeAll(): Promise<void> {
		await Promise.all([...this.entries.values()].map((entry) => this.closeEntry(entry)));
	}

	private open(key: string, item: TItem, lostWith?: unknown): PoolEntry<TItem, TConnection> {
		let resolveReady: (connection: TConnection) => void = () => undefined;
		let rejectReady: (error: unknown) => void = () => undefined;
		const ready = new Promise<TConnection>((resolve, reject) => {
			resolveReady = resolve;
			rejectReady = reject;
		});
		// Leases observe a failure through their own `ready`; this only marks it handled.
		ready.catch(() => undefined);
		const entry: PoolEntry<TItem, TConnection> = {
			key,
			item,
			controller: new AbortController(),
			ready,
			resolveReady,
			rejectReady,
			firstAttempt: Promise.resolve(),
			listeners: new Set<StepMcpLeaseListener>(),
			retainers: new Map<StepMcpLeaseListener, StepMcpRetryPolicy>(),
			refreshPending: false,
			refreshing: false,
		};
		this.entries.set(key, entry);
		if (lostWith === undefined) {
			entry.firstAttempt = this.startAttempt(entry);
		} else {
			entry.recovery = { error: lostWith, failures: 0 };
			void this.startAttempt(entry);
		}
		return entry;
	}

	/** Run one connection attempt for `entry`; the returned promise never rejects. */
	private startAttempt(entry: PoolEntry<TItem, TConnection>): Promise<void> {
		const { controller } = entry;
		const onToolsChanged = () => {
			entry.refreshPending = true;
			void this.refresh(entry);
		};
		const attempt = this.adapter.connect(entry.item, controller.signal, onToolsChanged).then(
			async (connection) => {
				if (controller.signal.aborted) {
					// Released while connecting: nobody will use this connection. `closing`
					// awaits this attempt, so shutdown does not outlive the child process.
					await this.adapter.close(connection).catch(() => undefined);
					return;
				}
				// Closed between the handshake and this callback.
				if (connection.signal.aborted) {
					this.failed(entry, new Error("MCP connection closed"));
					return;
				}
				if (entry.recovery?.timer) clearTimeout(entry.recovery.timer);
				entry.recovery = undefined;
				entry.connection = connection;
				connection.signal.addEventListener("abort", () => this.onConnectionClosed(entry), { once: true });
				entry.resolveReady(connection);
				// Notifications that arrived during the handshake are applied now.
				void this.refresh(entry);
			},
			(error: unknown) => {
				// `closeEntry` already rejected the holders with the release reason.
				if (!controller.signal.aborted) this.failed(entry, error);
			},
		);
		const tracked: Promise<void> = attempt.finally(() => {
			if (entry.attempt === tracked) entry.attempt = undefined;
		});
		entry.attempt = tracked;
		return tracked;
	}

	/**
	 * An attempt failed. With a retainer and a retriable error the entry stays,
	 * recovering, and tries again after the policy's backoff; otherwise it gives up.
	 */
	private failed(entry: PoolEntry<TItem, TConnection>, error: unknown): void {
		const policy = entry.retainers.values().next().value;
		if (!policy || !policy.retriable(error)) {
			this.giveUp(entry, error);
			return;
		}
		const failures = (entry.recovery?.failures ?? 0) + 1;
		const recovery: NonNullable<PoolEntry<TItem, TConnection>["recovery"]> = { error, failures };
		entry.recovery = recovery;
		// Out of attempts: rest until a new holder arrives or one asks to reconnect.
		if (failures >= policy.maxAttempts) return;
		const delay = Math.min(policy.maxDelayMs, policy.initialDelayMs * 2 ** (failures - 1));
		recovery.timer = setTimeout(() => {
			recovery.timer = undefined;
			if (entry.recovery === recovery && !entry.closing) this.startAttempt(entry);
		}, delay);
		// A pending retry must not keep the process alive on its own.
		recovery.timer.unref?.();
	}

	/** A failed start must not be inherited by the next session: leave the pool and reject the holders. */
	private giveUp(entry: PoolEntry<TItem, TConnection>, error: unknown): void {
		if (entry.recovery?.timer) clearTimeout(entry.recovery.timer);
		entry.recovery = undefined;
		entry.failure = error;
		if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
		entry.rejectReady(error);
	}

	/** Coalesce a notification burst into at most one in-flight list plus one follow-up. */
	private async refresh(entry: PoolEntry<TItem, TConnection>): Promise<void> {
		const connection = entry.connection;
		if (entry.refreshing || !connection || connection.signal.aborted) return;
		entry.refreshing = true;
		try {
			while (entry.refreshPending && !connection.signal.aborted) {
				await yieldToEventLoop();
				entry.refreshPending = false;
				try {
					const tools = await this.adapter.listTools(connection, entry.item);
					await yieldToEventLoop();
					if (connection.signal.aborted) return;
					const previous = connection.tools;
					connection.tools = tools;
					for (const listener of [...entry.listeners]) listener.onToolsChanged?.(tools, previous);
				} catch (error) {
					if (connection.signal.aborted) return;
					for (const listener of [...entry.listeners]) listener.onRefreshFailed?.(error);
				}
			}
		} finally {
			entry.refreshing = false;
		}
	}

	private onConnectionClosed(entry: PoolEntry<TItem, TConnection>): void {
		if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
		if (entry.idleTimer) clearTimeout(entry.idleTimer);
		// A deliberate close has no lease left to tell.
		if (entry.controller.signal.aborted) return;
		for (const listener of [...entry.listeners]) listener.onClosed?.();
	}

	private closeEntry(entry: PoolEntry<TItem, TConnection>): Promise<void> {
		if (entry.closing) return entry.closing;
		if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
		if (entry.idleTimer) {
			clearTimeout(entry.idleTimer);
			entry.idleTimer = undefined;
		}
		if (entry.recovery?.timer) clearTimeout(entry.recovery.timer);
		const reason = new Error("MCP connection released");
		entry.controller.abort(reason);
		// Holders still waiting for a connection (a handshake, a recovery) stop now.
		if (!entry.connection) {
			entry.recovery = undefined;
			entry.failure = reason;
			entry.rejectReady(reason);
		}
		// An attempt in flight closes its own connection once the handshake ends.
		const attempt = entry.attempt;
		entry.closing = (async () => {
			await attempt;
			if (entry.connection) await this.adapter.close(entry.connection);
		})();
		return entry.closing;
	}
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
	if (!signal) return promise;
	if (signal.aborted) return Promise.reject(signal.reason);
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(signal.reason);
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error: unknown) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}
