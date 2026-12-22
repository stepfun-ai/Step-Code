import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { openSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

assert.equal(process.env.NODE_TEST_CONTEXT, undefined);
if (process.argv[2] === "descendant") {
	openSync(join(process.env.TMPDIR, "owned-fixture-data"), "r");
	process.send?.("ready");
	setInterval(() => {}, 1000);
} else if (process.argv[2] === "parent-exits") {
	writeFileSync(join(process.env.TMPDIR, "owned-fixture-data"), "cleanup evidence");
	const descendant = spawn(process.execPath, [import.meta.filename, "descendant"], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
	descendant.once("message", () => process.stdout.write(JSON.stringify({ pid: process.pid, descendant: descendant.pid, temporary: process.env.TMPDIR }), () => process.exit(0)));
} else if (process.argv[2] === "hang") {
	writeFileSync(join(process.env.TMPDIR, "owned-fixture-data"), "cleanup evidence");
	const descendant = spawn(process.execPath, [import.meta.filename, "descendant"], { stdio: "inherit" });
	console.log(JSON.stringify({ pid: process.pid, descendant: descendant.pid, temporary: process.env.TMPDIR }));
	setInterval(() => {}, 1000);
} else if (process.argv[2] === "failure") {
	console.error("fixture failed intentionally");
	process.exitCode = 7;
} else {
	test("nested fixture", () => {
		process.stdout.write("fixture stdout\n");
		process.stderr.write("fixture stderr\n");
	});
}
