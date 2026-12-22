/**
 * Single source of truth for environment-variable overrides of observer
 * (telemetry and feedback) routes.
 *
 * The public tree ships no built-in collector or feedback origin: without an
 * explicit environment override (or build-inlined / usage-telemetry config),
 * callers resolve to `undefined` and do not send reports.
 */

export type ObserverEndpointName = "telemetry" | "feedback" | "feedbackBundle";

interface ObserverEndpointEntry {
	/** Runtime overrides, highest precedence first. */
	readonly envNames: readonly string[];
}

const OBSERVER_ENDPOINTS: Readonly<Record<ObserverEndpointName, ObserverEndpointEntry>> = {
	telemetry: {
		// `STEPCODE_` is this repository's current spelling; the two `STEP*CLI_`
		// names predate the rename and stay accepted so existing operator
		// runbooks keep working.
		envNames: ["STEPCODE_TELEMETRY_ENDPOINT", "STEP_CLI_TELEMETRY_ENDPOINT", "STEPCLI_TELEMETRY_ENDPOINT"],
	},
	feedback: {
		envNames: ["STEPCODE_FEEDBACK_ENDPOINT", "STEP_HARNESS_FEEDBACK_ENDPOINT"],
	},
	feedbackBundle: {
		envNames: ["STEPCODE_FEEDBACK_BUNDLE_ENDPOINT", "STEP_HARNESS_FEEDBACK_BUNDLE_ENDPOINT"],
	},
};

/** First non-blank runtime override for a route, in declared precedence. */
export function readEndpointEnvOverride(
	name: ObserverEndpointName,
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	for (const envName of OBSERVER_ENDPOINTS[name].envNames) {
		const value = env[envName]?.trim();
		if (!value) continue;
		// Every route carries user content or identity, so an override is only
		// honoured over TLS. A plaintext value is treated as unset: reporting stays
		// off instead of silently downgrading transport.
		if (!isHttpsUrl(value)) continue;
		return value;
	}
	return undefined;
}

function isHttpsUrl(value: string): boolean {
	try {
		return new URL(value).protocol === "https:";
	} catch {
		return false;
	}
}
