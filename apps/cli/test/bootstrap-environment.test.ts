import { afterEach, expect, test, vi } from "vitest";

const originalEnv = { ...process.env };

afterEach(() => {
	for (const name of Object.keys(process.env)) {
		if (!(name in originalEnv)) delete process.env[name];
	}
	Object.assign(process.env, originalEnv);
	vi.resetModules();
});

test("bootstrap removes the host selector without disturbing POSIX variables", async () => {
	process.env.ELECTRON_RUN_AS_NODE = "1";
	process.env.electron_run_as_node = "user-value";
	delete process.env.STEPCODE_ENTRYPOINT;
	vi.resetModules();

	await import("../src/bootstrap/environment.ts");

	expect(process.env.STEPCODE_ENTRYPOINT).toBe("1");
	expect(process.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
	expect(process.env.electron_run_as_node).toBe(process.platform === "win32" ? undefined : "user-value");
});
