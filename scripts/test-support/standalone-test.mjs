import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// The release image carries no `ps`, and test support must run wherever the
// product tests run. Linux answers from /proc; macOS always ships `ps`.
function linuxProcessGroupHasLiveMember(pgid) {
	let entries;
	try {
		entries = readdirSync("/proc");
	} catch {
		return null;
	}
	for (const entry of entries) {
		if (!/^\d+$/.test(entry)) continue;
		let stat;
		try {
			stat = readFileSync(`/proc/${entry}/stat`, "utf8");
		} catch {
			continue;
		}
		const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
		if (Number(fields[2]) === pgid && fields[0] && fields[0] !== "Z" && fields[0] !== "X") return true;
	}
	return false;
}

function psProcessGroupHasLiveMember(pgid) {
	const rows = execFileSync("ps", ["-axo", "pgid=,stat="], { encoding: "utf8", timeout: 1000, env: process.env });
	return rows.split("\n").some((row) => {
		const [group, state] = row.trim().split(/\s+/);
		return Number(group) === pgid && state && !state.startsWith("Z");
	});
}

function processGroupHasLiveMember(pgid) {
	if (process.platform === "linux") {
		const fromProc = linuxProcessGroupHasLiveMember(pgid);
		if (fromProc !== null) return fromProc;
	}
	try {
		return psProcessGroupHasLiveMember(pgid);
	} catch (error) {
		throw new Error("Process group state is unreadable: no /proc and no ps", { cause: error });
	}
}

// Returns the state character, or null when the process does not exist.
export function processState(pid) {
	if (process.platform === "linux") {
		try {
			const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
			return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0] || null;
		} catch {
			return null;
		}
	}
	if (process.platform === "win32") return null;
	try {
		return execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8", timeout: 1000 }).trim() || null;
	} catch {
		return null;
	}
}

async function processGroupSettled(pid) {
	const began = performance.now();
	while (performance.now() - began < 5000) {
		if (!processGroupHasLiveMember(pid)) return true;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	return false;
}

// A standalone child is not a worker of the enclosing node:test runner. Its
// captured text belongs in diagnostic records, never in the worker's raw stdout.
export async function runStandaloneTest(context, args, { cwd, env = process.env, maxBuffer = 16 * 1024 * 1024, timeout = 120_000, onStdout } = {}) {
	assert.ok(Number.isFinite(timeout) && timeout > 0, "Standalone tests require a finite timeout");
	const temporary = mkdtempSync(join(tmpdir(), "st-"));
	const confirmation = join(temporary, "job-cleanup-confirmed");
	const childEnv = { ...env };
	delete childEnv.NODE_TEST_CONTEXT;
	for (const name of ["TMPDIR", "TMP", "TEMP"]) childEnv[name] = temporary;
	let timer;
	let forceTimer;
	let child;
	let failure;
	let closed = false;
	let stopping = false;
	let cleanupConfirmed = false;
	let forced = false;
	const stop = (error) => {
		failure ??= error;
		if (closed || !child?.pid) return;
		if (process.platform === "win32") {
			if (stopping) return;
			stopping = true;
			// Let the job owner terminate and await all members before closing handles.
			child.stdin.end("cancel\n");
			forceTimer = setTimeout(() => {
				if (closed) return;
				cleanupConfirmed = false;
				forced = true;
				failure = new Error("Standalone test cleanup could not be confirmed", { cause: failure });
				const killed = spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", timeout: 10_000 });
				if (killed.status !== 0) child.kill("SIGKILL");
			}, 10_000);
		} else {
			try { process.kill(-child.pid, "SIGKILL"); } catch (error) {
				if (error.code !== "ESRCH") { failure = error; child.kill("SIGKILL"); }
			}
		}
	};
	const aborted = () => stop(new Error("Standalone test aborted"));
	try {
		const windows = process.platform === "win32";
		const command = windows ? "powershell.exe" : process.execPath;
		const commandArgs = windows ? ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File",
			fileURLToPath(new URL("./windows-test-job.ps1", import.meta.url)),
			"-EncodedArguments", Buffer.from(JSON.stringify([process.execPath, ...args])).toString("base64"),
			"-CleanupConfirmation", confirmation] : args;
		child = spawn(command, commandArgs, { cwd, env: childEnv, stdio: "pipe", detached: !windows });
		child.stdin.on("error", (error) => { failure ??= error; });
		const stdout = [];
		const stderr = [];
		let size = 0;
		for (const [stream, chunks] of [[child.stdout, stdout], [child.stderr, stderr]]) {
			stream.on("data", (chunk) => {
				size += chunk.length;
				if (size > maxBuffer) stop(new Error("Standalone test exceeded its output budget"));
				else chunks.push(chunk);
				if (stream === child.stdout) { try { onStdout?.(chunk); } catch (error) { stop(error); } }
			});
		}
		const completion = new Promise((resolve) => {
			child.on("error", (error) => { failure ??= error; });
			if (!windows) child.on("exit", () => {
				// Reap descendants that closed stdio too; this group is owned by this invocation.
				try { process.kill(-child.pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") failure ??= error; }
			});
			child.on("close", (status, signal) => { closed = true; resolve({ status, signal }); });
		});
		timer = setTimeout(() => stop(new Error("Standalone test timed out")), timeout);
		context.signal?.addEventListener("abort", aborted, { once: true });
		if (context.signal?.aborted) aborted();
		const result = { ...await completion, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") };
		if (windows) {
			cleanupConfirmed = !forced && existsSync(confirmation) && readFileSync(confirmation, "utf8") === "settled";
			if (!cleanupConfirmed) failure = new Error("Standalone test cleanup could not be confirmed", { cause: failure });
		} else {
			try { cleanupConfirmed = !child.pid || await processGroupSettled(child.pid); } catch (error) { failure ??= error; }
			if (!cleanupConfirmed) failure = new Error("Standalone test cleanup could not be confirmed", { cause: failure });
		}
		if (result.stdout) context.diagnostic(result.stdout);
		if (result.stderr) context.diagnostic(result.stderr);
		assert.ifError(failure);
		assert.equal(result.status, 0, `Standalone test failed (signal: ${result.signal ?? "none"})`);
		return result;
	} finally {
		clearTimeout(timer);
		clearTimeout(forceTimer);
		context.signal?.removeEventListener("abort", aborted);
		if (cleanupConfirmed) rmSync(temporary, { recursive: true, force: true });
		else context.diagnostic(`Forced cleanup was not confirmed; temporary data retained: ${temporary}`);
	}
}
