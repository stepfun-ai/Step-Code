import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage } from "@step-harness/providers";
import type { Message } from "@step-harness/providers/compat";
import { expect, it } from "vitest";
import { createHarness, getAssistantTexts, getUserTexts } from "../harness.ts";

/** A tool call pair as the session records it: the assistant call, then its result. */
function appendToolCall(
	harness: Awaited<ReturnType<typeof createHarness>>,
	turn: { path: string; patch?: string; untracked?: string; created?: boolean },
): void {
	const id = `call-${Math.random().toString(36).slice(2)}`;
	harness.sessionManager.appendMessage({
		role: "assistant",
		content: [{ type: "toolCall", id, name: turn.untracked ? "write_file" : "edit", arguments: { path: turn.path } }],
		timestamp: Date.now(),
	} as unknown as Message);
	harness.sessionManager.appendMessage({
		role: "toolResult",
		toolCallId: id,
		toolName: turn.untracked ? "write_file" : "edit",
		content: [{ type: "text", text: "ok" }],
		details: turn.untracked
			? { untracked: turn.untracked }
			: { patch: turn.patch, ...(turn.created ? { created: true } : {}) },
		timestamp: Date.now(),
		isError: false,
	} as unknown as Message);
}

/** A tool result for a tool that can write files without recording what it wrote. */
function appendOpaqueCall(
	harness: Awaited<ReturnType<typeof createHarness>>,
	toolName: string,
	details: Record<string, unknown>,
): void {
	const id = `opaque-${Math.random().toString(36).slice(2)}`;
	harness.sessionManager.appendMessage({
		role: "assistant",
		content: [{ type: "toolCall", id, name: toolName, arguments: {} }],
		timestamp: Date.now(),
	} as unknown as Message);
	harness.sessionManager.appendMessage({
		role: "toolResult",
		toolCallId: id,
		toolName,
		content: [{ type: "text", text: "ok" }],
		details,
		timestamp: Date.now(),
		isError: false,
	} as unknown as Message);
}

it("undoes the latest turn, keeps earlier history and restores the typed prompt", async () => {
	const harness = await createHarness({ sessionPersistence: true });
	try {
		harness.setResponses([() => fauxAssistantMessage("first answer"), () => fauxAssistantMessage("second answer")]);
		await harness.session.prompt("first prompt");
		await harness.session.prompt("second prompt");
		const result = await (async () => {
			const preview = await harness.session.beginUndo();
			expect(preview.text).toBe("second prompt");
			expect(preview.files).toEqual([]);
			return harness.session.commitUndo("conversation");
		})();
		expect(result.text).toBe("second prompt");
		expect(result.replayed).toBe(false);
		expect(getUserTexts(harness)).toEqual(["first prompt"]);
		expect(getAssistantTexts(harness)).toEqual(["first answer"]);
		// The old records stay on disk; only the active path moved.
		expect(readFileSync(harness.session.sessionFile!, "utf8")).toContain("second prompt");
		// A committed but unacknowledged undo replays instead of undoing again.
		const pending = await harness.session.resolvePendingUndo();
		expect(pending?.operationId).toBe(result.operationId);
		harness.session.ackPromptUndo(result.operationId);
		expect(await harness.session.resolvePendingUndo()).toBeUndefined();
		// The next undo targets the turn before it.
		const next = await harness.session.beginUndo();
		expect(next.text).toBe("first prompt");
		harness.session.cancelUndo();
	} finally {
		harness.cleanup();
	}
});

it("restores prompt-input instead of the expanded message text", async () => {
	const harness = await createHarness();
	try {
		const entryId = harness.sessionManager.appendMessage({
			role: "user",
			content: "the skill's whole instructions",
			timestamp: Date.now(),
		} as unknown as Message);
		harness.sessionManager.appendCustomEntry("prompt-input", { entryId, text: "/skill:demo fix it" });
		const preview = await harness.session.beginUndo();
		expect(preview.text).toBe("/skill:demo fix it");
		const result = await harness.session.commitUndo("conversation");
		expect(result.text).toBe("/skill:demo fix it");
		expect(getUserTexts(harness)).toEqual([]);
	} finally {
		harness.cleanup();
	}
});

it("reverts the turn's tracked files only when asked to", async () => {
	const harness = await createHarness({ sessionPersistence: true });
	try {
		const file = join(harness.tempDir, "a.txt");
		writeFileSync(file, "hello world\n");
		const entryId = harness.sessionManager.appendMessage({
			role: "user",
			content: "edit a",
			timestamp: Date.now(),
		} as unknown as Message);
		appendToolCall(harness, { path: "a.txt", patch: "@@ -1,1 +1,1 @@\n-hello\n+hello world\n" });
		const preview = await harness.session.beginUndo();
		expect(preview.entryId).toBe(entryId);
		expect(preview.files).toEqual([{ path: "a.txt", created: false }]);
		expect(preview.blocked).toEqual([]);
		const result = await harness.session.commitUndo("files");
		expect(result.files).toEqual([file]);
		expect(readFileSync(file, "utf8")).toBe("hello\n");
		// The file journal is on the branch, so a crash after the cut is recoverable.
		const undoEntries = harness.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "custom" && entry.customType === "prompt-undo");
		expect(undoEntries).toHaveLength(1);
	} finally {
		harness.cleanup();
	}
});

