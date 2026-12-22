import { fauxAssistantMessage, fauxText } from "@step-harness/providers";
import { describe, expect, it, vi } from "vitest";
import type { ExtensionAPI, ExtensionContext } from "../src/core/extensions/types.ts";
import { RepeatGuardCoordinator } from "../src/features/repeat-guard.ts";

const loopText = Array.from({ length: 600 }, () => "same line").join("\n");

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

describe("RepeatGuardCoordinator decision lifetime", () => {
	it("does not let an old decision finally clear a newer pending decision", async () => {
		const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
		const pi = {
			on(event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) {
				const list = handlers.get(event) ?? [];
				list.push(handler);
				handlers.set(event, list);
			},
		} as unknown as ExtensionAPI;
		const coordinator = new RepeatGuardCoordinator(pi, {
			toolEnabled: () => false,
			reasoningEnabled: () => false,
			singleTurnEnabled: () => true,
		});
		const first = deferred<{ answers: unknown[]; cancelled: boolean }>();
		const second = deferred<{ answers: unknown[]; cancelled: boolean }>();
		const clarify = vi
			.fn()
			.mockImplementationOnce(() => first.promise)
			.mockImplementationOnce(() => second.promise);
		const ctx = {
			hasUI: true,
			mode: "rpc",
			signal: undefined,
			ui: { clarify },
			isTaskStopped: () => false,
			stopTask: vi.fn(),
			registerAutomaticTurnGuard: () => () => {},
		} as unknown as ExtensionContext;
		const fire = async (name: string, event: unknown = {}) => {
			for (const handler of handlers.get(name) ?? []) await handler(event, ctx);
		};

		await fire("message_end", { message: fauxAssistantMessage(fauxText(loopText)) });
		const firstDecision = coordinator.decide("first", ctx);
		await vi.waitFor(() => expect(clarify).toHaveBeenCalledTimes(1));

		await fire("model_select", {});
		await fire("message_end", { message: fauxAssistantMessage(fauxText(loopText)) });
		const secondDecision = coordinator.decide("second", ctx);
		await vi.waitFor(() => expect(clarify).toHaveBeenCalledTimes(2));

		first.resolve({ answers: [], cancelled: true });
		await firstDecision;
		const internals = coordinator as unknown as { pendingDecision?: Promise<unknown> };
		expect(internals.pendingDecision).toBe(secondDecision);

		second.resolve({
			answers: [{ id: "repeat-single-turn", value: "continue", label: "continue", wasCustom: false, index: 1 }],
			cancelled: false,
		});
		await secondDecision;
		expect(internals.pendingDecision).toBeUndefined();
	});
});
