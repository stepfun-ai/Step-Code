#!/usr/bin/env node

// Electron Node-mode selector gate.
//
// `ELECTRON_RUN_AS_NODE` says how *this* process was launched. A child that
// inherits it is started the same way, and that is wrong for almost every child:
// a launcher (`open`, `explorer.exe`, `xdg-open`) hands it to the application it
// starts, so an Electron editor starts as Node, finds no script and exits; a shell
// hands it to every command the model runs.
//
// The default for a child is `childEnvironment()` and the few children that really
// need Node mode ask for it with `nodeModeEnvironment()`. This gate enforces that
// rule where it is mechanically checkable:
//
//   1. The selector may only be named in code in the allowlisted files below.
//   2. A spawn of our own binary (`process.execPath`) must pass an explicit
//      environment. It is the one child whose correctness depends on the selector.
//   3. A spawn of a desktop launcher (`open`, `xdg-open`, `explorer.exe`,
//      `rundll32`) must pass an explicit environment. The launcher forwards it to
//      whatever it opens, which is where the editor bug came from.
//
// It reads source as text, so it is deliberately a gate and not a proof. It is NOT a
// universal child-environment boundary: any other spawn still inherits the parent
// environment, and a new one can leak a runtime variable this gate does not know about.
//
// Known holes, none of which can hide the regression this gate exists for (a launch
// site naming the selector, or an obvious spawn of our binary / a launcher / a computed
// command): a module reached through `import("node:child_process")` and called as
// `mod.spawn(...)`, and any wrapper that takes the command and options from its caller
// and spawns with no options. Closing them needs every spawn to take an explicit
// environment through one wrapper — a separate change. This file does not claim to do it.
//
// A comment may mention the name to explain the rule; only code lines count.
// Test files are out of scope: they assert on the name on purpose.
//
// Zone: packages/*/src, apps/*/src, apps/*/scripts, scripts.
// Run:  node scripts/check-node-mode-selector.mjs
//       node scripts/check-node-mode-selector.mjs --self-test

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDirectory, "..");

const SELECTOR = /ELECTRON_RUN_AS_NODE/i;

/**
 * Files that may name the selector in code, each for one reason:
 * - the helper that defines the rule;
 * - the Desktop shell that starts the host in Node mode (the one legitimate use);
 * - the private `node` shim that gives a script a Node runtime by name;
 * - the CLI and Web entry bootstraps, which strip it before the coding-agent
 *   barrel is evaluated and therefore cannot import the helper;
 * - deliberate Node-mode children of their own: a plugin CLI runtime and
 *   StepPage's host runtime;
 * - this gate, which has to match the name it forbids.
 */
const ALLOWED = new Set([
	"packages/agent-core/src/harness/env/child-environment.ts",
	"apps/desktop/src/server-host.ts",
	"apps/desktop/src/node-environment.ts",
	"apps/cli/src/bootstrap/environment.ts",
	"apps/web/src/bootstrap.ts",
	"packages/coding-agent/src/step/plugin-dependencies.ts",
	"packages/coding-agent/src/step/steppage-provision.ts",
	"scripts/check-node-mode-selector.mjs",
]);

/** Launchers that pass their environment on to the application they open. */
const LAUNCHERS = new Set(["open", "xdg-open", "explorer.exe", "rundll32", "cmd.exe"]);

/**
 * Files exempt from rule 4 (a dynamic command must pass an environment). Each
 * spawns only a resolved system tool, and the TUI cannot reach the helper at all:
 * the layering rules keep `packages/tui` free of agent imports.
 */
const DYNAMIC_COMMAND_ALLOWED = new Set(["packages/tui/src/autocomplete.ts"]);

