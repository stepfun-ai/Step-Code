import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";

const bootstrap = new URL("../src/bootstrap/environment.ts", import.meta.url).href;

function probe(env: NodeJS.ProcessEnv, expression: string): string {
	return execFileSync(process.execPath, ["--import", bootstrap, "-p", expression], { encoding: "utf8", env }).trim();
}

it.each([
	{ child: undefined, inherited: undefined, expected: "stepcode-cli" },
	{ child: undefined, inherited: "custom-host", expected: "stepcode-cli" },
	{ child: "1", inherited: "custom-client", expected: "custom-client" },
	{ child: "1", inherited: "custom-host", expected: "custom-host" },
])("sets the CLI marker (child=$child, inherited=$inherited)", ({ child, inherited, expected }) => {
	const client = probe(
		{
			...(child === undefined ? {} : { STEPCODE_SUBAGENT_CHILD: child }),
			...(inherited === undefined ? {} : { STEP_CLIENT: inherited }),
		},
		"process.env.STEP_CLIENT",
	);
	expect(client).toBe(expected);
});

it("removes the host selector without disturbing POSIX variables", () => {
	const result = JSON.parse(
		probe(
			{ ELECTRON_RUN_AS_NODE: "1", electron_run_as_node: "user-value" },
			"JSON.stringify([process.env.STEPCODE_ENTRYPOINT, process.env.ELECTRON_RUN_AS_NODE ?? null, process.env.electron_run_as_node ?? null])",
		),
	);
	expect(result).toEqual(["1", null, process.platform === "win32" ? null : "user-value"]);
});
