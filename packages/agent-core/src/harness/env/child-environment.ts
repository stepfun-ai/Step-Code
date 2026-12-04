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
 * with `nodeModeEnvironment`. Nothing relies on inheriting it.
 *
 * Windows environment names are case-insensitive, so matching is done in upper
 * case there as well; a lower-case spelling would otherwise survive.
 */

/** The Electron switch that makes an Electron binary run as Node instead of as an application. */
export const ELECTRON_NODE_MODE_VARIABLE = "ELECTRON_RUN_AS_NODE";

const SELECTOR = ELECTRON_NODE_MODE_VARIABLE.toUpperCase();

/** Node's own option channel; Electron rejects most entries of it in a packaged application. */
const NODE_OPTIONS_VARIABLE = "NODE_OPTIONS";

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

/** `source` without the Node-mode selector, for a child that must not inherit this process's launch mode. */
export function childEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const environment: NodeJS.ProcessEnv = {};
	for (const [name, value] of Object.entries(source)) {
		if (name.toUpperCase() !== SELECTOR) environment[name] = value;
	}
	return environment;
}

/**
 * `source` with the Node-mode selector set, for a child that must run as Node
 * rather than as an application: our own Electron binary running a script.
 *
 * `NODE_OPTIONS` is dropped as well. Electron documents that most of its options
 * are unsupported in a packaged application, and it only filters them when the
 * process is started by an unrelated application: our own binary starting our own
 * binary inherits them. A stale `--require` or `--inspect` there then stops the
 * child before it runs anything, which reads as a subagent that never starts.
 */
export function nodeModeEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const environment: NodeJS.ProcessEnv = {};
	for (const [name, value] of Object.entries(childEnvironment(source))) {
		if (name.toUpperCase() !== NODE_OPTIONS_VARIABLE) environment[name] = value;
	}
	return { ...environment, [ELECTRON_NODE_MODE_VARIABLE]: "1" };
}

/**
 * Remove the selector from `env` in place, for a host that starts many children:
 * the ones that need Node mode ask for it explicitly, so a stale inherited value
 * can only mislead. Safe to call more than once.
 */
export function stripNodeModeSelector(env: NodeJS.ProcessEnv = process.env): void {
	for (const name of Object.keys(env)) {
		if (name.toUpperCase() === SELECTOR) delete env[name];
	}
}
