import {
	inspectShellScript,
	type ShellDirectoryChain,
	type ShellInput,
	type ShellInvocation,
	type ShellWord,
} from "./shell-analysis.ts";
import {
	commandWriteTargets,
	resolveShellWriteTarget,
	type ShellCommand,
	type ShellWriteTarget,
} from "./shell-write-targets.ts";

const DANGEROUS_LIFECYCLE_COMMANDS = new Set(["reboot", "shutdown"]);
const DANGEROUS_LIFECYCLE_SUBCOMMANDS = new Set(["init", "loginctl", "systemctl", "telinit"]);
const COMMAND_WRAPPERS: Readonly<Record<string, readonly string[]>> = {
	builtin: [],
	command: [],
	doas: ["-u", "-C"],
	env: ["-u", "--unset", "-C", "--chdir"],
	exec: ["-a"],
	nice: ["-n", "--adjustment"],
	nohup: [],
	setsid: [],
	stdbuf: ["-i", "--input", "-o", "--output", "-e", "--error"],
	sudo: [
		"-u",
		"--user",
		"-g",
		"--group",
		"-h",
		"--host",
		"-p",
		"--prompt",
		"-C",
		"-D",
		"--chdir",
		"-R",
		"--chroot",
		"-r",
		"--role",
		"-t",
		"--type",
	],
	time: ["-f", "--format", "-o", "--output"],
	timeout: ["-s", "--signal", "-k", "--kill-after"],
	xargs: ["-a", "--arg-file", "-E", "-I", "-L", "-n", "--max-args", "-P", "--max-procs", "-s", "--max-chars"],
};
const WRAPPER_FLAGS: Readonly<Record<string, readonly string[]>> = {
	builtin: [],
	command: ["-p", "-v", "-V"],
	doas: ["-n", "-L"],
	env: ["-i", "--ignore-environment", "-0", "--null", "-v", "--debug"],
	exec: ["-c", "-l"],
	nice: [],
	nohup: [],
	setsid: ["-c", "--ctty", "-f", "--fork", "-w", "--wait"],
	stdbuf: [],
	sudo: [
		"-n",
		"--non-interactive",
		"-E",
		"--preserve-env",
		"-H",
		"--set-home",
		"-b",
		"--background",
		"-k",
		"-K",
		"-S",
		"--stdin",
	],
	time: ["-p", "--portability", "-v", "--verbose", "-a", "--append"],
	timeout: ["--foreground", "--preserve-status", "-v", "--verbose"],
	xargs: ["-0", "--null", "-r", "--no-run-if-empty", "-t", "--verbose", "-p", "--interactive", "-x", "--exit"],
};
const BOURNE_SHELLS = new Set(["bash", "dash", "ksh", "sh", "zsh"]);
const OTHER_SHELLS = new Set(["fish", "powershell", "pwsh"]);
const MAX_SCRIPT_DEPTH = 12;
const MAX_ANALYZED_CHARACTERS = 256_000;
const VARIABLE_BUILTINS: Readonly<Record<string, { flags: string; values: string }>> = {
	unset: { flags: "fnv", values: "" },
	read: { flags: "ers", values: "adnNptui" },
	mapfile: { flags: "t", values: "dnOscuC" },
	readarray: { flags: "t", values: "dnOscuC" },
	declare: { flags: "aAfFgiIlnprtux", values: "" },
	typeset: { flags: "aAfFgiIlnprtux", values: "" },
	local: { flags: "aAfFgiIlnprtux", values: "" },
	readonly: { flags: "aAfp", values: "" },
	export: { flags: "fnp", values: "" },
};

type CommandApprovalRule =
	| { id: string; kind: "shell"; matches: (command: ShellCommand) => boolean }
	| { id: string; kind: "pattern"; pattern: RegExp };