// A method that shares a name (`repository.fork()`, `store.exec()`) is not a process spawn.
const SPAWN_CALL = /(?<![.\w$])(?:spawn|spawnSync|execFile|execFileSync|execSync|fork)\s*\(/g;

const SOURCE_ROOTS = ["packages", "apps", "scripts"];

function normalize(p) {
	return p.replace(/\\/g, "/");
}

/** True for a line that is entirely a comment: `//`, `/*` or ` *` continuation. */
function isCommentLine(line) {
	const trimmed = line.trimStart();
	return trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*");
}

/** Runtime code only: build and release scripts under `scripts/` run under plain Node, never a host. */
function isRuntimeSource(repoRelPath) {
	const n = normalize(repoRelPath);
	return /^(?:packages|apps)\/[^/]+\/src\//.test(n);
}

function isTestFile(repoRelPath) {
	const n = normalize(repoRelPath);
	return /(?:^|\/)test\//.test(n) || /\.(?:test|spec)\.[cm]?(?:ts|js)x?$/.test(n);
}

/**
 * Replace the contents of string literals, template-literal text and comments with
 * spaces, keeping newlines and indices. Code inside a `${…}` interpolation is still
 * code and stays visible; code inside a plain template body is a different program
 * (the parent-death supervisor is built that way), so it is masked. Masking keeps
 * every offset usable against the original text.
 */
export function maskNonCode(text) {
	const out = text.split("");
	const blank = (from, to) => {
		for (let i = from; i < to && i < out.length; i++) if (out[i] !== "\n") out[i] = " ";
	};
	// `template` entries resume template-text scanning after their interpolation closes.
	const stack = [{ kind: "code", brace: 0 }];
	let index = 0;
	/** Whether a `/` at this point starts a regex literal rather than a division. */
	const startsRegex = (at) => {
		let back = at - 1;
		while (back >= 0 && /\s/.test(text[back])) back--;
		if (back < 0) return true;
		return /[({[,;:=!&|?+\-*%<>~^]/.test(text[back]);
	};
	while (index < text.length) {
		const state = stack[stack.length - 1];
		const char = text[index];
		if (state.kind === "code") {
			const next = text[index + 1];
			if (char === "/" && next === "/") {
				const end = text.indexOf("\n", index);
				const stop = end === -1 ? text.length : end;
				blank(index, stop);
				index = stop;
				continue;
			}
			if (char === "/" && next === "*") {
				const end = text.indexOf("*/", index + 2);
				const stop = end === -1 ? text.length : end + 2;
				blank(index, stop);
				index = stop;
				continue;
			}
			if (char === "/" && startsRegex(index)) {
				// A regex literal, not a comment: skip to its end so a `//` inside a character
				// class cannot be mistaken for a line comment and mask real code after it.
				let cursor = index + 1;
				let inClass = false;
				while (cursor < text.length) {
					if (text[cursor] === "\\") {
						cursor += 2;
						continue;
					}
					if (text[cursor] === "[") inClass = true;
					else if (text[cursor] === "]") inClass = false;
					else if (text[cursor] === "/" && !inClass) break;
					cursor++;
				}
				index = cursor + 1;
				continue;
			}
			if (char === '"' || char === "'") {
				let cursor = index + 1;
				while (cursor < text.length) {
					if (text[cursor] === "\\") {
						cursor += 2;
						continue;
					}
					if (text[cursor] === char) break;
					cursor++;
				}
				blank(index, cursor + 1);
				index = cursor + 1;
				continue;
			}
			if (char === "`") {
				stack.push({ kind: "template" });
				index++;
				continue;
			}
			if (state.brace > 0) {
				if (char === "{") state.brace++;
				else if (char === "}") {
					state.brace--;
					if (state.brace === 0) {
						stack.pop();
						index++;
						continue;
					}
				}
			}
			index++;
			continue;
		}
		// template text
		if (char === "\\") {
			blank(index, index + 2);
			index += 2;
			continue;
		}
		if (char === "`") {
			stack.pop();
			index++;
			continue;
		}
		if (char === "$" && text[index + 1] === "{") {
			stack.push({ kind: "code", brace: 1 });
			index += 2;
			continue;
		}
		blank(index, index + 1);
		index++;
	}
	return out.join("");
}

/** The text of the call whose `(` is at `open`, up to its balanced `)`, from the masked text. */
function callArguments(masked, open) {
	let depth = 0;
	for (let i = open; i < masked.length; i++) {
		if (masked[i] === "(") depth++;
		else if (masked[i] === ")") {
			depth--;
			if (depth === 0) return { start: open + 1, end: i };
		}
	}
	return null;
}

/**
 * Whether the call's own options object supplies an environment.
 *
 * Only a property of the argument that directly carries the options counts, so a
 * nested object (`spawn(c, a, { nested: { env } })`) and an explicit non-value
 * (`env: undefined`) are not mistaken for one — both would leave the child with
 * the inherited environment.
 */
function passesEnvironment(maskedCall) {
	let depth = 0;
	for (let i = 0; i < maskedCall.length; i++) {
		const char = maskedCall[i];
		if (char === "{" || char === "(" || char === "[") depth++;
		else if (char === "}" || char === ")" || char === "]") depth--;
		else if (depth === 1 && /[A-Za-z_$]/.test(char) && (i === 0 || !/[\w$.]/.test(maskedCall[i - 1]))) {
			const rest = maskedCall.slice(i);
			const named = /^env\s*:\s*/.exec(rest);
			if (named) {
				const value = rest.slice(named[0].length);
				return !/^(?:undefined\b|void\s+0\b)/.test(value);
			}
			// `{ env }` shorthand.
			if (/^env\s*[,}]/.test(rest)) return true;
		}
	}
	return false;
}

// A spawn-family name used as a value instead of being called directly; that form hides the
// call from the checks above (`const run = spawn; run(...)`, `execFile.call(...)`).
const SPAWN_NAME = /(?<![.\w$])(?:spawn|spawnSync|execFile|execFileSync|execSync)(?![\w$])/g;

/**
 * Whether one non-call use of a spawn-family name is a declaration or a type reference
 * rather than a value passed around (`const spawn = nodeSpawn`, `typeof spawn`,
 * `spawn as nodeSpawn`).
 */
function isLocalDeclaration(line, nameStart) {
	const before = line.slice(0, nameStart).trimEnd();
	if (/\bas$/.test(before)) return true;
	if (/\btypeof$/.test(before)) return true;
	return /^(?:export\s+)?(?:const|let|var)$/.test(before);
}

/** The bare name of a first argument that is a string literal, or null. */
function literalCommand(originalCall) {
	const match = /^\s*(?:"([^"]*)"|'([^']*)')/.exec(originalCall);
	if (!match) return null;
	const value = match[1] ?? match[2] ?? "";
	return basename(value).toLowerCase();
}

/** The single decision function: repository-relative path plus text in, violations out. */
export function analyzeFile(repoRelPath, text) {
	const path = normalize(repoRelPath);
	if (isTestFile(path)) return [];
	const violations = [];

	// 1. The selector may only be named in code in the allowlisted files.
	if (!ALLOWED.has(path)) {
		text.split("\n").forEach((line, index) => {
			if (isCommentLine(line) || !SELECTOR.test(line)) return;
			violations.push(
				`${path}:${index + 1}: names ELECTRON_RUN_AS_NODE in code — start the child from childEnvironment() (or nodeModeEnvironment() when it must run as Node) instead`,
			);
		});
	}

	// 2/3/4. Spawns whose environment decides whether the child can start at all.
	if (!isRuntimeSource(path)) return violations;
	const masked = maskNonCode(text);

	// 5. A spawn-family name carried around as a value (`const run = spawn`, `execFile.call`)
	// hides the call from the checks below.
	masked.split("\n").forEach((line, index) => {
		for (const match of line.matchAll(SPAWN_NAME)) {
			const start = match.index ?? 0;
			const after = line.slice(start + match[0].length).trimStart();
			// Called directly, an import/destructuring member, or an alias: none of these hide a call.
			if (after === "" || /^[(,})]/.test(after) || after.startsWith("as ")) continue;
			if (isLocalDeclaration(line, start)) continue;
			violations.push(
				`${path}:${index + 1}: uses '${match[0]}' as a value — call it directly so this gate can see the child's environment`,
			);
		}
	});
	for (const match of masked.matchAll(SPAWN_CALL)) {
		const open = (match.index ?? 0) + match[0].length - 1;
		const range = callArguments(masked, open);
		if (!range) continue;
		// A declaration or method definition (`async fork(...): Promise<…>`, `fork(...) {`),
		// not a call.
		const after = masked.slice(range.end + 1).trimStart();
		if (after.startsWith(":") || after.startsWith("{")) continue;
		const maskedCall = masked.slice(range.start, range.end);
		const originalCall = text.slice(range.start, range.end);
		if (passesEnvironment(maskedCall)) continue;
		const line = masked.slice(0, open).split("\n").length;
		if (/\bprocess\s*\.\s*execPath\b/.test(maskedCall)) {
			violations.push(
				`${path}:${line}: spawns process.execPath without an explicit environment — our own binary only starts correctly when its Node mode is decided here (nodeModeEnvironment() or childEnvironment())`,
			);
			continue;
		}
		const command = literalCommand(originalCall);
		if (command !== null) {
			if (LAUNCHERS.has(command)) {
				violations.push(
					`${path}:${line}: spawns the launcher '${command}' without an explicit environment — the launcher forwards its environment to the application it opens, so pass childEnvironment()`,
				);
			}
			continue;
		}
		// 4. A command this file did not spell out is a program it cannot reason about —
		// a user's editor, an extension's tool, a resolved binary. It gets an environment.
		if (!DYNAMIC_COMMAND_ALLOWED.has(path)) {
			violations.push(
				`${path}:${line}: spawns a computed command without an explicit environment — it may be an Electron application, so pass childEnvironment()`,
			);
		}
	}
	return violations;
}

// --- filesystem ----------------------------------------------------------------------

function collectSourceFiles(absoluteDir) {
	const files = [];
	const walk = (dir) => {
		if (!existsSync(dir)) return;
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				if (entry.name !== "node_modules" && entry.name !== "dist" && entry.name !== "release") walk(full);
			} else if (/\.[cm]?(?:ts|js)x?$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
				files.push(full);
			}
		}
	};
	walk(absoluteDir);
	return files;
}

