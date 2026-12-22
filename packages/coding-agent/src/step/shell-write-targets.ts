/**
 * Static write targets of analyzed shell commands.
 *
 * This reads argv the way common file-writing programs interpret it, so the
 * permission policy can tell where a command is likely to write. It is static
 * inspection, not a sandbox: a path computed at run time (`> "$LOG"`), a file
 * written by `eval`, a script file, `python -c`, a Makefile, or any program not
 * listed here is invisible to it. A dynamic word contributes only its static
 * leading directory (`/etc/$X` counts as a write under `/etc`).
 */

import { homedir } from "node:os";
import path from "node:path";
import type { ShellDirectoryChain, ShellPathWord, ShellWord } from "./shell-analysis.ts";

/** One unwrapped command invocation as the command policy sees it. */
export interface ShellCommand {
	name: string;
	args: readonly (string | undefined)[];
	operands: readonly ShellWord[];
	/** Static leading text of dynamic arguments, parallel to `args`. */
	prefixes: readonly (string | undefined)[];
	/** Directory changes in effect for this command, outermost first. */
	cd: ShellDirectoryChain;
}

/** A write target together with the directory context it is relative to. */
export interface ShellWriteTarget {
	target: ShellPathWord;
	cd: ShellDirectoryChain;
}

interface ParsedArgv {
	positionals: ShellPathWord[];
	options: { name: string; value?: ShellPathWord }[];
}

interface ArgvSpec {
	/** Short options taking a value (attached or the next word). */
	shortValues?: string;
	/** Short options whose value can only be attached (`sed -i.bak`). */
	attachedShortValues?: string;
	/** Long options taking the next word when written without `=`. */
	longValues?: readonly string[];
}

function word(command: ShellCommand, index: number): ShellPathWord {
	const value = command.args[index];
	if (value !== undefined) return { value };
	const prefix = command.prefixes[index];
	return prefix === undefined ? {} : { prefix };
}

/** Generic getopt-style parsing: options anywhere, `--` ends them, unknown options take no value. */
function parseArgv(command: ShellCommand, spec: ArgvSpec, start = 0): ParsedArgv {
	const result: ParsedArgv = { positionals: [], options: [] };
	const shortValues = spec.shortValues ?? "";
	const attached = spec.attachedShortValues ?? "";
	let optionsEnded = false;
	for (let index = start; index < command.args.length; index += 1) {
		const arg = command.args[index];
		if (optionsEnded || arg === undefined || arg === "-" || !arg.startsWith("-")) {
			result.positionals.push(word(command, index));
			continue;
		}
		if (arg === "--") {
			optionsEnded = true;
			continue;
		}
		if (arg.startsWith("--")) {
			const separator = arg.indexOf("=");
			const name = separator < 0 ? arg : arg.slice(0, separator);
			if (separator >= 0) result.options.push({ name, value: { value: arg.slice(separator + 1) } });
			else if (spec.longValues?.includes(name)) {
				index += 1;
				result.options.push({ name, value: word(command, index) });
			} else result.options.push({ name });
			continue;
		}
		for (let flag = 1; flag < arg.length; flag += 1) {
			const name = `-${arg[flag]}`;
			const rest = arg.slice(flag + 1);
			if (shortValues.includes(arg[flag]!)) {
				if (rest) result.options.push({ name, value: { value: rest } });
				else {
					index += 1;
					result.options.push({ name, value: word(command, index) });
				}
				break;
			}
			if (attached.includes(arg[flag]!)) {
				result.options.push(rest ? { name, value: { value: rest } } : { name });
				break;
			}
			result.options.push({ name });
		}
	}
	return result;
}

function optionValues(parsed: ParsedArgv, ...names: string[]): ShellPathWord[] {
	return parsed.options.flatMap((option) => (names.includes(option.name) && option.value ? [option.value] : []));
}

function hasOption(parsed: ParsedArgv, ...names: string[]): boolean {
	return parsed.options.some((option) => names.includes(option.name));
}

/** cp/mv/install/ln: an explicit target directory, else the last of at least two operands. */
function destination(parsed: ParsedArgv, ...targetOptions: string[]): ShellPathWord[] {
	const directories = optionValues(parsed, ...targetOptions);
	if (directories.length > 0) return directories;
	return parsed.positionals.length >= 2 ? [parsed.positionals.at(-1)!] : [];
}

