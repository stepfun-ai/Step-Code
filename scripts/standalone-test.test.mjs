import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { processState, runStandaloneTest } from "./test-support/standalone-test.mjs";

const fixture = fileURLToPath(new URL("./__fixtures__/standalone-output.mjs", import.meta.url));

test("standalone children drop worker context and retain stdout and stderr as diagnostics", async (context) => {
	const result = await runStandaloneTest(context, [fixture], { env: { ...process.env, NODE_TEST_CONTEXT: "child-v8" } });
	assert.match(result.stdout, /fixture stdout/);
	assert.match(result.stdout, /nested fixture/);
	assert.match(result.stderr, /fixture stderr/);
	assert.equal(result.stdout.includes("test:enqueue"), false);
});

test("standalone failures retain diagnostics and fail the enclosing assertion", async () => {
	const messages = [];
	await assert.rejects(() => runStandaloneTest({ diagnostic: (value) => messages.push(value) }, [fixture, "failure"]),
		/Standalone test failed/);
	assert.match(messages.join("\n"), /fixture failed intentionally/);
});

test("standalone cancellation reaps ready descendants and parent-owned temporary files", async () => {
	const messages = [];
	const controller = new AbortController();
	let owned;
	let ready = "";
	await assert.rejects(() => runStandaloneTest({ signal: controller.signal, diagnostic: (value) => messages.push(value) }, [fixture, "hang"], {
		onStdout: (chunk) => {
			ready += chunk.toString("utf8");
			if (ready.includes("\n")) { owned = JSON.parse(ready.trim()); controller.abort(); }
		},
	}), /Standalone test aborted/);
	assert.ok(owned, "Fixture readiness was not observed");
	assert.equal(existsSync(owned.temporary), false);
	for (const pid of [owned.pid, owned.descendant]) {
		if (process.platform === "win32") {
			assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
		} else {
			const status = processState(pid);
			assert.ok(!status || status.startsWith("Z"), `Owned process ${pid} is still alive: ${status}`);
		}
	}
});

test("standalone deadline rejects even when fixture startup has not completed", async () => {
	await assert.rejects(() => runStandaloneTest({ diagnostic() {} }, [fixture, "hang"], { timeout: 1 }), /Standalone test timed out/);
});

test("a normally exiting parent does not leave a hidden descendant holding temporary files", async () => {
	const result = await runStandaloneTest({ diagnostic() {} }, [fixture, "parent-exits"]);
	const owned = JSON.parse(result.stdout);
	assert.equal(existsSync(owned.temporary), false);
	if (process.platform === "win32") assert.throws(() => process.kill(owned.descendant, 0), { code: "ESRCH" });
	else {
		const status = processState(owned.descendant);
		assert.ok(!status || status.startsWith("Z"), `Hidden descendant ${owned.descendant} is still alive: ${status}`);
	}
});

// The release image has no procps. Linux must read /proc instead of shelling
// out, so cleanup confirmation keeps working there.
test("standalone cleanup does not require ps on Linux", { skip: process.platform !== "linux" }, async () => {
	const empty = mkdtempSync(join(tmpdir(), "no-ps-"));
	try {
		const result = await runStandaloneTest({ diagnostic() {} }, [fixture], { env: { ...process.env, PATH: empty } });
		assert.match(result.stdout, /fixture stdout/);
	} finally {
		rmSync(empty, { recursive: true, force: true });
	}
});
