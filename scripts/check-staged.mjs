#!/usr/bin/env node

// Pre-commit check: what this commit can break, in seconds.
//
// The full gate is `pnpm run check` (every file, repository guards, type check, browser smoke). This runs
// only what the staged change can affect:
//   1. Biome `check --write` on the staged files Biome handles (the hook restages what it rewrites);
//   2. the atomic repository guards named in `check:source`, in parallel;
//   3. root type check when packages/ or apps/cli/ or root config changes.
//
// Run:  node scripts/check-staged.mjs                     (staged files)
//       node scripts/check-staged.mjs --files-from <list> (one path per line; the pre-commit hook)
//       node scripts/check-staged.mjs <paths...>          (these paths, e.g. to try it without staging)

import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { selectStagedGuards } from "./check-staged-guards.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
/** Files that cannot affect code, guards or types. */
const DOCUMENTATION = /\.(md|txt|png|jpe?g|gif|svg|webp)$/i;
const BIOME_CHUNK = 200;

function stagedFiles() {
	const output = execFileSync("git", ["diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z"], {
		cwd: root,
		encoding: "utf8",
	});
	return output.split("\0").filter(Boolean);
}

const argv = process.argv.slice(2);
const listIndex = argv.indexOf("--files-from");
const files = (
	listIndex >= 0
		? readFileSync(argv[listIndex + 1], "utf8").split(/\r?\n/)
		: argv.length > 0
			? argv
			: stagedFiles()
)
	.map((path) => path.trim().replaceAll("\\", "/"))
	.filter(Boolean);
if (files.length === 0) process.exit(0);

const scripts = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts;
const environment = {
	...process.env,
	// What `npm run` would add: the workspace's own binaries (tsx, tsgo) first on PATH.
	PATH: [join(root, "node_modules", ".bin"), process.env.PATH ?? ""].join(delimiter),
};

/** Run one command, buffering its output; resolves with the outcome instead of throwing. */
function run(label, command, args, options = {}) {
	const started = Date.now();
	return new Promise((resolve) => {
		const child = spawn(command, args, { cwd: root, env: environment, shell: options.shell ?? false });
		let output = "";
		child.stdout.on("data", (chunk) => {
			output += chunk;
		});
		child.stderr.on("data", (chunk) => {
			output += chunk;
		});
		child.on("error", (error) =>
			resolve({ label, ok: false, output: `${output}${error.message}\n`, seconds: (Date.now() - started) / 1000 }),
		);
		child.on("close", (code) => resolve({ label, ok: code === 0, output, seconds: (Date.now() - started) / 1000 }));
	});
}

function report(result) {
	const seconds = result.seconds === undefined ? "" : ` (${result.seconds.toFixed(1)}s)`;
	console.log(`${result.ok ? "ok  " : "FAIL"} ${result.label}${seconds}`);
	if (!result.ok) console.log(result.output.trimEnd().split("\n").slice(-60).join("\n"));
}

const started = Date.now();
const results = [];

// 1. Formatting and lint, first: Biome rewrites files, and the type checks must see the result.
const biome = join(root, "node_modules", "@biomejs", "biome", "bin", "biome");
const biomeFiles = files.filter((path) => /\.(ts|tsx|mts|cts|js|mjs|cjs|json|jsonc)$/.test(path) && existsSync(join(root, path)));
for (let index = 0; index < biomeFiles.length; index += BIOME_CHUNK) {
	const chunk = biomeFiles.slice(index, index + BIOME_CHUNK);
	const result = await run(`biome (${chunk.length} files)`, process.execPath, [
		biome,
		"check",
		"--write",
		"--error-on-warnings",
		"--no-errors-on-unmatched",
		"--files-ignore-unknown=true",
		"--",
		...chunk,
	]);
	results.push(result);
	report(result);
}

// 2 and 3, in parallel.
const code = files.filter((path) => !DOCUMENTATION.test(path));
const touches = (...prefixes) => code.some((path) => prefixes.some((prefix) => path.startsWith(prefix)));
const rootConfig = code.some((path) => !path.includes("/"));
const tasks = [];
if (code.length > 0) {
	for (const name of selectStagedGuards(scripts)) {
		tasks.push(run(name, scripts[name], [], { shell: true }));
	}
	const tsgo = join(root, "node_modules", "@typescript", "native-preview", "bin", "tsgo.js");
	if (rootConfig || touches("packages/", "apps/cli/")) tasks.push(run("tsgo (root)", process.execPath, [tsgo, "--noEmit"]));
}
for (const result of await Promise.all(tasks)) {
	results.push(result);
	report(result);
}

const failed = results.filter((result) => !result.ok);
const total = ((Date.now() - started) / 1000).toFixed(1);
if (failed.length > 0) {
	console.log(`\n${failed.length} staged check(s) failed in ${total}s: ${failed.map((result) => result.label).join(", ")}`);
	process.exit(1);
}
console.log(`\nStaged checks passed in ${total}s (${files.length} files). Tests and builds: pnpm run check.`);
