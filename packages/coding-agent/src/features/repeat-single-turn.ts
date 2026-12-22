import { createHash } from "node:crypto";
import type { AssistantMessage, AssistantMessageEvent } from "@step-harness/providers";

/**
 * Detects repetition inside one physical assistant attempt.
 *
 * Integration contract:
 * - call `observe` for every `message_update.assistantMessageEvent`;
 * - call `finish` for the final assistant `message_end` (also covers providers
 *   that do not stream text deltas);
 * - call `reset` when the host discards an attempt. A provider `start` event
 *   resets automatically, so retries never share counters;
 * - read `result` after either observation method. The first match latches
 *   until the next attempt starts.
 *
 * The guard keeps hashes, counters, and bounded current-block buffers only.
 * It never returns or retains a preview, completed unit text, or tool args.
 */

export const REPEAT_SINGLE_TURN_MIN_CODE_POINTS = 4_000;
export const REPEAT_SINGLE_TURN_RECENT_UNITS = 256;
export const REPEAT_SINGLE_TURN_MAX_DISTINCT_HASHES = 16;
export const REPEAT_SINGLE_TURN_RUN_ON_BLOCK_CODE_POINTS = 4_096;
export const REPEAT_SINGLE_TOOL_CALL_REPEAT_AFTER = 5;
export const REPEAT_SINGLE_TURN_MAX_TRACKED_IDENTITIES = 512;

const RUN_ON_MAX_EXACT_PERIOD = 64;
const RUN_ON_MAX_LONG_PERIOD = 2_048;
const RUN_ON_MAX_TOKEN_TYPES = 8;
const RUN_ON_MIN_CODE_POINTS_PER_TOKEN = 32;
const RUN_ON_BLOCKS_TO_MATCH = 3;
const ALPHANUMERIC = /[\p{L}\p{N}]/u;
const WHITESPACE = /^\s$/u;
const SENTENCE_END = /[!?。！？]/u;
const RUN_ON_TOKEN =
	/[\p{L}\p{N}\p{M}]+|\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?(?:\u200D\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?)*/gu;

export type RepeatSingleTurnKind = "reasoning_unit" | "text_unit" | "reasoning_run_on" | "text_run_on" | "tool_call";

/** A latchable match. Deliberately contains no generated text or argument data. */
export interface RepeatSingleTurnDetection {
	kind: RepeatSingleTurnKind;
	/** Units in the recent ring, matched run-on blocks, or identical tool calls. */
	count: number;
}

/** Counters useful for diagnostics and tests; none contain source text. */
export interface RepeatSingleTurnStats {
	unitCodePoints: number;
	recentUnits: number;
	distinctUnitHashes: number;
	bufferedCodePoints: number;
	activeStreams: number;
	trackedToolSignatures: number;
}

export interface RepeatSingleTurnGuard {
	observe(event: AssistantMessageEvent): void;
	finish(message: AssistantMessage): void;
	reset(): void;
	readonly result: RepeatSingleTurnDetection | undefined;
	readonly stats: RepeatSingleTurnStats;
}

/** Insertion-ordered map that drops its least recently set entry past a bound. */
class BoundedMap<K, V> extends Map<K, V> {
	private readonly limit: number;

	constructor(limit: number) {
		super();
		this.limit = limit;
	}

	override set(key: K, value: V): this {
		this.delete(key);
		super.set(key, value);
		if (this.size > this.limit) {
			const oldest = this.keys().next().value;
			if (oldest !== undefined) this.delete(oldest);
		}
		return this;
	}
}

interface UnitEntry {
	hash: string;
	codePoints: number;
}

class UnitRing {
	private readonly entries: UnitEntry[] = [];
	private readonly counts = new Map<string, number>();
	private readonly onMatch: (count: number) => void;
	private next = 0;
	totalCodePoints = 0;

	constructor(onMatch: (count: number) => void) {
		this.onMatch = onMatch;
	}

	get size(): number {
		return this.entries.length;
	}

	get distinctHashes(): number {
		return this.counts.size;
	}

