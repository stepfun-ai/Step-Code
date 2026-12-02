import { parse as partialParse } from "partial-json";

const VALID_JSON_ESCAPES = new Set(['"', "\\", "/", "b", "f", "n", "r", "t", "u"]);

function isControlCharacter(char: string): boolean {
	const codePoint = char.codePointAt(0);
	return codePoint !== undefined && codePoint >= 0x00 && codePoint <= 0x1f;
}

function escapeControlCharacter(char: string): string {
	switch (char) {
		case "\b":
			return "\\b";
		case "\f":
			return "\\f";
		case "\n":
			return "\\n";
		case "\r":
			return "\\r";
		case "\t":
			return "\\t";
		default:
			return `\\u${char.codePointAt(0)?.toString(16).padStart(4, "0") ?? "0000"}`;
	}
}

/**
 * Repairs malformed JSON string literals by:
 * - escaping raw control characters inside strings
 * - doubling backslashes before invalid escape characters
 */
export function repairJson(json: string): string {
	let repaired = "";
	let inString = false;

	for (let index = 0; index < json.length; index++) {
		const char = json[index];

		if (!inString) {
			repaired += char;
			if (char === '"') {
				inString = true;
			}
			continue;
		}

		if (char === '"') {
			repaired += char;
			inString = false;
			continue;
		}

		if (char === "\\") {
			const nextChar = json[index + 1];
			if (nextChar === undefined) {
				repaired += "\\\\";
				continue;
			}

			if (nextChar === "u") {
				const unicodeDigits = json.slice(index + 2, index + 6);
				if (/^[0-9a-fA-F]{4}$/.test(unicodeDigits)) {
					repaired += `\\u${unicodeDigits}`;
					index += 5;
					continue;
				}
			}

			if (VALID_JSON_ESCAPES.has(nextChar)) {
				repaired += `\\${nextChar}`;
				index += 1;
				continue;
			}

			repaired += "\\\\";
			continue;
		}

		repaired += isControlCharacter(char) ? escapeControlCharacter(char) : char;
	}

	return repaired;
}

export function parseJsonWithRepair<T>(json: string): T {
	try {
		return JSON.parse(json) as T;
	} catch (error) {
		const repairedJson = repairJson(json);
		if (repairedJson !== json) {
			return JSON.parse(repairedJson) as T;
		}
		throw error;
	}
}

/**
 * Attempts to parse potentially incomplete JSON during streaming.
 * Always returns a valid object, even if the JSON is incomplete.
 *
 * @param partialJson The partial JSON string from streaming
 * @returns Parsed object or empty object if parsing fails
 */
export function parseStreamingJson<T = Record<string, unknown>>(partialJson: string | undefined): T {
	if (!partialJson || partialJson.trim() === "") {
		return {} as T;
	}

	try {
		return parseJsonWithRepair<T>(partialJson);
	} catch {
		try {
			const result = partialParse(partialJson);
			return (result ?? {}) as T;
		} catch {
			try {
				const result = partialParse(repairJson(partialJson));
				return (result ?? {}) as T;
			} catch {
				return {} as T;
			}
		}
	}
}

/** The arguments of a finished tool call, or why they could not be read. */
export interface FinalToolArguments {
	/** Never a guess: empty when the arguments did not arrive whole. */
	arguments: Record<string, unknown>;
	/** Set when the finished arguments could not be read as a JSON object. */
	error?: string;
}

/**
 * Read the arguments of a finished tool call.
 *
 * `parseStreamingJson` exists for previews: it fills in whatever the model has
 * written so far, so a UI can render a call before it is complete. That is the
 * wrong input for execution. A finished call either delivered all of its
 * arguments or the stream ended inside them, and a salvaged object turns the
 * second case into a call the model never asked for — a truncated write of
 * unknown length looks exactly like a deliberate one.
 *
 * `repairJson` still runs: escaping a raw control character or an invalid escape
 * restores the encoding the model meant without inventing structure, so a call
 * that only has that flaw still runs. Anything that needs structure filled in is
 * reported instead.
 */
export function parseFinalToolArguments(raw: string | undefined): FinalToolArguments {
	// A tool with no parameters legitimately sends nothing, and a stream that died
	// before the first byte of a large argument looks the same here. Both settle to
	// `{}`: the first is what the tool asked for, and the second cannot run because
	// the required fields a real call would have are missing.
	if (raw === undefined || raw.trim() === "") return { arguments: {} };

	let parsed: unknown;
	try {
		parsed = parseJsonWithRepair<unknown>(raw);
	} catch (error) {
		const detail = error instanceof SyntaxError ? `: ${error.message}` : "";
		return { arguments: {}, error: `could not be read as JSON (${raw.length} characters)${detail}` };
	}

	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		const received = parsed === null ? "null" : Array.isArray(parsed) ? "an array" : typeof parsed;
		return { arguments: {}, error: `expected a JSON object, received ${received}` };
	}

	return { arguments: parsed as Record<string, unknown> };
}
