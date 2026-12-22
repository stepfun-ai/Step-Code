/**
 * Minimal ACP agent used by the subagent ACP runner tests.
 *
 * Behaviour is selected with FAKE_ACP_MODE:
 * - normal (default): thought/text/tool/usage updates, then end_turn
 * - permission: asks the client for permission and echoes allow/deny in the text
 * - refusal | max-tokens | error | new-error | initialize-error
 * - exit: exits with code 7 while handling the prompt
 * - exit-immediately: exits before speaking the protocol
 * - hang: waits for session/cancel before returning cancelled
 * - slow: delays 500ms before answering end_turn
 */
import { Readable, Writable } from "node:stream";
import {
	agent as createAgentApp,
	methods,
	ndJsonStream,
	PROTOCOL_VERSION,
	RequestError,
} from "@agentclientprotocol/sdk";

const mode = process.env.FAKE_ACP_MODE ?? "normal";

if (mode === "exit-immediately") process.exit(4);

let cancelled = false;
const cancelListeners = new Set();
const waitForCancel = () =>
	new Promise((resolve) => {
		if (cancelled) resolve();
		else cancelListeners.add(resolve);
	});

const app = createAgentApp({ name: "fake-acp-agent" })
	.onRequest(methods.agent.initialize, async () => {
		if (mode === "initialize-error") {
			throw RequestError.internalError(undefined, "initialize failed");
		}
		return {
			protocolVersion: PROTOCOL_VERSION,
			agentInfo: { name: "fake-acp-agent", version: "1.0.0" },
			agentCapabilities: {
				promptCapabilities: { image: false, audio: false, embeddedContext: false },
				sessionCapabilities: { close: {} },
			},
			authMethods: [],
		};
	})
	.onRequest(methods.agent.session.new, async () => {
		if (mode === "new-error") {
			throw RequestError.invalidParams(undefined, "cannot create session");
		}
		return { sessionId: "fake-session-1", configOptions: [] };
	})
	.onRequest(methods.agent.session.close, async () => ({}))
	.onNotification(methods.agent.session.cancel, async () => {
		cancelled = true;
		for (const listener of [...cancelListeners]) listener();
		cancelListeners.clear();
	})
	.onRequest(methods.agent.session.prompt, async ({ params, client }) => {
		const sessionId = params.sessionId;
		const notify = (update) => client.notify(methods.client.session.update, { sessionId, update });
		if (mode === "exit") {
			process.exit(7);
		}
		if (mode === "hang") {
			await waitForCancel();
			return { stopReason: "cancelled" };
		}
		if (mode === "slow") {
			await new Promise((resolve) => setTimeout(resolve, 500));
			await notify({
				sessionUpdate: "agent_message_chunk",
				messageId: "m1",
				content: { type: "text", text: "SLOW_DONE" },
			});
			return { stopReason: "end_turn" };
		}
		if (mode === "refusal") return { stopReason: "refusal" };
		if (mode === "max-tokens") return { stopReason: "max_tokens" };
		if (mode === "error") {
			throw RequestError.internalError(undefined, "prompt failed");
		}
		if (mode === "permission") {
			await notify({
				sessionUpdate: "tool_call",
				toolCallId: "call-1",
				title: "write_file",
				kind: "edit",
				status: "in_progress",
				rawInput: { path: "a.txt" },
			});
			const response = await client.request(methods.client.session.requestPermission, {
				sessionId,
				toolCall: { toolCallId: "call-1", title: "write_file", kind: "edit", status: "pending" },
				options: [
					{ optionId: "allow-once", name: "Allow once", kind: "allow_once" },
					{ optionId: "reject-once", name: "Reject", kind: "reject_once" },
				],
			});
			const allowed =
				response.outcome.outcome === "selected" && response.outcome.optionId === "allow-once";
			await notify({
				sessionUpdate: "tool_call_update",
				toolCallId: "call-1",
				status: allowed ? "completed" : "failed",
				content: [{ type: "content", content: { type: "text", text: allowed ? "ALLOWED" : "DENIED" } }],
			});
			await notify({
				sessionUpdate: "agent_message_chunk",
				messageId: "m1",
				content: { type: "text", text: allowed ? "ALLOW" : "DENY" },
			});
			return { stopReason: "end_turn" };
		}
		await notify({
			sessionUpdate: "agent_thought_chunk",
			messageId: "m1",
			content: { type: "text", text: "thinking..." },
		});
		await notify({
			sessionUpdate: "agent_message_chunk",
			messageId: "m1",
			content: { type: "text", text: "HELLO" },
		});
		await notify({
			sessionUpdate: "tool_call",
			toolCallId: "call-1",
			title: "run_command",
			kind: "execute",
			status: "in_progress",
			rawInput: { command: "echo hi" },
		});
		await notify({
			sessionUpdate: "tool_call_update",
			toolCallId: "call-1",
			status: "completed",
			content: [{ type: "content", content: { type: "text", text: "hi" } }],
		});
		await notify({ sessionUpdate: "usage_update", used: 123, size: 1000 });
		return { stopReason: "end_turn" };
	});

const connection = app.connect(
	ndJsonStream(
		Writable.toWeb(process.stdout),
		Readable.toWeb(process.stdin),
	),
);
void connection.closed.finally(() => process.exit(0));
