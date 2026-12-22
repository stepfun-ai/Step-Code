/**
 * Runner hook for scripts/render-equivalence.test.mts.
 *
 * The root suite globs scripts/*.test.mjs, and the equivalence test has to be .mts
 * because it drives TypeScript sources from packages/ through tsx (packages/tui must
 * not import from coding-agent, which is why the matrix lives in scripts/ at all).
 * This shim keeps the existing glob intact and adds the file to the normal suite:
 * node --test picks this up, and it runs the real test through tsx in a child
 * process so the kill switch still latches per process.
 */
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runStandaloneTest } from "./test-support/standalone-test.mjs";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

test("render equivalence (cached vs cache-free byte stream)", async (context) => {
	const script = fileURLToPath(new URL("./render-equivalence.test.mts", import.meta.url));
	await runStandaloneTest(
		context,
		["node_modules/tsx/dist/cli.mjs", "--tsconfig", "tsconfig.json", script],
		{
			cwd: repoRoot,
			maxBuffer: 256 * 1024 * 1024,
		},
	);
});
