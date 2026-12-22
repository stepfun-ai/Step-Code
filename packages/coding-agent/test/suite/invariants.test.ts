import type { Message } from "@step-harness/providers";
import { fauxAssistantMessage } from "@step-harness/providers";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "./harness.ts";
import { expectCustomMessagesMatchTranscript, expectRequestContinues } from "./invariants.ts";

const harnesses: Harness[] = [];

afterEach(() => {
	for (const harness of harnesses.splice(0)) harness.cleanup();
});

describe("expectRequestContinues", () => {
	it("accepts a request that extends the one before it", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const requests: Message[][] = [];
		harness.setResponses([
			(context) => {
				requests.push(structuredClone(context.messages));
				return fauxAssistantMessage("first");
			},
			(context) => {
				requests.push(structuredClone(context.messages));
				return fauxAssistantMessage("second");
			},
		]);
		await harness.session.prompt("First question.");
		await harness.session.prompt("Second question.");

		expect(requests).toHaveLength(2);
		expectRequestContinues(requests[0]!, requests[1]!);
	});

	it("rejects a request that rewrites a message it already sent", () => {
		const previous: Message[] = [
			{ role: "user", content: [{ type: "text", text: "Inspect the parser." }], timestamp: 1 },
		];
		const rewritten: Message[] = [
			{ role: "user", content: [{ type: "text", text: "Inspect something else." }], timestamp: 1 },
			{ role: "user", content: [{ type: "text", text: "Continue." }], timestamp: 2 },
		];
		expect(() => expectRequestContinues(previous, rewritten)).toThrow();
	});
});

describe("expectCustomMessagesMatchTranscript", () => {
	it("accepts a custom message the session recorded", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		await harness.session.sendCustomMessage(
			{ customType: "invariant", content: "recorded", display: false, details: { value: 1 } },
			{ triggerTurn: false },
		);
		expectCustomMessagesMatchTranscript(harness);
	});

	it("rejects a live message that no longer matches its entry", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		await harness.session.sendCustomMessage(
			{ customType: "invariant", content: "recorded", display: false, details: { value: 1 } },
			{ triggerTurn: false },
		);
		const live = harness.session.messages.find((message) => message.role === "custom");
		if (live?.role !== "custom") throw new Error("expected the session to hold the custom message");
		live.timestamp += 1;

		expect(() => expectCustomMessagesMatchTranscript(harness)).toThrow();
	});
});