	record(hash: string, codePoints: number): void {
		this.totalCodePoints += codePoints;
		if (this.entries.length < REPEAT_SINGLE_TURN_RECENT_UNITS) {
			this.entries.push({ hash, codePoints });
		} else {
			const previous = this.entries[this.next];
			const remaining = this.counts.get(previous.hash)! - 1;
			if (remaining === 0) this.counts.delete(previous.hash);
			else this.counts.set(previous.hash, remaining);
			this.entries[this.next] = { hash, codePoints };
		}
		this.counts.set(hash, (this.counts.get(hash) ?? 0) + 1);
		this.next = (this.next + 1) % REPEAT_SINGLE_TURN_RECENT_UNITS;
		if (
			this.entries.length >= REPEAT_SINGLE_TURN_RECENT_UNITS &&
			this.totalCodePoints >= REPEAT_SINGLE_TURN_MIN_CODE_POINTS &&
			this.counts.size <= REPEAT_SINGLE_TURN_MAX_DISTINCT_HASHES
		) {
			this.onMatch(this.entries.length);
		}
	}
}

function codePointLength(text: string): number {
	let length = 0;
	for (const _character of text) length++;
	return length;
}

/** Words and individual emoji graphemes are tokens; punctuation and spaces are separators. */
function isLowDiversityBlock(block: string): boolean {
	const types = new Set<string>();
	let tokens = 0;
	for (const match of block.matchAll(RUN_ON_TOKEN)) {
		const token = match[0];
		const word = /^[\p{L}\p{N}\p{M}]+$/u.test(token);
		const emoji = !word && (/\p{Emoji_Presentation}/u.test(token) || token.includes("\uFE0F"));
		if (!word && !emoji) continue;
		types.add(`${word ? "w" : "e"}:${word ? token.toLowerCase() : token}`);
		if (types.size > RUN_ON_MAX_TOKEN_TYPES) return false;
		tokens++;
	}
	return tokens > 0 && tokens * RUN_ON_MIN_CODE_POINTS_PER_TOKEN >= codePointLength(block);
}

/** Smallest period of a finite prefix, using the KMP prefix function. */
function minimalPeriod(characters: readonly string[]): number {
	const prefix = new Array<number>(characters.length).fill(0);
	for (let index = 1; index < characters.length; index++) {
		let matched = prefix[index - 1]!;
		while (matched > 0 && characters[index] !== characters[matched]) matched = prefix[matched - 1]!;
		if (characters[index] === characters[matched]) matched++;
		prefix[index] = matched;
	}
	return characters.length - prefix[characters.length - 1]!;
}

class RunOnState {
	private block = "";
	private blockLength = 0;
	private blockIndex = 0;
	private prefix = "";
	private prefixLength = 0;
	private readonly exactPeriods: boolean[] = Array.from({ length: RUN_ON_MAX_EXACT_PERIOD + 1 }, () => true);
	private readonly blockCodePoints: number;
	private readonly onMatch: () => void;
	private lowDiversityBlocks = 0;
	private longPeriod = 0;
	private longPeriodStart = 0;
	private longPeriodPrefix: string[] = [];
	private longPeriodBlocks = 0;

	constructor(blockCodePoints: number, onMatch: () => void) {
		this.blockCodePoints = blockCodePoints;
		this.onMatch = onMatch;
		this.exactPeriods[0] = false;
	}

	get bufferedCodePoints(): number {
		return this.blockLength + this.prefixLength;
	}

	get hasCompletedBlocks(): boolean {
		return this.blockIndex > 0;
	}

	reset(): void {
		this.block = "";
		this.blockLength = 0;
		this.blockIndex = 0;
		this.prefix = "";
		this.prefixLength = 0;
		this.exactPeriods.fill(true);
		this.exactPeriods[0] = false;
		this.lowDiversityBlocks = 0;
		this.longPeriod = 0;
		this.longPeriodStart = 0;
		this.longPeriodPrefix = [];
		this.longPeriodBlocks = 0;
	}

	append(character: string): void {
		if (this.prefixLength < RUN_ON_MAX_EXACT_PERIOD) {
			this.prefix += character;
			this.prefixLength++;
		}
		this.block += character;
		this.blockLength++;
		if (this.blockLength === this.blockCodePoints) this.inspectBlock();
	}

