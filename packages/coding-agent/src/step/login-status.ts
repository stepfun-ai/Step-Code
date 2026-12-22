import { readStoredCredential } from "../core/auth-storage.ts";
import { createStepProviderConfig } from "../features/step-provider/index.ts";
import { readStepLoginExpiredAt, readStepLoginState, STEP_LOGIN_REFRESH_MARGIN_SEC } from "./login-state.ts";
import { resolveStepLoginProfiles, type StepLoginProfileId } from "./onboarding.ts";

export type StepLoginMethod = "step_plan" | "step_plan_oversea" | "api_key" | null;
export type StepCredentialValidity = "missing" | "valid" | "invalid" | "unavailable";

export interface StepLoginStatus {
	/**
	 * A Step model credential exists (a `step` entry in `auth.json`, or
	 * `STEP_API_KEY`). This says nothing about the account session and nothing
	 * about whether the provider accepts the credential: those are `session` and
	 * `validity`.
	 */
	readonly credentialConfigured: boolean;
	readonly loginMethod: StepLoginMethod;
	/** Stored login profile, when the credential came from a known one. */
	readonly profile?: StepLoginProfileId;
	readonly account?: string;
	readonly validity: StepCredentialValidity;
	readonly error?: string;
	/**
	 * Account session state, when one was ever stored.
	 *
	 * Reported separately from `validity`, which only describes the API key: a
	 * user who signed in before the session existed has a working key and no
	 * session, and that is not a fault.
	 */
	readonly session?: StepLoginSessionStatus;
}

/** Whether a usable account session is on disk right now. */
export interface StepLoginSessionStatus {
	readonly state: "ready" | "expiring" | "expired" | "missing";
	/** Unix seconds when the session can no longer be renewed. */
	readonly refreshExpiresAt?: number;
}

export interface StepLoginStatusOptions {
	readonly authPath: string;
	readonly env?: Record<string, string | undefined>;
	readonly fetch?: typeof fetch;
	readonly apiBaseUrl?: string;
}

export async function getStepLoginStatus(options: StepLoginStatusOptions): Promise<StepLoginStatus> {
	// The account session sits beside the credential file being inspected, not
	// beside whatever the process's auth path happens to be. Without this a host
	// that passes an isolated `authPath` reads another directory's
	// `step-login.json`, so the key and the identity disagree.
	const env: Record<string, string | undefined> = {
		...(options.env ?? process.env),
		STEPCODE_AUTH_PATH: options.authPath,
	};
	const stored = readStoredCredential("step", options.authPath) as
		| { type?: string; access?: unknown; refresh?: unknown; uid?: unknown; profile?: unknown }
		| undefined;
	const envKey = env.STEP_API_KEY?.trim();
	const storedAccess = stored?.type === "oauth" && typeof stored.access === "string" ? stored.access.trim() : "";
	const storedProfileId = typeof stored?.profile === "string" ? stored.profile.trim() : "";
	const storedApiKey = storedProfileId === "platform_cn" || storedProfileId === "platform_oversea";
	const access = envKey ?? storedAccess;
	const loginMethod: StepLoginMethod =
		envKey || storedApiKey ? "api_key" : access ? planLoginMethod(storedProfileId) : null;
	if (!access || !loginMethod) {
		return {
			credentialConfigured: false,
			loginMethod: null,
			validity: "missing",
			session: describeStepLoginSession(env),
		};
	}

	const accountValue = envKey ? undefined : (stored?.uid ?? stored?.profile);
	const account = typeof accountValue === "string" && accountValue.trim() ? accountValue.trim() : undefined;
	// The stored profile also decides which region's endpoint validates the
	// credential: an oversea plan token is rejected by the mainland endpoint.
	const profile = storedProfileId
		? resolveStepLoginProfiles(env).find((candidate) => candidate.id === storedProfileId)
		: undefined;
	const identity = {
		credentialConfigured: true,
		loginMethod,
		...(profile ? { profile: profile.id } : {}),
		...(account ? { account } : {}),
		session: describeStepLoginSession(env),
	} as const;
	const baseUrl =
		options.apiBaseUrl ??
		profile?.baseUrl ??
		createStepProviderConfig().baseUrl ??
		"https://api.stepfun.com/step_plan";
	const result = await validateStepApiKey({ apiKey: access, baseUrl, fetch: options.fetch });
	return { ...identity, ...result };
}

export interface StepApiKeyValidation {
	/** `invalid` means the provider rejected the key; `unavailable` means no verdict (network, 5xx). */
	readonly validity: "valid" | "invalid" | "unavailable";
	readonly error?: string;
}

/**
 * Ask a Step endpoint whether a key is accepted, by listing models with it.
 *
 * Only 401/403 count as a rejection. Any other failure leaves the key's
 * validity unknown, because an outage is not something a new key fixes.
 */
export async function validateStepApiKey(input: {
	readonly apiKey: string;
	/** Profile API base, with or without the trailing `/v1`. */
	readonly baseUrl: string;
	readonly fetch?: typeof fetch;
	readonly signal?: AbortSignal;
}): Promise<StepApiKeyValidation> {
	try {
		const fetchFn = input.fetch ?? fetch;
		const normalizedBaseUrl = input.baseUrl.replace(/\/$/, "");
		const modelsUrl = normalizedBaseUrl.endsWith("/v1")
			? `${normalizedBaseUrl}/models`
			: `${normalizedBaseUrl}/v1/models`;
		const timeout = AbortSignal.timeout(10_000);
		const response = await fetchFn(modelsUrl, {
			method: "GET",
			headers: { accept: "application/json", authorization: `Bearer ${input.apiKey.trim()}` },
			signal: input.signal ? AbortSignal.any([input.signal, timeout]) : timeout,
		});
		if (response.status === 401 || response.status === 403) return { validity: "invalid" };
		if (!response.ok) return { validity: "unavailable", error: `HTTP ${response.status}` };
		return { validity: "valid" };
	} catch {
		return { validity: "unavailable", error: "network_error" };
	}
}

/** Browser-login profiles differ only by region; an unknown profile is mainland. */
function planLoginMethod(profileId: string): StepLoginMethod {
	return profileId === "step_plan_oversea" ? "step_plan_oversea" : "step_plan";
}

/**
 * Describe the account session without touching the network.
 *
 * Reported next to — never instead of — the API key's validity, so a user who
 * only ever had a key still sees a clean status.
 */
function describeStepLoginSession(env: Record<string, string | undefined>): StepLoginSessionStatus {
	const state = readStepLoginState(env);
	// A session retired as unredeemable leaves a marker: the user has to sign in
	// again, which is not the same as never having signed in.
	if (!state) return readStepLoginExpiredAt(env) === undefined ? { state: "missing" } : { state: "expired" };
	const nowSec = Math.floor(Date.now() / 1000);
	if (state.refreshExpiresAt !== undefined && state.refreshExpiresAt <= nowSec) {
		return { state: "expired", refreshExpiresAt: state.refreshExpiresAt };
	}
	// Mirrors the refresh margin so the reported state matches what the next use
	// will actually do.
	if (state.accessExpiresAt - STEP_LOGIN_REFRESH_MARGIN_SEC <= nowSec) return { state: "expiring" };
	return {
		state: "ready",
		...(state.refreshExpiresAt === undefined ? {} : { refreshExpiresAt: state.refreshExpiresAt }),
	};
}
