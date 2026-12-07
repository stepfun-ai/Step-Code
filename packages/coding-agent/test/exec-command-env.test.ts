import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { execCommand } from "../src/core/exec.ts";

afterEach(() => vi.unstubAllEnvs());

// Extensions run the user's tools through `ctx.exec`. A tool may be an Electron
// application (an editor, a test runner, a GUI helper), and inheriting the host's
// Node mode starts it as Node, where it finds no script and exits at once.
test("an extension command does not inherit the host's Electron Node mode", async () => {
	const dir = await mkdtemp(join(tmpdir(), "step-exec-env-"));
	const witness = join(dir, "env.json");
	const script = join(dir, "probe.mjs");
	try {
		await writeFile(
			script,
			`import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(witness)}, JSON.stringify(
	Object.keys(process.env).filter((name) => name.toUpperCase() === "ELECTRON_RUN_AS_NODE"),
));`,
			"utf8",
		);
		vi.stubEnv("ELECTRON_RUN_AS_NODE", "1");
		const result = await execCommand(process.execPath, [script], dir);
		expect(result.code).toBe(0);
		expect(JSON.parse(await readFile(witness, "utf8"))).toEqual([]);
	} finally {
		vi.unstubAllEnvs();
		await rm(dir, { recursive: true, force: true });
	}
});

test("an extension command still sees the rest of the environment", async () => {
	const dir = await mkdtemp(join(tmpdir(), "step-exec-env-"));
	const witness = join(dir, "home.txt");
	const script = join(dir, "probe.mjs");
	try {
		await writeFile(
			script,
			`import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(witness)}, String(process.env.HOME ?? ""));`,
			"utf8",
		);
		vi.stubEnv("ELECTRON_RUN_AS_NODE", "1");
		const result = await execCommand(process.execPath, [script], dir);
		expect(result.code).toBe(0);
		expect((await readFile(witness, "utf8")).length).toBeGreaterThan(0);
	} finally {
		vi.unstubAllEnvs();
		await rm(dir, { recursive: true, force: true });
	}
});

// Keep the two probes above honest: they must fail if the flag really is inherited.
test("the probe detects an inherited selector", () => {
	const result = spawnSync(
		process.execPath,
		[
			"-e",
			'process.stdout.write(Object.keys(process.env).filter((n) => n.toUpperCase() === "ELECTRON_RUN_AS_NODE").join(","))',
		],
		{ encoding: "utf8", env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } },
	);
	expect(result.stdout).toBe("ELECTRON_RUN_AS_NODE");
});
