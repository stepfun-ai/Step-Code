import { type TUI } from "@step-harness/pi-tui";
import { beforeAll, describe, expect, test } from "vitest";
import { initTheme } from "../../../packages/coding-agent/src/theme/theme.ts";
import { stripAnsi } from "../../../packages/coding-agent/src/utils/ansi.ts";
import { ToolExecutionComponent } from "../src/ui/view/transcript/tool-execution.ts";

function createFakeTui(): TUI {
	return { requestRender: () => {} } as unknown as TUI;
}

function render(toolName: string, args: unknown, width = 120): string {
	const component = new ToolExecutionComponent(
		toolName,
		"search-1",
		args,
		{ presentation: "step" },
		undefined,
		createFakeTui(),
		process.cwd(),
	);
	return stripAnsi(component.render(width).join("\n"));
}

describe("ToolSearch card", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	test("ToolSearch and LocalToolSearch share one search card without the select: prefix", () => {
		for (const name of ["ToolSearch", "LocalToolSearch"]) {
			const output = render(name, { query: "select:TodoRead, TaskStop" });
			expect(output).toContain("ToolSearch");
			expect(output).toContain("Search tools: TodoRead, TaskStop");
			expect(output).not.toContain("select:");
		}
	});

	test("an empty or partial query shows the bare card, and results never expand into the transcript", () => {
		expect(render("LocalToolSearch", {})).toContain("Search tools");

		const component = new ToolExecutionComponent(
			"LocalToolSearch",
			"search-2",
			{ query: "background" },
			{ presentation: "step" },
			undefined,
			createFakeTui(),
			process.cwd(),
		);
		component.updateResult(
			{
				content: [
					{
						type: "text",
						text: '<functions>[{"name":"TodoRead"}]</functions>\n<system-reminder>\nLoaded: TodoRead\n</system-reminder>',
					},
				],
				details: { query: "background", matches: ["TodoRead"], total_deferred_tools: 2 },
				isError: false,
			},
			false,
		);
		component.setExpanded(true);
		const output = stripAnsi(component.render(120).join("\n"));
		expect(output).toContain("Search tools: background");
		expect(output).not.toContain("<functions>");
		expect(output).not.toContain("Loaded:");
		expect(output.split("\n").filter((line) => line.trim().length > 0)).toHaveLength(1);
	});

	test("a failed search keeps the error tone and the searched query", () => {
		const component = new ToolExecutionComponent(
			"LocalToolSearch",
			"search-3",
			{ query: "select:TodoRead", max_results: "invalid" },
			{ presentation: "step" },
			undefined,
			createFakeTui(),
			process.cwd(),
		);
		component.updateResult({ content: [{ type: "text", text: "max_results must be a number" }], isError: true });
		const output = stripAnsi(component.render(120).join("\n"));
		expect(output).toContain("Search tools: TodoRead");
		expect(output).not.toContain("max_results must be a number");
	});
});
