import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { resolveConfigValue } from "../src/core/resolve-config-value.ts";

const directories: string[] = [];

afterEach(async () => {
	vi.unstubAllEnvs();
	await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function probeWriting(source: string): Promise<{ readonly script: string; readonly value: string }> {
	const directory = await mkdtemp(join(tmpdir(), "step-config-value-env-"));
	directories.push(directory);
	const script = join(directory, "probe.mjs");
	await writeFile(script, source, "utf8");
	return { script, value: `!${process.execPath} ${script}` };
}

/**
 * A config value written as `!<command>` runs the user's shell. Inheriting the
 * host's own launch mode starts an Electron command in that shell as Node, which
 * exits before doing anything — the same failure as the desktop file-opener.
 */
test("a configured value command does not inherit the host's Electron Node mode", async () => {
	const { value } = await probeWriting(
		`process.stdout.write(JSON.stringify(
	Object.keys(process.env).filter((name) => name.toUpperCase() === "ELECTRON_RUN_AS_NODE"),
));`,
	);
	vi.stubEnv("ELECTRON_RUN_AS_NODE", "1");
	expect(resolveConfigValue(value)).toBe("[]");
});

test("a configured value command still sees the rest of the environment", async () => {
	const { value } = await probeWriting(
		`process.stdout.write((process.env.HOME ?? "").length > 0 ? "seen" : "empty");`,
	);
	vi.stubEnv("ELECTRON_RUN_AS_NODE", "1");
	expect(resolveConfigValue(value)).toBe("seen");
});