	private inspectBlock(): void {
		const blockStart = this.blockIndex * this.blockCodePoints;
		const blockCodePoints = Array.from(this.block);
		const prefixCodePoints = Array.from(this.prefix);
		for (let period = 1; period <= RUN_ON_MAX_EXACT_PERIOD; period++) {
			if (!this.exactPeriods[period]) continue;
			for (let index = 0; index < this.blockLength; index++) {
				if (blockCodePoints[index] !== prefixCodePoints[(blockStart + index) % period]) {
					this.exactPeriods[period] = false;
					break;
				}
			}
		}

		this.lowDiversityBlocks = isLowDiversityBlock(this.block) ? this.lowDiversityBlocks + 1 : 0;
		if (this.longPeriod > 0) {
			let matches = true;
			for (let index = 0; index < this.blockLength; index++) {
				const offset = blockStart + index - this.longPeriodStart;
				if (blockCodePoints[index] !== this.longPeriodPrefix[offset % this.longPeriod]) {
					matches = false;
					break;
				}
			}
			if (matches) this.longPeriodBlocks++;
			else {
				this.longPeriod = 0;
				this.longPeriodStart = 0;
				this.longPeriodPrefix = [];
				this.longPeriodBlocks = 0;
			}
		}
		if (this.longPeriod === 0) {
			const candidate = minimalPeriod(blockCodePoints);
			if (candidate <= RUN_ON_MAX_LONG_PERIOD) {
				this.longPeriod = candidate;
				this.longPeriodStart = blockStart;
				this.longPeriodPrefix = blockCodePoints.slice(0, candidate);
				this.longPeriodBlocks = 1;
			}
		}
		this.blockIndex++;
		if (
			this.blockIndex >= RUN_ON_BLOCKS_TO_MATCH &&
			(this.exactPeriods.some((matches, period) => period > 0 && matches) ||
				this.lowDiversityBlocks >= RUN_ON_BLOCKS_TO_MATCH ||
				this.longPeriodBlocks >= RUN_ON_BLOCKS_TO_MATCH)
		) {
			this.onMatch();
		}
		this.block = "";
		this.blockLength = 0;
	}
}

type ChannelKind = "reasoning" | "text";

class ChannelState {
	private readonly ring: UnitRing;
	private readonly runOn: RunOnState;
	private hash: ReturnType<typeof createHash> | undefined;
	private hashBeforeTrailingWhitespace: ReturnType<typeof createHash> | undefined;
	private unitCodePoints = 0;
	private trailingWhitespaceCodePoints = 0;
	private hasAlphanumeric = false;
	private pendingDots = "";
	private dotsOverflowed = false;
	private skipUnitHash = false;

	constructor(onUnitMatch: (count: number) => void, onRunOnMatch: () => void) {
		this.ring = new UnitRing(onUnitMatch);
		this.runOn = new RunOnState(REPEAT_SINGLE_TURN_RUN_ON_BLOCK_CODE_POINTS, onRunOnMatch);
	}

	get totalCodePoints(): number {
		return this.ring.totalCodePoints;
	}

	get recentUnits(): number {
		return this.ring.size;
	}

	get distinctHashes(): number {
		return this.ring.distinctHashes;
	}

	get bufferedCodePoints(): number {
		return this.runOn.bufferedCodePoints + codePointLength(this.pendingDots);
	}

	append(text: string): void {
		for (const character of text) {
			if (character === ".") {
				this.appendRunOn(character);
				if (!this.dotsOverflowed) {
					if (codePointLength(this.pendingDots) < REPEAT_SINGLE_TURN_RUN_ON_BLOCK_CODE_POINTS) {
						this.pendingDots += character;
					} else {
						this.dotsOverflowed = true;
						this.pendingDots = "";
						this.skipUnitHash = true;
					}
				}
				continue;
			}
			if (SENTENCE_END.test(character) || character === "\n" || character === "\r") {
				this.flush();
				continue;
			}
			if (this.pendingDots.length > 0 || this.dotsOverflowed) {
				if (WHITESPACE.test(character)) {
					this.flush();
					continue;
				}
				// A dot followed immediately by a non-space is part of this unit
				// (for example a decimal, identifier, or hostname), not a sentence end.
				if (!this.skipUnitHash) this.appendUnitText(this.pendingDots);
				this.pendingDots = "";
				this.dotsOverflowed = false;
			}
			this.appendRunOn(character);
			this.appendUnitText(character);
		}
	}