/** Rule meaning is independent of shell grammar and permission presets. */
const COMMAND_APPROVAL_RULES: readonly CommandApprovalRule[] = [
	{ id: "recursive-force-remove", kind: "shell", matches: isRecursiveForceRemove },
	{ id: "system-lifecycle", kind: "shell", matches: isLifecycleCommand },
	{ id: "format-filesystem", kind: "pattern", pattern: /\bmkfs(?:\.[\w.-]+)?\b/iu },
	{ id: "copy-device", kind: "pattern", pattern: /\bdd\b[^;&|\n]*\bif=/iu },
	{ id: "truncate-device", kind: "pattern", pattern: /(?:^|[;&|]\s*):\s*>\s*\/dev\//imu },
	// Structured on parsed invocations, so git global options (`git -C repo push -f`)
	// and wrappers (`sudo`, `bash -c`) are seen.
	{ id: "destructive-git", kind: "shell", matches: isDestructiveGit },
	{ id: "destructive-sql", kind: "pattern", pattern: /\b(?:drop\s+database|truncate\s+table)\b/iu },
];

export type CommandPolicyAnalysis =
	| { kind: "matched"; ruleId: string }
	| { kind: "unresolved"; reason: string }
	| {
			kind: "ordinary";
			/**
			 * Absolute (not normalized) locations the command statically writes,
			 * present when a working directory was supplied. Static inspection
			 * only: a path computed at run time, a script file, `eval` of dynamic
			 * text, or an unlisted program can still write elsewhere.
			 */
			writeTargets?: string[];
	  };

export interface CommandPolicyOptions {
	/** Working directory the command starts in; enables `writeTargets`. */
	cwd?: string;
	/** Home directory for `~` expansion; defaults to `os.homedir()`. */
	homeDir?: string;
}

/** An ordinary result means no static rule matched, not that a program is sandboxed. */
export function analyzeCommandPolicy(
	command: string,
	dialect: "bash" | "unsupported" = "bash",
	options: CommandPolicyOptions = {},
): CommandPolicyAnalysis {
	const inspection = collectShellCommands(command);
	if (inspection.syntaxUnresolved) return { kind: "unresolved", reason: inspection.unresolved ?? "shell-syntax" };
	const rule = COMMAND_APPROVAL_RULES.find((candidate) =>
		candidate.kind === "shell" ? inspection.commands.some(candidate.matches) : candidate.pattern.test(command),
	);
	if (rule) return { kind: "matched", ruleId: rule.id };
	if (dialect !== "bash") return { kind: "unresolved", reason: "unsupported-shell" };
	if (inspection.unresolved) return { kind: "unresolved", reason: inspection.unresolved };
	if (options.cwd === undefined) return { kind: "ordinary" };
	return { kind: "ordinary", writeTargets: resolveWriteTargets(inspection, options.cwd, options.homeDir) };
}

/** Statically visible write locations; see `CommandPolicyAnalysis.writeTargets` for the limits. */
export function findCommandWriteTargets(command: string, cwd: string, homeDir?: string): string[] {
	return resolveWriteTargets(collectShellCommands(command), cwd, homeDir);
}

function resolveWriteTargets(
	inspection: { commands: readonly ShellCommand[]; writes: readonly ShellWriteTarget[] },
	cwd: string,
	homeDir: string | undefined,
): string[] {
	const targets = [
		...inspection.writes,
		...inspection.commands.flatMap((current) =>
			commandWriteTargets(current).map((target): ShellWriteTarget => ({ target, cd: current.cd })),
		),
	].flatMap((target) => resolveShellWriteTarget(target, cwd, homeDir) ?? []);
	return [...new Set(targets)];
}

/** Detection alone is not authorization: callers must also handle unresolved analysis. */
export function findCommandApprovalRule(command: string): string | undefined {
	const result = analyzeCommandPolicy(command);
	return result.kind === "matched" ? result.ruleId : undefined;
}

export function isDangerousCommand(command: string): boolean {
	return findCommandApprovalRule(command) !== undefined;
}

export function containsDangerousLifecycleCommand(command: string): boolean {
	return collectShellCommands(command).commands.some(isLifecycleCommand);
}

function isRecursiveForceRemove(command: ShellCommand): boolean {
	if (command.name !== "rm") return false;
	let recursive = false;
	let force = false;
	for (const arg of command.args) {
		if (arg === "--") break;
		if (arg === undefined) continue;
		if (arg === "--recursive") recursive = true;
		else if (arg === "--force") force = true;
		else if (arg.startsWith("-") && !arg.startsWith("--")) {
			recursive ||= /[rR]/u.test(arg.slice(1));
			force ||= arg.includes("f");
		}
	}
	return recursive && force;
}

/** Git global options that consume the following word (`git -C dir`, `git -c key=value`). */
const GIT_GLOBAL_VALUE_OPTIONS = new Set([
	"-C",
	"-c",
	"--git-dir",
	"--work-tree",
	"--namespace",
	"--super-prefix",
	"--config-env",
	"--attr-source",
]);
const GIT_PUSH_DESTRUCTIVE_OPTIONS = new Set(["--force", "--force-with-lease", "--mirror", "--delete"]);
const GIT_PUSH_VALUE_OPTIONS = new Set(["--push-option", "--receive-pack", "--exec", "--repo"]);

/**
 * `git push` that can overwrite or delete remote refs, `git reset --hard`, and
 * forced `git clean`. A dynamic word before the subcommand leaves it unknown
 * and is not reported; dynamic push arguments are treated as ordinary data.
 */
function isDestructiveGit(command: ShellCommand): boolean {
	if (command.name !== "git") return false;
	const { args } = command;
	let index = 0;
	while (index < args.length) {
		const arg = args[index];
		if (arg === undefined) return false;
		if (!arg.startsWith("-")) break;
		// `--git-dir=x`, `--no-pager`, `-P`, `--bare`, ...: one word each.
		index += GIT_GLOBAL_VALUE_OPTIONS.has(arg) ? 2 : 1;
	}
	const subcommand = args[index];
	const rest = args.slice(index + 1);
	const optionWords = rest.slice(0, rest.indexOf("--") < 0 ? undefined : rest.indexOf("--"));
	switch (subcommand) {
		case "push":
			return isDestructivePush(rest);
		case "reset":
			return optionWords.includes("--hard");
		case "clean":
			return optionWords.some((arg) => {
				if (arg === "--force") return true;
				if (arg === undefined || !arg.startsWith("-") || arg.startsWith("--")) return false;
				// `-e <pattern>` takes a value; an attached pattern is not a flag cluster.
				const cluster = arg.includes("e") ? arg.slice(0, arg.indexOf("e")) : arg;
				return cluster.includes("f");
			});
		default:
			return false;
	}
}

function isDestructivePush(args: readonly (string | undefined)[]): boolean {
	let optionsEnded = false;
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		if (arg === undefined) continue;
		if (!optionsEnded && arg === "--") {
			optionsEnded = true;
			continue;
		}
		if (!optionsEnded && arg.startsWith("--")) {
			const separator = arg.indexOf("=");
			const name = separator < 0 ? arg : arg.slice(0, separator);
			if (GIT_PUSH_DESTRUCTIVE_OPTIONS.has(name)) return true;
			if (separator < 0 && GIT_PUSH_VALUE_OPTIONS.has(name)) index += 1;
			continue;
		}
		if (!optionsEnded && arg.startsWith("-") && arg.length > 1) {
			for (let position = 1; position < arg.length; position += 1) {
				const flag = arg[position];
				if (flag === "f" || flag === "d") return true;
				if (flag === "o") {
					// `-o <push option>`: the rest of the word, or the next word, is its value.
					if (position === arg.length - 1) index += 1;
					break;
				}
			}
			continue;
		}
		// A forced refspec (`+main`) or a deletion (`:main`).
		if (arg.startsWith("+") || arg.startsWith(":")) return true;
	}
	return false;
}

