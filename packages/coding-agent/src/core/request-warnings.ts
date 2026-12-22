import type { StreamOptions } from "@step-harness/providers";
import type { ExtensionRunner } from "./extensions/index.ts";

/**
 * Create the session-local provider diagnostic handler.
 *
 * Providers report facts; the product decides whether and how to notify the
 * user. The notice is display-only and never enters the transcript.
 */
export interface RequestWarningHandlerOptions {
	/** Non-interactive hosts report warnings here instead of writing to stderr. */
	onNonUiWarning?: (message: string) => void;
}

function stderrWarning(message: string): void {
	try {
		process.stderr.write(`Warning: ${message}\n`);
	} catch {
		// Diagnostics are observability-only and must never fail a model request.
	}
}

export function createRequestWarningHandler(
	getRunner: () => ExtensionRunner | undefined,
	options: RequestWarningHandlerOptions = {},
): NonNullable<StreamOptions["onRequestDiagnostics"]> {
	const seen = new Set<string>();
	return (diagnostics, model) => {
		if (diagnostics.length === 0) return;
		const runner = getRunner();

		const categories = new Set(
			diagnostics.map((diagnostic) => `${diagnostic.type}:${diagnostic.mediaType}:${diagnostic.reason}`),
		);
		for (const category of categories) {
			const key = `${model.provider}\0${model.api}\0${model.id}\0${category}`;
			if (seen.has(key)) continue;
			seen.add(key);
			const message = `${model.name || model.id} does not support some content in this conversation. Unsupported content was replaced with placeholders for this request only; the original history is unchanged.`;
			try {
				if (runner?.hasUI()) {
					runner.getUIContext().notify(message, "warning", { transient: true });
				} else {
					(options.onNonUiWarning ?? stderrWarning)(message);
				}
			} catch {
				// A host notification failure must never affect the model request.
			}
		}
	};
}
