import { describe, expect, it, vi } from "vitest";
import type { TUI } from "@step-harness/pi-tui";
import type { RuntimeContext } from "../src/ui/runtime/context.ts";
import { type DesktopNotification, notifyRunSettled } from "../src/ui/runtime/desktop-notification.ts";

interface FakeContextOptions {
	mode: "never" | "unfocused" | "always";
	focus: "focused" | "unfocused" | "unknown";
	sessionName?: string;
	lastMessage?: { role: "assistant"; stopReason: string; errorMessage?: string };
}

function createContext({ mode, focus, sessionName, lastMessage }: FakeContextOptions): RuntimeContext {
	return {
		settingsManager: { getTurnCompleteNotification: () => mode },
		ui: { getTerminalFocusState: () => focus } as unknown as TUI,
		session: { agent: { state: { messages: lastMessage ? [lastMessage] : [] } } },
		sessionManager: {
			getSessionName: () => sessionName,
			getCwd: () => "/home/me/step-harness",
		},
	} as unknown as RuntimeContext;
}

function collect(): { send: (notification: DesktopNotification) => void; sent: DesktopNotification[] } {
	const sent: DesktopNotification[] = [];
	return { sent, send: (notification) => sent.push(notification) };
}

describe("notifyRunSettled", () => {
	it("reads the mode and the focus from the live host", () => {
		const { sent, send } = collect();
		notifyRunSettled(
			createContext({ mode: "unfocused", focus: "unfocused" }),
			{ type: "agent_settled" },
			send,
		);

		expect(sent).toHaveLength(1);
		expect(sent[0]).toEqual({ title: "step - step-harness", body: "Ready for input" });
	});

	it("stays quiet while the terminal is focused, and when the mode is never", () => {
		const focused = collect();
		notifyRunSettled(createContext({ mode: "unfocused", focus: "focused" }), { type: "agent_settled" }, focused.send);
		expect(focused.sent).toHaveLength(0);

		const never = collect();
		notifyRunSettled(createContext({ mode: "never", focus: "unfocused" }), { type: "agent_settled" }, never.send);
		expect(never.sent).toHaveLength(0);
	});

	it("announces a focused terminal under always", () => {
		const { sent, send } = collect();
		notifyRunSettled(createContext({ mode: "always", focus: "focused" }), { type: "agent_settled" }, send);
		expect(sent).toHaveLength(1);
	});

	it("uses the session name when the session has one", () => {
		const { sent, send } = collect();
		notifyRunSettled(
			createContext({ mode: "always", focus: "focused", sessionName: "Fix login" }),
			{ type: "agent_settled" },
			send,
		);
		expect(sent[0]?.title).toBe("Fix login");
	});

	it("carries the failure reason into the body", () => {
		const { sent, send } = collect();
		notifyRunSettled(
			createContext({ mode: "always", focus: "focused" }),
			{
				type: "agent_settled",
				failure: { kind: "guard_stop", reason: "single_turn_loop", message: "Stopped repeating itself." },
			},
			send,
		);
		expect(sent[0]?.body).toBe("Run failed: Stopped repeating itself.");
	});

	it("does not announce a run the person stopped", () => {
		const { sent, send } = collect();
		notifyRunSettled(
			createContext({ mode: "always", focus: "unfocused" }),
			{ type: "agent_settled", aborted: true },
			send,
		);
		expect(sent).toHaveLength(0);
	});

	// The transcript, not the event, carries a provider error.
	it("announces a provider error the event does not carry", () => {
		const { sent, send } = collect();
		notifyRunSettled(
			createContext({
				mode: "always",
				focus: "focused",
				lastMessage: { role: "assistant", stopReason: "error", errorMessage: "502 Bad Gateway" },
			}),
			{ type: "agent_settled" },
			send,
		);
		expect(sent[0]?.body).toBe("Run failed: 502 Bad Gateway");
	});

	it("stays quiet when the last answer was itself aborted", () => {
		const { sent, send } = collect();
		notifyRunSettled(
			createContext({
				mode: "always",
				focus: "unfocused",
				lastMessage: { role: "assistant", stopReason: "aborted" },
			}),
			{ type: "agent_settled" },
			send,
		);
		expect(sent).toHaveLength(0);
	});
});