function sourceDirectories() {
	const directories = [];
	for (const root of SOURCE_ROOTS) {
		if (root === "scripts") {
			directories.push(join(repoRoot, "scripts"));
			continue;
		}
		const rootDir = join(repoRoot, root);
		if (!existsSync(rootDir)) continue;
		for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			directories.push(join(rootDir, entry.name, "src"), join(rootDir, entry.name, "scripts"));
		}
	}
	return directories;
}

function runReal() {
	const violations = [];
	for (const directory of sourceDirectories()) {
		for (const file of collectSourceFiles(directory)) {
			for (const violation of analyzeFile(relative(repoRoot, file), readFileSync(file, "utf8"))) {
				violations.push(violation);
			}
		}
	}
	if (violations.length > 0) {
		console.error("node-mode-selector check failed:");
		for (const violation of violations) console.error(`  ${violation}`);
		process.exit(1);
	}
	console.log("node-mode-selector check passed.");
}

// --- self-test -----------------------------------------------------------------------

function runSelfTest() {
	const failures = [];
	const expectClean = (path, text) => {
		if (analyzeFile(path, text).length > 0) failures.push(`expected clean: ${path} :: ${text}`);
	};
	const expectViolation = (path, text) => {
		if (analyzeFile(path, text).length === 0) failures.push(`expected violation: ${path} :: ${text}`);
	};

	// clean — the helper names it because it defines the rule
	expectClean(
		"packages/agent-core/src/harness/env/child-environment.ts",
		'export const ELECTRON_NODE_MODE_VARIABLE = "ELECTRON_RUN_AS_NODE";',
	);
	// clean — the Desktop shell is the one place that starts the host in Node mode
	expectClean("apps/desktop/src/server-host.ts", 'environment.ELECTRON_RUN_AS_NODE = "1";');
	// clean — the entry bootstraps strip it before the helper can be imported
	expectClean("apps/cli/src/bootstrap/environment.ts", 'delete process.env[name]; // ELECTRON_RUN_AS_NODE');
	// clean — comment-only mentions explain the rule
	expectClean("apps/web/src/bootstrap.ts", "// starts it as Electron's Node (`ELECTRON_RUN_AS_NODE=1`).");
	// clean — tests assert on the name on purpose
	expectClean("apps/web/test/open-folder.test.ts", 'process.env.ELECTRON_RUN_AS_NODE = "1";');
	// clean — our own binary with an explicit environment
	expectClean(
		"apps/web/src/terminal.ts",
		'const child = spawn(process.execPath, [worker], { env: nodeModeEnvironment(process.env) });',
	);
	// clean — a launcher with an explicit environment
	expectClean("apps/web/src/open-folder.ts", 'run("open", [file], { env: childEnvironment() });');
	// clean — the `{ env }` shorthand counts
	expectClean("packages/agent-core/src/harness/env/nodejs.ts", "spawn(command, args, { env, stdio: 'ignore' });");
	// clean — a plain template body is a different program (the parent-death supervisor source)
	expectClean("packages/coding-agent/src/utils/parent-death-guard.ts", 'const SOURCE = `spawn(process.execPath, ["-e"]);`;');
	// violation — a `${…}` interpolation is still this file's code
	expectViolation("apps/web/src/terminal.ts", "const label = `mode=${process.env.ELECTRON_RUN_AS_NODE}`;");

	// violation — the exact bug this gate exists for: naming the selector at a launch site
	expectViolation("apps/web/src/open-folder.ts", 'env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }');
	// violation — Windows treats names case-insensitively, so a lower-case spelling counts
	expectViolation("apps/web/src/terminal.ts", 'const env = { electron_run_as_node: "1" };');
	// violation — a new package may not invent its own copy of the rule
	expectViolation("packages/coding-agent/src/utils/shell.ts", 'if (process.env.ELECTRON_RUN_AS_NODE) return;');
	// violation — our own binary without an environment is the subagent failure mode
	expectViolation("packages/coding-agent/src/features/subagent/rpc-adapter.ts", "spawn(process.execPath, args, { stdio: 'pipe' });");
	// violation — a launcher without an environment forwards the parent's
	expectViolation("apps/web/src/open-folder.ts", 'spawn("open", [file], { stdio: "ignore", detached: true });');
	// violation — `env: undefined` leaves the child with the inherited environment
	expectViolation("apps/cli/src/ui/external-editor.ts", 'const child = spawn(editor, args, { env: undefined, stdio: "inherit" });');
	expectViolation("apps/cli/src/ui/external-editor.ts", 'const child = spawn(editor, args, { env: void 0, stdio: "inherit" });');
	// violation — an environment nested inside another property is not the call's own
	expectViolation("apps/cli/src/ui/external-editor.ts", 'const child = spawn(editor, args, { nested: { env: childEnvironment() } });');
	// violation — our own binary behind execSync, and through fork
	expectViolation("packages/coding-agent/src/core/exec.ts", "execSync(`'$NODE' -e x`);");
	expectViolation("packages/coding-agent/src/core/exec.ts", "fork(modulePath);");
	// clean — a typed declaration or method definition is not a call
	expectClean("packages/agent-core/src/harness/session/types.ts", "fork(source: TMetadata, options: ForkOptions): Promise<Session<TMetadata>>;");
	expectClean("packages/agent-core/src/harness/session/jsonl/repo.ts", "async fork(source, options) {");
	// clean — a `/` regex literal containing `//` must not mask the code after it
	expectClean("apps/web/src/open-folder.ts", 'const r = /[//]/; run("open", [file], { env: childEnvironment() });');
	expectViolation("apps/web/src/open-folder.ts", 'const r = /[//]/; spawn("open", [file], { stdio: "ignore" });');
	// violation — the two reported leaks: a computed command with no environment
	expectViolation("apps/cli/src/ui/external-editor.ts", 'const child = spawn(editor, [...editorArgs, filePath], { stdio: "inherit" });');
	expectViolation("packages/coding-agent/src/core/exec.ts", 'const proc = spawn(command, args, { cwd, shell: false });');
	// clean — the same two once they pass an environment
	expectClean("apps/cli/src/ui/external-editor.ts", 'const child = spawn(editor, args, { stdio: "inherit", env: childEnvironment() });');
	expectClean("packages/coding-agent/src/core/exec.ts", 'const proc = spawn(command, args, { cwd, env: childEnvironment() });');

	if (failures.length > 0) {
		console.error("node-mode-selector self-test FAILED:");
		for (const failure of failures) console.error(`  ${failure}`);
		process.exit(1);
	}
	console.log("node-mode-selector self-test passed.");
}

if (process.argv.includes("--self-test")) runSelfTest();
else runReal();
