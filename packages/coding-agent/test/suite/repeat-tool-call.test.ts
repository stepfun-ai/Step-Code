import { type Context, fauxAssistantMessage, fauxToolCall } from "@step-harness/providers";
import { afterEach, describe, expect, it } from "vitest";
import { REPEAT_TOOL_CALL_NOTICE, registerRepeatToolCallNotice } from "../../src/features/repeat-tool-call.ts";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

const all: Harness[] = [];
afterEach(() => {
	for (const h of all.splice(0)) h.cleanup();
});

function notices(context: Context): string[] {
	return context.messages.map(getMessageText).filter((text) => text.startsWith("[Step runtime notice]"));
}

describe("repeated identical tool calls in a real session", () => {
	it("tells the model once, in the request only", async () => {
		const h = await createHarness({
			extensionFactories: [{ name: "repeat-tool-call", factory: (pi) => registerRepeatToolCallNotice(pi) }],
		});
		all.push(h);
		await h.session.bindExtensions({});

		const requests: Context[] = [];
		const capture = (context: Context) => {
			requests.push({ systemPrompt: context.systemPrompt, messages: structuredClone(context.messages) });
			return fauxAssistantMessage(fauxToolCall("write", { path: "notes.md", content: "same" }), {
				stopReason: "toolUse",
			});
		};
		h.setResponses([
			capture,
			capture,
			capture,
			(context) => {
				capture(context);
				return fauxAssistantMessage("Stopped: the file already holds that content.");
			},
		]);

		await h.session.prompt("Write notes.md.");

		// The third identical successful write reaches the reminder limit, so the
		// request after it carries the notice — and earlier requests do not.
		for (const request of requests.slice(0, 3)) expect(notices(request)).toEqual([]);
		const withNotice = requests.filter((context) => notices(context).length > 0);
		expect(withNotice).toHaveLength(1);
		expect(notices(withNotice[0]!)[0]).toContain("write");
		expect(notices(withNotice[0]!)[0]).toContain("changes nothing");

		// It is a request view: the transcript keeps only real messages.
		expect(
			h.session.messages.some(
				(message) => message.role === "custom" && message.customType === REPEAT_TOOL_CALL_NOTICE,
			),
		).toBe(false);
	});

	it("says nothing when the arguments differ", async () => {
		const h = await createHarness({
			extensionFactories: [{ name: "repeat-tool-call", factory: (pi) => registerRepeatToolCallNotice(pi) }],
		});
		all.push(h);
		await h.session.bindExtensions({});

		const requests: Context[] = [];
		let step = 0;
		const capture = (context: Context) => {
			requests.push({ systemPrompt: context.systemPrompt, messages: structuredClone(context.messages) });
			step += 1;
			return step <= 3
				? fauxAssistantMessage(fauxToolCall("read", { path: `file-${step}.md` }), { stopReason: "toolUse" })
				: fauxAssistantMessage("Done reading distinct files.");
		};
		h.setResponses([capture, capture, capture, capture]);

		await h.session.prompt("Read three different files.");

		expect(requests.some((context) => notices(context).length > 0)).toBe(false);
	});
});