function isLifecycleCommand(command: ShellCommand): boolean {
	return (
		DANGEROUS_LIFECYCLE_COMMANDS.has(command.name) ||
		(DANGEROUS_LIFECYCLE_SUBCOMMANDS.has(command.name) &&
			command.args.some((arg) => arg !== undefined && DANGEROUS_LIFECYCLE_COMMANDS.has(arg)))
	);
}

function collectShellCommands(command: string): {
	commands: ShellCommand[];
	/** Output redirections, with the full directory chain of their script. */
	writes: ShellWriteTarget[];
	unresolved?: string;
	syntaxUnresolved: boolean;
} {
	const commands: ShellCommand[] = [];
	const writes: ShellWriteTarget[] = [];
	let unresolved: string | undefined;
	let syntaxUnresolved = false;
	let analyzedCharacters = 0;
	// `cd` is the directory chain a nested script (`bash -c`, `eval`) starts in.
	const pending: { text: string; depth: number; cd: ShellDirectoryChain }[] = [{ text: command, depth: 0, cd: [] }];
	const seen = new Set<string>();
	const arrayVariables = new Set<string>();
	const arrayValues: { target: string; value?: string; depth: number }[] = [];
	const enqueue = (text: string | undefined, depth: number, cd: ShellDirectoryChain = []): void => {
		if (text === undefined) unresolved ??= "dynamic-script";
		else if (!seen.has(text)) pending.push({ text, depth, cd });
	};
	do {
		for (let next = pending.shift(); next; next = pending.shift()) {
			if (seen.has(next.text)) continue;
			seen.add(next.text);
			analyzedCharacters += next.text.length;
			if (next.depth > MAX_SCRIPT_DEPTH || analyzedCharacters > MAX_ANALYZED_CHARACTERS) {
				unresolved ??= "analysis-limit";
				continue;
			}
			const parsed = inspectShellScript(next.text);
			for (const variable of parsed.arrayVariables) arrayVariables.add(variable);
			syntaxUnresolved ||= parsed.unresolved !== undefined;
			unresolved ??= parsed.unresolved;
			const base = next.cd;
			for (const write of parsed.writes) writes.push({ target: write.target, cd: [...base, ...(write.cd ?? [])] });
			const invocations = [...parsed.commands];
			for (let position = 0; position < invocations.length; position += 1) {
				if (invocations.length > 4096) {
					unresolved ??= "analysis-limit";
					break;
				}
				const invocation = invocations[position]!;
				const unwrapped = unwrapInvocation(invocation);
				if (!unwrapped.command) {
					unresolved ??= unwrapped.unresolved;
					continue;
				}
				const local = [...(invocation.cd ?? []), ...unwrapped.command.cd];
				const current: ShellCommand = { ...unwrapped.command, cd: [...base, ...local] };
				commands.push(current);
				unresolved ??= unwrapped.unresolved;
				if (
					((current.name === "rm" && !isRecursiveForceRemove(current)) ||
						(DANGEROUS_LIFECYCLE_SUBCOMMANDS.has(current.name) && !isLifecycleCommand(current))) &&
					current.args
						.slice(0, current.args.indexOf("--") < 0 ? undefined : current.args.indexOf("--"))
						.includes(undefined)
				) {
					unresolved ??= "dynamic-options";
				}
				if (current.name === "find") {
					if (current.args.includes(undefined)) unresolved ??= "dynamic-find";
					for (let index = 0; index < current.args.length; index += 1) {
						if (!["-exec", "-execdir", "-ok", "-okdir"].includes(current.args[index] ?? "")) continue;
						const end = current.args.findIndex((arg, offset) => offset > index && (arg === ";" || arg === "+"));
						const stop = end < 0 ? undefined : end;
						invocations.push({
							words: current.operands.slice(index + 1, stop),
							staticPrefixes: current.prefixes.slice(index + 1, stop),
							// -execdir runs in each found file's directory.
							cd: current.args[index]?.endsWith("dir") ? [...local, undefined] : local,
						});
						index = end < 0 ? current.args.length : end;
					}
				}
				if (current.name === "eval") {
					const source = current.args[0] === "--" ? current.args.slice(1) : current.args;
					enqueue(source.includes(undefined) ? undefined : source.join(" "), next.depth + 1, current.cd);
				} else if (current.name === "let") {
					for (const expression of current.args) {
						enqueue(expression === undefined ? undefined : `((${expression}))`, next.depth + 1, current.cd);
					}
				} else if (current.name === "trap" && !["-p", "-l", "-"].includes(current.args[0] ?? "")) {
					enqueue(current.args[current.args[0] === "--" ? 1 : 0], next.depth + 1, current.cd);
				}
				const builtin = inspectBuiltinOperands(current);
				unresolved ??= builtin.unresolved;
				for (const variable of builtin.arrays) arrayVariables.add(variable);
				for (const assignment of builtin.arrayValues) arrayValues.push({ ...assignment, depth: next.depth + 1 });
				if (!BOURNE_SHELLS.has(current.name) && !OTHER_SHELLS.has(current.name)) continue;
				const script = interpreterScript(current);
				if (script.kind === "script") enqueue(script.text, next.depth + 1, current.cd);
				if (script.kind === "stdin") {
					const input = invocation.input ?? pipelineInput(invocation.pipelineInput);
					if (input) enqueue(input.text, next.depth + 1, current.cd);
				}
				if (script.kind === "unresolved") unresolved ??= "interpreter-options";
				if (current.name !== "bash") {
					// Bash grammar is not evidence that another shell interpreted all syntax.
					unresolved ??= "unsupported-shell";
				}
			}
		}
		// Array attributes can be established in another branch, loop iteration, or literal eval.
		// Collect possible array names before deciding whether a declaration can reparse its value.
		for (const assignment of arrayValues) {
			if (!arrayVariables.has(assignment.target)) continue;
			if (assignment.value === undefined) unresolved ??= "dynamic-array-assignment";
			else if (assignment.value.startsWith("("))
				enqueue(`${assignment.target}=${assignment.value}`, assignment.depth);
		}
	} while (pending.length > 0);
	return { commands, writes, unresolved, syntaxUnresolved };
}

