import { describe, expect, test, vi } from "vitest";
import { createSyntheticSourceInfo } from "../src/core/source-info.ts";
import { buildSystemPrompt, localCalendarDate } from "../src/core/system-prompt.ts";

describe("buildSystemPrompt", () => {
	describe("empty tools", () => {
		test("shows (none) for empty tools list", () => {
			const prompt = buildSystemPrompt({
				selectedTools: [],
				contextFiles: [],
				skills: [],
				cwd: process.cwd(),
			});

			expect(prompt).toContain("Available tools:\n(none)");
		});

		test("shows file paths guideline even with no tools", () => {
			const prompt = buildSystemPrompt({
				selectedTools: [],
				contextFiles: [],
				skills: [],
				cwd: process.cwd(),
			});

			expect(prompt).toContain("Show file paths clearly");
		});
	});

	describe("default tools", () => {
		test("includes all default tools when snippets are provided", () => {
			const prompt = buildSystemPrompt({
				toolSnippets: {
					read: "Read file contents",
					bash: "Execute bash commands",
					edit: "Make surgical edits",
					write: "Create or overwrite files",
				},
				contextFiles: [],
				skills: [],
				cwd: process.cwd(),
			});

			expect(prompt).toContain("- read:");
			expect(prompt).toContain("- bash:");
			expect(prompt).toContain("- edit:");
			expect(prompt).toContain("- write:");
		});

		test.each([
			[["bash"], "Use bash for file operations"],
			[["run_command"], "Use bash for file operations"],
			[["powershell"], "Use PowerShell for file operations"],
			[["bash", "powershell"], "Use bash or PowerShell for file operations"],
			[["run_command", "powershell"], "Use bash or PowerShell for file operations"],
		] as const)("uses shell-specific guidance for %j", (selectedTools, expected) => {
			const prompt = buildSystemPrompt({
				selectedTools: [...selectedTools],
				contextFiles: [],
				skills: [],
				cwd: process.cwd(),
			});

			expect(prompt).toContain(expected);
		});

		test("instructs models to resolve Step docs and examples under absolute base paths", () => {
			const prompt = buildSystemPrompt({
				contextFiles: [],
				skills: [],
				cwd: process.cwd(),
			});

			expect(prompt).toContain(
				"- When reading step docs or examples, resolve docs/... under Additional docs and examples/... under Examples, not the current working directory",
			);
			expect(prompt).toContain("environment variables (docs/environment-variables.md)");
		});
	});

	describe.each(["run_command", "powershell"])("file exploration guidance with %s", (shell) => {
		test.each(["search_files", "find_files", "list_directory"])(
			"does not add shell fallback when the Step %s alias is available",
			(tool) => {
				const prompt = buildSystemPrompt({
					selectedTools: [shell, tool],
					contextFiles: [],
					skills: [],
					cwd: process.cwd(),
				});

				expect(prompt).not.toContain("for file operations");
			},
		);

		test.each(["grep", "find", "ls"])("keeps the legacy %s capability recognized", (tool) => {
			const prompt = buildSystemPrompt({
				selectedTools: [shell, tool],
				contextFiles: [],
				skills: [],
				cwd: process.cwd(),
			});

			expect(prompt).not.toContain("for file operations");
		});
	});

	test("recognizes mixed legacy and Step file exploration tools", () => {
		const prompt = buildSystemPrompt({
			selectedTools: ["run_command", "grep", "find_files", "list_directory"],
			contextFiles: [],
			skills: [],
			cwd: process.cwd(),
		});

		expect(prompt).not.toContain("for file operations");
	});

	describe("custom tool snippets", () => {
		test("includes custom tools in available tools section when promptSnippet is provided", () => {
			const prompt = buildSystemPrompt({
				selectedTools: ["read", "dynamic_tool"],
				toolSnippets: {
					dynamic_tool: "Run dynamic test behavior",
				},
				contextFiles: [],
				skills: [],
				cwd: process.cwd(),
			});

			expect(prompt).toContain("- dynamic_tool: Run dynamic test behavior");
		});

		test("omits custom tools from available tools section when promptSnippet is not provided", () => {
			const prompt = buildSystemPrompt({
				selectedTools: ["read", "dynamic_tool"],
				contextFiles: [],
				skills: [],
				cwd: process.cwd(),
			});

			expect(prompt).not.toContain("dynamic_tool");
		});
	});

	describe("prompt guidelines", () => {
		test("appends promptGuidelines to default guidelines", () => {
			const prompt = buildSystemPrompt({
				selectedTools: ["read", "dynamic_tool"],
				promptGuidelines: ["Use dynamic_tool for project summaries."],
				contextFiles: [],
				skills: [],
				cwd: process.cwd(),
			});

			expect(prompt).toContain("- Use dynamic_tool for project summaries.");
		});

		test("deduplicates and trims promptGuidelines", () => {
			const prompt = buildSystemPrompt({
				selectedTools: ["read", "dynamic_tool"],
				promptGuidelines: ["Use dynamic_tool for summaries.", "  Use dynamic_tool for summaries.  ", "   "],
				contextFiles: [],
				skills: [],
				cwd: process.cwd(),
			});

			expect(prompt.match(/- Use dynamic_tool for summaries\./g)).toHaveLength(1);
		});
	});

	describe("product identity", () => {
		const base = {
			selectedTools: [],
			contextFiles: [],
			skills: [],
			cwd: process.cwd(),
		};

		test("renders a product role without duplicating the product name", () => {
			const prompt = buildSystemPrompt({
				...base,
				product: { name: "Step", role: "an interactive terminal coding agent" },
			});

			expect(prompt).toContain("operating inside Step, an interactive terminal coding agent.");
			expect(prompt).not.toContain("inside Step, Step,");
		});

		test("accepts a legacy role that already starts with the product name", () => {
			const prompt = buildSystemPrompt({
				...base,
				product: {
					name: "Step",
					role: "Step, an interactive terminal coding agent",
				},
			});

			expect(prompt).toContain("operating inside Step, an interactive terminal coding agent.");
		});

		test("allows a product to provide the exact opening identity and hide runtime docs", () => {
			const prompt = buildSystemPrompt({
				...base,
				product: {
					name: "StepCode",
					introduction: "You are StepCode, an interactive terminal coding agent developed by StepFun.",
					includeDocumentation: false,
				},
			});

			expect(prompt.startsWith("You are StepCode, an interactive terminal coding agent developed by StepFun.")).toBe(
				true,
			);
			expect(prompt).not.toContain("documentation (read only");
		});

		test("appends product guidance after project context and skills", () => {
			const prompt = buildSystemPrompt({
				...base,
				product: {
					name: "Step",
					promptAppendix: (activeTools) => `Step tools: ${activeTools.join(",")}`,
				},
				selectedTools: ["read", "edit"],
				contextFiles: [{ path: "AGENTS.md", content: "project rules" }],
			});

			expect(prompt).toContain("Step tools: read,edit");
			expect(prompt.indexOf("Step tools: read,edit")).toBeGreaterThan(prompt.indexOf("project rules"));
		});

		test("does not call a product appendix for disabled tools", () => {
			const prompt = buildSystemPrompt({
				...base,
				product: {
					name: "Step",
					promptAppendix: (activeTools) => (activeTools.includes("read") ? "read-enabled" : "read-disabled"),
				},
				selectedTools: ["bash"],
			});

			expect(prompt).toContain("read-disabled");
			expect(prompt).not.toContain("read-enabled");
		});

		test("passes normalized environment context to a product appendix", () => {
			let received: { cwd: string; platform: string; date: string; includeDate?: boolean } | undefined;
			buildSystemPrompt({
				...base,
				cwd: "C:\\workspace\\step",
				product: {
					name: "Step",
					promptAppendix: (_tools, context) => {
						received = context;
						return "context-received";
					},
				},
			});

			expect(received).toMatchObject({
				cwd: "C:/workspace/step",
				platform: expect.any(String),
				date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
				includeDate: true,
			});
		});

		test("keeps the product context date source-compatible for runtime-date sessions", () => {
			let received: { cwd: string; platform: string; date: string; includeDate?: boolean } | undefined;
			const prompt = buildSystemPrompt({
				...base,
				includeDate: false,
				product: {
					name: "Step",
					promptAppendix: (_tools, context) => {
						received = context;
						return context.includeDate === false ? "date omitted" : `date:${context.date.trim()}`;
					},
				},
			});

			expect(received?.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
			expect(received?.includeDate).toBe(false);
			expect(prompt).toContain("date omitted");
		});

		test("keeps a fixed legacy prompt date stable across rebuilds", () => {
			vi.useFakeTimers();
			try {
				vi.setSystemTime(new Date("2026-12-08T12:00:00Z"));
				const options = {
					...base,
					promptDate: "2026-12-07",
					product: {
						name: "Legacy",
						promptAppendix: (_tools: readonly string[], context: { date: string }) => `date:${context.date}`,
					},
				};
				const first = buildSystemPrompt(options);
				vi.setSystemTime(new Date("2026-12-09T12:00:00Z"));
				const second = buildSystemPrompt(options);

				expect(first).toContain("date:2026-12-07");
				expect(second).toBe(first);
			} finally {
				vi.useRealTimers();
			}
		});
	});

	test("loads skills for a custom prompt when the Step read_file alias is active", () => {
		const prompt = buildSystemPrompt({
			customPrompt: "Custom prompt",
			selectedTools: ["read_file"],
			contextFiles: [],
			skills: [
				{
					name: "review",
					description: "Review guidance",
					filePath: "/tmp/review/SKILL.md",
					baseDir: "/tmp/review",
					sourceInfo: createSyntheticSourceInfo("/tmp/review/SKILL.md", {
						source: "test",
					}),
					disableModelInvocation: false,
				},
			],
			cwd: process.cwd(),
		});

		expect(prompt).toContain("review");
		expect(prompt).toContain("Review guidance");
	});
});

describe("localCalendarDate", () => {
	// The prompt tells the model "today"; reading it in UTC made every morning
	// east of Greenwich report yesterday's date.
	test("answers the calendar date the user is living in, not the UTC one", () => {
		const original = process.env.TZ;
		try {
			process.env.TZ = "Asia/Shanghai";
			// 2026-10-22 06:30 in Shanghai is still 2026-10-21 in UTC.
			const instant = new Date("2026-10-21T22:30:00.000Z");
			expect(instant.toISOString().slice(0, 10)).toBe("2026-10-21");
			expect(localCalendarDate(instant)).toBe("2026-10-22");

			// Late evening in Shanghai is the same UTC day.
			expect(localCalendarDate(new Date("2026-10-22T15:00:00.000Z"))).toBe("2026-10-22");
		} finally {
			if (original === undefined) delete process.env.TZ;
			else process.env.TZ = original;
		}
	});

	test("a zone west of Greenwich is not a day ahead", () => {
		const original = process.env.TZ;
		try {
			process.env.TZ = "America/New_York";
			// 2026-10-22 01:00 in New York is already 2026-10-22 in UTC, but the
			// local calendar still says the 21st a moment earlier.
			expect(localCalendarDate(new Date("2026-10-22T03:00:00.000Z"))).toBe("2026-10-21");
		} finally {
			if (original === undefined) delete process.env.TZ;
			else process.env.TZ = original;
		}
	});

	test("the shape stays YYYY-MM-DD", () => {
		expect(localCalendarDate(new Date("2026-01-05T12:00:00.000Z"))).toMatch(/^\d{4}-\d{2}-\d{2}$/u);
	});
});
