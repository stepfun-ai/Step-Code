import type { AssistantMessage, Context } from "@step-harness/providers";
import { contentText, fauxAssistantMessage, fauxToolCall } from "@step-harness/providers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { prepareCompaction } from "../../../src/core/compaction/compaction.ts";
import { convertToLlm } from "../../../src/core/messages.ts";
import { createHarness, type Harness } from "../harness.ts";

const HISTORY_MARKER = "ORIGINAL_GOAL_VERIFY_AND_SUBMIT_9F13";
const ALREADY_SUMMARIZED_TEXT = "SETTLED_INVESTIGATION_OUTPUT_5B2C";
const PREVIOUS_SUMMARY = `## User Goal\n${HISTORY_MARKER}\n\nKeep the verified results and submission constraints.\n`;
const SUMMARY_TEXT = `## User Goal\n${HISTORY_MARKER}\n\nThe earlier investigation is complete.`;
const RETAINED_TEXT = "Retained investigation output. ".repeat(20);

const emptyContents: { name: string; content: AssistantMessage["content"] }[] = [
	{ name: "empty array", content: [] },
	{ name: "empty text", content: [{ type: "text", text: "" }] },
	{ name: "thinking only", content: [{ type: "thinking", thinking: "I should write the handoff now." }] },
	{
		name: "whitespace text blocks",
		content: [
			{ type: "text", text: " \t\r\n" },
			{ type: "text", text: "\u00a0\u2003" },
		],
	},
	{
		name: "thinking and whitespace",
		content: [
			{ type: "thinking", thinking: "Preserve the original goal." },
			{ type: "text", text: "\n \t" },
		],
	},
];

