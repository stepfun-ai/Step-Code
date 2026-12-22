import { fauxAssistantMessage, fauxThinking } from "@step-harness/providers";
import { describe, expect, it } from "vitest";
import { RepeatReasoningGuard } from "../src/features/repeat-reasoning.ts";

const thinking = "same reasoning ".repeat(32);

function assistant(text = thinking): ReturnType<typeof fauxAssistantMessage> {
	return fauxAssistantMessage(fauxThinking(text));
}

describe("RepeatReasoningGuard", () => {
	it("notices on the third exact match and decides on the fourth", () => {
		const guard = new RepeatReasoningGuard();
		expect(guard.finish(assistant()).decision).toBeUndefined();
		expect(guard.finish(assistant()).decision).toBeUndefined();
		const third = guard.finish(assistant());
		expect(third.decision).toBeUndefined();
		expect(third.notice).toContain("3 times");
		expect(guard.getNotice()).toContain("3 times");
		expect(guard.finish(assistant()).decision).toEqual({ times: 4, progress: "no_progress" });
		expect(guard.getNotice()).toBeUndefined();
	});

	it("resets on different, short, or missing reasoning", () => {
		const guard = new RepeatReasoningGuard();
		guard.finish(assistant());
		guard.finish(assistant());
		guard.finish(assistant("different ".repeat(40)));
		expect(guard.finish(assistant()).decision).toBeUndefined();
		guard.reset();
		guard.finish(assistant("short"));
		expect(guard.finish(assistant()).decision).toBeUndefined();
		guard.reset();
		guard.finish(fauxAssistantMessage("visible only"));
		expect(guard.finish(assistant()).decision).toBeUndefined();
	});

	it("treats new output and structured changes as progress", () => {
		const guard = new RepeatReasoningGuard();
		for (let index = 0; index < 3; index++) guard.finish(assistant());
		guard.observeToolResult({
			toolName: "read_file",
			content: [{ type: "text", text: "new evidence" }],
			isError: false,
			details: undefined,
		});
		expect(guard.finish(assistant()).decision).toEqual({ times: 4, progress: "progress" });

		guard.reset();
		for (let index = 0; index < 3; index++) guard.finish(assistant());
		guard.observeToolResult({
			toolName: "write_file",
			content: [{ type: "text", text: "same receipt" }],
			isError: false,
			details: { changed: true },
		});
		expect(guard.finish(assistant()).decision).toEqual({ times: 4, progress: "progress" });
	});

	it("keeps shell progress unknown and repeated read-only output stagnant", () => {
		const guard = new RepeatReasoningGuard();
		guard.finish(assistant());
		guard.observeToolResult({
			toolName: "run_command",
			content: [{ type: "text", text: "same output" }],
			isError: false,
			details: { execution: { exitCode: 0 } },
		});
		for (let index = 0; index < 2; index++) guard.finish(assistant());
		guard.observeToolResult({
			toolName: "run_command",
			content: [{ type: "text", text: "same output" }],
			isError: false,
			details: { execution: { exitCode: 0 } },
		});
		expect(guard.finish(assistant()).decision).toEqual({ times: 4, progress: "unknown" });

		guard.reset();
		guard.finish(assistant());
		guard.observeToolResult({
			toolName: "read_file",
			content: [{ type: "text", text: "same output" }],
			isError: false,
			details: undefined,
		});
		guard.finish(assistant());
		guard.observeToolResult({
			toolName: "read_file",
			content: [{ type: "text", text: "same output" }],
			isError: false,
			details: undefined,
		});
		guard.finish(assistant());
		guard.observeToolResult({
			toolName: "read_file",
			content: [{ type: "text", text: "same output" }],
			isError: false,
			details: undefined,
		});
		expect(guard.finish(assistant()).decision).toEqual({ times: 4, progress: "no_progress" });
	});

	it("bounds tracked outputs and degrades a long progress streak to unknown", () => {
		const guard = new RepeatReasoningGuard();
		guard.finish(assistant());
		for (let index = 0; index < 600; index++) {
			guard.observeToolResult({
				toolName: "read_file",
				content: [{ type: "text", text: `output-${index}` }],
				isError: false,
				details: undefined,
			});
		}
		expect(guard.finish(assistant()).decision).toBeUndefined();
		expect(guard.finish(assistant()).decision).toBeUndefined();
		expect(guard.finish(assistant()).decision).toEqual({ times: 4, progress: "unknown" });
	});

	it("does not count incomplete replies and keeps the pending notice", () => {
		const guard = new RepeatReasoningGuard();
		guard.finish(assistant());
		guard.finish(assistant());
		expect(guard.finish(assistant()).notice).toContain("3 times");
		expect(
			guard.finish(fauxAssistantMessage(fauxThinking(thinking), { stopReason: "length" })).decision,
		).toBeUndefined();
		expect(guard.getNotice()).toContain("3 times");
		expect(guard.finish(assistant()).decision).toEqual({ times: 4, progress: "no_progress" });
	});

	it("includes redacted block boundaries in the fingerprint", () => {
		const guard = new RepeatReasoningGuard();
		const first = fauxAssistantMessage([
			fauxThinking(thinking),
			{ type: "thinking", thinking: "[redacted]", redacted: true },
		]);
		const second = fauxAssistantMessage([
			fauxThinking(thinking),
			{ type: "thinking", thinking: "[redacted]", redacted: true },
			{ type: "thinking", thinking: "[redacted]", redacted: true },
		]);
		guard.finish(first);
		guard.finish(first);
		guard.finish(first);
		guard.finish(second);
		expect(guard.finish(first).decision).toBeUndefined();
	});
});