	flush(): void {
		// Delimiterless text belongs to the run-on path. Hashing one oversized
		// block as a single unit would classify every long hash or base64 body as
		// a low-diversity unit even when it is not repetitive.
		if (this.hash && this.hasAlphanumeric && !this.skipUnitHash && !this.runOn.hasCompletedBlocks) {
			const finalHash = this.trailingWhitespaceCodePoints > 0 ? this.hashBeforeTrailingWhitespace! : this.hash;
			this.ring.record(finalHash.digest("hex"), this.unitCodePoints - this.trailingWhitespaceCodePoints);
		}
		this.hash = undefined;
		this.hashBeforeTrailingWhitespace = undefined;
		this.unitCodePoints = 0;
		this.trailingWhitespaceCodePoints = 0;
		this.hasAlphanumeric = false;
		this.pendingDots = "";
		this.dotsOverflowed = false;
		this.skipUnitHash = false;
		this.runOn.reset();
	}

	private appendRunOn(character: string): void {
		this.runOn.append(character);
	}

	private appendUnitText(text: string): void {
		if (this.skipUnitHash) return;
		for (const original of text) {
			const character = original.toLowerCase();
			if (WHITESPACE.test(character)) {
				if (this.unitCodePoints === 0) continue;
				if (this.trailingWhitespaceCodePoints === 0) this.hashBeforeTrailingWhitespace = this.hash!.copy();
				this.hash!.update(character);
				const length = codePointLength(character);
				this.unitCodePoints += length;
				this.trailingWhitespaceCodePoints += length;
				continue;
			}
			if (this.trailingWhitespaceCodePoints > 0) {
				// The whitespace is internal once another non-space follows, so it
				// stays in both the hash and the code-point count. The checkpoint is
				// only used if the unit ends while whitespace is still trailing.
				this.hashBeforeTrailingWhitespace = undefined;
				this.trailingWhitespaceCodePoints = 0;
			}
			this.hash ??= createHash("sha256");
			this.hash.update(character);
			this.unitCodePoints += codePointLength(character);
			if (ALPHANUMERIC.test(character)) this.hasAlphanumeric = true;
		}
	}
}

interface StreamState {
	kind: ChannelKind;
	channel: ChannelState;
	offset: number;
	finished: boolean;
}

/** Canonical JSON for exact tool-call identity. The serialized value is transient. */
function canonicalJson(value: unknown): string {
	const canonical = (entry: unknown): unknown => {
		if (Array.isArray(entry)) return entry.map(canonical);
		if (entry !== null && typeof entry === "object") {
			const source = entry as Record<string, unknown>;
			return Object.fromEntries(
				Object.keys(source)
					.sort()
					.map((key) => [key, canonical(source[key])]),
			);
		}
		return entry;
	};
	return JSON.stringify(canonical(value)) ?? "";
}

function toolSignature(name: string, args: unknown): string {
	return createHash("sha256")
		.update(JSON.stringify([name, canonicalJson(args)]))
		.digest("hex");
}

