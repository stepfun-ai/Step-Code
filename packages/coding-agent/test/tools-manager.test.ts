import type * as Fs from "node:fs";
import { spawnSync } from "child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureTool, extractZipArchive, type ToolStatus } from "../src/utils/tools-manager.ts";

// tools-manager reads `platform()` from `os`. Keep it swappable per test instead
// of pinning the whole file to one platform, so the Unix branch stays covered.
const hostPlatform = vi.hoisted(() => ({ current: process.platform }));

vi.mock("child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("child_process")>();
	return { ...actual, spawnSync: vi.fn() };
});

vi.mock("fs", async (importOriginal) => {
	const actual = await importOriginal<typeof Fs>();
	return {
		...actual,
		existsSync: vi.fn(() => true),
	};
});

vi.mock("os", async (importOriginal) => {
	const actual = await importOriginal<typeof import("os")>();
	return { ...actual, platform: () => hostPlatform.current };
});

beforeEach(() => {
	hostPlatform.current = process.platform;
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	hostPlatform.current = process.platform;
});

describe("ensureTool", () => {
	it("returns an already-installed tool without downloading or reporting status", async () => {
		const statuses: ToolStatus[] = [];
		const consoleLog = vi.spyOn(console, "log").mockImplementation(() => {});

		const result = await ensureTool("fd", (status) => statuses.push(status));

		// existsSync is mocked to true, so the tool resolves to its installed path.
		expect(result).toBeDefined();
		expect(statuses).toEqual([]);
		expect(consoleLog).not.toHaveBeenCalled();
		consoleLog.mockRestore();
	});

	it("extracts Windows ZIPs with System32 tar from a non-ANSI working directory", () => {
		hostPlatform.current = "win32";
		vi.stubEnv("SystemRoot", "C:\\Windows");
		vi.mocked(spawnSync).mockReset();
		vi.mocked(spawnSync).mockReturnValue({
			status: 0,
			error: undefined,
			stdout: Buffer.alloc(0),
			stderr: Buffer.alloc(0),
		} as ReturnType<typeof spawnSync>);

		extractZipArchive("/users/用户/fd.zip", "/users/用户/extract", "fd.zip");

		expect(spawnSync).toHaveBeenCalledWith(
			"C:\\Windows\\System32\\tar.exe",
			["-xf", "fd.zip", "-C", "extract"],
			expect.objectContaining({ cwd: "/users/用户" }),
		);
		expect(spawnSync).not.toHaveBeenCalledWith(
			expect.stringMatching(/powershell/iu),
			expect.anything(),
			expect.anything(),
		);
	});

	it("rejects an extract dir that is not a direct child of the archive directory", () => {
		// The bare tar arguments resolve against the archive's own directory, so a
		// nested or sibling extract dir would extract somewhere else entirely.
		// Forward slashes keep the assertion identical under posix and win32 path
		// rules: a backslash path has no separators for `dirname` on Linux.
		hostPlatform.current = "win32";
		vi.stubEnv("SystemRoot", "C:\\Windows");
		vi.mocked(spawnSync).mockReset();
		vi.mocked(spawnSync).mockReturnValue({
			status: 0,
			error: undefined,
			stdout: Buffer.alloc(0),
			stderr: Buffer.alloc(0),
		} as ReturnType<typeof spawnSync>);

		expect(() => extractZipArchive("/tools/fd.zip", "/tools/work/out", "fd.zip")).toThrow(
			"/tools/work/out must be the archive directory or a direct child",
		);
		expect(spawnSync).not.toHaveBeenCalled();
	});

	it("leaves Unix ZIP extraction on unzip", () => {
		hostPlatform.current = "linux";
		vi.mocked(spawnSync).mockReset();
		vi.mocked(spawnSync).mockReturnValue({
			status: 0,
			error: undefined,
			stdout: Buffer.alloc(0),
			stderr: Buffer.alloc(0),
		} as ReturnType<typeof spawnSync>);

		extractZipArchive("/tmp/fd.zip", "/tmp/extract", "fd.zip");

		expect(spawnSync).toHaveBeenCalledWith(
			"unzip",
			["-q", "/tmp/fd.zip", "-d", "/tmp/extract"],
			expect.objectContaining({}),
		);
	});
});
