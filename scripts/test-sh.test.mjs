import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

const wrapper = new URL("../test.sh", import.meta.url);
const posixOnly = { skip: process.platform === "win32" };
const buildOutputs = [
	"packages/tui/dist/index.js",
	"packages/telemetry/dist/index.js",
	"packages/providers/dist/index.js",
	"packages/agent-core/dist/index.js",
	"packages/config/dist/index.js",
	"packages/lark-adapter/dist/index.js",
	"packages/coding-agent/dist/index.js",
	"apps/cli/dist/main.js",
];

function makeFixture(t) {
	const root = mkdtempSync(join(tmpdir(), "test-sh-fixture-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	copyFileSync(wrapper, join(root, "test.sh"));
	for (const output of buildOutputs) {
		const path = join(root, output);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, "");
	}
	for (const dir of ["packages/coding-agent", "packages/providers", "apps/cli"]) {
		mkdirSync(join(root, dir), { recursive: true });
		writeFileSync(join(root, dir, "package.json"), "{}");
	}
	const bin = join(root, "bin");
	mkdirSync(bin);
	writeFileSync(
		join(bin, "pnpm"),
		`#!/bin/sh
printf '%s\\n' "$*" >> "$(dirname "$0")/../pnpm.log"
if [ "$1" = "-r" ] && [ "$4" = "ls" ]; then
  printf '%s\\n' '[{"name":"fixture"}]'
fi
`,
		{ mode: 0o755 },
	);
	return root;
}

function runFixture(root, args) {
	return spawnSync("bash", [join(root, "test.sh"), ...args], {
		cwd: root,
		encoding: "utf8",
		env: {
			...process.env,
			PATH: `${join(root, "bin")}:/usr/bin:/bin`,
			HOME: root,
			TMPDIR: "/tmp",
		},
	});
}

function pnpmLog(root) {
	return readFileSync(join(root, "pnpm.log"), "utf8").trim().split("\n");
}

test("test.sh forwards a coding-agent shard to Vitest", posixOnly, (t) => {
	const root = makeFixture(t);
	const result = runFixture(root, ["packages/coding-agent", "--shard", "2/4"]);
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(pnpmLog(root), [
		"--filter @step-harness/coding-agent exec vitest --run --shard 2/4",
	]);
});

test("test.sh runs scripts and every package that is not excluded", posixOnly, (t) => {
	const root = makeFixture(t);
	const result = runFixture(root, [
		"--exclude",
		"packages/coding-agent",
		"--exclude=./apps/cli/",
	]);
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(pnpmLog(root), [
		"run test:scripts",
		"-r --filter !./packages/coding-agent --filter !./apps/cli --if-present test",
	]);
});

test("test.sh rejects invalid or ambiguous shard requests before running tests", posixOnly, (t) => {
	for (const args of [
		["packages/coding-agent", "--shard", "0/4"],
		["packages/coding-agent", "--shard", "3/2"],
		["packages/coding-agent", "--shard", "1/x"],
		["packages/coding-agent", "--shard", ""],
		["packages/coding-agent", "--shard="],
		["--shard", "1/4"],
		["packages/providers", "--shard", "1/4"],
		["apps/cli", "--shard", "1/4"],
		["--exclude", "apps/cli", "packages/coding-agent"],
		["--exclude", "apps/cli", "packages/coding-agent", "--shard", "1/4"],
		["--exclude"],
		["--exclude", "apps/missing"],
		["--exclude="],
	]) {
		const root = makeFixture(t);
		const result = runFixture(root, args);
		assert.equal(result.status, 2, `${args.join(" ")}: ${result.stderr}`);
	}
});
