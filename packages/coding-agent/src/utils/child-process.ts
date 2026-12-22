import {
	type ChildProcess,
	type ChildProcessByStdio,
	execFile as nodeExecFile,
	spawn as nodeSpawn,
	spawnSync as nodeSpawnSync,
	type SpawnOptions,
	type SpawnOptionsWithStdioTuple,
	type SpawnSyncOptionsWithStringEncoding,
	type SpawnSyncReturns,
	type StdioNull,
	type StdioPipe,
} from "node:child_process";
import type { Readable } from "node:stream";
import { childEnvironment } from "@step-harness/agent-core";
import crossSpawn from "cross-spawn";

const EXIT_STDIO_GRACE_MS = 100;

export function spawnProcess(
	command: string,
	args: string[],
	options: SpawnOptionsWithStdioTuple<StdioNull, StdioPipe, StdioPipe>,
): ChildProcessByStdio<null, Readable, Readable>;
export function spawnProcess(command: string, args: string[], options: SpawnOptions): ChildProcess;
export function spawnProcess(command: string, args: string[], options: SpawnOptions): ChildProcess {
	const env = options.env === undefined ? childEnvironment() : options.env;
	return process.platform === "win32"
		? crossSpawn(command, args, { ...options, env })
		: nodeSpawn(command, args, { ...options, env });
}

export interface ExecFileTextOptions {
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	signal?: AbortSignal;
	timeout?: number;
	maxBuffer?: number;
	/** Hide a Windows console window when spawned from a non-console host. */
	windowsHide?: boolean;
}

/** Captured output of a finished `execFileText` call. */
export interface ExecFileTextResult {
	stdout: string;
	stderr: string;
}

/**
 * Run an executable and capture its output as UTF-8 text.
 *
 * Use this instead of `promisify(execFile)`. The promisified form relies on a
 * custom-promisify hook that Electron's Node runtime does not honour when
 * running under `ELECTRON_RUN_AS_NODE=1`: there it resolves with the
 * stdout string itself, so `result.stdout` is undefined and every caller that
 * reads it fails. The callback form passes both streams in every runtime.
 *
 * A failure rejects with the original error, carrying `stdout` and `stderr`.
 */
export function execFileText(
	command: string,
	args: readonly string[],
	options: ExecFileTextOptions = {},
): Promise<ExecFileTextResult> {
	return new Promise((resolve, reject) => {
		const env = options.env === undefined ? childEnvironment() : options.env;
		nodeExecFile(command, [...args], { ...options, env, encoding: "utf8" }, (error, stdout, stderr) => {
			const output = { stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
			if (error) reject(Object.assign(error, output));
			else resolve(output);
		});
	});
}

export function spawnProcessSync(
	command: string,
	args: string[],
	options: SpawnSyncOptionsWithStringEncoding,
): SpawnSyncReturns<string> {
	const env = options.env === undefined ? childEnvironment() : options.env;
	return process.platform === "win32"
		? crossSpawn.sync(command, args, { ...options, env })
		: nodeSpawnSync(command, args, { ...options, env });
}

/** Windows PowerShell 5.1 must rebuild its own module path instead of inheriting PowerShell 7's. */
export function windowsPowerShellEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const env = childEnvironment(source);
	for (const name of Object.keys(env)) {
		if (name.toUpperCase() === "PSMODULEPATH") delete env[name];
	}
	return env;
}

/**
 * Wait for a child process to terminate without hanging on inherited stdio handles.
 *
 * A short-lived child can `exit` while a detached descendant keeps its stdout/stderr
 * pipe open. We must not resolve and destroy the streams on a fixed deadline measured
 * from `exit`, or output still being written past that deadline is silently lost
 * (earendil-works/pi#5303). Instead, after `exit` we wait for the pipes to fall idle:
 * the grace timer is re-armed on every chunk, so an actively writing descendant keeps
 * us reading, while a quiet inherited handle (e.g. a Windows daemonized descendant
 * that never lets `close` fire) still releases us after the grace elapses.
 */
export function waitForChildProcess(child: ChildProcess): Promise<number | null> {
	return new Promise((resolve, reject) => {
		let settled = false;
		let exited = false;
		let exitCode: number | null = null;
		let postExitTimer: NodeJS.Timeout | undefined;
		let stdoutEnded = child.stdout === null;
		let stderrEnded = child.stderr === null;

		const cleanup = () => {
			if (postExitTimer) {
				clearTimeout(postExitTimer);
				postExitTimer = undefined;
			}
			child.removeListener("error", onError);
			child.removeListener("exit", onExit);
			child.removeListener("close", onClose);
			child.stdout?.removeListener("end", onStdoutEnd);
			child.stderr?.removeListener("end", onStderrEnd);
			child.stdout?.removeListener("data", onData);
			child.stderr?.removeListener("data", onData);
		};

		const finalize = (code: number | null) => {
			if (settled) return;
			settled = true;
			cleanup();
			child.stdout?.destroy();
			child.stderr?.destroy();
			resolve(code);
		};

		const maybeFinalizeAfterExit = () => {
			if (!exited || settled) return;
			if (stdoutEnded && stderrEnded) {
				finalize(exitCode);
			}
		};

		const armIdleTimer = () => {
			if (postExitTimer) clearTimeout(postExitTimer);
			postExitTimer = setTimeout(() => finalize(exitCode), EXIT_STDIO_GRACE_MS);
		};

		const onData = () => {
			// Output is still arriving after exit; defer finalizing so we don't
			// destroy the stream mid-write and truncate the tail.
			if (exited && !settled) armIdleTimer();
		};

		const onStdoutEnd = () => {
			stdoutEnded = true;
			maybeFinalizeAfterExit();
		};

		const onStderrEnd = () => {
			stderrEnded = true;
			maybeFinalizeAfterExit();
		};

		const onError = (err: Error) => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(err);
		};

		const onExit = (code: number | null) => {
			exited = true;
			exitCode = code;
			maybeFinalizeAfterExit();
			if (!settled) {
				armIdleTimer();
			}
		};

		const onClose = (code: number | null) => {
			finalize(code);
		};

		child.stdout?.once("end", onStdoutEnd);
		child.stderr?.once("end", onStderrEnd);
		child.stdout?.on("data", onData);
		child.stderr?.on("data", onData);
		child.once("error", onError);
		child.once("exit", onExit);
		child.once("close", onClose);
	});
}
