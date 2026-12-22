export type ModelInput = ("text" | "image")[];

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
