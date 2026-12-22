import { describe, expect, it } from "vitest";
import { readEndpointEnvOverride } from "../src/step/observer-endpoints.ts";

describe("observer endpoint registry", () => {
	it("reads environment overrides in declared precedence", () => {
		expect(
			readEndpointEnvOverride("telemetry", {
				STEPCODE_TELEMETRY_ENDPOINT: "https://first.test/events",
				STEP_CLI_TELEMETRY_ENDPOINT: "https://second.test/events",
				STEPCLI_TELEMETRY_ENDPOINT: "https://third.test/events",
			}),
		).toBe("https://first.test/events");
		expect(
			readEndpointEnvOverride("telemetry", {
				STEP_CLI_TELEMETRY_ENDPOINT: "https://second.test/events",
				STEPCLI_TELEMETRY_ENDPOINT: "https://third.test/events",
			}),
		).toBe("https://second.test/events");
		// A blank value is not an override; it must fall through to the next name.
		expect(
			readEndpointEnvOverride("telemetry", {
				STEPCODE_TELEMETRY_ENDPOINT: "   ",
				STEPCLI_TELEMETRY_ENDPOINT: "https://third.test/events",
			}),
		).toBe("https://third.test/events");
		expect(readEndpointEnvOverride("feedback", {})).toBeUndefined();
		expect(readEndpointEnvOverride("feedbackBundle", {})).toBeUndefined();
	});

	it("supports primary and legacy feedback endpoint environment names", () => {
		expect(
			readEndpointEnvOverride("feedback", {
				STEPCODE_FEEDBACK_ENDPOINT: "https://primary.test/feedback",
				STEP_HARNESS_FEEDBACK_ENDPOINT: "https://legacy.test/feedback",
			}),
		).toBe("https://primary.test/feedback");
		expect(
			readEndpointEnvOverride("feedback", {
				STEP_HARNESS_FEEDBACK_ENDPOINT: " https://legacy.test/feedback ",
			}),
		).toBe("https://legacy.test/feedback");
		expect(
			readEndpointEnvOverride("feedbackBundle", {
				STEPCODE_FEEDBACK_BUNDLE_ENDPOINT: "https://primary.test/bundle",
			}),
		).toBe("https://primary.test/bundle");
	});
});
