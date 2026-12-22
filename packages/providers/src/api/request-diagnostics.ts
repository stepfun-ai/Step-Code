import type { Api, Model, RequestDiagnostic, StreamOptions } from "../types.ts";

/** Report request-projection facts without allowing observers to affect dispatch. */
export function reportRequestDiagnostics(
	options: Pick<StreamOptions, "onRequestDiagnostics"> | undefined,
	diagnostics: readonly RequestDiagnostic[],
	model: Model<Api>,
): void {
	if (diagnostics.length === 0 || !options?.onRequestDiagnostics) return;
	try {
		const result = options.onRequestDiagnostics(diagnostics, model);
		if (result)
			void Promise.resolve(result).catch(() => {
				// Async observers are isolated too; dispatch never waits on them.
			});
	} catch {
		// Diagnostics are observability-only and must never fail a model request.
	}
}
