import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { spawnProcess, spawnProcessSync, windowsPowerShellEnvironment } from "../src/utils/child-process.ts";

const directories: string[] = [];

afterEach(async () => {
	vi.unstubAllEnvs();
	await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function probe(): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "step-child-process-env-"));
	directories.push(directory);
	const script = join(directory, "probe.mjs");
	await writeFile(
		script,
		`process.stdout.write(JSON.stringify({
  selectorKeys: Object.keys(process.env).filter((name) => name.toUpperCase() === "ELECTRON_RUN_AS_NODE"),
  keep: process.env.CHILD_PROCESS_ENV_KEEP ?? null,
}));`,
		"utf8",
	);
	return script;
}

test("spawnProcess defaults to a clean child environment", async () => {
	const script = await probe();
	vi.stubEnv("ELECTRON_RUN_AS_NODE", "1");
	vi.stubEnv("CHILD_PROCESS_ENV_KEEP", "kept");
	const child = spawnProcess(process.execPath, [script], { stdio: ["ignore", "pipe", "pipe"] });
	let stdout = "";
	child.stdout.on("data", (chunk) => {
		stdout += chunk;
	});
	const code = await new Promise<number | null>((resolve, reject) => {
		child.once("error", reject);
		child.once("close", resolve);
	});
	expect(code).toBe(0);
	expect(JSON.parse(stdout)).toEqual({ selectorKeys: [], keep: "kept" });
});

test("spawnProcessSync defaults to a clean child environment", async () => {
	const script = await probe();
	vi.stubEnv("ELECTRON_RUN_AS_NODE", "1");
	vi.stubEnv("CHILD_PROCESS_ENV_KEEP", "kept");
	const result = spawnProcessSync(process.execPath, [script], { encoding: "utf8" });
	expect(result.status).toBe(0);
	expect(JSON.parse(result.stdout)).toEqual({ selectorKeys: [], keep: "kept" });
});

test("an explicit child environment is the deliberate Node-mode opt-in", async () => {
	const script = await probe();
	vi.stubEnv("ELECTRON_RUN_AS_NODE", "1");
	vi.stubEnv("CHILD_PROCESS_ENV_KEEP", "kept");
	const result = spawnProcessSync(process.execPath, [script], {
		encoding: "utf8",
		env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
	});
	expect(result.status).toBe(0);
	expect(JSON.parse(result.stdout)).toEqual({ selectorKeys: ["ELECTRON_RUN_AS_NODE"], keep: "kept" });
});

test("Windows PowerShell children do not inherit PowerShell 7 module paths", () => {
	expect(
		windowsPowerShellEnvironment({
			PSModulePath: "C:\\Program Files\\PowerShell\\7\\Modules",
			psmodulepath: "C:\\Users\\me\\Documents\\PowerShell\\Modules",
			KEEP: "kept",
		}),
	).toEqual({ KEEP: "kept" });
});