it("leaves every file and the branch alone when a write cannot be reverted", async () => {
	const harness = await createHarness();
	try {
		const file = join(harness.tempDir, "b.bin");
		writeFileSync(file, "binary");
		harness.sessionManager.appendMessage({
			role: "user",
			content: "write b",
			timestamp: Date.now(),
		} as unknown as Message);
		appendToolCall(harness, { path: "b.bin", untracked: "binary" });
		const preview = await harness.session.beginUndo();
		expect(preview.files).toEqual([]);
		expect(preview.blocked).toEqual([{ path: "b.bin", reason: "binary" }]);
		await expect(harness.session.commitUndo("files")).rejects.toMatchObject({ code: "untracked" });
		expect(readFileSync(file, "utf8")).toBe("binary");
		const branch = harness.sessionManager.getBranch();
		expect(branch.filter((entry) => entry.type === "message" && entry.message.role === "user")).toHaveLength(1);
	} finally {
		harness.cleanup();
	}
});

it("refuses file rollback when the turn ran a command or another agent", async () => {
	const harness = await createHarness();
	try {
		// A tracked edit plus a command that wrote somewhere nobody recorded.
		const tracked = join(harness.tempDir, "tracked.txt");
		writeFileSync(tracked, "after\n");
		harness.sessionManager.appendMessage({
			role: "user",
			content: "edit and run",
			timestamp: Date.now(),
		} as unknown as Message);
		appendToolCall(harness, { path: "tracked.txt", patch: "@@ -1,1 +1,1 @@\n-before\n+after\n" });
		appendOpaqueCall(harness, "run_command", { execution: { exitCode: 0 } });
		const preview = await harness.session.beginUndo();
		expect(preview.files).toEqual([{ path: "tracked.txt", created: false }]);
		expect(preview.blocked).toEqual([{ path: "run_command", reason: "unrecorded" }]);
		await expect(harness.session.commitUndo("files")).rejects.toMatchObject({ code: "untracked" });
		// Nothing was written and the branch was not cut.
		expect(readFileSync(tracked, "utf8")).toBe("after\n");
		const users = harness.sessionManager
			.getBranch()
			.filter((entry) => entry.type === "message" && entry.message.role === "user");
		expect(users).toHaveLength(1);
	} finally {
		harness.cleanup();
	}
});

it("refuses file rollback for an embedded then_run under a tracked edit", async () => {
	const harness = await createHarness();
	try {
		const tracked = join(harness.tempDir, "then.txt");
		writeFileSync(tracked, "after\n");
		harness.sessionManager.appendMessage({
			role: "user",
			content: "edit then run",
			timestamp: Date.now(),
		} as unknown as Message);
		const id = "call-then-run";
		harness.sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "toolCall", id, name: "edit_file", arguments: { path: "then.txt" } }],
			timestamp: Date.now(),
		} as unknown as Message);
		harness.sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: id,
			toolName: "edit_file",
			content: [{ type: "text", text: "ok" }],
			details: {
				patch: "@@ -1,1 +1,1 @@\n-before\n+after\n",
				thenRun: { execution: { exitCode: 0 } },
			},
			timestamp: Date.now(),
			isError: false,
		} as unknown as Message);
		const preview = await harness.session.beginUndo();
		expect(preview.blocked).toEqual([{ path: "edit_file", reason: "unrecorded" }]);
		await expect(harness.session.commitUndo("files")).rejects.toMatchObject({ code: "untracked" });
		expect(readFileSync(tracked, "utf8")).toBe("after\n");
	} finally {
		harness.cleanup();
	}
});

it("treats an MCP or plugin tool as an unrecorded write", async () => {
	const harness = await createHarness();
	try {
		harness.sessionManager.appendMessage({
			role: "user",
			content: "call the server",
			timestamp: Date.now(),
		} as unknown as Message);
		appendOpaqueCall(harness, "github__create_issue", {});
		appendOpaqueCall(harness, "steppage__deploy", {});
		// A read-only tool in the same turn does not make the turn safe.
		appendOpaqueCall(harness, "read_file", {});
		const preview = await harness.session.beginUndo();
		expect(preview.blocked.map((entry) => entry.path)).toEqual(["github__create_issue", "steppage__deploy"]);
		await expect(harness.session.commitUndo("files")).rejects.toMatchObject({ code: "untracked" });
	} finally {
		harness.cleanup();
	}
});

it("lets a turn of read-only tools choose the file scope", async () => {
	const harness = await createHarness();
	try {
		const file = join(harness.tempDir, "ro.txt");
		writeFileSync(file, "after\n");
		harness.sessionManager.appendMessage({
			role: "user",
			content: "read then edit",
			timestamp: Date.now(),
		} as unknown as Message);
		appendOpaqueCall(harness, "read_file", {});
		appendToolCall(harness, { path: "ro.txt", patch: "@@ -1,1 +1,1 @@\n-before\n+after\n" });
		const preview = await harness.session.beginUndo();
		expect(preview.blocked).toEqual([]);
		await harness.session.commitUndo("files");
		expect(readFileSync(file, "utf8")).toBe("before\n");
	} finally {
		harness.cleanup();
	}
});

it("finishes an undo whose committed marker never landed", async () => {
	const harness = await createHarness({ sessionPersistence: true });
	try {
		const file = join(harness.tempDir, "c.txt");
		writeFileSync(file, "after\n");
		harness.sessionManager.appendMessage({
			role: "user",
			content: "touch c",
			timestamp: Date.now(),
		} as unknown as Message);
		harness.sessionManager.appendCustomEntry("prompt-undo", {
			operationId: "op-1",
			entryId: "entry-1",
			scope: "files",
			text: "touch c",
			previousLeafId: null,
			files: [{ path: file, content: "before\n" }],
		});
		const pending = await harness.session.resolvePendingUndo();
		expect(pending?.operationId).toBe("op-1");
		expect(readFileSync(file, "utf8")).toBe("before\n");
		const committed = harness.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "custom" && entry.customType === "prompt-undo-committed");
		expect(committed).toHaveLength(1);
	} finally {
		harness.cleanup();
	}
});
