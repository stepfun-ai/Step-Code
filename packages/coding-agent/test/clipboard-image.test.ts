import type { SpawnSyncReturns } from "child_process";
import { writeFileSync } from "fs";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const mocks = vi.hoisted(() => {
	return {
		spawnSync: vi.fn<(command: string, args: string[], options: unknown) => SpawnSyncReturns<Buffer>>(),
		// The module does `promisify(execFile)` at import time, so the mock must
		// expose execFile even though these tests only exercise the spawnSync paths.
		execFile: vi.fn(),
		clipboard: {
			hasImage: vi.fn<() => boolean>(),
			getImageBinary: vi.fn<() => Promise<Uint8Array | null>>(),
		},
	};
});

vi.mock("child_process", () => {
	return {
		spawnSync: mocks.spawnSync,
		execFile: mocks.execFile,
	};
});

// isWSL() falls back to reading /proc/version, so on a WSL host the "non-WSL"
// tests below would otherwise take the WSL branch and fail. Stub only that one
// read so the suite is host-independent; every other fs call (the temp-file
// write/read in the WSL test) keeps the real implementation.
vi.mock("fs", async (importOriginal) => {
	const actual = await importOriginal();
	return Object.assign({}, actual as object, {
		readFileSync: (path: unknown, ...rest: unknown[]): unknown => {
			if (String(path) === "/proc/version") {
				throw new Error("simulated: /proc/version unavailable in test");
			}
			return (actual as { readFileSync: (...args: unknown[]) => unknown }).readFileSync(path, ...rest);
		},
	});
});

vi.mock("../src/utils/clipboard-native.js", () => {
	return {
		clipboard: mocks.clipboard,
	};
});

function spawnOk(stdout: Buffer): SpawnSyncReturns<Buffer> {
	return {
		pid: 123,
		output: [Buffer.alloc(0), stdout, Buffer.alloc(0)],
		stdout,
		stderr: Buffer.alloc(0),
		status: 0,
		signal: null,
	};
}

function spawnError(error: Error): SpawnSyncReturns<Buffer> {
	return {
		pid: 123,
		output: [Buffer.alloc(0), Buffer.alloc(0), Buffer.alloc(0)],
		stdout: Buffer.alloc(0),
		stderr: Buffer.alloc(0),
		status: null,
		signal: null,
		error,
	};
}

