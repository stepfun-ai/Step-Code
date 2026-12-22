import type { RequestPermissionRequest, RequestPermissionResponse } from "@agentclientprotocol/sdk";
import { describe, expect, it, vi } from "vitest";
import { createAcpExtensionUIContext } from "../src/modes/acp/ui-context.ts";

function rejectedPermission(): RequestPermissionResponse {
	return { outcome: { outcome: "cancelled" } };
}

describe("ACP extension UI context", () => {
	it("waits for pending updates and forwards the tool call id to request_permission", async () => {
		const events: string[] = [];
		const requestPermission = vi.fn(async (params: RequestPermissionRequest) => {
			events.push(`request:${params.toolCall.toolCallId}`);
			return { outcome: { outcome: "selected", optionId: "allow-once" } } as RequestPermissionResponse;
		});
		const ui = createAcpExtensionUIContext({
			sessionId: "session-1",
			drainUpdates: async () => {
				events.push("drain");
			},
			requestPermission,
			log: () => {},
		});
		const approved = await ui.confirm("Approve run_command [abcd1234]", "command", {
			toolCallId: "call-42",
			signal: new AbortController().signal,
		});
		expect(approved).toBe(true);
		expect(events).toEqual(["drain", "request:call-42"]);
		const params = requestPermission.mock.calls[0]![0];
		expect(params.sessionId).toBe("session-1");
		expect(params.toolCall.toolCallId).toBe("call-42");
		expect(params.options.map((option) => option.kind)).toEqual(["allow_once", "reject_once"]);
	});

	it("fails closed on reject, unknown option, abort, cancellation, and errors", async () => {
		const uiWith = (
			requestPermission: (
				params: RequestPermissionRequest,
				signal?: AbortSignal,
			) => Promise<RequestPermissionResponse>,
		) =>
			createAcpExtensionUIContext({
				sessionId: "s",
				drainUpdates: async () => {},
				requestPermission,
				log: () => {},
			});

		expect(
			await uiWith(async () => ({ outcome: { outcome: "selected", optionId: "reject-once" } })).confirm("t", "m"),
		).toBe(false);
		expect(
			await uiWith(async () => ({ outcome: { outcome: "selected", optionId: "other" } })).confirm("t", "m"),
		).toBe(false);
		expect(await uiWith(async () => rejectedPermission()).confirm("t", "m")).toBe(false);
		expect(
			await uiWith(async () => {
				throw new Error("transport down");
			}).confirm("t", "m"),
		).toBe(false);

		const aborted = new AbortController();
		aborted.abort();
		expect(await uiWith(async () => rejectedPermission()).confirm("t", "m", { signal: aborted.signal })).toBe(false);

		const controller = new AbortController();
		const pending = uiWith(
			() =>
				new Promise<RequestPermissionResponse>(() => {
					controller.abort();
				}),
		).confirm("t", "m", { signal: controller.signal });
		expect(await pending).toBe(false);
	});

	it("keeps non-confirm dialogs headless", async () => {
		const ui = createAcpExtensionUIContext({
			sessionId: "s",
			drainUpdates: async () => {},
			requestPermission: async () => rejectedPermission(),
			log: () => {},
		});
		expect(await ui.select("title", ["a"])).toBeUndefined();
		expect(await ui.input("title")).toBeUndefined();
		expect(await ui.editor("title")).toBeUndefined();
		expect(ui.setTheme("dark").success).toBe(false);
		expect(ui.getToolsExpanded()).toBe(false);
	});
});
