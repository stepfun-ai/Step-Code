export type ModelInput = ("text" | "image")[];

/** Provider capability for native deferred tool loading (tool_search / tool_reference). */
export interface ToolSearchCapability {
	readonly protocolSupported: boolean;
	readonly defaultEnabled: boolean;
}

/**
 * Derive tool-search capability from the model's API and compat flags.
 * Only the Anthropic Messages protocol with `supportsToolReferences` declares
 * native deferred loading; every other API uses local mode (or off).
 */
export function resolveToolSearchCapability(model: {
	readonly api: string;
	readonly provider: string;
	readonly id: string;
	readonly compat?: unknown;
}): ToolSearchCapability {
	if (model.api === "anthropic-messages") {
		const compat = model.compat as { supportsToolReferences?: boolean } | undefined;
		let supported: boolean;
		if (compat?.supportsToolReferences !== undefined) supported = compat.supportsToolReferences;
		else if (model.provider !== "anthropic" || model.id.includes("haiku")) supported = false;
		else {
			const version = model.id.match(/^claude-(?:opus|sonnet|fable)-(\d+)(?:-(\d+))?(?:-|$)/);
			if (!version) supported = false;
			else {
				const major = Number(version[1]);
				const minor = version[2] && version[2].length < 8 ? Number(version[2]) : 0;
				supported = major > 4 || (major === 4 && minor >= 5);
			}
		}
		return { protocolSupported: supported, defaultEnabled: supported };
	}
	return { protocolSupported: false, defaultEnabled: false };
}

/**
 * Resolve the concrete input modalities for a model.
 *
 * Explicit valid `input` wins and is canonicalized to text-first with text
 * always present. `supportsVision` is an ingress alias for older configuration
 * shapes. Unknown capability is text-only: a model must opt into image input
 * rather than making the client guess.
 */
export function normalizeModelInput(value: unknown, supportsVision?: unknown): ModelInput {
	const input = Array.isArray(value)
		? value.filter((entry): entry is "text" | "image" => entry === "text" || entry === "image")
		: [];
	if (input.length > 0) {
		const normalized = new Set(input);
		if (normalized.has("image")) return ["text", "image"];
		return ["text"];
	}
	return supportsVision === true ? ["text", "image"] : ["text"];
}