const CP_SPEC: ArgvSpec = { shortValues: "St", longValues: ["--suffix", "--target-directory"] };
const INSTALL_SPEC: ArgvSpec = {
	shortValues: "gmoSt",
	longValues: ["--group", "--mode", "--owner", "--suffix", "--target-directory", "--strip-program"],
};
const CURL_SHORT_VALUES = "AbcCdDeEFHKmoPQrtTuUwxXyYz";
const CURL_LONG_VALUES = [
	"--output",
	"--output-dir",
	"--user-agent",
	"--cookie",
	"--cookie-jar",
	"--data",
	"--data-raw",
	"--data-binary",
	"--data-urlencode",
	"--header",
	"--request",
	"--user",
	"--url",
	"--max-time",
	"--connect-timeout",
	"--form",
	"--upload-file",
	"--write-out",
	"--proxy",
	"--referer",
	"--range",
	"--retry",
	"--config",
	"--dump-header",
	"--cacert",
	"--cert",
	"--key",
	"--resolve",
	"--json",
];
const WGET_LONG_VALUES = [
	"--output-document",
	"--directory-prefix",
	"--output-file",
	"--append-output",
	"--execute",
	"--input-file",
	"--tries",
	"--timeout",
	"--wait",
	"--user-agent",
	"--header",
	"--user",
	"--password",
	"--post-data",
	"--post-file",
	"--quota",
	"--base",
	"--domains",
	"--accept",
	"--reject",
	"--level",
];
const RSYNC_LONG_VALUES = [
	"--rsh",
	"--filter",
	"--exclude",
	"--include",
	"--exclude-from",
	"--include-from",
	"--files-from",
	"--temp-dir",
	"--block-size",
	"--partial-dir",
	"--log-file",
	"--rsync-path",
	"--chmod",
	"--chown",
	"--compare-dest",
	"--copy-dest",
	"--link-dest",
	"--backup-dir",
	"--suffix",
	"--timeout",
	"--port",
	"--password-file",
	"--bwlimit",
	"--max-size",
	"--min-size",
];
const TAR_SHORT_VALUES = "bCfFgHIKLNTVX";
const TAR_LONG_VALUES = [
	"--file",
	"--directory",
	"--exclude",
	"--exclude-from",
	"--files-from",
	"--transform",
	"--use-compress-program",
	"--owner",
	"--group",
	"--mode",
	"--format",
	"--label",
	"--blocking-factor",
	"--newer",
	"--after-date",
	"--strip-components",
	"--to-command",
	"--checkpoint-action",
];

function isRemoteRsyncPath(target: ShellPathWord): boolean {
	const text = target.value ?? target.prefix ?? "";
	return text.startsWith("rsync://") || /^[^/]*:/u.test(text);
}

function chmodTargets(command: ShellCommand): ShellPathWord[] {
	// A symbolic mode such as `-w` looks like an option; only known flags are options.
	const operands: ShellPathWord[] = [];
	let reference = false;
	let optionsEnded = false;
	for (let index = 0; index < command.args.length; index += 1) {
		const arg = command.args[index];
		if (!optionsEnded && arg === "--") {
			optionsEnded = true;
			continue;
		}
		if (!optionsEnded && arg !== undefined) {
			if (arg.startsWith("--reference")) {
				reference = true;
				if (!arg.includes("=")) index += 1;
				continue;
			}
			if (/^--[a-z-]+$/u.test(arg) || /^-[RfvcHLP]+$/u.test(arg)) continue;
		}
		operands.push(word(command, index));
	}
	return reference ? operands : operands.slice(1);
}

function sedTargets(command: ShellCommand): ShellPathWord[] {
	const args = command.args;
	// BSD sed takes the backup suffix as a separate word: `sed -i '' 's/a/b/' file`.
	const bsdSuffix = args.findIndex((arg, index) => arg === "-i" && args[index + 1] === "");
	const parsed = parseArgv(
		bsdSuffix < 0
			? command
			: {
					...command,
					args: args.filter((_, index) => index !== bsdSuffix + 1),
					prefixes: command.prefixes.filter((_, index) => index !== bsdSuffix + 1),
				},
		{ shortValues: "efl", attachedShortValues: "i", longValues: ["--expression", "--file", "--line-length"] },
	);
	if (!hasOption(parsed, "-i", "--in-place")) return [];
	const scriptGiven = hasOption(parsed, "-e", "-f", "--expression", "--file");
	return scriptGiven ? parsed.positionals : parsed.positionals.slice(1);
}

function tarTargets(command: ShellCommand): ShellPathWord[] {
	// Old-style first word (`tar xzf a.tar -C dir`): letters whose values follow in order.
	let start = 0;
	let extracting = false;
	const options: ShellPathWord[] = [];
	const first = command.args[0];
	if (first !== undefined && !first.startsWith("-")) {
		start = 1;
		for (const letter of first) {
			if (letter === "x") extracting = true;
			if (TAR_SHORT_VALUES.includes(letter)) {
				const value = word(command, start);
				start += 1;
				if (letter === "C") options.push(value);
			}
		}
	}
	const parsed = parseArgv(command, { shortValues: TAR_SHORT_VALUES, longValues: TAR_LONG_VALUES }, start);
	extracting ||= hasOption(parsed, "-x", "--extract", "--get");
	if (!extracting) return [];
	const directories = [...options, ...optionValues(parsed, "-C", "--directory")];
	return directories.length > 0 ? [directories.at(-1)!] : [{ value: "." }];
}

