import { getPiUserAgent } from "@step-harness/providers";
import { describe, expect, it } from "vitest";
import { resolveStepClientIdentity, resolveStepClientName } from "../src/step/client-identity.ts";
import { STEPCODE_VERSION } from "../src/step/version.ts";

describe("Step client identity", () => {
	it("defaults to the CLI product and the release version", () => {
		expect(resolveStepClientIdentity({})).toEqual({ name: "stepcode-cli", version: STEPCODE_VERSION.value });
	});

	it("reports the product the host names, ignoring blank overrides", () => {
		expect(resolveStepClientName({ STEP_CLIENT: "stepcode-desktop" })).toBe("stepcode-desktop");
		expect(resolveStepClientName({ STEP_CLIENT: "  stepcode-web  " })).toBe("stepcode-web");
		expect(resolveStepClientName({ STEP_CLIENT: "   " })).toBe("stepcode-cli");
		expect(resolveStepClientName({})).toBe("stepcode-cli");
	});

	it("appends the identity to the runtime User-Agent", () => {
		const identity = resolveStepClientIdentity({});
		const userAgent = getPiUserAgent(identity);
		expect(userAgent).toMatch(/^stepcode \([^)]*\) stepcode-cli\/\S+$/u);
		expect(userAgent.endsWith(` stepcode-cli/${STEPCODE_VERSION.value}`)).toBe(true);
	});
});
