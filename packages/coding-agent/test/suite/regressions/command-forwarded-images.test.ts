import type { ImageContent } from "@step-harness/providers";
import { fauxAssistantMessage } from "@step-harness/providers";
import { expect, it } from "vitest";
import { createHarness } from "../harness.ts";

/**
 * A command that forwards the user's task (`/plan <task>`, `/goal <objective>`)
 * runs the turn through `sendUserMessage` or a triggered `sendMessage`. The
 * images the user attached to the command line belong to that input: they used
 * to reach the model only when the command was submitted as a prompt edit, while
 * the same input sent normally lost them.
 */

const IMAGE: ImageContent = { type: "image", mimeType: "image/png", data: "aGVsbG8=" };

type Captured = Array<{ role: string; content: unknown }>;

function imageCount(messages: Captured): number {
	return messages
		.filter((message) => message.role === "user" && Array.isArray(message.content))
		.flatMap((message) => message.content as Array<{ type: string }>)
		.filter((part) => part.type === "image").length;
}

function textOf(message: { content: unknown }): string {
	if (typeof message.content === "string") return message.content;
	return (message.content as Array<{ type: string; text?: string }>)
		.filter((part) => part.type === "text")
		.map((part) => part.text ?? "")
		.join("");
}

async function forwardingHarness() {
	return createHarness({
		extensionFactories: [
			(pi) => {
				pi.registerCommand("forward-user", {
					handler: async (args) => {
						pi.sendUserMessage(args);
					},
				});
				pi.registerCommand("forward-custom", {
					handler: async () => {
						pi.sendMessage(
							{ customType: "forwarded-task", content: "hidden kickoff", display: false },
							{
								triggerTurn: true,
							},
						);
					},
				});
				pi.registerCommand("forward-own-image", {
					handler: async (args) => {
						pi.sendUserMessage([
							{ type: "text", text: args },
							{ ...IMAGE, data: "b3du" },
						]);
					},
				});
			},
		],
	});
}

it("a command forwarding the task with sendUserMessage carries the command line's images", async () => {
	const harness = await forwardingHarness();
	try {
		let seen: Captured = [];
		harness.setResponses([
			(context) => {
				seen = context.messages as Captured;
				return fauxAssistantMessage("ok");
			},
		]);
		await harness.session.prompt("/forward-user describe the screenshot", { images: [IMAGE] });
		expect(imageCount(seen)).toBe(1);
		expect(seen.map(textOf)).toContain("describe the screenshot");
	} finally {
		harness.cleanup();
	}
});

it("a command starting a turn with a triggered sendMessage keeps the images as the user's task", async () => {
	const harness = await forwardingHarness();
	try {
		let seen: Captured = [];
		harness.setResponses([
			(context) => {
				seen = context.messages as Captured;
				return fauxAssistantMessage("ok");
			},
		]);
		await harness.session.prompt("/forward-custom inspect this image", { images: [IMAGE] });
		expect(imageCount(seen)).toBe(1);
		// The images become the user's own message, followed by the command's message
		// (custom messages also reach the model with the user role).
		const task = seen.findIndex((message) => textOf(message) === "inspect this image");
		expect(task).toBeGreaterThanOrEqual(0);
		expect(imageCount([seen[task]!])).toBe(1);
		expect(task).toBeLessThan(seen.findIndex((message) => textOf(message).includes("hidden kickoff")));
	} finally {
		harness.cleanup();
	}
});

it("an explicit image from the handler wins, and the command line's images are not added twice", async () => {
	const harness = await forwardingHarness();
	try {
		let seen: Captured = [];
		harness.setResponses([
			(context) => {
				seen = context.messages as Captured;
				return fauxAssistantMessage("ok");
			},
		]);
		await harness.session.prompt("/forward-own-image look", { images: [IMAGE] });
		expect(imageCount(seen)).toBe(1);
	} finally {
		harness.cleanup();
	}
});

it("a command without images forwards text only", async () => {
	const harness = await forwardingHarness();
	try {
		let seen: Captured = [];
		harness.setResponses([
			(context) => {
				seen = context.messages as Captured;
				return fauxAssistantMessage("ok");
			},
		]);
		await harness.session.prompt("/forward-custom no picture");
		expect(imageCount(seen)).toBe(0);
		// No extra task message is invented when there is nothing to carry.
		expect(seen.map(textOf)).not.toContain("no picture");
	} finally {
		harness.cleanup();
	}
});

it("editing a prompt into a forwarding command carries the edit's images the same way", async () => {
	const harness = await forwardingHarness();
	try {
		harness.setResponses([() => fauxAssistantMessage("old answer")]);
		await harness.session.prompt("old prompt");
		const target = harness.sessionManager
			.getBranch()
			.find((entry) => entry.type === "message" && entry.message.role === "user")!;
		let seen: Captured = [];
		harness.setResponses([
			(context) => {
				seen = context.messages as Captured;
				return fauxAssistantMessage("new answer");
			},
		]);
		await harness.session.rewritePrompt(target.id, "/forward-custom inspect this image", { images: [IMAGE] });
		expect(imageCount(seen)).toBe(1);
		expect(seen.map(textOf)).not.toContain("old prompt");
	} finally {
		harness.cleanup();
	}
});