describe("compaction integrity", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		vi.restoreAllMocks();
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	/**
	 * One already-summarized message, then the span a checkpoint would cover, then the
	 * checkpoint itself, then the newest message. Nothing is kept, so the checkpoint is only
	 * a boundary: everything after it is what the next compaction summarizes.
	 */
	async function seedSession(previousSummary = true): Promise<Harness> {
		const harness = await createHarness({
			settings: {
				compaction: { contextProjection: "off" },
				retry: { enabled: true, maxRetries: 2, baseDelayMs: 0 },
			},
		});
		harnesses.push(harness);
		harness.sessionManager.appendMessage({ role: "user", content: ALREADY_SUMMARIZED_TEXT, timestamp: 0 });
		const firstKeptEntryId = harness.sessionManager.appendMessage({
			role: "user",
			content: previousSummary ? "Continue the investigation." : HISTORY_MARKER,
			timestamp: 1,
		});
		harness.sessionManager.appendMessage(
			fauxAssistantMessage(fauxToolCall("read", { path: "src/retained.ts" }, { id: "read-1" }), {
				stopReason: "toolUse",
				timestamp: 2,
			}),
		);
		harness.sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "read-1",
			toolName: "read",
			content: [{ type: "text", text: "Previously inspected source." }],
			isError: false,
			timestamp: 3,
		});
		if (previousSummary) {
			harness.sessionManager.appendCompaction(PREVIOUS_SUMMARY, firstKeptEntryId, 112000, {
				readFiles: ["src/old.ts"],
				modifiedFiles: ["src/fix.ts"],
			});
		}
		harness.sessionManager.appendMessage(fauxAssistantMessage(RETAINED_TEXT, { timestamp: 5 }));
		harness.session.agent.state.messages = harness.sessionManager.buildSessionContext().messages;

		const preparation = prepareCompaction(
			harness.sessionManager.getBranch(),
			harness.settingsManager.getCompactionSettings(),
		);
		expect(preparation).toBeDefined();
		// Claude Code semantics: the prepared span is everything after the last checkpoint and
		// the result names no retained entry, so the summary is the whole context afterwards.
		expect(preparation!.firstKeptEntryId).toBeUndefined();
		expect(preparation!.messagesToSummarize.length).toBeGreaterThan(0);
		expect(preparation!.fileOps.read.has("src/retained.ts")).toBe(true);
		return harness;
	}

	function captureSession(harness: Harness) {
		return {
			entries: structuredClone(harness.sessionManager.getEntries()),
			context: structuredClone(harness.sessionManager.buildSessionContext()),
			messages: structuredClone(harness.session.messages),
			leafId: harness.sessionManager.getLeafId(),
		};
	}

	function expectOnlyFailureDiagnosticAdded(harness: Harness, before: ReturnType<typeof captureSession>): void {
		const after = captureSession(harness);
		const failure = after.entries.at(-1);
		expect(failure).toMatchObject({ type: "custom", customType: "step-compaction-failure", parentId: before.leafId });
		expect(after.entries.slice(0, -1)).toEqual(before.entries);
		expect(after.messages).toEqual(before.messages);
		expect(after.context).toEqual(before.context);
		expect(after.leafId).toBe(failure!.id);
	}

	// CP-01: the previous checkpoint carries the earlier context, and the settled span before it is not re-sent.
	it("preserves previous history through prepare, compaction, and context reload", async () => {
		const harness = await seedSession();
		const requests: Context[] = [];
		harness.setResponses([
			(context) => {
				requests.push(context);
				return fauxAssistantMessage(SUMMARY_TEXT);
			},
		]);
		const before = harness.session.messages;
		expect(JSON.stringify(before)).toContain(HISTORY_MARKER);

		const result = await harness.session.compact();

		expect(requests).toHaveLength(1);
		// The checkpoint's span is summarized again; the span it already replaced is not.
		expect(JSON.stringify(requests)).toContain(RETAINED_TEXT.trim());
		expect(JSON.stringify(requests)).not.toContain(ALREADY_SUMMARIZED_TEXT);
		expect(JSON.stringify(requests)).toContain(HISTORY_MARKER);
		expect(result.summary).toContain(SUMMARY_TEXT);
		expect(result.firstKeptEntryId).toBeUndefined();
		expect(result.details).toMatchObject({
			readFiles: ["src/old.ts", "src/retained.ts"],
			modifiedFiles: ["src/fix.ts"],
			summaryTokens: expect.any(Number),
			previousSummaryTokens: expect.any(Number),
			stageUsage: { history: expect.objectContaining({ totalTokens: expect.any(Number) }) },
		});
		// Nothing is retained: the summary is the entire context after the checkpoint.
		expect(harness.session.messages).toHaveLength(1);
		expect(harness.session.messages[0]).toMatchObject({ role: "compactionSummary", summary: result.summary });
		expect(harness.session.messages).toEqual(harness.sessionManager.buildSessionContext().messages);
		expect(harness.sessionManager.getEntries().filter((entry) => entry.type === "compaction")).toHaveLength(2);
	});

	// CP-02: validate the generated summary before the checkpoint, file metadata, or a previous summary can mask it.
	it.each(emptyContents)("rejects $name without replacing context or appending a checkpoint", async ({ content }) => {
		const harness = await seedSession();
		const before = captureSession(harness);
		const messages = harness.session.messages;
		const appendCompaction = vi.spyOn(harness.sessionManager, "appendCompaction");
		harness.setResponses([fauxAssistantMessage(content)]);

		await expect(harness.session.compact()).rejects.toThrow("Summarization failed: empty summary");

		expect(appendCompaction).not.toHaveBeenCalled();
		expectOnlyFailureDiagnosticAdded(harness, before);
		expect(harness.session.messages).toBe(messages);
		expect(JSON.stringify(harness.session.messages)).toContain(HISTORY_MARKER);
		expect(harness.faux.state.callCount).toBe(1);
		expect(harness.eventsOfType("summarization_retry_scheduled")).toHaveLength(0);
		expect(harness.eventsOfType("compaction_end").at(-1)).toMatchObject({
			result: undefined,
			aborted: false,
			willRetry: false,
			errorMessage: expect.stringContaining("empty summary"),
		});
	});

	// Without file metadata, an empty automatic summary previously left "" or only fixed boilerplate.
	it("keeps context after an empty automatic compaction", async () => {
		const harness = await createHarness({ settings: { compaction: {} } });
		harnesses.push(harness);
		harness.sessionManager.appendMessage({ role: "user", content: HISTORY_MARKER, timestamp: 1 });
		harness.sessionManager.appendMessage(fauxAssistantMessage("Investigated the original goal.", { timestamp: 2 }));
		harness.sessionManager.appendMessage({ role: "user", content: RETAINED_TEXT, timestamp: 3 });
		harness.session.agent.state.messages = harness.sessionManager.buildSessionContext().messages;
		const before = captureSession(harness);
		const messages = harness.session.messages;
		const appendCompaction = vi.spyOn(harness.sessionManager, "appendCompaction");
		harness.setResponses([fauxAssistantMessage([])]);
		const session = harness.session as unknown as {
			_runAutoCompaction(reason: "threshold", willRetry: boolean): Promise<boolean>;
		};

		await expect(session._runAutoCompaction("threshold", false)).resolves.toBe(false);

		expect(appendCompaction).not.toHaveBeenCalled();
		expectOnlyFailureDiagnosticAdded(harness, before);
		expect(harness.session.messages).toBe(messages);
		expect(harness.faux.state.callCount).toBe(1);
		expect(harness.eventsOfType("compaction_end").at(-1)).toMatchObject({
			reason: "threshold",
			result: undefined,
			aborted: false,
			willRetry: false,
			errorMessage: expect.stringContaining("empty summary"),
		});
	});

	it("persists a valid summary with file metadata", async () => {
		const harness = await seedSession();
		const text = ` \n${SUMMARY_TEXT}\n `;
		harness.setResponses([
			fauxAssistantMessage([
				{ type: "thinking", thinking: "This reasoning is not part of the summary." },
				{ type: "text", text },
			]),
		]);

		const result = await harness.session.compact();

		expect(result.summary).toContain(text);
		expect(result.summary).not.toContain("This reasoning is not part of the summary.");
		expect(result.summary).not.toContain("<read-files>");
		expect(result.summary).toContain("<modified-files>\nsrc/fix.ts\n</modified-files>");
		expect(result.usage!.totalTokens).toBeGreaterThan(0);
		expect(harness.faux.state.callCount).toBe(1);
		expect(harness.session.messages[0]).toMatchObject({ role: "compactionSummary", summary: result.summary });
		expect(harness.session.messages).toHaveLength(1);
		expect(harness.sessionManager.getEntries().filter((entry) => entry.type === "compaction")).toHaveLength(2);
	});

	it.each([
		{
			name: "partial length stop",
			response: fauxAssistantMessage("partial", { stopReason: "length" }),
			error: "generation hit the token cap",
		},
		{
			name: "empty length stop",
			response: fauxAssistantMessage([], { stopReason: "length" }),
			error: "generation hit the token cap",
		},
		{
			name: "provider error",
			response: fauxAssistantMessage([], { stopReason: "error", errorMessage: "insufficient_quota" }),
			error: "insufficient_quota",
		},
	])("preserves $name and the original context", async ({ response, error }) => {
		const harness = await seedSession();
		const before = captureSession(harness);
		// A length stop runs the applicable truncation ladder before it is reported.
		// On a non-reasoning model, thinking-off is skipped so only tight-target runs (2 calls).
		harness.setResponses(Array.from({ length: 4 }, () => response));

		await expect(harness.session.compact()).rejects.toThrow(error);

		expectOnlyFailureDiagnosticAdded(harness, before);
		expect(harness.faux.state.callCount).toBe(response.stopReason === "length" ? 2 : 1);
		expect(harness.eventsOfType("compaction_end").at(-1)).toMatchObject({
			result: undefined,
			aborted: false,
			errorMessage: expect.stringContaining(error),
		});
	});

	it("preserves cancellation when the aborted response has no text", async () => {
		const harness = await seedSession();
		const before = captureSession(harness);
		harness.setResponses([
			() => {
				harness.session.abortCompaction();
				return fauxAssistantMessage([], { stopReason: "aborted" });
			},
		]);

		await expect(harness.session.compact()).rejects.toThrow();

		expect(captureSession(harness)).toEqual(before);
		expect(harness.eventsOfType("compaction_end").at(-1)).toMatchObject({
			result: undefined,
			aborted: true,
			errorMessage: undefined,
		});
	});

	it("injects the persisted session transcript path into the rebuilt LLM summary without mutating summary text", async () => {
		const harness = await createHarness({
			sessionPersistence: true,
			settings: { compaction: { contextProjection: "off" } },
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("Initial answer.")]);
		await harness.session.prompt(HISTORY_MARKER);

		const sessionFile = harness.sessionManager.getSessionFile();
		expect(sessionFile).toBeTruthy();

		const nextTurnRequests: Context[] = [];
		harness.setResponses([
			fauxAssistantMessage(SUMMARY_TEXT),
			(context) => {
				nextTurnRequests.push(context);
				return fauxAssistantMessage("Resumed cleanly.");
			},
		]);
		const result = await harness.session.compact();
		expect(result.summary).not.toContain(sessionFile!);
		expect(contentText(convertToLlm(harness.session.messages)[0]!.content)).toContain(
			`read the full transcript at: ${sessionFile}`,
		);

		await harness.session.prompt("Continue.");
		expect(nextTurnRequests).toHaveLength(1);
		expect(contentText(nextTurnRequests[0]!.messages[0]!.content)).toContain(
			`read the full transcript at: ${sessionFile}`,
		);
	});
});
