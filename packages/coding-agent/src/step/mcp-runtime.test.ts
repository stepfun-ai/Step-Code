import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { resolveMcpNodeCommand } from "./mcp-runtime.ts";

const roots: string[] = [];

afterEach(async () => {
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function fixture() {
	const root = await mkdtemp(join(tmpdir(), "stepcode-mcp-runtime-"));
	roots.push(root);
	const shimDirectory = join(root, "node-bin");
	const bin = join(root, "bin");
	await mkdir(shimDirectory);
	await mkdir(bin);
	const shim = join(shimDirectory, "node");
	await writeExecutable(shim, "#!/bin/sh\nexit 0\n");
	return { root, shimDirectory, bin, shim };
}

async function writeExecutable(path: string, content: string): Promise<void> {
	await writeFile(path, content);
	await chmod(path, 0o700);
}

describe("resolveMcpNodeCommand", () => {
	test("leaves ordinary commands unchanged", async () => {
		const f = await fixture();
		const command = join(f.root, "custom-mcp");
		await writeExecutable(command, "#!/bin/sh\nexit 0\n");
		expect(
			await resolveMcpNodeCommand({
				command,
				cwd: f.root,
				path: f.bin,
				bundledNodeShim: f.shim,
				versions: { ...process.versions, electron: undefined },
				platform: "darwin",
			}),
		).toBe(command);
	});

	test("replaces a bundled Node shim with a real Node from PATH", async () => {
		const f = await fixture();
		const realNode = join(f.bin, "node");
		await writeExecutable(realNode, "#!/bin/sh\nprintf 'v22.23.5\\n'\n");
		expect(
			await resolveMcpNodeCommand({
				command: f.shim,
				cwd: f.root,
				path: `${f.shimDirectory}${delimiter}${f.bin}`,
				bundledNodeShim: f.shim,
				versions: { ...process.versions, electron: undefined },
				platform: "darwin",
			}),
		).toBe(realNode);
	});

	test("resolves a bare node command that reaches the shim before real Node", async () => {
		const f = await fixture();
		const realNode = join(f.bin, "node");
		await writeExecutable(realNode, "#!/bin/sh\nprintf 'v22.23.5\\n'\n");
		expect(
			await resolveMcpNodeCommand({
				command: "node",
				cwd: f.root,
				path: `${f.shimDirectory}${delimiter}${f.bin}`,
				bundledNodeShim: f.shim,
				versions: { ...process.versions, electron: undefined },
				platform: "darwin",
			}),
		).toBe(realNode);
	});

	test("falls back to the bundled runtime when no real Node exists", async () => {
		const f = await fixture();
		expect(
			await resolveMcpNodeCommand({
				command: f.shim,
				cwd: f.root,
				path: f.shimDirectory,
				bundledNodeShim: f.shim,
				versions: { ...process.versions, electron: undefined },
				platform: "darwin",
			}),
		).toBe(f.shim);
	});

	test("replaces an Electron host runtime with real Node when available", async () => {
		const f = await fixture();
		const realNode = join(f.bin, "node");
		await writeExecutable(realNode, "#!/bin/sh\nprintf 'v24.0.0\\n'\n");
		expect(
			await resolveMcpNodeCommand({
				command: process.execPath,
				cwd: f.root,
				path: f.bin,
				execPath: process.execPath,
				versions: { ...process.versions, electron: "44.7.0" },
				platform: "darwin",
			}),
		).toBe(realNode);
	});
});
