import { readEndpointEnvOverride } from "../observer-endpoints.ts";

/** Feedback routes are supplied by the host environment; source builds have no default route. */
const INLINED_FEEDBACK_ENDPOINT = process.env.STEPCODE_FEEDBACK_ENDPOINT;
const INLINED_FEEDBACK_BUNDLE_ENDPOINT = process.env.STEPCODE_FEEDBACK_BUNDLE_ENDPOINT;

export function resolveFeedbackEndpoint(env: NodeJS.ProcessEnv = process.env, bundle = false): string | undefined {
	const configured = readEndpointEnvOverride(bundle ? "feedbackBundle" : "feedback", env);
	if (configured) return configured;
	if (env !== process.env) return undefined;
	return (bundle ? INLINED_FEEDBACK_BUNDLE_ENDPOINT : INLINED_FEEDBACK_ENDPOINT)?.trim() || undefined;
}
