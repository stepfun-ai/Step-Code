import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTool } from "@step-harness/agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@step-harness/providers";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES } from "../../src/core/tools/truncate.ts";
import { convertMcpCallResult } from "../../src/step/mcp.ts";
import { createHarness, type Harness } from "./harness.ts";

const harnesses: Harness[] = [];
const agentDirs: string[] = [];
afterEach(() => {
	while (harnesses.length) harnesses.pop()?.cleanup();
	while (agentDirs.length) rmSync(agentDirs.pop()!, { recursive: true, force: true });
	vi.unstubAllEnvs();
});

// Regression: an MCP tool returning 100 MB used to copy the raw result
// into `details`, growing the session JSONL by 100 MB.
describe("MCP result of 100 MB", () => {
	it.each([
		["100-byte lines", `${"x".repeat(99)}\n`.repeat((100 * 1024 * 1024) / 100)],
		["one line (minified JSON)", "x".repeat(100 * 1024 * 1024)],
	])(
		"%s: persists bounded details and sends the model a bounded preview",
		async (_shape, huge) => {
			const tool: AgentTool = {
				name: "bigmcp__huge_text",
				label: "Huge text",
				description: "Return a huge MCP text result",
				parameters: Type.Object({}),
				execute: async () =>
					convertMcpCallResult("bigmcp", "huge_text", { content: [{ type: "text", text: huge }] }),
			};
			// Keep the session file and the 100 MB retained output out of the real agent directory.
			const agentDir = mkdtempSync(join(tmpdir(), "step-mcp-large-"));
			agentDirs.push(agentDir);
			vi.stubEnv("STEP_CODING_AGENT_DIR", agentDir);
			const harness = await createHarness({
				tools: [tool],
				sessionPersistence: true,
				settings: { compaction: { enabled: false } },
			});
			harnesses.push(harness);
			let modelSaw: { type: string; text?: string }[] = [];
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("bigmcp__huge_text", {}), { stopReason: "toolUse" }),
				(context) => {
					const result = context.messages.find((message) => message.role === "toolResult");
					if (result?.role === "toolResult") modelSaw = result.content as { type: string; text?: string }[];
					return fauxAssistantMessage("done");
				},
			]);
			await harness.session.prompt("call the huge tool");

			const sentText = modelSaw.map((part) => part.text ?? "").join("\n");
			const stored = harness.sessionManager
				.getBranch()
				.filter((entry) => entry.type === "message" && entry.message.role === "toolResult")
				.at(-1);
			if (stored?.type !== "message" || stored.message.role !== "toolResult") throw new Error("no tool result");
			const sessionFile = harness.sessionManager.getSessionFile();
			if (!sessionFile?.startsWith(`${harness.tempDir}-agent`))
				throw new Error(`unexpected session file ${sessionFile}`);
			const jsonlBytes = statSync(sessionFile).size;
			const toolLine = readFileSync(sessionFile, "utf8")
				.split("\n")
				.find((row) => row.includes('"toolResult"'));

			expect(Buffer.byteLength(sentText)).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
			expect(sentText.split("\n").length).toBeLessThanOrEqual(DEFAULT_MAX_LINES);
			const fullPath = JSON.parse(sentText.match(/Full output: (.+)\]$/)![1]) as string;
			expect(statSync(fullPath).size).toBe(huge.length);
			expect(stored.message.details).toMatchObject({ detailsOmitted: { fields: [{ key: "content" }] } });
			expect(fullPath.startsWith(harness.tempDir)).toBe(true);
			expect(toolLine).toBeDefined();
			expect(jsonlBytes).toBeLessThan(1024 * 1024);
		},
		120_000,
	);
});