/** Resolve only the data flow we know: literal stdin passed through cat. */
function pipelineInput(producer: ShellInvocation | undefined, depth = 0): ShellInput | undefined {
	if (!producer) return undefined;
	if (depth > MAX_SCRIPT_DEPTH) return {};
	const { command } = unwrapInvocation(producer);
	if (command?.name !== "cat" || command.args.some((arg) => arg !== "-" && arg !== "--")) return {};
	return producer.input ?? pipelineInput(producer.pipelineInput, depth + 1) ?? {};
}

interface BuiltinOperandInspection {
	unresolved?: string;
	arrays: string[];
	arrayValues: { target: string; value?: string }[];
}

/** Variable destinations and compound array values can be evaluated after quote removal. */
function inspectBuiltinOperands({ name, args, operands }: ShellCommand): BuiltinOperandInspection {
	const result: BuiltinOperandInspection = { arrays: [], arrayValues: [] };
	const unknown = (reason: string): BuiltinOperandInspection => ({ ...result, unresolved: reason });
	const simpleTarget = (value: string | undefined): value is string =>
		value !== undefined && /^[A-Za-z_][A-Za-z0-9_]*(?:\[-?\d+\])?$/u.test(value);
	const recordIndexedTarget = (value: string | undefined): void => {
		const array = /^([A-Za-z_][A-Za-z0-9_]*)\[/u.exec(value ?? "");
		if (array) result.arrays.push(array[1]!);
	};
	if (name === "printf") {
		if (args[0] === "-v") recordIndexedTarget(args[1]);
		return args[0] === undefined || (args[0] === "-v" && !simpleTarget(args[1]))
			? unknown("variable-operand")
			: result;
	}
	if (name === "getopts") {
		recordIndexedTarget(args[1]);
		return simpleTarget(args[1]) ? result : unknown("variable-operand");
	}
	const options = Object.hasOwn(VARIABLE_BUILTINS, name) ? VARIABLE_BUILTINS[name] : undefined;
	if (!options) return result;
	const acceptsAssignments = ["declare", "typeset", "local", "readonly", "export"].includes(name);
	const isScalarAssignment = (word: ShellWord): word is Exclude<ShellWord, string | undefined> =>
		acceptsAssignments &&
		typeof word === "object" &&
		(!word.requiresAssignmentContext || word.assignmentCommand === name) &&
		simpleTarget(word.assignmentTarget);
	let index = 0;
	let functionsOnly = false;
	let arrayAttribute = name === "mapfile" || name === "readarray";
	while (index < args.length) {
		if (isScalarAssignment(operands[index])) break;
		const option = args[index];
		if (option === undefined) return unknown("builtin-options");
		if (option === "--") {
			index += 1;
			break;
		}
		if (!option.startsWith("-") || option === "-") break;
		if (option.startsWith("--")) return unknown("builtin-options");
		index += 1;
		for (let flag = 1; flag < option.length; flag += 1) {
			const token = option[flag]!;
			if (options.values.includes(token)) {
				const value = flag + 1 < option.length ? option.slice(flag + 1) : args[index++];
				if (value === undefined) return unknown("builtin-options");
				if ((name === "mapfile" || name === "readarray") && token === "C") return unknown("builtin-callback");
				if (name === "read" && token === "a") {
					if (!simpleTarget(value)) return unknown("variable-operand");
					result.arrays.push(value.split("[", 1)[0]!);
				}
				break;
			}
			if (!options.flags.includes(token)) return unknown("builtin-options");
			if (token === "f" || token === "F") functionsOnly = true;
			if (token === "a" || token === "A") arrayAttribute = true;
			// Integer/nameref attributes can promote later assignments to evaluation.
			if (["declare", "typeset", "local"].includes(name) && (token === "i" || token === "n" || token === "I")) {
				return unknown("variable-attributes");
			}
		}
	}
	if (functionsOnly) return result;
	if (arrayAttribute && index === operands.length && (name === "mapfile" || name === "readarray")) {
		result.arrays.push("MAPFILE");
	}
	for (const operand of operands.slice(index)) {
		const value = shellWordValue(operand);
		const target = isScalarAssignment(operand)
			? operand.assignmentTarget
			: value?.split("=", 1)[0]?.replace(/\+$/u, "");
		if (!simpleTarget(target)) return unknown("variable-operand");
		const variable = target.split("[", 1)[0]!;
		if (arrayAttribute) result.arrays.push(variable);
		if (name !== "unset") recordIndexedTarget(target);
		if (acceptsAssignments && (arrayAttribute || ["declare", "typeset", "local"].includes(name))) {
			if (value === undefined) result.arrayValues.push({ target: variable });
			else if (value.includes("="))
				result.arrayValues.push({ target: variable, value: value.slice(value.indexOf("=") + 1) });
		}
	}
	return result;
}

function shellWordValue(word: ShellWord): string | undefined {
	return typeof word === "string" ? word : undefined;
}

/** Wrapper options that run the wrapped command in another directory. */
const WRAPPER_CHDIR_OPTIONS: Readonly<Record<string, readonly string[]>> = {
	env: ["-C", "--chdir"],
	sudo: ["-D", "--chdir"],
};

/**
 * Strip wrappers (sudo, env, timeout, xargs, ...) to the executed command. The
 * returned `cd` holds only wrapper directory changes; callers prepend the
 * shell-level chain.
 */
function unwrapInvocation(invocation: Pick<ShellInvocation, "words" | "staticPrefixes">): {
	command?: ShellCommand;
	unresolved?: string;
} {
	let words: readonly ShellWord[] = invocation.words;
	let prefixes: readonly (string | undefined)[] = invocation.staticPrefixes ?? [];
	const chdir: (string | undefined)[] = [];
	const commandAt = (name: string, start: number): ShellCommand => {
		const operands = words.slice(start);
		return {
			name,
			args: operands.map(shellWordValue),
			operands,
			prefixes: operands.map((_, offset) => prefixes[start + offset]),
			cd: chdir,
		};
	};
	let index = 0;
	while (index < words.length) {
		const executable = shellWordValue(words[index]);
		if (executable === undefined) return { unresolved: "dynamic-command" };
		const name = normalizeExecutable(executable);
		const valueOptions = Object.hasOwn(COMMAND_WRAPPERS, name) ? COMMAND_WRAPPERS[name]! : undefined;
		if (!valueOptions) return { command: commandAt(name, index + 1) };
		const chdirOptions = WRAPPER_CHDIR_OPTIONS[name] ?? [];
		const wrapperIndex = index++;
		let replacement: string | undefined;
		while (index < words.length) {
			const word = words[index];
			if (name === "env" && typeof word === "object" && !word.requiresAssignmentContext) {
				index += 1;
				continue;
			}
			const option = shellWordValue(word);
			if (option === undefined) return { unresolved: "dynamic-wrapper" };
			if (name === "env" && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(option)) {
				index += 1;
				continue;
			}
			if (option === "--") {
				index += 1;
				break;
			}
			if (!option.startsWith("-") || option === "-") break;
			if (name === "command" && /^-[^-]*[vV]/u.test(option)) return { command: commandAt(name, wrapperIndex + 1) };
			if (name === "env" && (option.startsWith("--split-string") || /^-[^-]*S/u.test(option))) {
				return { unresolved: "wrapper-split-string" };
			}
			index += 1;
			let takesNextValue = false;
			if (option.startsWith("--")) {
				const separator = option.indexOf("=");
				const optionName = separator < 0 ? option : option.slice(0, separator);
				if (valueOptions.includes(optionName)) {
					takesNextValue = separator < 0;
					if (chdirOptions.includes(optionName)) {
						chdir.push(takesNextValue ? shellWordValue(words[index]) : option.slice(separator + 1));
					}
				} else if (separator >= 0 || !WRAPPER_FLAGS[name]?.includes(optionName))
					return { unresolved: "wrapper-options" };
			} else {
				for (let flag = 1; flag < option.length; flag += 1) {
					const token = `-${option[flag]}`;
					if (valueOptions.includes(token)) {
						takesNextValue = flag === option.length - 1;
						if (chdirOptions.includes(token)) {
							chdir.push(takesNextValue ? shellWordValue(words[index]) : option.slice(flag + 1));
						}
						if (name === "xargs" && token === "-I") {
							replacement = takesNextValue ? shellWordValue(words[index]) : option.slice(flag + 1);
							if (!replacement) return { unresolved: "xargs-input" };
						}
						break;
					}
					if (!WRAPPER_FLAGS[name]?.includes(token)) return { unresolved: "wrapper-options" };
				}
			}
			if (takesNextValue) {
				if (shellWordValue(words[index]) === undefined) return { unresolved: "dynamic-wrapper" };
				index += 1;
			}
		}
		if (name === "timeout") {
			// DURATION is mandatory; only subsequent words can name the wrapped command.
			if (shellWordValue(words[index]) === undefined) return { unresolved: "dynamic-wrapper" };
			index += 1;
		}
		if (name === "xargs" && index < words.length) {
			const remaining = words.slice(index).map(shellWordValue);
			// Input either appends arguments or replaces text inside existing words.
			// Keep that uncertainty in argv instead of analyzing the placeholder as code.
			// A replaced word keeps its static text before the placeholder as a path prefix.
			const placeholder = replacement;
			prefixes = Array.from({ length: index }, (_, position) => prefixes[position]).concat(
				placeholder === undefined
					? [...remaining.map((_, offset) => prefixes[index + offset]), undefined]
					: remaining.map((word, offset) =>
							word?.includes(placeholder)
								? word.slice(0, word.indexOf(placeholder)) || undefined
								: prefixes[index + offset],
						),
			);
			words = words
				.slice(0, index)
				.concat(
					placeholder === undefined
						? [...remaining, undefined]
						: remaining.map((word) => (word?.includes(placeholder) ? undefined : word)),
				);
		}
	}
	return {};
}

type InterpreterScript = { kind: "script"; text?: string } | { kind: "stdin" | "file" | "unresolved" };

/** Interpreter argv semantics live above the grammar; positional arguments are never reparsed as code. */
function interpreterScript(command: ShellCommand): InterpreterScript {
	const { args, name } = command;
	if (OTHER_SHELLS.has(name)) {
		for (let index = 0; index < args.length; index += 1) {
			const option = args[index];
			if (option === undefined) return { kind: "unresolved" };
			if (option === "--") return { kind: "file" };
			if (/^-[^-]*c/u.test(option) || option.toLowerCase() === "-command") {
				const script = args.slice(index + 1);
				return {
					kind: "script",
					text: script.includes(undefined) ? undefined : name === "fish" ? script[0] : script.join(" "),
				};
			}
		}
		return { kind: "unresolved" };
	}
	let commandString = false;
	let standardInput = false;
	for (let index = 0; index < args.length; index += 1) {
		const option = args[index];
		if (option === undefined) return commandString ? { kind: "script" } : { kind: "unresolved" };
		if (option === "--" || option === "-" || !/^[+-]/u.test(option)) {
			if (commandString)
				return { kind: "script", text: option === "--" || option === "-" ? args[index + 1] : option };
			return {
				kind:
					standardInput || index + (option === "--" || option === "-" ? 1 : 0) === args.length ? "stdin" : "file",
			};
		}
		const namedOption = /^[+-][^-]*?[oO](.*)$/u.exec(option);
		const switches = name === "zsh" && namedOption ? option.slice(0, option.length - namedOption[1]!.length) : option;
		commandString ||= /^-[^-]*c/u.test(switches);
		standardInput ||= /^-[^-]*s/u.test(switches);
		if (option === "--rcfile" || option === "--init-file") {
			if (args[++index] === undefined) return { kind: "unresolved" };
		} else if (namedOption && !(name === "zsh" && namedOption[1])) {
			if (args[index + 1] === undefined && index + 1 < args.length) return { kind: "unresolved" };
			if (args[index + 1] !== undefined && !/^[+-]/u.test(args[index + 1]!)) index += 1;
		}
	}
	return commandString ? { kind: "unresolved" } : { kind: "stdin" };
}

function normalizeExecutable(word: string): string {
	if (process.platform === "win32") return (word.split(/[\\/]/u).at(-1) ?? word).toLowerCase().replace(/\.exe$/u, "");
	const name = word.split("/").at(-1) ?? word;
	// macOS can resolve case variants on case-insensitive volumes; approval must cover those lookups.
	return process.platform === "darwin" ? name.toLowerCase() : name;
}
