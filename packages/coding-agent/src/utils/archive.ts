import { posix, win32 } from "node:path";

export interface ArchiveExtractor {
	command: string;
	args: string[];
	cwd: string;
}

function windowsEnvironmentValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
	const direct = env[name];
	if (direct) return direct;
	for (const [key, value] of Object.entries(env)) {
		if (key.toUpperCase() === name && value) return value;
	}
	return undefined;
}

/**
 * Resolve the Windows bsdtar that can read ZIP files without PowerShell module loading.
 *
 * `env` is the environment the extraction runs in. When it carries no Windows
 * root - a caller that filtered its child environment - fall back to this
 * process's own root and then to the default install location. Never to PATH:
 * Git Bash's GNU tar cannot read ZIP archives, and PATH order is not ours.
 */
export function resolveWindowsTarCommand(env: NodeJS.ProcessEnv = process.env): string {
	const systemRoot =
		windowsEnvironmentValue(env, "SYSTEMROOT") ??
		windowsEnvironmentValue(env, "WINDIR") ??
		windowsEnvironmentValue(process.env, "SYSTEMROOT") ??
		windowsEnvironmentValue(process.env, "WINDIR") ??
		"C:\\Windows";
	return win32.join(systemRoot, "System32", "tar.exe");
}

/**
 * Resolve one archive extraction into `{ command, args, cwd }`.
 *
 * The archive is addressed by a bare name relative to `cwd`; the extraction
 * target is either `cwd` itself or one direct child. Windows bsdtar receives a
 * narrow argv, so directories travel through the wide-character `cwd` while
 * argv stays ASCII. `relative` provides Windows-aware case handling and rejects
 * parent, nested, sibling, and absolute escape targets before spawning. Windows
 * accepts ZIP and tar.gz; other platforms accept tar.gz only.
 */
export function resolveArchiveExtraction(
	archivePath: string,
	extractDir: string,
	options: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv } = {},
): ArchiveExtractor {
	const platform = options.platform ?? process.platform;
	const env = options.env ?? process.env;
	const paths = platform === "win32" ? win32 : posix;
	const cwd = paths.dirname(archivePath);
	const archiveName = paths.basename(archivePath);
	const relativeTarget = paths.relative(cwd, extractDir);
	const inPlace = relativeTarget === "";
	if (!archiveName || archiveName === "." || archiveName === "..") {
		throw new Error(`Invalid archive path: ${archivePath}`);
	}
	if (
		!inPlace &&
		(relativeTarget === ".." ||
			relativeTarget.startsWith(`..${paths.sep}`) ||
			paths.isAbsolute(relativeTarget) ||
			relativeTarget.includes(paths.sep))
	) {
		throw new Error(`Cannot extract ${archivePath}: ${extractDir} must be the archive directory or a direct child`);
	}
	const argvNames = inPlace ? [archiveName] : [archiveName, relativeTarget];
	if (platform === "win32") {
		const nonAscii = argvNames.find((name) => !/^[\x20-\x7E]+$/u.test(name));
		if (nonAscii) throw new Error(`Windows archive argument must be ASCII: ${nonAscii}`);
		const unsafe = argvNames.find((name) => /[ .]$/u.test(name) || name.includes(":"));
		if (unsafe) throw new Error(`Unsafe Windows archive argument: ${unsafe}`);
	}

	const lowerName = archiveName.toLowerCase();
	const isZip = lowerName.endsWith(".zip");
	const isTarGz = lowerName.endsWith(".tar.gz") || lowerName.endsWith(".tgz");
	if (!isZip && !isTarGz) throw new Error(`Unsupported archive format: ${archiveName}`);
	if (platform === "win32") {
		const args = ["-xf", archiveName];
		if (!inPlace) args.push("-C", relativeTarget);
		return { command: resolveWindowsTarCommand(env), args, cwd };
	}
	if (isZip) throw new Error(`ZIP extraction is not supported on ${platform}`);
	const args = ["-xzf", archiveName];
	if (!inPlace) args.push("-C", relativeTarget);
	return { command: "tar", args, cwd };
}
