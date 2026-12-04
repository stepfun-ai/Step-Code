import { spawn } from "node:child_process";
import { childEnvironment } from "@step-harness/agent-core";

/**
 * Open a URL or file in the platform browser/default handler.
 *
 * This intentionally never invokes a shell. On Windows, do not use
 * `cmd /c start`: cmd.exe re-parses metacharacters (&, |, ^, ...) before
 * `start` runs, which would make attacker-controlled URLs injectable.
 */
export function openBrowser(target: string): void {
	const [cmd, args]: [string, string[]] =
		process.platform === "darwin"
			? ["open", [target]]
			: process.platform === "win32"
				? ["rundll32", ["url.dll,FileProtocolHandler", target]]
				: ["xdg-open", [target]];

	// Browser launch is best-effort; callers still display the URL.
	try {
		// The launcher hands its environment to the browser it starts, which may itself be an
		// Electron application: our own launch mode must not turn it into a Node process.
		spawn(cmd, args, { stdio: "ignore", detached: true, env: childEnvironment() })
			.on("error", () => {})
			.unref();
	} catch {
		// Missing launchers or desktop support must not interrupt cloud login.
	}
}
