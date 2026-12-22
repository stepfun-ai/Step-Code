import { describe, expect, it, vi } from "vitest";
import { wireSubmitHandler } from "../src/ui/runtime/input-dispatch.ts";
import type { RuntimeContext } from "../src/ui/runtime/context.ts";

/** Only the members the submit router touches; it is a pure dispatcher over the context. */
function context(): {
	run: (text: string) => Promise<void>;
	undo: ReturnType<typeof vi.fn>;
	text: { value: string };
	errors: string[];
	sent: string[];
} {
	let submit: ((text: string) => Promise<void>) | undefined;
	const text = { value: "" };
	const errors: string[] = [];
	const sent: string[] = [];
	const undo = vi.fn(async () => {});
	const ctx = {
		editor: {
			setText: (value: string) => {
				text.value = value;
			},
			addToHistory: () => {},
		},
		defaultEditor: {
			set onSubmit(handler: (value: string) => Promise<void>) {
				submit = handler;
			},
		},
		handleUndoCommand: undo,
		showError: (message: string) => errors.push(message),
		getUnknownSlashCommandName: () => undefined,
		onInputCallback: (value: string) => sent.push(value),
		pendingUserInputs: [],
		isBashMode: false,
		isBashExcluded: false,
		updateEditorBorderColor: () => {},
		flushPendingBashComponents: () => {},
		session: { isCompacting: false, isStreaming: false },
		stepWelcome: undefined,
	} as unknown as RuntimeContext;
	wireSubmitHandler(ctx);
	return {
		run: async (value: string) => {
			if (!submit) throw new Error("the submit handler was not registered");
			await submit(value);
		},
		undo,
		text,
		errors,
		sent,
	};
}

describe("/undo in the CLI submit router", () => {
	it("runs the undo handler and clears the prompt", async () => {
		const harness = context();
		await harness.run("/undo");
		expect(harness.undo).toHaveBeenCalledTimes(1);
		expect(harness.text.value).toBe("");
		expect(harness.errors).toEqual([]);
	});

	it("refuses arguments without sending the line to the model", async () => {
		const harness = context();
		await harness.run("/undo latest");
		expect(harness.undo).not.toHaveBeenCalled();
		expect(harness.errors).toEqual(["Usage: /undo"]);
		expect(harness.text.value).toBe("/undo latest");
		expect(harness.sent).toEqual([]);
	});

	it("does not treat a longer word as the command", async () => {
		const harness = context();
		await harness.run("/undoes");
		expect(harness.undo).not.toHaveBeenCalled();
		expect(harness.sent).toEqual(["/undoes"]);
	});

	it("runs the command the slash menu inserts, with its trailing space", async () => {
		const harness = context();
		await harness.run("/undo ");
		expect(harness.undo).toHaveBeenCalledTimes(1);
		expect(harness.errors).toEqual([]);
	});
});
