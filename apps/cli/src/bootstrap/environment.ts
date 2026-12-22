/**
 * Step entrypoint signal.
 *
 * This module is imported first by the app entry, before the coding-agent
 * barrel (and therefore before coding-agent/config.ts) is evaluated. ESM runs a
 * side-effect import's subtree to completion before the next import in source
 * order, so setting STEPCODE_ENTRYPOINT here guarantees config.ts observes it
 * while deriving APP_NAME / CONFIG_DIR_NAME / VERSION and applying the Step
 * environment.
 *
 * The app's launcher file is main.ts, which the filename heuristic in
 * isStepEntrypoint() cannot recognise; this explicit signal covers every launch
 * channel (tsx dev, node --strip, bundled step.js, bun step-bin) uniformly.
 * Ordinary `pi` launches never import this module and never set the variable.
 */
process.env.STEPCODE_ENTRYPOINT ??= "1";

// RPC children run this binary but keep their parent host's marker.
if (process.env.STEPCODE_SUBAGENT_CHILD !== "1") process.env.STEP_CLIENT = "stepcode-cli";

// Drop an inherited Electron Node mode before anything can pass it on.
//
// A CLI started from an Electron application — a hook, an extension, a desktop
// terminal — inherits `ELECTRON_RUN_AS_NODE=1`, and every child then starts as
// Node: `$EDITOR` (an Electron application), a `ctx.exec()` tool, a browser the user asked for.
// The variable describes how *this* process was launched, so it is removed here,
// once, before the module graph loads and before any login, session or tool code
// reads the environment. Children that really are our own Electron binary ask for
// it explicitly with `nodeModeEnvironment()`.
//
// Written out instead of importing the helper on purpose: this module must not
// pull the coding-agent or agent-core barrel in before STEPCODE_ENTRYPOINT is set,
// or config.ts resolves the generic storage root. The rule and its allowlist entry
// live in `scripts/check-node-mode-selector.mjs`.
for (const name of Object.keys(process.env)) {
	const matches =
		process.platform === "win32" ? name.toUpperCase() === "ELECTRON_RUN_AS_NODE" : name === "ELECTRON_RUN_AS_NODE";
	if (matches) delete process.env[name];
}
