import type { ProviderHeaders } from "../types.ts";

export function headersToRecord(headers: Headers): Record<string, string> {
	const result: Record<string, string> = {};
	for (const [key, value] of headers.entries()) {
		result[key] = value;
	}
	return result;
}

/**
 * Convert one header source. A `null` value removes a header instead of sending
 * it, so a source may consist entirely of removals.
 */
export function providerHeadersToRecord(headers: ProviderHeaders | undefined): Record<string, string> | undefined {
	if (!headers) return undefined;
	const result: Record<string, string> = {};
	for (const [key, value] of Object.entries(headers)) {
		if (value !== null) result[key] = value;
	}
	return Object.keys(result).length > 0 ? result : undefined;
}

/**
 * Merge header sources from lowest to highest priority: a later source replaces
 * an earlier one that declares the same name in any casing, and a `null` value
 * removes the header the earlier sources declared.
 *
 * Separate from {@link providerHeadersToRecord} so the precedence of a header the
 * client must control — the User-Agent naming the host — stays visible at the call
 * site that orders it, instead of being implied by argument order.
 */
export function mergeProviderHeaders(
	...headerSources: (ProviderHeaders | undefined)[]
): Record<string, string> | undefined {
	const merged = new Map<string, [string, string]>();
	for (const source of headerSources) {
		for (const [name, value] of Object.entries(source ?? {})) {
			const normalizedName = name.toLowerCase();
			merged.delete(normalizedName);
			if (value !== null) merged.set(normalizedName, [name, value]);
		}
	}
	return merged.size > 0 ? Object.fromEntries(merged.values()) : undefined;
}
