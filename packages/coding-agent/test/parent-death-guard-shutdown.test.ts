import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn }));

/** The module under test holds one supervisor per process, so each case loads its own copy. */
async function guardModule(): Promise<typeof import("../src/utils/parent-death-guard.ts")> {
	vi.resetModules();
	return await import("../src/utils/parent-death-guard.ts");
}

class FakeSupervisor extends EventEmitter {
	connected = true;
	channel = { unref: vi.fn() };
	unref = vi.fn();
	exitCode: number | null = null;
	signalCode: NodeJS.Signals | null = null;
	send = vi.fn(
		(message: { type: string; leaseId?: string; pid?: number }, callback?: (error: Error | null) => void) => {
			callback?.(null);
			if (message.type === "arm") {
				this.emit("message", { type: "armed", leaseId: message.leaseId, pid: message.pid });
			}
			if (message.type === "shutdown" && this.exitOnRequest) this.exit();
		},
	);
	kill = vi.fn((signal: NodeJS.Signals) => {
		if (!this.killWorks) return false;
		this.exit(signal);
		return true;
	});

	private readonly exitOnRequest: boolean;
	private readonly killWorks: boolean;

	constructor(exitOnRequest: boolean, killWorks = true) {
		super();
		this.exitOnRequest = exitOnRequest;
		this.killWorks = killWorks;
	}

	exit(signal: NodeJS.Signals | null = null): void {
		this.connected = false;
		if (signal === null) this.exitCode = 0;
		else this.signalCode = signal;
		this.emit("exit", this.exitCode, signal);
	}
}

function supervisor(exitOnRequest: boolean, killWorks = true): FakeSupervisor {
	const child = new FakeSupervisor(exitOnRequest, killWorks);
	spawn.mockReturnValueOnce(child as unknown as ChildProcess);
	return child;
}

beforeEach(() => {
	vi.useFakeTimers();
	spawn.mockReset();
});

afterEach(() => {
	vi.useRealTimers();
});

describe("shutdownParentDeathGuard", () => {
	it("stops an idle supervisor on the request alone", async () => {
		const guard = await guardModule();
		const child = supervisor(true);
		const armed = guard.armParentDeathGuard(123);
		expect(armed).toBeDefined();
		await armed!.ready;

		await expect(guard.shutdownParentDeathGuard()).resolves.toEqual({ stopped: true, killed: false });
		expect(child.send).toHaveBeenCalledWith({ type: "shutdown" }, expect.any(Function));
		expect(child.kill).not.toHaveBeenCalled();
		expect(child.connected).toBe(false);
	});

	it("kills a supervisor that ignores the request", async () => {
		const guard = await guardModule();
		const child = supervisor(false);
		const armed = guard.armParentDeathGuard(456);
		await armed!.ready;

		const stopping = guard.shutdownParentDeathGuard();
		// Nothing happens within the request deadline except the request itself.
		await vi.advanceTimersByTimeAsync(400);
		expect(child.kill).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(100);
		expect(child.kill).toHaveBeenCalledWith("SIGKILL");
		await expect(stopping).resolves.toEqual({ stopped: true, killed: true });
	});

	it("reports a supervisor it could neither stop nor reap", async () => {
		const guard = await guardModule();
		const child = supervisor(false, false);
		const armed = guard.armParentDeathGuard(457);
		await armed!.ready;

		const stopping = guard.shutdownParentDeathGuard();
		await vi.advanceTimersByTimeAsync(1_000);
		// The result is what an updater would need to refuse: the process is still there.
		await expect(stopping).resolves.toEqual({ stopped: false, killed: true });
		expect(child.kill).toHaveBeenCalledWith("SIGKILL");
	});

	it("lets a disconnected supervisor finish its own cleanup", async () => {
		const guard = await guardModule();
		const child = supervisor(true);
		const armed = guard.armParentDeathGuard(789);
		await armed!.ready;
		child.connected = false;

		const stopping = guard.shutdownParentDeathGuard();
		await vi.advanceTimersByTimeAsync(499);
		expect(child.kill).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		await expect(stopping).resolves.toEqual({ stopped: false, killed: false });
		expect(child.send).not.toHaveBeenCalledWith({ type: "shutdown" }, expect.any(Function));

		// A failed observation must not turn into a false success on a retry.
		const retry = guard.shutdownParentDeathGuard();
		await vi.advanceTimersByTimeAsync(500);
		await expect(retry).resolves.toEqual({ stopped: false, killed: false });
		expect(child.kill).not.toHaveBeenCalled();
	});

	it("reports a disconnected supervisor that exits before the deadline as stopped", async () => {
		const guard = await guardModule();
		const child = supervisor(true);
		const armed = guard.armParentDeathGuard(790);
		await armed!.ready;
		child.connected = false;

		const stopping = guard.shutdownParentDeathGuard();
		child.exit();
		await expect(stopping).resolves.toEqual({ stopped: true, killed: false });
		expect(child.kill).not.toHaveBeenCalled();
	});

	it("stops one supervisor once, and arms nothing after it", async () => {
		const guard = await guardModule();
		const child = supervisor(true);
		const armed = guard.armParentDeathGuard(11);
		await armed!.ready;

		const first = guard.shutdownParentDeathGuard();
		const second = guard.shutdownParentDeathGuard();
		expect(second).toBe(first);
		await expect(first).resolves.toEqual({ stopped: true, killed: false });
		expect(child.send).toHaveBeenCalledTimes(2); // arm + one shutdown, never a second

		// A command starting after the host began leaving has no supervisor to guard it; the caller
		// already treats `undefined` as "fall back to the other reclamation layers".
		expect(guard.armParentDeathGuard(12)).toBeUndefined();
		expect(spawn).toHaveBeenCalledTimes(1);
		await expect(guard.shutdownParentDeathGuard()).resolves.toEqual({ stopped: true, killed: false });
	});

	it("does nothing when no supervisor was ever started", async () => {
		const guard = await guardModule();
		await expect(guard.shutdownParentDeathGuard()).resolves.toEqual({ stopped: true, killed: false });
		expect(spawn).not.toHaveBeenCalled();
	});
});
