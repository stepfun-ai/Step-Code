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

	it("matches the selector case-insensitively, as Windows does", () => {
		// A lower-case spelling would survive a plain `delete env.ELECTRON_RUN_AS_NODE`.
		expect(childEnvironment({ electron_run_as_node: "1", PATH: "/bin" })).toEqual({ PATH: "/bin" });
	});

	it("never mutates its input", () => {
		const source = { ELECTRON_RUN_AS_NODE: "1" };
		childEnvironment(source);
		expect(source.ELECTRON_RUN_AS_NODE).toBe("1");
	});

	it("adds exactly the selector for a child that must run as Node", () => {
		expect(nodeModeEnvironment({ PATH: "/bin" })).toEqual({ PATH: "/bin", [ELECTRON_NODE_MODE_VARIABLE]: "1" });
	});

	it("drops NODE_OPTIONS for an Electron-mode child", () => {
		// Electron rejects most NODE_OPTIONS in a packaged app, but only filters them when an
		// unrelated process started it; our own binary starting our own binary inherits them and
		// a stale --require stops the child before it runs.
		expect(nodeModeEnvironment({ PATH: "/bin", NODE_OPTIONS: "--require=/gone.cjs" })).toEqual({
			PATH: "/bin",
			[ELECTRON_NODE_MODE_VARIABLE]: "1",
		});
		expect(nodeModeEnvironment({ node_options: "--inspect" })).toEqual({ [ELECTRON_NODE_MODE_VARIABLE]: "1" });
	});

	it("drops a stale spelling instead of keeping both", () => {
		expect(nodeModeEnvironment({ electron_run_as_node: "1" })).toEqual({ [ELECTRON_NODE_MODE_VARIABLE]: "1" });
	});

	it("strips in place and is safe to repeat", () => {
		const env: NodeJS.ProcessEnv = { PATH: "/bin", ELECTRON_RUN_AS_NODE: "1", electron_run_as_node: "1" };
		stripNodeModeSelector(env);
		stripNodeModeSelector(env);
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
