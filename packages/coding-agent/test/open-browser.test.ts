import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openBrowser } from "../src/utils/open-browser.ts";

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn }));
afterEach(() => spawn.mockReset());

describe("best-effort browser launch", () => {
	it("passes the URL without a shell and does not wait for the browser", () => {
		const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
		spawn.mockReturnValue(child);
		const url = "https://example.test/cli-login-remote?flow_id=123&x=y";
		expect(openBrowser(url)).toBeUndefined();
		expect(spawn.mock.calls[0]?.[1]).toContain(url);
		expect(spawn.mock.calls[0]?.[2]).not.toHaveProperty("shell");
		expect(child.unref).toHaveBeenCalledOnce();
		expect(() => child.emit("error", new Error("ENOENT"))).not.toThrow();
		expect(() => child.emit("exit", 3, null)).not.toThrow();
	});
	it("does not interrupt login on a synchronous launcher failure", () => {
		spawn.mockImplementation(() => {
			throw new Error("no desktop");
		});
		expect(() => openBrowser("https://example.test")).not.toThrow();
	});
	it("starts the browser from a clean environment, not the host's launch mode", () => {
		// A launcher hands its environment to the browser: the host's own Node-mode flag
		// would start an Electron-based browser as Node instead of as an application.
		const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
		spawn.mockReturnValue(child);
		const previous = process.env.ELECTRON_RUN_AS_NODE;
		process.env.ELECTRON_RUN_AS_NODE = "1";
		try {
			openBrowser("https://example.test");
		} finally {
			if (previous === undefined) delete process.env.ELECTRON_RUN_AS_NODE;
			else process.env.ELECTRON_RUN_AS_NODE = previous;
		}
		const env = spawn.mock.calls[0]?.[2]?.env as NodeJS.ProcessEnv;
		expect(Object.keys(env).filter((name) => name.toUpperCase() === "ELECTRON_RUN_AS_NODE")).toEqual([]);
	});
});
