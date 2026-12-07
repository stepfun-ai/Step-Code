import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	childEnvironment,
	ELECTRON_NODE_MODE_VARIABLE,
	isElectronNodeHost,
	nodeModeEnvironment,
	stripNodeModeSelector,
} from "../../src/harness/env/child-environment.ts";

const versions = (electron?: string): NodeJS.ProcessVersions =>
	({ ...process.versions, ...(electron === undefined ? {} : { electron }) }) as NodeJS.ProcessVersions;

describe("child-environment", () => {
	it("removes the host's Node-mode selector, keeping every other entry", () => {
		const source = { PATH: "/bin", HOME: "/home/me", ELECTRON_RUN_AS_NODE: "1" };
		expect(childEnvironment(source)).toEqual({ PATH: "/bin", HOME: "/home/me" });
	});

	it("matches the selector case-insensitively on Windows", () => {
		expect(childEnvironment({ electron_run_as_node: "1", PATH: "/bin" }, "win32")).toEqual({ PATH: "/bin" });
	});

	it("preserves distinct lower-case variables on POSIX", () => {
		expect(childEnvironment({ electron_run_as_node: "user-value", PATH: "/bin" }, "darwin")).toEqual({
			electron_run_as_node: "user-value",
			PATH: "/bin",
		});
	});

	it("never mutates its input", () => {
		const source = { ELECTRON_RUN_AS_NODE: "1" };
		childEnvironment(source);
		expect(source.ELECTRON_RUN_AS_NODE).toBe("1");
	});

	it("adds exactly the selector for a child that must run as Node", () => {
		expect(nodeModeEnvironment({ PATH: "/bin" })).toEqual({ PATH: "/bin", [ELECTRON_NODE_MODE_VARIABLE]: "1" });
	});

	it("keeps only preload and loader options for an Electron-mode child", () => {
		expect(
			nodeModeEnvironment({
				PATH: "/bin",
				NODE_OPTIONS: "--require=/preload.cjs --inspect=9229 --max-old-space-size=4096",
			}),
		).toEqual({
			PATH: "/bin",
			NODE_OPTIONS: "--require=/preload.cjs",
			[ELECTRON_NODE_MODE_VARIABLE]: "1",
		});
		expect(
			nodeModeEnvironment({
				NODE_OPTIONS: '--import "file:///source with spaces/loader.mjs" --loader=/legacy.cjs -r ./register.cjs',
			}),
		).toEqual({
			NODE_OPTIONS: '--import "file:///source with spaces/loader.mjs" --loader=/legacy.cjs -r ./register.cjs',
			[ELECTRON_NODE_MODE_VARIABLE]: "1",
		});
		expect(nodeModeEnvironment({ node_options: "--inspect" }, "darwin")).toEqual({
			node_options: "--inspect",
			[ELECTRON_NODE_MODE_VARIABLE]: "1",
		});
		expect(nodeModeEnvironment({ node_options: "--inspect" }, "win32")).toEqual({
			[ELECTRON_NODE_MODE_VARIABLE]: "1",
		});
	});

	it("starts a real child with the filtered preload hooks", () => {
		const directory = mkdtempSync(join(tmpdir(), "step-node-options-"));
		try {
			const preload = join(directory, "preload.cjs");
			writeFileSync(preload, 'process.env.PR386_PRELOAD = "seen";\n', "utf8");
			const env = nodeModeEnvironment(
				{ ...process.env, NODE_OPTIONS: `--require=${preload} --inspect=9229` },
				"darwin",
			);
			const child = spawnSync(process.execPath, ["-e", 'process.stdout.write(process.env.PR386_PRELOAD ?? "")'], {
				env,
				encoding: "utf8",
			});
			expect(child.status, child.stderr).toBe(0);
			expect(child.stdout).toBe("seen");
			expect(env.NODE_OPTIONS).toBe(`--require=${preload}`);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("drops a stale Windows spelling instead of keeping both", () => {
		expect(nodeModeEnvironment({ electron_run_as_node: "1" }, "win32")).toEqual({
			[ELECTRON_NODE_MODE_VARIABLE]: "1",
		});
	});

	it("strips in place and is safe to repeat", () => {
		const env: NodeJS.ProcessEnv = { PATH: "/bin", ELECTRON_RUN_AS_NODE: "1", electron_run_as_node: "1" };
		stripNodeModeSelector(env, "win32");
		stripNodeModeSelector(env, "win32");
		expect(env).toEqual({ PATH: "/bin" });
	});

	it("recognises Electron from the runtime, never from a stray inherited flag", () => {
		expect(isElectronNodeHost(versions("44.7.0"))).toBe(true);
		// A plain Node/step host that inherited the selector is still plain Node. Treating it as
		// Electron would hand its children a flag that is wrong for them, which is the bug itself.
		expect(isElectronNodeHost(versions())).toBe(false);
		const previous = process.env.ELECTRON_RUN_AS_NODE;
		process.env.ELECTRON_RUN_AS_NODE = "1";
		try {
			expect(isElectronNodeHost()).toBe(false);
		} finally {
			if (previous === undefined) delete process.env.ELECTRON_RUN_AS_NODE;
			else process.env.ELECTRON_RUN_AS_NODE = previous;
		}
	});
});
