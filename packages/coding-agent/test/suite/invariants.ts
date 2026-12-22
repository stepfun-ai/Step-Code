import type { AgentMessage } from "@step-harness/agent-core";
import type { Message } from "@step-harness/providers";
import { expect } from "vitest";
import type { CustomMessage } from "../../src/core/messages.ts";
import { sessionEntryToContextMessages } from "../../src/core/session-manager.ts";
import type { Harness } from "./harness.ts";

/**
 * The provider-visible form of a request.
 *
 * Message timestamps are not part of the provider payload, and a transcript read
 * back from disk drops fields the live objects carry as `undefined`, so only the
 * parts the provider serializes are compared.
 */
function payload(messages: readonly Message[]): unknown {
	return JSON.parse(JSON.stringify(messages, (key, value) => (key === "timestamp" ? undefined : value)));
}

export interface RequestContinuationOptions {
	/**
	 * Request-scoped messages that intentionally differ between turns, such as a
	 * task snapshot that describes the work rather than the conversation.
	 */
	ignore?: (message: Message) => boolean;
}

/**
 * A later request must extend the request before it.
 *
 * The provider caches that prefix. Anything rewritten before the new tail is sent
 * again and billed again, so a fact placed at a different position from one turn
 * to the next costs the whole conversation tail. Pass the messages each provider
 * call received, in order.
 */
export function expectRequestContinues(
	previous: readonly Message[],
	next: readonly Message[],
	options: RequestContinuationOptions = {},
): void {
	const kept = (messages: readonly Message[]) => messages.filter((message) => !options.ignore?.(message));
	const before = kept(previous);
	expect(payload(kept(next).slice(0, before.length))).toEqual(payload(before));
}

/**
 * A custom message is one fact: what the session holds must be what it recorded.
 *
 * The session entry is what a reopened runtime replays. A second clock read, or a
 * field written on only one side, makes a request derived from the transcript
 * differ from the request the live session sent, and the prefix breaks on its
 * own. Call this once the session is idle, when state and transcript describe the
 * same history.
 */
export function expectCustomMessagesMatchTranscript(harness: Harness): void {
	const custom = (message: AgentMessage): message is CustomMessage => message.role === "custom";
	const stored = harness.sessionManager.buildContextEntries().flatMap(sessionEntryToContextMessages).filter(custom);
	const live = harness.session.messages.filter(custom);
	const shape = (messages: readonly CustomMessage[]) =>
		messages.map((message) => ({
			customType: message.customType,
			content: message.content,
			display: message.display,
			details: message.details,
			timestamp: message.timestamp,
			entryId: message.entryId,
		}));
	expect(shape(live)).toEqual(shape(stored));
}
