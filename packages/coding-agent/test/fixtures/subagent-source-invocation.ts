import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { currentStepInvocation } from "../../src/features/subagent/helpers.ts";

// Exercise the production child invocation while the parent is running through
// the same tsx launcher as step-test.sh. The child runs the real CLI entry.
const args = process.argv.slice(2);
process.argv[1] = fileURLToPath(new URL("../../../../apps/cli/src/main.ts", import.meta.url));
const invocation = currentStepInvocation(args);
const deadlineMs = Number(process.env.STEP_TEST_SOURCE_CLI_DEADLINE_MS);
if (!Number.isSafeInteger(deadlineMs)) throw new Error("Invalid STEP_TEST_SOURCE_CLI_DEADLINE_MS");
const timeoutMs = deadlineMs - Date.now();
if (timeoutMs <= 0) throw new Error("Source CLI startup deadline already elapsed");
const child = spawnSync(invocation.command, invocation.args, {
	cwd: process.cwd(),
	env: process.env,
	encoding: "utf8",
	timeout: timeoutMs,
	killSignal: "SIGKILL",
});
if (child.stdout) process.stdout.write(child.stdout);
if (child.stderr) process.stderr.write(child.stderr);
if (child.error) throw child.error;
process.exitCode = child.status ?? 1;
