import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Context, fauxAssistantMessage, fauxToolCall } from "@step-harness/providers";
import { afterEach, describe, expect, it } from "vitest";
import {
	REPEAT_NOTICE_PREFIX,
	REPEAT_REFUSE_AFTER,
	registerRepeatToolCallNotice,
} from "../../src/features/repeat-tool-call.ts";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

const all: Harness[] = [];
afterEach(() => {
	for (const h of all.splice(0)) h.cleanup();
});

async function guardedHarness(sessionPersistence = false): Promise<Harness> {
	const h = await createHarness({
		sessionPersistence,
		extensionFactories: [{ name: "repeat-tool-call", factory: (pi) => registerRepeatToolCallNotice(pi) }],
	});
	all.push(h);
	await h.session.bindExtensions({});
	return h;
}

function toolResultTexts(h: Harness): string[] {
	return h.session.messages.filter((message) => message.role === "toolResult").map(getMessageText);
}

/** Every tool result as the session file records it, in order. */
function persistedToolResultTexts(h: Harness): string[] {
	const file = h.sessionManager.getSessionFile();
	if (!file) throw new Error("the session is not persisted");
	return readFileSync(file, "utf8")
		.split("\n")
		.filter((line) => line.includes('"toolResult"'))
		.map((line) => getMessageText(JSON.parse(line).message));
}

describe("repeated identical tool calls in a real session", () => {
	it("notices the repeat, refuses the batch, then ends the run", async () => {
		const h = await guardedHarness();
		writeFileSync(join(h.tempDir, "a.md"), "alpha");
		writeFileSync(join(h.tempDir, "b.md"), "beta");
		const requests: Context[] = [];
		const sameBatch = (context: Context) => {
			requests.push({ systemPrompt: context.systemPrompt, messages: structuredClone(context.messages) });
			return fauxAssistantMessage([fauxToolCall("read", { path: "a.md" }), fauxToolCall("read", { path: "b.md" })], {
				stopReason: "toolUse",
			});
		};
		// Responses past the final refusal are only requested if it failed to end the run.
		const extra = REPEAT_REFUSE_AFTER;
		h.setResponses([
			...Array.from({ length: extra + 2 }, () => sameBatch),
			() => fauxAssistantMessage("not reached"),
		]);

		await h.session.prompt("Check a.md and b.md.");

		expect(requests).toHaveLength(extra + 2);
		const results = toolResultTexts(h);
		expect(results).toHaveLength((extra + 2) * 2);
		const runs = Array.from({ length: extra + 2 }, (_, index) => results.slice(index * 2, index * 2 + 2));
		// The first two identical runs are ordinary; the third carries the notice.
		for (const text of [...runs[0]!, ...runs[1]!]) expect(text).not.toContain(REPEAT_NOTICE_PREFIX);
		for (const text of runs[2]!) expect(text).toContain("3 times in a row");
		// Every later request still shows it, because it lives in the transcript.
		expect(requests[3]!.messages.map(getMessageText).join("\n")).toContain("This read call has returned exactly");
		// The fourth issue is refused and the model gets another turn; the fifth ends the run.
		for (const text of runs[3]!) expect(text).toContain("Not run");
		for (const text of runs[4]!) expect(text).toContain("the run is stopped");
	});

	it("ends the run when the person stops a batch with an unknown sibling tool", async () => {
		const h = await createHarness({
			extensionFactories: [
				{
					name: "repeat-tool-call",
					factory: (pi) => registerRepeatToolCallNotice(pi, { clarify: async () => "stop" as const }),
				},
			],
		});
		all.push(h);
		await h.session.bindExtensions({});
		writeFileSync(join(h.tempDir, "a.md"), "alpha");
		const sameBatch = () =>
			fauxAssistantMessage([fauxToolCall("missing", {}), fauxToolCall("read", { path: "a.md" })], {
				stopReason: "toolUse",
			});
		h.setResponses([sameBatch, sameBatch, sameBatch, sameBatch, () => fauxAssistantMessage("not reached")]);

		await h.session.prompt("Check a.md.");

		const assistants = h.session.messages.filter((message) => message.role === "assistant");
		expect(assistants).toHaveLength(4);
		expect(assistants.some((message) => getMessageText(message).includes("not reached"))).toBe(false);
		expect(getMessageText(assistants.at(-1)!)).not.toContain("not reached");
	});

	it("keeps the notice in the persisted session file", async () => {
		const h = await guardedHarness(true);
		writeFileSync(join(h.tempDir, "a.md"), "alpha");
		const sameRead = () => fauxAssistantMessage([fauxToolCall("read", { path: "a.md" })], { stopReason: "toolUse" });
		h.setResponses([sameRead, sameRead, sameRead, () => fauxAssistantMessage("done")]);

		await h.session.prompt("Check a.md.");

		const persisted = persistedToolResultTexts(h);
		expect(persisted).toHaveLength(3);
		expect(persisted[2]).toContain(REPEAT_NOTICE_PREFIX);
	});

	it("leaves a poll alone while its output keeps changing", async () => {
		const h = await guardedHarness();
		let step = 0;
		h.setResponses([
			...Array.from({ length: 5 }, () => () => {
				step += 1;
				// A different file each time stands in for a log that keeps growing.
				return fauxAssistantMessage(
					[
						fauxToolCall("write", { path: "log.md", content: `line ${step}` }),
						fauxToolCall("read", { path: "log.md" }),
					],
					{ stopReason: "toolUse" },
				);
			}),
			() => fauxAssistantMessage("done"),
		]);

		await h.session.prompt("Watch the log.");

		const results = toolResultTexts(h);
		expect(results).toHaveLength(10);
		expect(results.some((text) => text.includes(REPEAT_NOTICE_PREFIX))).toBe(false);
	});
});
