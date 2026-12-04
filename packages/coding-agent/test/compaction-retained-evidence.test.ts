import { type AgentMessage, convertToLlm as agentCoreConvertToLlm } from "@step-harness/agent-core";
import { estimateTextTokens, fauxAssistantMessage, fauxToolCall } from "@step-harness/providers";
import { afterEach, describe, expect, it } from "vitest";
import {
	type CompactionDetails,
	compact,
	estimateTokens,
	prepareCompaction,
} from "../src/core/compaction/compaction.ts";
import { renderLiveContext } from "../src/core/compaction/live-context/document.ts";
import {
	collectRetainedUserMessages,
	extractExecutedCommands,
	formatExecutedCommands,
	formatRetainedUserMessages,
	MAX_EXECUTED_COMMANDS,
	resolveRetainedUserMessageBudget,
	stripExecutedCommands,
} from "../src/core/compaction/retained-evidence.ts";
import {
	DEFAULT_COMPACTION_KEEP_RECENT_TOKENS,
	MAX_AUTO_COMPACTION_KEEP_RECENT_TOKENS,
	resolveEffectiveKeepRecentTokens,
} from "../src/core/compaction/summary-policy.ts";
import {
	computeFileLists,
	computeReadFileRanges,
	createFileOps,
	extractFileOpsFromMessage,
	extractFileOpsFromMessages,
	formatFileOperations,
} from "../src/core/compaction/utils.ts";
import { COMPACTION_SUMMARY_PREFIX, convertToLlm } from "../src/core/messages.ts";
import { buildSessionContext, SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { createHarness, type Harness } from "./suite/harness.ts";

const harnesses: Harness[] = [];
afterEach(() => {
	while (harnesses.length > 0) {
		harnesses.pop()?.cleanup();
	}
});

describe("window-scaled keepRecentTokens", () => {
	it("scales unset keepRecentTokens for large context windows while preserving explicit overrides", () => {
		expect(resolveEffectiveKeepRecentTokens(DEFAULT_COMPACTION_KEEP_RECENT_TOKENS, 128_000, false)).toBe(20_000);
		expect(resolveEffectiveKeepRecentTokens(DEFAULT_COMPACTION_KEEP_RECENT_TOKENS, 200_000, false)).toBe(24_000);
		expect(resolveEffectiveKeepRecentTokens(DEFAULT_COMPACTION_KEEP_RECENT_TOKENS, 256_000, false)).toBe(30_720);
		expect(resolveEffectiveKeepRecentTokens(DEFAULT_COMPACTION_KEEP_RECENT_TOKENS, 500_000, false)).toBe(60_000);
		expect(resolveEffectiveKeepRecentTokens(DEFAULT_COMPACTION_KEEP_RECENT_TOKENS, 1_048_576, false)).toBe(
			MAX_AUTO_COMPACTION_KEEP_RECENT_TOKENS,
		);

		// Explicit settings always take precedence verbatim.
		expect(resolveEffectiveKeepRecentTokens(1, 1_048_576, true)).toBe(1);
		expect(resolveEffectiveKeepRecentTokens(20_000, 1_048_576, true)).toBe(20_000);
		expect(resolveEffectiveKeepRecentTokens(120_000, 1_048_576, true)).toBe(120_000);

		// Unknown or non-positive context windows fall back to configured value.
		expect(resolveEffectiveKeepRecentTokens(20_000, undefined, false)).toBe(20_000);
		expect(resolveEffectiveKeepRecentTokens(20_000, 0, false)).toBe(20_000);

		// Tighter trigger ceiling (e.g. tokenLimit=50k -> maxAutoTokens=12.5k) caps auto-scaling
		// back down to the configured floor so compaction still finds history to summarize.
		expect(resolveEffectiveKeepRecentTokens(20_000, 1_048_576, false, 12_500)).toBe(20_000);
		expect(resolveEffectiveKeepRecentTokens(20_000, 1_048_576, false, 35_000)).toBe(35_000);
	});

	it("reports explicit keepRecentTokens presence accurately in SettingsManager", () => {
		const sm = SettingsManager.inMemory();
		expect(sm.hasExplicitCompactionKeepRecentTokens()).toBe(false);
		expect(sm.getCompactionKeepRecentTokens()).toBe(20_000);

		sm.applyOverrides({ compaction: { keepRecentTokens: 15_000 } });
		expect(sm.hasExplicitCompactionKeepRecentTokens()).toBe(true);
		expect(sm.getCompactionKeepRecentTokens()).toBe(15_000);
	});

	it("auto-scales keepRecentTokens in AgentSession when unset on a large-window model", async () => {
		const harness = await createHarness({
			models: [{ id: "large-window", contextWindow: 500_000, maxTokens: 64_000 }],
		});
		harnesses.push(harness);

		// Build ~50k tokens of conversation (~200k ASCII chars) across 5 turns (~10k tokens each).
		// With default 20k floor, only ~2 turns would survive; on a 500k window, scaled 60k keeps all 5 turns
		// (so nothing to compact), whereas 8 turns (~80k tokens) keeps ~6 turns (> 20k).
		for (let i = 1; i <= 8; i++) {
			harness.sessionManager.appendMessage({
				role: "user",
				content: `Turn ${i}: ${"u".repeat(20_000)}`,
				timestamp: i * 10,
			});
			harness.sessionManager.appendMessage(fauxAssistantMessage(`Reply ${i}: ${"a".repeat(20_000)}`));
		}
		harness.session.agent.state.messages = harness.sessionManager.buildSessionContext().messages;

		harness.setResponses([
			fauxAssistantMessage("## User Goal\nFinish work.\n## Next Actions\nContinue."),
			fauxAssistantMessage("## User Goal\nTurn prefix."),
		]);
		await harness.session.compact();

		// Kept tail should be roughly 60k tokens (more than 4 messages; a 20k cutoff would keep <= 2-3).
		const keptAfterSummary = harness.session.messages.slice(1);
		expect(keptAfterSummary.length).toBeGreaterThanOrEqual(4);
	});

	it("caps auto-scaled keepRecentTokens when tokenLimit is tighter than 12% of a large window", async () => {
		const harness = await createHarness({
			models: [{ id: "large-window-limited", contextWindow: 1_000_000, maxTokens: 64_000 }],
			settings: { compaction: { tokenLimit: 50_000 } },
		});
		harnesses.push(harness);

		// ~45k tokens across 9 turns (~5k tokens each): without capping auto-scaling against tokenLimit,
		// 12% of 1M (80k) would exceed the entire conversation and fail with "Nothing to compact".
		for (let i = 1; i <= 9; i++) {
			harness.sessionManager.appendMessage({
				role: "user",
				content: `Turn ${i}: ${"u".repeat(10_000)}`,
				timestamp: i * 10,
			});
			harness.sessionManager.appendMessage(fauxAssistantMessage(`Reply ${i}: ${"a".repeat(10_000)}`));
		}
		harness.session.agent.state.messages = harness.sessionManager.buildSessionContext().messages;
		harness.setResponses([
			fauxAssistantMessage("## User Goal\nCompact within tokenLimit.\n## Next Actions\nContinue."),
			fauxAssistantMessage("## User Goal\nPrefix."),
		]);

		const result = await harness.session.compact();
		expect(result.summary).toContain("Compact within tokenLimit.");
	});
});

describe("read-range tracking in file operations", () => {
	it("records partial read line ranges and supersedes them when the full file is read", () => {
		const fileOps = createFileOps();
		extractFileOpsFromMessage(
			fauxAssistantMessage([
				fauxToolCall("read", { path: "src/a.ts", offset: 1, limit: 120 }),
				fauxToolCall("read_file", { path: "src/a.ts", start_line: 200, end_line: 320 }),
				fauxToolCall("read", { path: "src/b.ts", offset: 50 }),
				fauxToolCall("read", { path: "src/c.ts", offset: 1, limit: 80 }),
				fauxToolCall("read", { path: "src/c.ts" }),
				fauxToolCall("edit", { path: "src/d.ts" }),
				fauxToolCall("read", { path: "src/d.ts", offset: 1, limit: 50 }),
			]),
			fileOps,
		);

		const { readFiles, modifiedFiles } = computeFileLists(fileOps);
		expect(readFiles).toEqual(["src/a.ts", "src/b.ts", "src/c.ts"]);
		expect(modifiedFiles).toEqual(["src/d.ts"]);

		const ranges = computeReadFileRanges(fileOps, readFiles);
		expect(ranges).toEqual({
			"src/a.ts": ["lines 1-120", "lines 200-320"],
			"src/b.ts": ["lines 50+"],
		});

		const formatted = formatFileOperations(readFiles, modifiedFiles, ranges);
		expect(formatted).toContain("src/a.ts (lines 1-120, lines 200-320)");
		expect(formatted).toContain("src/b.ts (lines 50+)");
		expect(formatted).toContain("\nsrc/c.ts\n");
		expect(formatted).not.toContain("src/c.ts (");
	});

	it("stays compatible with plain FileOperations literals that omit readRanges", () => {
		const plainOps = { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() };
		extractFileOpsFromMessage(
			fauxAssistantMessage([fauxToolCall("read", { path: "x.ts", offset: 10, limit: 20 })]),
			plainOps,
		);
		const { readFiles } = computeFileLists(plainOps);
		expect(computeReadFileRanges(plainOps, readFiles)).toEqual({ "x.ts": ["lines 10-29"] });
	});

	it("respects read truncation/errors and coalesces contiguous or overlapping read ranges", () => {
		const fileOps = createFileOps();
		const rBig = fauxToolCall("read", { path: "src/big.ts" }, { id: "r-big" });
		const rMissing = fauxToolCall("read", { path: "src/missing.ts" }, { id: "r-miss" });
		const rChunk1 = fauxToolCall("read", { path: "src/chunked.ts", offset: 1, limit: 100 }, { id: "r-c1" });
		const rChunk2 = fauxToolCall("read", { path: "src/chunked.ts", offset: 101, limit: 100 }, { id: "r-c2" });
		const rChunk3 = fauxToolCall("read", { path: "src/chunked.ts", start_line: 150, end_line: 250 }, { id: "r-c3" });
		const rFullByParts1 = fauxToolCall("read", { path: "src/covered.ts", offset: 1, limit: 200 }, { id: "r-p1" });
		const rFullByParts2 = fauxToolCall("read", { path: "src/covered.ts", offset: 201 }, { id: "r-p2" });

		extractFileOpsFromMessages(
			[
				fauxAssistantMessage([rBig, rMissing, rChunk1, rChunk2, rChunk3, rFullByParts1, rFullByParts2]),
				{
					role: "toolResult",
					toolCallId: "r-big",
					toolName: "read",
					isError: false,
					content: [{ type: "text", text: "truncated..." }],
					details: { truncation: { truncated: true, outputLines: 2000, firstLineExceedsLimit: false } },
					timestamp: 1,
				},
				{
					role: "toolResult",
					toolCallId: "r-miss",
					toolName: "read",
					isError: true,
					content: [{ type: "text", text: "ENOENT" }],
					timestamp: 2,
				},
				{
					role: "toolResult",
					toolCallId: "r-c1",
					toolName: "read",
					isError: false,
					content: [{ type: "text", text: "1-100" }],
					timestamp: 3,
				},
				{
					role: "toolResult",
					toolCallId: "r-c2",
					toolName: "read",
					isError: false,
					content: [{ type: "text", text: "101-200" }],
					timestamp: 4,
				},
				{
					role: "toolResult",
					toolCallId: "r-c3",
					toolName: "read",
					isError: false,
					content: [{ type: "text", text: "150-250" }],
					timestamp: 5,
				},
				{
					role: "toolResult",
					toolCallId: "r-p1",
					toolName: "read",
					isError: false,
					content: [{ type: "text", text: "1-200" }],
					timestamp: 6,
				},
				{
					role: "toolResult",
					toolCallId: "r-p2",
					toolName: "read",
					isError: false,
					content: [{ type: "text", text: "201+" }],
					timestamp: 7,
				},
			],
			fileOps,
		);

		const { readFiles } = computeFileLists(fileOps);
		expect(readFiles).toEqual(["src/big.ts", "src/chunked.ts", "src/covered.ts"]);
		expect(readFiles).not.toContain("src/missing.ts");
		expect(computeReadFileRanges(fileOps, readFiles)).toEqual({
			"src/big.ts": ["lines 1-2000"],
			"src/chunked.ts": ["lines 1-250"],
		});
	});
});

describe("deterministic command execution ledger", () => {
	it("extracts bash, powershell, and bashExecution outcomes with redaction, deduplication, and cap", () => {
		const c1 = fauxToolCall("bash", { command: "pnpm test --filter auth" }, { id: "cmd-1" });
		const c2 = fauxToolCall("powershell", { command: "Get-ChildItem src" }, { id: "cmd-2" });
		const c3 = fauxToolCall("bash", { command: "pnpm test --filter auth" }, { id: "cmd-3" });
		const c4 = fauxToolCall(
			"bash",
			{ command: "curl -H 'Authorization: Bearer sk-1234567890abcdef1234567890abcdef' https://api.example.com" },
			{ id: "cmd-4" },
		);

		const messages: AgentMessage[] = [
			fauxAssistantMessage([c1, c2]),
			{
				role: "toolResult",
				toolCallId: "cmd-1",
				toolName: "bash",
				isError: true,
				content: [
					{
						type: "text",
						text: "FAIL test/auth.test.ts\nAssertionError: expected 200\n\nCommand exited with code 1",
					},
				],
				details: { execution: { status: "exited", exitCode: 1, signal: null, timedOut: false, aborted: false } },
				timestamp: 1,
			},
			{
				role: "toolResult",
				toolCallId: "cmd-2",
				toolName: "powershell",
				isError: false,
				content: [{ type: "text", text: "index.ts\nauth.ts" }],
				details: { execution: { status: "exited", exitCode: 0, signal: null, timedOut: false, aborted: false } },
				timestamp: 2,
			},
			fauxAssistantMessage([c3, c4]),
			{
				role: "toolResult",
				toolCallId: "cmd-3",
				toolName: "bash",
				isError: false,
				content: [{ type: "text", text: "Test Files  1 passed (1)\nTests  12 passed (12)" }],
				details: { execution: { status: "exited", exitCode: 0, signal: null, timedOut: false, aborted: false } },
				timestamp: 3,
			},
			{
				role: "toolResult",
				toolCallId: "cmd-4",
				toolName: "bash",
				isError: false,
				content: [{ type: "text", text: "ok token=sk-1234567890abcdef1234567890abcdef" }],
				timestamp: 4,
			},
			{
				role: "bashExecution",
				command: "git status -s",
				output: " M src/auth.ts\n",
				exitCode: 0,
				cancelled: false,
				truncated: false,
				timestamp: 5,
			},
			{
				role: "bashExecution",
				command: "echo secret-excluded",
				output: "ignored",
				exitCode: 0,
				cancelled: false,
				truncated: false,
				excludeFromContext: true,
				timestamp: 6,
			},
		];

		const extracted = extractExecutedCommands(messages);
		expect(extracted.map((r) => r.command)).toEqual([
			"Get-ChildItem src",
			"pnpm test --filter auth",
			expect.stringContaining("curl -H"),
			"git status -s",
		]);
		// Rerun updated pnpm test to ok (exit 0) and moved it after Get-ChildItem.
		expect(extracted[1]).toMatchObject({
			command: "pnpm test --filter auth",
			status: "ok",
			exitCode: 0,
			summary: "Tests 12 passed (12)",
		});
		// Secret token must be redacted in both command and summary.
		expect(extracted[2]?.command).not.toContain("sk-1234567890abcdef1234567890abcdef");
		expect(extracted[2]?.summary).not.toContain("sk-1234567890abcdef1234567890abcdef");
		// Excluded !! command is omitted.
		expect(extracted.some((r) => r.command.includes("secret-excluded"))).toBe(false);

		// Format and strip round-trip cleanly.
		const suffix = formatExecutedCommands(extracted);
		expect(suffix).toContain("<commands-run>");
		expect(stripExecutedCommands(`Summary body${suffix}`, extracted)).toBe("Summary body");

		// Capped at MAX_EXECUTED_COMMANDS.
		const manyPrevious = Array.from({ length: MAX_EXECUTED_COMMANDS + 5 }, (_, i) => ({
			command: `cmd-${i}`,
			status: "ok" as const,
			exitCode: 0,
		}));
		const capped = extractExecutedCommands([], manyPrevious);
		expect(capped).toHaveLength(MAX_EXECUTED_COMMANDS);
		expect(capped[0]?.command).toBe("cmd-5");
		expect(capped[capped.length - 1]?.command).toBe(`cmd-${MAX_EXECUTED_COMMANDS + 4}`);
	});

	it("does not misclassify passing stdout mentioning 'Command aborted' or 'exited with code 1' when execution metadata is absent", () => {
		const cGrep = fauxToolCall("bash", { command: 'rg "Command aborted" src/' }, { id: "g1" });
		const cTimeout = fauxToolCall("bash", { command: "pnpm run slow-test" }, { id: "t1" });
		const extracted = extractExecutedCommands([
			fauxAssistantMessage([cGrep, cTimeout]),
			{
				role: "toolResult",
				toolCallId: "g1",
				toolName: "bash",
				isError: false,
				content: [
					{
						type: "text",
						text: 'src/a.ts:10: return "Command aborted";\nsrc/a.ts:12: Command exited with code 1',
					},
				],
				timestamp: 1,
			},
			{
				role: "toolResult",
				toolCallId: "t1",
				toolName: "bash",
				isError: true,
				content: [{ type: "text", text: "running slow suite...\n\nCommand timed out after 30 seconds" }],
				timestamp: 2,
			},
		]);
		expect(extracted[0]).toMatchObject({ command: 'rg "Command aborted" src/', status: "ok" });
		expect(extracted[0]?.exitCode).toBeUndefined();
		expect(extracted[1]).toMatchObject({ command: "pnpm run slow-test", status: "timed_out" });
	});
});

describe("verbatim recent user message retention", () => {
	it("strips skill blocks, skips synthetic messages, deduplicates, and honors window token budget", () => {
		expect(resolveRetainedUserMessageBudget(1_000)).toBe(80);
		expect(resolveRetainedUserMessageBudget(200_000)).toBe(16_000);
		expect(resolveRetainedUserMessageBudget(1_000_000)).toBe(20_000);

		const messages: AgentMessage[] = [
			{
				role: "user",
				content:
					'<skill name="review" location="/skills/review/SKILL.md">\nReferences are relative to /skills/review.\n\nInternal skill body.\n</skill>\n\nReview src/auth.ts strictly.',
				timestamp: 1,
			},
			{
				role: "user",
				content:
					'<skill name="only-skill" location="/skills/only/SKILL.md">\nReferences are relative to /skills/only.\n\nSkill only.\n</skill>',
				timestamp: 2,
			},
			{
				role: "user",
				content: "[Historical tool result, not a new user instruction: bash; status: completed]\noutput",
				timestamp: 3,
			},
			{ role: "user", content: "continue", timestamp: 4 },
			{ role: "user", content: "continue", timestamp: 5 },
			{ role: "user", content: "Keep API backwards-compatible with v1.", timestamp: 6 },
		];

		const retained = collectRetainedUserMessages(messages, ["Original constraint: no breaking changes."], 200_000);
		expect(retained).toEqual([
			"Original constraint: no breaking changes.",
			"Review src/auth.ts strictly.",
			"continue",
			"Keep API backwards-compatible with v1.",
		]);

		// Single newest message exceeding budget is truncated within budget rather than dropped.
		const huge = `HEAD_MARKER ${"x".repeat(2000)} TAIL_MARKER`;
		const truncated = collectRetainedUserMessages([{ role: "user", content: huge, timestamp: 1 }], [], 1_000);
		expect(truncated).toHaveLength(1);
		expect(estimateTextTokens(truncated[0]!)).toBeLessThanOrEqual(80);
		expect(truncated[0]).toContain("HEAD_MARKER");
		expect(truncated[0]).toContain("TAIL_MARKER");

		// Short newest message + oversized preceding message keeps both by truncating the preceding
		// message into the remaining budget instead of discarding the remaining budget.
		const bigPrev = `PREV_HEAD ${"y".repeat(40_000)} PREV_TAIL`;
		const keptBoth = collectRetainedUserMessages(
			[
				{ role: "user", content: bigPrev, timestamp: 1 },
				{ role: "user", content: "fix that error", timestamp: 2 },
			],
			[],
			10_000, // 8% = 800-token budget
		);
		expect(keptBoth).toHaveLength(2);
		expect(keptBoth[0]).toContain("PREV_HEAD");
		expect(keptBoth[0]).toContain("PREV_TAIL");
		expect(keptBoth[1]).toBe("fix that error");
		expect(estimateTextTokens(keptBoth[0]!) + estimateTextTokens(keptBoth[1]!)).toBeLessThanOrEqual(800);
	});
});

describe("end-to-end compaction retention, ledger, and positive framing", () => {
	it("preserves verbatim user messages, partial read ranges, and command ledger across consecutive compactions and reload", async () => {
		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
		});
		harnesses.push(harness);

		const readPartial = fauxToolCall("read", { path: "src/parser.ts", offset: 1, limit: 100 }, { id: "r1" });
		const runTestsFail = fauxToolCall("bash", { command: "pnpm test parser" }, { id: "b1" });

		harness.sessionManager.appendMessage({
			role: "user",
			content: "Requirement A: do not break legacy JSONL loading.",
			timestamp: 1,
		});
		harness.sessionManager.appendMessage(fauxAssistantMessage([readPartial, runTestsFail]));
		harness.sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "r1",
			toolName: "read",
			isError: false,
			content: [{ type: "text", text: "parser lines 1-100" }],
			timestamp: 2,
		});
		harness.sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "b1",
			toolName: "bash",
			isError: true,
			content: [{ type: "text", text: "FAIL parser.test.ts\nCommand exited with code 1" }],
			details: { execution: { status: "exited", exitCode: 1, signal: null, timedOut: false, aborted: false } },
			timestamp: 3,
		});
		harness.sessionManager.appendMessage(fauxAssistantMessage("Investigating failure."));
		harness.session.agent.state.messages = harness.sessionManager.buildSessionContext().messages;

		// First compaction: model produces terse summary omitting user wording & command evidence.
		let capturedFirstPrompt = "";
		harness.setResponses([
			(ctx) => {
				capturedFirstPrompt = JSON.stringify(ctx.messages);
				return fauxAssistantMessage("## User Goal\nFix parser.\n## Next Actions\nFix failing test.");
			},
			fauxAssistantMessage("## User Goal\nPrefix."),
		]);
		const first = await harness.session.compact();
		const firstDetails = first.details as CompactionDetails;

		// Prompt instructs concrete evidence and discourages bare "Do not rerun ..." warnings.
		expect(capturedFirstPrompt).toContain('Avoid bare negative warnings such as \\"Do not rerun ...\\"');

		// Summary carries partial read range and deterministic command ledger, NOT verbatim user messages.
		expect(first.summary).toContain("src/parser.ts (lines 1-100)");
		expect(first.summary).toContain("<commands-run>");
		expect(first.summary).toContain("[failed (exit 1)] pnpm test parser");
		expect(first.summary).not.toContain("Requirement A: do not break legacy JSONL loading.");

		// Details persist structured evidence.
		expect(firstDetails.readFileRanges).toEqual({ "src/parser.ts": ["lines 1-100"] });
		expect(firstDetails.executedCommands).toHaveLength(1);
		expect(firstDetails.retainedUserMessages).toEqual(["Requirement A: do not break legacy JSONL loading."]);

		// Rebuilt context hydrates retainedUserMessages onto CompactionSummaryMessage, converts to LLM,
		// counts tokens, renders in CLM document, and survives JSONL reload.
		const summaryMsg = harness.session.messages[0];
		expect(summaryMsg?.role).toBe("compactionSummary");
		if (summaryMsg?.role !== "compactionSummary") throw new Error("Expected compactionSummary");
		expect(summaryMsg.retainedUserMessages).toEqual(["Requirement A: do not break legacy JSONL loading."]);
		expect(estimateTokens(summaryMsg)).toBe(
			estimateTextTokens(summaryMsg.summary) +
				estimateTextTokens(formatRetainedUserMessages(summaryMsg.retainedUserMessages)),
		);

		const llmMessages = convertToLlm([summaryMsg]);
		const llmText =
			typeof llmMessages[0]?.content === "string"
				? llmMessages[0].content
				: llmMessages[0]?.content.map((b) => (b.type === "text" ? b.text : "")).join("");
		expect(
			llmText.startsWith("The conversation history before this point was compacted into the following summary:"),
		).toBe(true);
		expect(llmText).toContain(
			"Treat the files, line ranges, command outcomes, and verification results recorded below",
		);
		expect(llmText).toContain("<verbatim-user-messages>");
		expect(llmText).toContain("Requirement A: do not break legacy JSONL loading.");

		// agent-core convertToLlm also renders retainedUserMessages consistently.
		const coreLlmMessages = agentCoreConvertToLlm([summaryMsg]);
		const coreLlmText =
			typeof coreLlmMessages[0]?.content === "string"
				? coreLlmMessages[0].content
				: coreLlmMessages[0]?.content.map((b) => (b.type === "text" ? b.text : "")).join("");
		expect(coreLlmText).toContain("<verbatim-user-messages>");
		expect(coreLlmText).toContain("Requirement A: do not break legacy JSONL loading.");

		const clmDoc = renderLiveContext([summaryMsg], 0, "seed");
		expect(clmDoc.text).toContain("Requirement A: do not break legacy JSONL loading.");

		const reloaded = buildSessionContext(JSON.parse(JSON.stringify(harness.sessionManager.getEntries())));
		expect(reloaded.messages[0]).toMatchObject({
			role: "compactionSummary",
			retainedUserMessages: ["Requirement A: do not break legacy JSONL loading."],
		});

		// Second compaction: read full src/parser.ts, rerun pnpm test parser -> pass, add Requirement B.
		const readFull = fauxToolCall("read", { path: "src/parser.ts" }, { id: "r2" });
		const runTestsPass = fauxToolCall("bash", { command: "pnpm test parser" }, { id: "b2" });
		harness.sessionManager.appendMessage({
			role: "user",
			content: "Requirement B: also emit exit code in ledger.",
			timestamp: 10,
		});
		harness.sessionManager.appendMessage(fauxAssistantMessage([readFull, runTestsPass]));
		harness.sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "r2",
			toolName: "read",
			isError: false,
			content: [{ type: "text", text: "full parser.ts" }],
			timestamp: 11,
		});
		harness.sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "b2",
			toolName: "bash",
			isError: false,
			content: [{ type: "text", text: "Tests 5 passed (5)" }],
			details: { execution: { status: "exited", exitCode: 0, signal: null, timedOut: false, aborted: false } },
			timestamp: 12,
		});
		harness.sessionManager.appendMessage(fauxAssistantMessage("All green."));
		harness.session.agent.state.messages = harness.sessionManager.buildSessionContext().messages;

		let capturedSecondPrompt = "";
		harness.setResponses([
			(ctx) => {
				capturedSecondPrompt = JSON.stringify(ctx.messages);
				return fauxAssistantMessage("## User Goal\nParser fixed.\n## Next Actions\nDone.");
			},
			fauxAssistantMessage("## User Goal\nPrefix 2."),
		]);
		const second = await harness.session.compact();
		const secondDetails = second.details as CompactionDetails;

		// Previous <commands-run> was stripped before passing <previous-summary>, so summaryTokens stays apples-to-apples.
		expect(capturedSecondPrompt).not.toContain("<commands-run>");
		expect(secondDetails.previousSummaryTokens).toBe(firstDetails.summaryTokens);

		// Full read superseded partial range; command updated in-place without duplication; both user requirements retained.
		expect(secondDetails.readFileRanges).toBeUndefined();
		expect(second.summary).toContain("<read-files>\nsrc/parser.ts\n</read-files>");
		expect(second.summary.split("<commands-run>")).toHaveLength(2);
		expect(second.summary).toContain("[ok (exit 0)] pnpm test parser — Tests 5 passed (5)");
		expect(second.summary).not.toContain("[failed (exit 1)] pnpm test parser");
		expect(secondDetails.retainedUserMessages).toEqual([
			"Requirement A: do not break legacy JSONL loading.",
			"Requirement B: also emit exit code in ledger.",
		]);
	});

	it("preserves the exact first line of COMPACTION_SUMMARY_PREFIX required by agent-core projection", () => {
		expect(
			COMPACTION_SUMMARY_PREFIX.startsWith(
				"The conversation history before this point was compacted into the following summary:\n",
			),
		).toBe(true);
		expect(COMPACTION_SUMMARY_PREFIX).not.toMatch(/Do not rerun/i);
	});

	it("prepareCompaction + compact direct call populates retained evidence without breaking callers", async () => {
		const sm = SessionManager.inMemory();
		sm.appendMessage({ role: "user", content: "First requirement", timestamp: 1 });
		sm.appendMessage(
			fauxAssistantMessage([fauxToolCall("read", { path: "a.ts", offset: 10, limit: 50 }, { id: "r" })]),
		);
		sm.appendMessage({
			role: "toolResult",
			toolCallId: "r",
			toolName: "read",
			isError: false,
			content: [{ type: "text", text: "lines" }],
			timestamp: 2,
		});
		sm.appendMessage(fauxAssistantMessage("Recent kept reply"));

		const prep = prepareCompaction(sm.getBranch(), { enabled: true, reserveTokens: 1000, keepRecentTokens: 1 });
		expect(prep).toBeDefined();
		expect(prep?.retainedUserMessages).toEqual(["First requirement"]);

		const model = {
			id: "m",
			name: "m",
			provider: "openai",
			api: "openai-completions",
			baseUrl: "https://example.invalid",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 16_000,
		} as const;
		const res = await compact(
			prep!,
			model as any,
			"key",
			undefined,
			undefined,
			undefined,
			undefined,
			async () => ({ result: async () => fauxAssistantMessage("## User Goal\nDone") }) as any,
		);
		expect((res.details as CompactionDetails).readFileRanges).toEqual({ "a.ts": ["lines 10-59"] });
		expect((res.details as CompactionDetails).retainedUserMessages).toEqual(["First requirement"]);
	});
});
