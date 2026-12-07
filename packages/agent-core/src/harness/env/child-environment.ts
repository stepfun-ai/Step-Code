/**
 * The environment a child process starts from.
 *
 * A host that runs as Electron's Node (`ELECTRON_RUN_AS_NODE=1`) passes its own
 * environment to everything it starts. That variable says *how this process was
 * launched*, not how its children should be, and it travels further than the
 * host expects: `open` hands it to the editor it launches (an Electron editor
 * then starts as Node, finds no script and exits), and a shell started with it
 * hands it to every command the model runs.
 *
 * So the default for a child is this module's `childEnvironment`: the host's own
 * environment without that selector. The one case that genuinely needs Node
 * mode — a child that *is* our Electron binary running a script — asks for it
 * with `nodeModeEnvironment`. System-tool spawns that do not forward the
 * environment to another application may still inherit it; the CLI removes it
 * from its own environment at startup.
 *
 * Windows environment names are case-insensitive, so matching is done in upper
 * case there. POSIX names are case-sensitive and only the exact selector is
 * removed.
 */

/** The Electron switch that makes an Electron binary run as Node instead of as an application. */
export const ELECTRON_NODE_MODE_VARIABLE = "ELECTRON_RUN_AS_NODE";

const SELECTOR = ELECTRON_NODE_MODE_VARIABLE.toUpperCase();
const NODE_OPTIONS_VARIABLE = "NODE_OPTIONS";
const NODE_OPTIONS_LOADER_FLAGS = new Set(["--require", "--import", "--loader", "--experimental-loader", "-r"]);

interface NodeOptionToken {
	value: string;
	raw: string;
}

function splitNodeOptions(input: string): NodeOptionToken[] {
	const tokens: NodeOptionToken[] = [];
	let value = "";
	let rawStart = -1;
	let quote: "'" | '"' | undefined;
	const push = (end: number) => {
		if (rawStart === -1) return;
		tokens.push({ value, raw: input.slice(rawStart, end) });
		value = "";
		rawStart = -1;
	};
	for (let index = 0; index < input.length; index += 1) {
		const char = input[index]!;
		if (rawStart === -1 && !/\s/u.test(char)) rawStart = index;
		if (quote) {
			if (char === quote) {
				quote = undefined;
			} else if (char === "\\" && quote === '"' && (input[index + 1] === '"' || input[index + 1] === "\\")) {
				value += input[index + 1];
				index += 1;
			} else {
				value += char;
			}
			continue;
		}
		if (/\s/u.test(char)) {
			push(index);
			continue;
		}
		if (char === "'" || char === '"') {
			quote = char;
			continue;
		}
		if (char === "\\" && input[index + 1] && /[\s'"\\]/u.test(input[index + 1]!)) {
			value += input[index + 1];
			index += 1;
			continue;
		}
		value += char;
	}
	push(input.length);
	return tokens;
}

function nodeOptionsForChild(input: string): string | undefined {
	const tokens = splitNodeOptions(input);
	const kept: string[] = [];
	for (let index = 0; index < tokens.length; index += 1) {
		const token = tokens[index]!;
		const equals = token.value.indexOf("=");
		const flag =
			token.value.startsWith("-r") && token.value.length > 2
				? "-r"
				: equals > 0
					? token.value.slice(0, equals)
					: token.value;
		if (!NODE_OPTIONS_LOADER_FLAGS.has(flag)) continue;
		kept.push(token.raw);
		const compact = flag === "-r" && token.value.length > 2;
		if (equals === -1 && !compact && tokens[index + 1]) {
			kept.push(tokens[index + 1]!.raw);
			index += 1;
		}
	}
	return kept.length > 0 ? kept.join(" ") : undefined;
}

function isNodeOptionsName(name: string, platform: NodeJS.Platform): boolean {
	return platform === "win32" ? name.toUpperCase() === NODE_OPTIONS_VARIABLE : name === NODE_OPTIONS_VARIABLE;
}

/**
 * True when this process is running on Electron's runtime, so `process.execPath`
 * is an application binary that only understands a script when the selector is
 * set.
 *
 * Only the runtime identity counts. A stray `ELECTRON_RUN_AS_NODE=1` in the
 * environment is not evidence: an ordinary `node`/`step` host that inherited one
 * (from a hook, an extension, or an outer Electron app) would otherwise be
 * mistaken for Electron, and its children would be handed a flag that turns a
 * plain Node process into "an Electron app that starts as Node". That is the very
 * bug this module removes, so the check must not reintroduce it.
 *
 * Electron in Node mode still reports `process.versions.electron`, which is why
 * this is sufficient as well as necessary.
 */
export function isElectronNodeHost(versions: NodeJS.ProcessVersions = process.versions): boolean {
	return versions.electron !== undefined;
}

function isSelectorName(name: string, platform: NodeJS.Platform): boolean {
	return platform === "win32" ? name.toUpperCase() === SELECTOR : name === ELECTRON_NODE_MODE_VARIABLE;
}

/** `source` without the Node-mode selector, for a child that must not inherit this process's launch mode. */
export function childEnvironment(
	source: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
	const environment: NodeJS.ProcessEnv = {};
	for (const [name, value] of Object.entries(source)) {
		if (!isSelectorName(name, platform)) environment[name] = value;
	}
	return environment;
}

/**
 * `source` with the Node-mode selector set, for a child that must run as Node
 * rather than as an application: our own Electron binary running a script.
 *
 * `NODE_OPTIONS` keeps only preload/loader hooks (`--require`, `--import`,
 * `--loader`, `--experimental-loader`, `-r`). Debugger ports, memory limits and
 * parent-only execution modes are not copied: an Electron parent can filter them
 * while its own child does not, which would make only the subagent fail.
 */
export function nodeModeEnvironment(
	source: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
	const environment = childEnvironment(source, platform);
	let nodeOptions: string | undefined;
	for (const name of Object.keys(environment)) {
		if (!isNodeOptionsName(name, platform)) continue;
		nodeOptions ??= environment[name];
		delete environment[name];
	}
	const filtered = nodeOptions === undefined ? undefined : nodeOptionsForChild(nodeOptions);
	if (filtered) environment[NODE_OPTIONS_VARIABLE] = filtered;
	return { ...environment, [ELECTRON_NODE_MODE_VARIABLE]: "1" };
}

/**
 * Remove the selector from `env` in place, for a host that starts many children:
 * the ones that need Node mode ask for it explicitly, so a stale inherited value
 * can only mislead. Safe to call more than once.
 */
export function stripNodeModeSelector(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): void {
	for (const name of Object.keys(env)) {
		if (isSelectorName(name, platform)) delete env[name];
	}
}
