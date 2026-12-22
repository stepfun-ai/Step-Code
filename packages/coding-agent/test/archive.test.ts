import { describe, expect, test } from "vitest";
import { resolveArchiveExtraction, resolveWindowsTarCommand } from "../src/utils/archive.ts";

describe("archive extraction", () => {
	test("uses the system Windows tar for ZIP files instead of PowerShell or PATH", () => {
		expect(
			resolveArchiveExtraction("D:\\temp\\release.zip", "D:\\temp\\extract", {
				platform: "win32",
				env: { SystemRoot: "D:\\Windows", PATH: "C:\\Git\\bin" },
			}),
		).toEqual({
			command: "D:\\Windows\\System32\\tar.exe",
			args: ["-xf", "release.zip", "-C", "extract"],
			cwd: "D:\\temp",
		});
	});

	test("extracts a Windows runtime archive in place without a -C argument", () => {
		expect(
			resolveArchiveExtraction("C:\\Users\\𠮷\\.runtime-x\\node.zip", "C:\\Users\\𠮷\\.runtime-x", {
				platform: "win32",
				env: { SystemRoot: "C:\\Windows" },
			}),
		).toEqual({
			command: "C:\\Windows\\System32\\tar.exe",
			args: ["-xf", "node.zip"],
			cwd: "C:\\Users\\𠮷\\.runtime-x",
		});
	});

	test("compares Windows directory casing case-insensitively", () => {
		expect(
			resolveArchiveExtraction("C:\\Tools\\fd.zip", "c:\\tools\\extract", {
				platform: "win32",
				env: { SystemRoot: "C:\\Windows" },
			}),
		).toEqual({
			command: "C:\\Windows\\System32\\tar.exe",
			args: ["-xf", "fd.zip", "-C", "extract"],
			cwd: "C:\\Tools",
		});
	});

	test.each([
		["C:\\Tools\\fd.zip", "C:\\Tools\\.."],
		["C:\\Tools\\fd.zip", "C:\\Tools\\work\\out"],
		["C:\\Tools\\fd.zip", "C:\\Other\\extract"],
		["C:\\Tools\\fd.zip", "D:\\Tools\\extract"],
	])("rejects an escaping Windows extraction target: %s -> %s", (archivePath, extractDir) => {
		expect(() =>
			resolveArchiveExtraction(archivePath, extractDir, {
				platform: "win32",
				env: { SystemRoot: "C:\\Windows" },
			}),
		).toThrow("must be the archive directory or a direct child");
	});

	test.each([".. ", ". ", ".. .", "extract ", "extract."])(
		"rejects Windows target names normalized by Win32: %s",
		(extractName) => {
			expect(() =>
				resolveArchiveExtraction("C:\\Tools\\fd.zip", `C:\\Tools\\${extractName}`, {
					platform: "win32",
					env: { SystemRoot: "C:\\Windows" },
				}),
			).toThrow("Unsafe Windows archive argument");
		},
	);

	test("rejects non-ASCII archive and extraction names before they reach narrow argv", () => {
		expect(() =>
			resolveArchiveExtraction("C:\\Tools\\发布.zip", "C:\\Tools\\extract", {
				platform: "win32",
				env: { SystemRoot: "C:\\Windows" },
			}),
		).toThrow("Windows archive argument must be ASCII");
		expect(() =>
			resolveArchiveExtraction("C:\\Tools\\fd.zip", "C:\\Tools\\输出", {
				platform: "win32",
				env: { SystemRoot: "C:\\Windows" },
			}),
		).toThrow("Windows archive argument must be ASCII");
	});

	test("uses WINDIR when SystemRoot is absent", () => {
		expect(resolveWindowsTarCommand({ WINDIR: "E:\\WinNT" })).toBe("E:\\WinNT\\System32\\tar.exe");
	});

	test("matches Windows environment variable names case-insensitively", () => {
		expect(resolveWindowsTarCommand({ SYSTEMROOT: "F:\\Windows" })).toBe("F:\\Windows\\System32\\tar.exe");
		expect(resolveWindowsTarCommand({ windir: "G:\\WinNT" })).toBe("G:\\WinNT\\System32\\tar.exe");
	});

	test("falls back to the process Windows root instead of resolving an arbitrary tar from PATH", () => {
		// A filtered child environment must not turn a PATH-spread tar into the extractor.
		const resolved = resolveWindowsTarCommand({ PATH: "C:\\Git\\bin" });
		expect(resolved.endsWith("System32\\tar.exe")).toBe(true);
		expect(resolved.startsWith("C:\\Git")).toBe(false);
		expect(resolved).toBe(resolveWindowsTarCommand());
	});

	test("keeps tar.gz extraction unchanged on non-Windows platforms", () => {
		expect(
			resolveArchiveExtraction("/tmp/release.tar.gz", "/tmp/extract", {
				platform: "linux",
				env: {},
			}),
		).toEqual({
			command: "tar",
			args: ["-xzf", "release.tar.gz", "-C", "extract"],
			cwd: "/tmp",
		});
	});

	test("rejects ZIP extraction on non-Windows platforms", () => {
		expect(() =>
			resolveArchiveExtraction("/tmp/release.zip", "/tmp/extract", { platform: "linux", env: {} }),
		).toThrow("ZIP extraction is not supported on linux");
	});

	test("keeps non-ASCII names usable on POSIX", () => {
		expect(resolveArchiveExtraction("/tmp/发布.tar.gz", "/tmp/输出", { platform: "linux", env: {} })).toEqual({
			command: "tar",
			args: ["-xzf", "发布.tar.gz", "-C", "输出"],
			cwd: "/tmp",
		});
	});

	test("rejects unsupported archive formats explicitly", () => {
		expect(() =>
			resolveArchiveExtraction("/tmp/release.tar", "/tmp/extract", { platform: "linux", env: {} }),
		).toThrow("Unsupported archive format: release.tar");
	});
});
