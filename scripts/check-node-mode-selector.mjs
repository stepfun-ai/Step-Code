#!/usr/bin/env node

// Child-process environment gate.
//
// `ELECTRON_RUN_AS_NODE` says how *this* process was launched. A child that
// inherits it is launched the same way, and that is wrong for almost every child:
// a launcher (`open`, `explorer.exe`, `xdg-open`) hands it to the application it
// starts, so an Electron editor starts as Node, finds no script and exits; a
// shell hands it to every command the model runs. The default for a child is
// `childEnvironment()` (`packages/agent-core/src/harness/env/child-environment.ts`),
// and the few children that really need Node mode ask for it with
// `nodeModeEnvironment()`.
//
// This gate keeps that rule structural: the selector may only be named in code in
// the files below. Everything else reaches the decision through the helper, so
// "remember to strip it" never has to be remembered again.
//
// A comment may mention the name to explain the rule; only code lines count.
// Test files are out of scope: they assert on the name on purpose.
//
// Zone: packages/*/src, apps/*/src, apps/*/scripts, scripts.
// Run:  node scripts/check-node-mode-selector.mjs
//       node scripts/check-node-mode-selector.mjs --self-test

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDirectory, "..");

const SELECTOR = /ELECTRON_RUN_AS_NODE/i;

/**
 * Files that may name the selector in code, each for one reason:
 * - the helper that defines the rule;
 * - the Desktop shell that starts the host in Node mode (the one legitimate use);
 * - the private `node` shim that gives a script a Node runtime by name;
 * - this gate, which has to match the name it forbids.
 */
const ALLOWED = new Set([
	// The rule itself.
	"packages/agent-core/src/harness/env/child-environment.ts",
	// The Desktop shell is the one place that starts the host in Node mode.
	"apps/desktop/src/server-host.ts",
	// A private `node` wrapper, so a child that asks for `node` by name gets a Node runtime.
	"apps/desktop/src/node-environment.ts",
	// Deliberate Node-mode children of their own: a plugin CLI runtime and StepPage's host runtime.
	"packages/coding-agent/src/step/plugin-dependencies.ts",
	"packages/coding-agent/src/step/steppage-provision.ts",
	// The gate has to match the name it forbids.
	"scripts/check-node-mode-selector.mjs",
]);

const SOURCE_ROOTS = ["packages", "apps", "scripts"];

function normalize(p) {
	return p.replace(/\\/g, "/");
}

/** True for a line that is entirely a comment: `//`, `/*` or ` *` continuation. */
function isCommentLine(line) {
	const trimmed = line.trimStart();
	return trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*");
}

function isTestFile(repoRelPath) {
	const n = normalize(repoRelPath);
	return /(?:^|\/)test\//.test(n) || /\.(?:test|spec)\.[cm]?tsx?$/.test(n);
}

/** The single decision function: repository-relative path plus text in, violations out. */
export function analyzeFile(repoRelPath, text) {
	const path = normalize(repoRelPath);
	if (isTestFile(path) || ALLOWED.has(path)) return [];
	const violations = [];
	text.split("\n").forEach((line, index) => {
		if (isCommentLine(line) || !SELECTOR.test(line)) return;
		violations.push(
			`${path}:${index + 1}: names ELECTRON_RUN_AS_NODE in code — start the child from childEnvironment() (or nodeModeEnvironment() when it must run as Node) instead`,
		);
	});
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
			} else if (/\.[cm]?ts$|\.mjs$/.test(entry.name)) {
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
	// clean — comment-only mentions explain the rule
	expectClean("apps/web/src/bootstrap.ts", "// starts it as Electron's Node (`ELECTRON_RUN_AS_NODE=1`).");
	expectClean("packages/coding-agent/src/utils/child-process.ts", " * desktop server runs as ELECTRON_RUN_AS_NODE=1");
	// clean — tests assert on the name on purpose
	expectClean("apps/web/test/open-folder.test.ts", 'process.env.ELECTRON_RUN_AS_NODE = "1";');
	expectClean("packages/coding-agent/test/parent-death-guard.test.ts", 'expect(env.ELECTRON_RUN_AS_NODE).toBe("1")');

	// violation — the exact bug this gate exists for: a launch site inheriting the selector
	expectViolation("apps/web/src/open-folder.ts", 'env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }');
	expectViolation("apps/web/src/open-folder.ts", 'const child = spawn("open", [file], { env: { ELECTRON_RUN_AS_NODE: "1" } });');
	// violation — Windows treats names case-insensitively, so a lower-case spelling counts
	expectViolation("apps/web/src/terminal.ts", 'const env = { electron_run_as_node: "1" };');
	// violation — a new package may not invent its own copy of the rule
	expectViolation("packages/coding-agent/src/utils/shell.ts", 'if (process.env.ELECTRON_RUN_AS_NODE) return;');

	if (failures.length > 0) {
		console.error("node-mode-selector self-test FAILED:");
		for (const failure of failures) console.error(`  ${failure}`);
		process.exit(1);
	}
	console.log("node-mode-selector self-test passed.");
}

if (process.argv.includes("--self-test")) runSelfTest();
else runReal();
