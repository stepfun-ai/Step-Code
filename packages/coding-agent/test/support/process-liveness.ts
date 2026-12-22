import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

/**
 * Whether `pid` is a live (not zombie) process.
 *
 * `process.kill(pid, 0)` alone is not enough: a detached child that already exited stays a zombie
 * until it is reaped, and signal 0 still succeeds for it. The state has to be read.
 *
 * On Linux the state comes from `/proc/<pid>/stat` rather than `ps`. The CI test image ships
 * without `ps`, and a liveness check that cannot run reports every process as dead — the assertions
 * that matter ("the other session's command is still running") then fail for the wrong reason.
 * macOS has no `/proc`, so it keeps using `ps` when the binary exists.
 */
export function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
	} catch {
		return false;
	}
	if (process.platform === "linux") {
		try {
			// Field 3 of /proc/<pid>/stat is the state; the command name in field 2 can contain
			// spaces and parentheses, so split after the last `)`.
			const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
			const state = stat.slice(stat.lastIndexOf(")") + 2).split(" ", 1)[0];
			return state !== "Z" && state !== "X";
		} catch {
			// The process exited between the signal and the read.
			return false;
		}
	}
	if (process.platform === "win32") return true;
	try {
		const state = execFileSync("ps", ["-o", "state=", "-p", String(pid)], { encoding: "utf8" }).trim();
		return !state.startsWith("Z");
	} catch {
		// A minimal image without `ps`; signal 0 already proved the pid exists.
		return true;
	}
}

/**
 * Wait until `pid` is gone.
 *
 * Release paths (`releaseOwnerGracefully`, `terminateProcessTreeGracefully`) return once the
 * escalation has been *sent* — deliberately, since a tree that ignores `SIGKILL` is not something
 * the caller can fix. A test that asserts "it is dead" must therefore wait for the exit instead of
 * reading the state in the same tick; the kernel can still report the target as running.
 */
export async function waitForProcessExit(pid: number, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (!isProcessAlive(pid)) return;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error(`process ${pid} was still alive after ${timeoutMs}ms`);
}