describe("readClipboardImage", () => {
	beforeEach(() => {
		vi.resetModules();
		mocks.spawnSync.mockReset();
		mocks.clipboard.hasImage.mockReset();
		mocks.clipboard.getImageBinary.mockReset();
	});

	afterEach(() => {
		vi.unstubAllEnvs();
	});

	test("Wayland: uses wl-paste and never calls clipboard", async () => {
		vi.stubEnv("ELECTRON_RUN_AS_NODE", "1");
		vi.stubEnv("CLIPBOARD_ENV_KEEP", "kept");
		mocks.clipboard.hasImage.mockImplementation(() => {
			throw new Error("clipboard.hasImage should not be called on Wayland");
		});

		mocks.spawnSync.mockImplementation((command, args, _options) => {
			if (command === "wl-paste" && args[0] === "--list-types") {
				return spawnOk(Buffer.from("text/plain\nimage/png\n", "utf-8"));
			}
			if (command === "wl-paste" && args[0] === "--type") {
				return spawnOk(Buffer.from([1, 2, 3]));
			}
			throw new Error(`Unexpected spawnSync call: ${command} ${args.join(" ")}`);
		});

		const { readClipboardImage } = await import("../src/utils/clipboard-image.ts");
		const result = await readClipboardImage({ platform: "linux", env: { WAYLAND_DISPLAY: "1" } });
		expect(result).not.toBeNull();
		expect(result?.mimeType).toBe("image/png");
		expect(Array.from(result?.bytes ?? [])).toEqual([1, 2, 3]);
		for (const [, , options] of mocks.spawnSync.mock.calls) {
			const env = (options as { env?: NodeJS.ProcessEnv }).env;
			expect(Object.keys(env ?? {}).filter((name) => name.toUpperCase() === "ELECTRON_RUN_AS_NODE")).toEqual([]);
			expect(env?.CLIPBOARD_ENV_KEEP).toBe("kept");
		}
	});

	test("Wayland: falls back to xclip when wl-paste is missing", async () => {
		mocks.clipboard.hasImage.mockImplementation(() => {
			throw new Error("clipboard.hasImage should not be called on Wayland");
		});

		const enoent = new Error("spawn ENOENT");
		(enoent as { code?: string }).code = "ENOENT";

		mocks.spawnSync.mockImplementation((command, args, _options) => {
			if (command === "wl-paste") {
				return spawnError(enoent);
			}

			if (command === "xclip" && args.includes("TARGETS")) {
				return spawnOk(Buffer.from("image/png\n", "utf-8"));
			}

			if (command === "xclip" && args.includes("image/png")) {
				return spawnOk(Buffer.from([9, 8]));
			}

			return spawnOk(Buffer.alloc(0));
		});

		const { readClipboardImage } = await import("../src/utils/clipboard-image.ts");
		const result = await readClipboardImage({ platform: "linux", env: { XDG_SESSION_TYPE: "wayland" } });
		expect(result).not.toBeNull();
		expect(result?.mimeType).toBe("image/png");
		expect(Array.from(result?.bytes ?? [])).toEqual([9, 8]);
	});

	test("WSL: passes PowerShell path directly instead of through a custom env var", async () => {
		mocks.clipboard.hasImage.mockImplementation(() => {
			throw new Error("clipboard.hasImage should not be called before PowerShell on WSL");
		});

		let tmpFile: string | undefined;
		mocks.spawnSync.mockImplementation((command, args, options) => {
			if (command === "wl-paste" || command === "xclip") {
				return spawnOk(Buffer.alloc(0));
			}

			if (command === "wslpath") {
				tmpFile = args[1];
				return spawnOk(Buffer.from("C:\\Users\\O'Hare\\clip.png\n", "utf-8"));
			}

			if (command === "powershell.exe") {
				const spawnOptions = options as { env?: NodeJS.ProcessEnv };
				expect(spawnOptions.env?.PI_WSL_CLIPBOARD_IMAGE_PATH).toBeUndefined();
				expect(args[2]).toContain("$path = 'C:\\Users\\O''Hare\\clip.png'");
				if (!tmpFile) {
					throw new Error("wslpath should be called before powershell.exe");
				}
				writeFileSync(tmpFile, Buffer.from([4, 5, 6]));
				return spawnOk(Buffer.from("ok\n", "utf-8"));
			}

			throw new Error(`Unexpected spawnSync call: ${command} ${args.join(" ")}`);
		});

		const { readClipboardImage } = await import("../src/utils/clipboard-image.ts");
		const result = await readClipboardImage({ platform: "linux", env: { WSL_DISTRO_NAME: "Ubuntu" } });
		expect(result).not.toBeNull();
		expect(result?.mimeType).toBe("image/png");
		expect(Array.from(result?.bytes ?? [])).toEqual([4, 5, 6]);
	});

	test("Non-Wayland: uses clipboard", async () => {
		mocks.spawnSync.mockImplementation(() => {
			throw new Error(
				"spawnSync should not be called for non-Wayland sessions when native clipboard returns an image",
			);
		});

		mocks.clipboard.hasImage.mockReturnValue(true);
		mocks.clipboard.getImageBinary.mockResolvedValue(new Uint8Array([7]));

		const { readClipboardImage } = await import("../src/utils/clipboard-image.ts");
		const result = await readClipboardImage({ platform: "linux", env: {} });
		expect(result).not.toBeNull();
		expect(result?.mimeType).toBe("image/png");
		expect(Array.from(result?.bytes ?? [])).toEqual([7]);
	});

	test("Non-Wayland: falls back to xclip when clipboard has no image", async () => {
		mocks.spawnSync.mockImplementation((command, args, _options) => {
			if (command === "xclip" && args.includes("TARGETS")) {
				return spawnOk(Buffer.from("image/png\n", "utf-8"));
			}
			if (command === "xclip" && args.includes("image/png")) {
				return spawnOk(Buffer.from([8, 9]));
			}
			throw new Error(`Unexpected spawnSync call: ${command} ${args.join(" ")}`);
		});

		mocks.clipboard.hasImage.mockReturnValue(false);

		const { readClipboardImage } = await import("../src/utils/clipboard-image.ts");
		const result = await readClipboardImage({ platform: "linux", env: {} });
		expect(result).not.toBeNull();
		expect(result?.mimeType).toBe("image/png");
		expect(Array.from(result?.bytes ?? [])).toEqual([8, 9]);
	});

	test("macOS: falls back to AppleScript when native image decoding rejects the pasteboard image", async () => {
		vi.stubEnv("ELECTRON_RUN_AS_NODE", "1");
		vi.stubEnv("CLIPBOARD_ENV_KEEP", "kept");
		mocks.clipboard.hasImage.mockReturnValue(true);
		mocks.clipboard.getImageBinary.mockRejectedValue(new Error("unsupported TIFF representation"));
		mocks.execFile.mockImplementation((command, args, _options, callback) => {
			expect(command).toBe("osascript");
			expect(args).toEqual(["-e", expect.stringContaining("«class PNGf»")]);
			const script = String(args[1]);
			const pathMatch = script.match(/POSIX file "([^"]+)"/);
			if (!pathMatch) throw new Error("AppleScript fallback did not provide an output path");
			writeFileSync(pathMatch[1]!, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
			(callback as (error: Error | null, stdout: string, stderr: string) => void)(null, "", "");
		});

		const { readClipboardImage } = await import("../src/utils/clipboard-image.ts");
		const result = await readClipboardImage({ platform: "darwin" });

		expect(result).toEqual({ bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), mimeType: "image/png" });
		expect(mocks.execFile).toHaveBeenCalledOnce();
		const options = mocks.execFile.mock.calls[0]?.[2] as { env?: NodeJS.ProcessEnv };
		expect(Object.keys(options.env ?? {}).filter((name) => name.toUpperCase() === "ELECTRON_RUN_AS_NODE")).toEqual(
			[],
		);
		expect(options.env?.CLIPBOARD_ENV_KEEP).toBe("kept");
	});
});

// The isWSL gate in wslPathToPosix cannot be exercised host-independently in
// clean-pasted-path.test.ts (isWSL falls back to reading /proc/version). Here the
// fs mock above stubs /proc/version to throw, so env:{} yields isWSL === false.
describe("wslPathToPosix off-WSL gate", () => {
	test("returns null without shelling out when not on WSL", async () => {
		const { wslPathToPosix } = await import("../src/utils/clipboard-image.ts");
		let called = false;
		const run = async (): Promise<string | null> => {
			called = true;
			return "/mnt/c/Users/a/pic.png";
		};
		const result = await wslPathToPosix("C:\\Users\\a\\pic.png", { env: {}, run });
		expect(result).toBeNull();
		expect(called).toBe(false);
	});
});
