import type { UserAgentClient } from "@step-harness/providers";
import { STEP_CLIENT_DEFAULT } from "./environment.ts";
import { STEPCODE_VERSION } from "./version.ts";

/** Which product a Step request came from, and which release of it. */
export interface StepClientIdentity extends UserAgentClient {
	readonly name: string;
	readonly version: string;
}

/**
 * Resolve the product name Step reports to its own server.
 *
 * `STEP_CLIENT` lets an embedding host name itself (`stepcode-desktop`,
 * `stepcode-web`); the CLI keeps the default. Every attribution surface reads
 * this function, so the `x-step-client` header and the provider `User-Agent`
 * cannot drift apart.
 */
export function resolveStepClientName(env: Record<string, string | undefined> = process.env): string {
	return env.STEP_CLIENT?.trim() || STEP_CLIENT_DEFAULT;
}

/**
 * Resolve the client identity sent on provider requests: the product name from
 * {@link resolveStepClientName} and the Step release version exposed everywhere
 * else (build tag, `STEPCODE_VERSION_OVERRIDE`, or the development fallback).
 */
export function resolveStepClientIdentity(env: Record<string, string | undefined> = process.env): StepClientIdentity {
	return { name: resolveStepClientName(env), version: STEPCODE_VERSION.value };
}