export function createRepeatSingleTurnGuard(): RepeatSingleTurnGuard {
	let detection: RepeatSingleTurnDetection | undefined;
	let streams = new BoundedMap<number, StreamState>(REPEAT_SINGLE_TURN_MAX_TRACKED_IDENTITIES);
	let seenToolCalls = new BoundedMap<number, true>(REPEAT_SINGLE_TURN_MAX_TRACKED_IDENTITIES);
	let toolSignatures = new BoundedMap<string, number>(REPEAT_SINGLE_TURN_MAX_TRACKED_IDENTITIES);

	const clearState = (): void => {
		streams = new BoundedMap(REPEAT_SINGLE_TURN_MAX_TRACKED_IDENTITIES);
		seenToolCalls = new BoundedMap(REPEAT_SINGLE_TURN_MAX_TRACKED_IDENTITIES);
		toolSignatures = new BoundedMap(REPEAT_SINGLE_TURN_MAX_TRACKED_IDENTITIES);
	};

	const reset = (): void => {
		detection = undefined;
		clearState();
	};

	const getChannel = (kind: ChannelKind): ChannelState =>
		new ChannelState(
			(count) => {
				detection ??= { kind: `${kind}_unit`, count };
			},
			() => {
				detection ??= { kind: `${kind}_run_on`, count: RUN_ON_BLOCKS_TO_MATCH };
			},
		);

	const getStream = (contentIndex: number, kind: ChannelKind): StreamState | undefined => {
		const existing = streams.get(contentIndex);
		if (existing) return existing.kind === kind ? existing : undefined;
		const stream: StreamState = { kind, channel: getChannel(kind), offset: 0, finished: false };
		streams.set(contentIndex, stream);
		return stream;
	};

	const recordToolCall = (contentIndex: number, name: string, args: unknown): void => {
		if (!Number.isInteger(contentIndex) || contentIndex < 0 || seenToolCalls.has(contentIndex)) return;
		seenToolCalls.set(contentIndex, true);
		const signature = toolSignature(name, args);
		const count = (toolSignatures.get(signature) ?? 0) + 1;
		toolSignatures.set(signature, count);
		if (count >= REPEAT_SINGLE_TOOL_CALL_REPEAT_AFTER) {
			detection ??= { kind: "tool_call", count };
		}
	};

	const observe = (event: AssistantMessageEvent): void => {
		try {
			if (event.type === "start") {
				reset();
				return;
			}
			if (detection) return;
			if (event.type === "text_delta" || event.type === "thinking_delta") {
				if (!Number.isInteger(event.contentIndex) || event.contentIndex < 0 || typeof event.delta !== "string") {
					return;
				}
				const kind = event.type === "text_delta" ? "text" : "reasoning";
				const stream = getStream(event.contentIndex, kind);
				if (!stream || stream.finished) return;
				stream.channel.append(event.delta);
				stream.offset += codePointLength(event.delta);
				return;
			}
			if (event.type === "toolcall_end") {
				recordToolCall(event.contentIndex, event.toolCall.name, event.toolCall.arguments);
			}
		} catch {
			// A malformed provider/host payload must never escape into the Agent Loop.
			clearState();
		}
	};

	const finish = (message: AssistantMessage): void => {
		try {
			if (detection || message.role !== "assistant") return;
			for (const [contentIndex, block] of message.content.entries()) {
				if (block.type === "toolCall") {
					recordToolCall(contentIndex, block.name, block.arguments);
					continue;
				}
				if (block.type !== "text" && block.type !== "thinking") continue;
				const kind = block.type === "text" ? "text" : "reasoning";
				const stream = getStream(contentIndex, kind);
				if (!stream || stream.finished) continue;
				const finalText = block.type === "text" ? block.text : block.thinking;
				const finalCodePoints = Array.from(finalText);
				if (stream.offset <= finalCodePoints.length) {
					stream.channel.append(finalCodePoints.slice(stream.offset).join(""));
				}
				stream.channel.flush();
				stream.finished = true;
				if (detection) return;
			}
			for (const stream of streams.values()) {
				if (stream.finished) continue;
				stream.channel.flush();
				stream.finished = true;
				if (detection) return;
			}
		} catch {
			clearState();
		}
	};

	const guard: RepeatSingleTurnGuard = {
		observe,
		finish,
		reset,
		get result() {
			return detection;
		},
		get stats() {
			let recentUnits = 0;
			let distinctUnitHashes = 0;
			let unitCodePoints = 0;
			let bufferedCodePoints = 0;
			for (const stream of streams.values()) {
				recentUnits += stream.channel.recentUnits;
				distinctUnitHashes += stream.channel.distinctHashes;
				unitCodePoints += stream.channel.totalCodePoints;
				bufferedCodePoints += stream.channel.bufferedCodePoints;
			}
			return {
				unitCodePoints,
				recentUnits,
				distinctUnitHashes,
				bufferedCodePoints,
				activeStreams: streams.size,
				trackedToolSignatures: toolSignatures.size,
			};
		},
	};
	return guard;
}
