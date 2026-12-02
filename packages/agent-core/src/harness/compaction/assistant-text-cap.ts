/**
 * Bound the size of a historical assistant reply in the request view.
 *
 * A reply that filled its whole output budget with a degenerate loop is not
 * history worth replaying: it is the input that produces the next one. Once it
 * is in the transcript, every later request resends it, so one bad reply can
 * seed a cascade.
 *
 * This is a size cap, not a repetition detector. Judging whether text "looks
 * repetitive" needs a threshold nobody can defend and misfires on legitimate
 * long output (a generated table, a file listing); the size of a single reply
 * is a fact. The cap sits far above any ordinary answer and only shortens what
 * would already be pathological.
 *
 * Only the request view changes: the transcript, the session file, and
 * compaction boundaries keep the original message. The output is deterministic,
 * so the shortened prefix is byte-identical on every later request and the
 * provider cache stays warm.
 */

import type { Message } from "@step-harness/providers";

/**
 * Floor for the cap, in characters.
 *
 * A single reply can legitimately be very large: at a 64k-token output budget,
 * English prose reaches roughly 256k characters. So a cap is only a bound on
 * the absurd — a reply no output budget could have produced — and it must never
 * be tighter than what the model can legitimately emit. Callers pass a cap
 * derived from the model's own output limit and this floor keeps a small model
 * from being capped below a large answer's size.
 */
export const ASSISTANT_TEXT_CAP_FLOOR_CHARS = 400_000;
/** Share of the model's output budget kept, priced at four characters a token. */
const CHARS_PER_TOKEN = 4;

/** The cap for a model whose output budget is `maxTokens`. */
export function assistantTextCapFor(maxTokens: number | undefined): number {
	const budget = Math.max(0, maxTokens ?? 0) * CHARS_PER_TOKEN * 2;
	return Math.max(ASSISTANT_TEXT_CAP_FLOOR_CHARS, budget);
}

/** What the shortened block keeps from its start and its end. */
const HEAD_CHARS = 20_000;
const TAIL_CHARS = 5_000;

const CAP_MARKER_PREFIX = "[reply truncated:";

function shortenText(text: string): string {
	let head = text.slice(0, HEAD_CHARS);
	let tail = text.slice(text.length - TAIL_CHARS);
	// Never split a surrogate pair: a lone half is not a character.
	if (/[\uD800-\uDBFF]/.test(head.slice(-1))) head = head.slice(0, -1);
	if (/[\uDC00-\uDFFF]/.test(tail.slice(0, 1))) tail = tail.slice(1);
	const removed = text.length - head.length - tail.length;
	return `${head}\n\n${CAP_MARKER_PREFIX} ${removed} characters of this reply were not replayed]\n\n${tail}`;
}

/**
 * Shorten oversized assistant text in a request's message list.
 *
 * The most recent assistant message is left alone: it is the current turn, not
 * history, and shortening it would change what the model sees of its own latest
 * reply. Returns the input array itself when nothing needed shortening, so an
 * untouched request keeps the exact objects its caller built.
 */
export function capOversizedAssistantText(messages: Message[], options: { maxChars?: number } = {}): Message[] {
	const cap = Math.max(ASSISTANT_TEXT_CAP_FLOOR_CHARS, options.maxChars ?? ASSISTANT_TEXT_CAP_FLOOR_CHARS);
	let lastAssistant = -1;
	for (let index = messages.length - 1; index >= 0; index--) {
		if (messages[index]?.role === "assistant") {
			lastAssistant = index;
			break;
		}
	}

	let result: Message[] | undefined;
	for (let index = 0; index < messages.length; index++) {
		if (index === lastAssistant) continue;
		const message = messages[index];
		if (message?.role !== "assistant") continue;

		let changed = false;
		const content = message.content.map((block) => {
			if (block.type !== "text" || block.text.length <= cap) return block;
			changed = true;
			return { ...block, text: shortenText(block.text) };
		});
		if (!changed) continue;

		result ??= [...messages];
		result[index] = { ...message, content };
	}

	return result ?? messages;
}
