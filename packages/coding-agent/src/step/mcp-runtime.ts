import { constants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { execFileText } from "../utils/child-process.ts";

export interface McpNodeCommandInput {
	readonly command: string;
	readonly cwd: string;
	readonly path: string | undefined;
	readonly bundledNodeShim?: string;
	readonly execPath?: string;
	readonly versions?: NodeJS.ProcessVersions;
	readonly platform?: NodeJS.Platform;
}

/**
 * Manual MCP commands may point at a bundled `node` shim that wraps an
 * Electron binary, which macOS can register as a foreground application even
 * with `ELECTRON_RUN_AS_NODE=1`. Prefer a real Node.js executable from PATH
 * for MCP child processes.
 */
export async function resolveMcpNodeCommand(input: McpNodeCommandInput): Promise<string> {
	const platform = input.platform ?? process.platform;
	const execPath = input.execPath ?? process.execPath;
	const versions = input.versions ?? process.versions;
	const resolved = await resolveCommandPath(input.command, input.cwd, input.path, platform);
	const shim = input.bundledNodeShim?.trim();
	const usesBundledShim = shim ? await samePath(resolved, shim, platform) : false;
	const usesElectronRuntime = Boolean(versions.electron) && (await samePath(resolved, execPath, platform));
	if (!usesBundledShim && !usesElectronRuntime) return input.command;

	const realNode = await findRealNode({
		cwd: input.cwd,
		path: input.path,
		platform,
		excluded: [shim, execPath].filter((entry): entry is string => Boolean(entry)),
	});
	return realNode ?? input.command;
}

async function resolveCommandPath(
	command: string,
	cwd: string,
	pathValue: string | undefined,
	platform: NodeJS.Platform,
): Promise<string> {
	if (command.includes("/") || command.includes("\\") || isAbsolute(command)) return resolve(cwd, command);
	for (const directory of pathDirectories(pathValue, cwd)) {
		const candidate = join(directory, executableName(command, platform));
		if (await isExecutableFile(candidate)) return candidate;
	}
	return resolve(cwd, command);
}

async function findRealNode(input: {
	readonly cwd: string;
	readonly path: string | undefined;
	readonly platform: NodeJS.Platform;
	readonly excluded: readonly string[];
}): Promise<string | undefined> {
	for (const directory of pathDirectories(input.path, input.cwd)) {
		const candidate = join(directory, executableName("node", input.platform));
		let excluded = false;
		for (const entry of input.excluded) {
			if (await samePath(candidate, entry, input.platform)) {
				excluded = true;
				break;
			}
		}
		if (excluded || !(await isExecutableFile(candidate))) continue;
		const probeEnv: NodeJS.ProcessEnv = { PATH: input.path ?? "" };
		for (const name of ["SystemRoot", "WINDIR"] as const) {
			const value = process.env[name];
			if (value) probeEnv[name] = value;
		}
		const result = await execFileText(candidate, ["--version"], {
			env: probeEnv,
			timeout: 5_000,
			windowsHide: true,
		}).catch(() => undefined);
		if (result && /^v\d+\.\d+\.\d+/u.test(result.stdout.trim())) return candidate;
	}
	return undefined;
}

function pathDirectories(pathValue: string | undefined, cwd: string): string[] {
	return (pathValue ?? "")
		.split(delimiter)
		.map((entry) => entry.trim())
		.filter(Boolean)
		.map((entry) => resolve(cwd, entry));
}

function executableName(command: string, platform: NodeJS.Platform): string {
	return platform === "win32" && !command.toLowerCase().endsWith(".exe") ? `${command}.exe` : command;
}

async function isExecutableFile(file: string): Promise<boolean> {
	try {
		await access(file, constants.X_OK);
		return (await stat(file)).isFile();
	} catch {
		return false;
	}
}

async function samePath(left: string, right: string, platform: NodeJS.Platform): Promise<boolean> {
	const resolvedLeft = await realpath(left).catch(() => resolve(left));
	const resolvedRight = await realpath(right).catch(() => resolve(right));
	return samePathSync(resolvedLeft, resolvedRight, platform);
}

function samePathSync(left: string, right: string, platform: NodeJS.Platform): boolean {
	const normalizedLeft = platform === "win32" ? resolve(left).toLowerCase() : resolve(left);
	const normalizedRight = platform === "win32" ? resolve(right).toLowerCase() : resolve(right);
	return normalizedLeft === normalizedRight;
}