/** Path operands a known file-writing command creates, modifies, or removes. */
export function commandWriteTargets(command: ShellCommand): ShellPathWord[] {
	switch (command.name) {
		case "tee":
			return parseArgv(command, {}).positionals;
		case "cp":
		case "mv":
			return destination(parseArgv(command, CP_SPEC), "-t", "--target-directory");
		case "install": {
			const parsed = parseArgv(command, INSTALL_SPEC);
			if (hasOption(parsed, "-d", "--directory")) return parsed.positionals;
			return destination(parsed, "-t", "--target-directory");
		}
		case "ln": {
			const parsed = parseArgv(command, CP_SPEC);
			const targets = destination(parsed, "-t", "--target-directory");
			if (targets.length > 0 || parsed.positionals.length !== 1) return targets;
			// `ln -s source` creates the link in the current directory.
			const source = parsed.positionals[0]!.value;
			return source === undefined ? [] : [{ value: path.posix.basename(source) || "." }];
		}
		case "touch":
			return parseArgv(command, { shortValues: "drt", longValues: ["--date", "--reference"] }).positionals;
		case "mkdir":
			return parseArgv(command, { shortValues: "m", longValues: ["--mode"] }).positionals;
		case "rm":
		case "rmdir":
			return parseArgv(command, {}).positionals;
		case "chmod":
			return chmodTargets(command);
		case "chown":
		case "chgrp": {
			const parsed = parseArgv(command, { longValues: ["--reference", "--from"] });
			return hasOption(parsed, "--reference") ? parsed.positionals : parsed.positionals.slice(1);
		}
		case "truncate":
			return parseArgv(command, { shortValues: "rs", longValues: ["--reference", "--size"] }).positionals;
		case "dd":
			return command.args.flatMap((arg, index): ShellPathWord[] => {
				if (arg !== undefined) return arg.startsWith("of=") ? [{ value: arg.slice(3) }] : [];
				const prefix = command.prefixes[index];
				return prefix?.startsWith("of=") && prefix.length > 3 ? [{ prefix: prefix.slice(3) }] : [];
			});
		case "sed":
			return sedTargets(command);
		case "rsync": {
			const parsed = parseArgv(command, { shortValues: "BefT", longValues: RSYNC_LONG_VALUES });
			const target = parsed.positionals.length >= 2 ? parsed.positionals.at(-1)! : undefined;
			return target && !isRemoteRsyncPath(target) ? [target] : [];
		}
		case "curl":
			return optionValues(
				parseArgv(command, { shortValues: CURL_SHORT_VALUES, longValues: CURL_LONG_VALUES }),
				"-o",
				"--output",
				"--output-dir",
			);
		case "wget":
			return optionValues(
				parseArgv(command, { shortValues: "aABDeiIlOoPQRtTUwX", longValues: WGET_LONG_VALUES }),
				"-O",
				"--output-document",
				"-P",
				"--directory-prefix",
			);
		case "tar":
			return tarTargets(command);
		case "unzip": {
			const directories = optionValues(parseArgv(command, { shortValues: "dP" }), "-d");
			return directories.length > 0 ? [directories.at(-1)!] : [{ value: "." }];
		}
		default:
			return [];
	}
}

/** Device files that accept output without changing anything on disk. */
function isInertDevice(target: string): boolean {
	return (
		["/dev/null", "/dev/stdout", "/dev/stderr", "/dev/stdin", "/dev/tty"].includes(target) ||
		target.startsWith("/dev/fd/")
	);
}

function expandHome(value: string, home: string): string {
	if (value === "~") return home;
	if (value.startsWith("~/")) return `${home}/${value.slice(2)}`;
	return value;
}

/**
 * Join without lexical `..` normalization. `link/../x` must stay physical so
 * the boundary check resolves `link` before stepping out of it.
 */
function joinPhysical(base: string, relative: string): string {
	return base.endsWith("/") || base.endsWith(path.sep) ? `${base}${relative}` : `${base}${path.sep}${relative}`;
}

/** The directory a chain of `cd` operands leads to, or undefined once one of them is unknown. */
function resolveDirectory(chain: ShellDirectoryChain, cwd: string, home: string): string | undefined {
	let directory = cwd;
	for (const entry of chain) {
		if (entry === undefined) return undefined;
		const expanded = expandHome(entry, home);
		directory = path.isAbsolute(expanded) ? expanded : joinPhysical(directory, expanded);
	}
	return directory;
}

/**
 * Absolute write location of a target, or undefined when static inspection
 * cannot place it (wholly dynamic, relative to an unknown `cd`, or an inert
 * device). The result is absolute but not normalized, so a later symlink-aware
 * check sees every component.
 */
export function resolveShellWriteTarget(target: ShellWriteTarget, cwd: string, home = homedir()): string | undefined {
	let text = target.target.value;
	if (text === undefined) {
		// Only the static directory part of a dynamic word is known.
		const prefix = target.target.prefix;
		const slash = prefix?.lastIndexOf("/") ?? -1;
		if (prefix === undefined || slash < 0) return undefined;
		text = prefix.slice(0, slash + 1);
	}
	if (text === "" || text === "-") return undefined;
	const expanded = expandHome(text, home);
	if (path.isAbsolute(expanded)) return isInertDevice(path.resolve(expanded)) ? undefined : expanded;
	const directory = resolveDirectory(target.cd, cwd, home);
	return directory === undefined ? undefined : joinPhysical(directory, expanded);
}
