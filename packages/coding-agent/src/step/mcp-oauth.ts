import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { auth, UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import type {
	OAuthClientInformationMixed,
	OAuthClientMetadata,
	OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import lockfile from "proper-lockfile";
import { openBrowser } from "../utils/open-browser.ts";
import { resolveStepConfigRoot } from "./environment.ts";
import { fetchReviewedMcpOAuth, isReviewedOAuthUrl, reviewedMcpOAuthPolicy } from "./mcp-oauth-http.ts";

/** How long `step mcp login` waits for the browser to come back. */
const OAUTH_CALLBACK_TIMEOUT_SEC = 300;

/** Path the loopback listener accepts; anything else is not our callback. */
const OAUTH_CALLBACK_PATH = "/callback";

interface StoredCredential {
	serverName: string;
	serverUrl: string;
	clientInformation?: OAuthClientInformationMixed;
	tokens: OAuthTokens;
	/** Changes on explicit authorization, not automatic token refresh. */
	authorizationId?: string;
}
interface CredentialStore {
	[key: string]: StoredCredential;
}

/** Create a non-interactive provider that reuses and refreshes saved MCP tokens. */
export function createStoredMcpOAuthProvider(
	name: string,
	serverUrl: string,
	env: NodeJS.ProcessEnv = process.env,
	signal?: AbortSignal,
): {
	readonly redirectUrl: undefined;
	readonly clientMetadata: OAuthClientMetadata;
	clientInformation(): OAuthClientInformationMixed | undefined;
	tokens(): OAuthTokens | undefined;
	prepareTokenRequest(): URLSearchParams;
	saveClientInformation(value: OAuthClientInformationMixed): void;
	saveTokens(value: OAuthTokens): void;
	redirectToAuthorization(): never;
	saveCodeVerifier(value: string): void;
	codeVerifier(): string;
} {
	let entry = loadStore(env)[key(name, serverUrl)];
	let clientInformation = entry?.clientInformation;
	let codeVerifier = "";
	const currentTokens = () => {
		signal?.throwIfAborted();
		const current = loadStore(env)[key(name, serverUrl)];
		return Boolean(current) === Boolean(entry) && current?.authorizationId === entry?.authorizationId
			? current?.tokens
			: undefined;
	};
	return {
		redirectUrl: undefined,
		clientMetadata: {
			client_name: "Step Code",
			redirect_uris: [],
			grant_types: ["authorization_code", "refresh_token"],
			response_types: ["code"],
			token_endpoint_auth_method: "none",
		},
		clientInformation: () => clientInformation,
		tokens: currentTokens,
		prepareTokenRequest: () => {
			const refresh = currentTokens()?.refresh_token;
			if (!refresh) throw new UnauthorizedError("MCP authorization requires a new login");
			return new URLSearchParams({ grant_type: "refresh_token", refresh_token: refresh });
		},
		saveClientInformation: (value) => {
			signal?.throwIfAborted();
			clientInformation = value;
		},
		saveTokens: (tokens) => {
			signal?.throwIfAborted();
			const next = { ...entry, serverName: name, serverUrl, clientInformation, tokens };
			updateStore(env, (store) => {
				const id = key(name, serverUrl);
				const current = store[id];
				if (Boolean(current) !== Boolean(entry) || current?.authorizationId !== entry?.authorizationId)
					throw new Error("MCP authorization changed during refresh");
				next.tokens = { ...tokens, refresh_token: tokens.refresh_token ?? current?.tokens.refresh_token };
				store[id] = next;
			});
			entry = next;
		},
		redirectToAuthorization: () => {
			throw new Error(`MCP server '${name}' requires login; run step mcp login ${name}`);
		},
		saveCodeVerifier: (value) => {
			codeVerifier = value;
		},
		codeVerifier: () => codeVerifier,
	};
}

export function hasStoredMcpOAuthCredential(
	name: string,
	serverUrl: string,
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return Boolean(loadStore(env)[key(name, serverUrl)]?.tokens?.access_token);
}

export function getMcpOAuthSupport(serverUrl: string): "direct" | "unavailable" | undefined {
	let url: URL;
	try {
		url = new URL(serverUrl);
	} catch {
		return undefined;
	}
	if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return undefined;
	const resource = url.href.replace(/\/$/u, "");
	if (reviewedMcpOAuthPolicy(serverUrl)) return "direct";
	return resource === "https://mcp.slack.com/mcp" ? "unavailable" : undefined;
}

/** Opaque connection identity; it never exposes access or refresh credentials. */
export function mcpOAuthCredentialRevision(
	name: string,
	serverUrl: string,
	env: NodeJS.ProcessEnv = process.env,
): string {
	const entry = loadStore(env)[key(name, serverUrl)];
	return entry?.tokens?.access_token
		? typeof entry.authorizationId === "string"
			? entry.authorizationId
			: "stored"
		: "";
}

function credentialsPath(env: NodeJS.ProcessEnv = process.env): string {
	// Beside `config.toml`, `auth.json` and `models.json`. Recomputing this from
	// the home directory would strand credentials in a second location whenever a
	// host injects STEP_CODING_AGENT_DIR.
	return join(resolveStepConfigRoot(env), ".credentials.json");
}

function key(name: string, url: string): string {
	return `${name}|${url}`;
}

function loadStore(env: NodeJS.ProcessEnv): CredentialStore {
	const path = credentialsPath(env);
	if (!existsSync(path)) return {};
	const info = lstatSync(path);
	if (!info.isFile() || info.isSymbolicLink()) throw new Error("MCP credential store must be a regular file");
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error();
		return parsed as CredentialStore;
	} catch {
		throw new Error("MCP credential store is unreadable");
	}
}

function updateStore(env: NodeJS.ProcessEnv, change: (store: CredentialStore) => void): void {
	const path = credentialsPath(env);
	mkdirSync(resolveStepConfigRoot(env), { recursive: true, mode: 0o700 });
	const release = lockfile.lockSync(path, { realpath: false });
	const temporary = `${path}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
	try {
		const store = loadStore(env);
		change(store);
		writeFileSync(temporary, `${JSON.stringify(store, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
		renameSync(temporary, path);
	} finally {
		if (existsSync(temporary)) rmSync(temporary);
		release();
	}
}

export interface McpOAuthInteraction {
	readonly signal?: AbortSignal;
	/** Host supplies this instead of launching a browser or writing an authorization URL to logs. */
	readonly onAuthUrl?: (url: string) => void;
	readonly force?: boolean;
	/** Checked immediately before credentials are persisted, after an asynchronous exchange. */
	readonly canSave?: () => boolean | Promise<boolean>;
}

export async function loginMcpServer(
	name: string,
	serverUrl: string,
	oauthConfig: { client_id?: string; client_secret?: string; scopes?: string[]; callback_port?: number } = {},
	env: NodeJS.ProcessEnv = process.env,
	interaction: McpOAuthInteraction = {},
): Promise<void> {
	interaction.signal?.throwIfAborted();
	const existingCredential = loadStore(env)[key(name, serverUrl)];
	const lifetime = new AbortController();
	const policy = reviewedMcpOAuthPolicy(serverUrl);
	const authorizationId = randomBytes(16).toString("hex");
	let resolveCode: (code: string) => void = () => undefined;
	let rejectCode: (error: Error) => void = () => undefined;
	const code = new Promise<string>((resolve, reject) => {
		resolveCode = resolve;
		rejectCode = reject;
	});
	// The flow can fail before anything awaits `code`. Keep a handler attached so
	// a late rejection cannot crash the CLI as an unhandled rejection.
	void code.catch(() => undefined);
	// The authorization server echoes this back. Comparing it rejects a callback
	// that some other page in the user's browser aimed at our loopback port.
	const state = randomBytes(32).toString("base64url");
	let callbackReceived = false;
	const callback = createServer((request, response) => {
		if (request.method !== "GET" || callbackReceived) {
			response.writeHead(callbackReceived ? 409 : 405);
			response.end("Authorization callback is not available");
			return;
		}
		const outcome = resolveOAuthCallback(new URL(request.url ?? "/", "http://127.0.0.1"), state, {
			resolve: (value) => {
				callbackReceived = true;
				resolveCode(value);
			},
			reject: (error) => {
				callbackReceived = true;
				rejectCode(error);
			},
		});
		if (outcome.status === 200) response.writeHead(200, { "content-type": "text/html" });
		else response.writeHead(outcome.status);
		response.end(outcome.body);
	});
	// A declared port is not a preference: providers that only accept a
	// pre-registered redirect URI reject anything else, so a taken port has to
	// surface as an error rather than silently move the listener elsewhere.
	const port = oauthConfig.callback_port ?? 0;
	try {
		await new Promise<void>((resolve, reject) => {
			callback.once("error", reject);
			callback.listen(port, "127.0.0.1", () => {
				callback.removeListener("error", reject);
				resolve();
			});
		});
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		throw new Error(
			port === 0
				? `Could not open an OAuth callback port: ${detail}`
				: `Could not open OAuth callback port ${port} for '${name}': ${detail}`,
		);
	}
	const address = callback.address();
	if (!address || typeof address === "string") throw new Error("Could not allocate OAuth callback port");
	const redirectUrl = `http://127.0.0.1:${address.port}${OAUTH_CALLBACK_PATH}`;
	let codeVerifier = "";
	let clientInformation: OAuthClientInformationMixed | undefined =
		interaction.force && !oauthConfig.client_id ? undefined : existingCredential?.clientInformation;
	if (oauthConfig.client_id) {
		clientInformation = {
			client_id: oauthConfig.client_id,
			...(oauthConfig.client_secret ? { client_secret: oauthConfig.client_secret } : {}),
		};
	}
	const metadata = buildOAuthClientMetadata(redirectUrl, oauthConfig);
	// The same string the client registered with. Deriving both from one helper
	// keeps the registration and the authorization request from drifting apart.
	const scope = metadata.scope;
	const provider = {
		redirectUrl: redirectUrl,
		clientMetadata: metadata,
		clientInformation: () => clientInformation,
		saveClientInformation: (value: OAuthClientInformationMixed) => {
			clientInformation = value;
		},
		state: () => state,
		tokens: () => (interaction.force ? undefined : loadStore(env)[key(name, serverUrl)]?.tokens),
		saveTokens: async (tokens: OAuthTokens) => {
			lifetime.signal.throwIfAborted();
			if (interaction.canSave && !(await interaction.canSave())) throw new Error("MCP authorization target changed");
			lifetime.signal.throwIfAborted();
			updateStore(env, (store) => {
				store[key(name, serverUrl)] = { serverName: name, serverUrl, clientInformation, tokens, authorizationId };
			});
		},
		redirectToAuthorization: (url: URL) => {
			lifetime.signal.throwIfAborted();
			if (policy && !isReviewedOAuthUrl(url, policy.authorization))
				throw new Error("Unreviewed OAuth authorization destination");
			if (interaction.onAuthUrl) interaction.onAuthUrl(url.toString());
			else {
				process.stderr.write(`Open this URL to authorize ${name}:\n${url}\n`);
				void openBrowser(url.toString());
			}
		},
		saveCodeVerifier: (value: string) => {
			codeVerifier = value;
		},
		codeVerifier: () => codeVerifier,
	};
	// Never park the CLI on a browser tab the user closed, and let Ctrl-C out of
	// the wait instead of leaving the listener holding the event loop open.
	const cancel = (error: Error) => {
		lifetime.abort(error);
		rejectCode(error);
	};
	const timer = setTimeout(
		() => cancel(new Error(`Timed out after ${OAUTH_CALLBACK_TIMEOUT_SEC}s waiting for OAuth authorization.`)),
		OAUTH_CALLBACK_TIMEOUT_SEC * 1_000,
	);
	const onInterrupt = () => cancel(new Error(`Authorization for '${name}' was canceled.`));
	if (!interaction.onAuthUrl) process.once("SIGINT", onInterrupt);
	interaction.signal?.addEventListener("abort", onInterrupt, { once: true });
	if (interaction.signal?.aborted) onInterrupt();
	const onServerError = (error: Error) => cancel(error);
	callback.on("error", onServerError);
	try {
		// Let the SDK derive the RFC 9728 metadata URL. Passing one built here
		// would drop the resource path (`https://host/mcp`) and, because an
		// explicit URL disables the SDK's path-aware discovery and root fallback,
		// break every server that publishes the path-suffixed document.
		const authenticate = (authorizationCode?: string) =>
			auth(provider, {
				serverUrl,
				...(scope ? { scope } : {}),
				...(authorizationCode ? { authorizationCode } : {}),
				fetchFn: async (input, init) => {
					const signal = AbortSignal.any([
						lifetime.signal,
						AbortSignal.timeout(30_000),
						...(init?.signal ? [init.signal] : []),
						...(input instanceof Request ? [input.signal] : []),
					]);
					if (!policy) return fetch(input, { ...init, signal });
					try {
						return await fetchReviewedMcpOAuth(input, init, { signal, origins: policy.requests });
					} catch (error) {
						// The SDK retries discovery failures; a rejected boundary must stop the entire flow.
						lifetime.abort(error);
						throw error;
					}
				},
			});
		const result = await authenticate();
		if (result === "REDIRECT") await authenticate(await code);
		lifetime.signal.throwIfAborted();
		if (!interaction.onAuthUrl) process.stdout.write(`Authenticated MCP server '${name}'.\n`);
	} finally {
		clearTimeout(timer);
		process.removeListener("SIGINT", onInterrupt);
		interaction.signal?.removeEventListener("abort", onInterrupt);
		lifetime.abort();
		callback.removeListener("error", onServerError);
		callback.closeAllConnections();
		await new Promise<void>((resolve) => callback.close(() => resolve()));
	}
}

/**
 * Build the metadata a dynamically registered client presents.
 *
 * Exported so the scope string that reaches both registration and the
 * authorization request can be asserted without standing up a provider.
 */
export function buildOAuthClientMetadata(
	redirectUrl: string,
	oauthConfig: { client_secret?: string; scopes?: string[] },
): OAuthClientMetadata {
	const scope = oauthConfig.scopes?.filter((entry) => entry.trim()).join(" ") || undefined;
	return {
		client_name: "Step Code",
		redirect_uris: [redirectUrl],
		grant_types: ["authorization_code", "refresh_token"],
		response_types: ["code"],
		token_endpoint_auth_method: oauthConfig.client_secret ? "client_secret_post" : "none",
		// Declared at registration as well as on the request: a dynamically
		// registered client that never asked for these scopes is refused them.
		...(scope ? { scope } : {}),
	};
}

/**
 * Decide how to answer one loopback callback request.
 *
 * Split out from the listener so the two security checks — our path only, and
 * a state matching the one we generated — are testable without a browser.
 */
export function resolveOAuthCallback(
	url: URL,
	state: string,
	sink: { resolve(code: string): void; reject(error: Error): void },
): { status: number; body: string } {
	if (url.pathname !== OAUTH_CALLBACK_PATH) return { status: 404, body: "Not found" };
	if (!matchesState(url.searchParams.get("state"), state)) return { status: 400, body: "Invalid OAuth state" };
	const error = url.searchParams.get("error");
	if (error) {
		sink.reject(new Error(`OAuth authorization failed: ${error}`));
		return { status: 400, body: "Authorization failed" };
	}
	const authorizationCode = url.searchParams.get("code");
	if (!authorizationCode) return { status: 400, body: "Missing authorization code" };
	sink.resolve(authorizationCode);
	return { status: 200, body: "Authorization received. Return to Step Code to check the connection status." };
}

/** Compare the echoed OAuth state without leaking its length through timing. */
function matchesState(received: string | null, expected: string): boolean {
	if (received === null) return false;
	const a = Buffer.from(received);
	const b = Buffer.from(expected);
	return a.length === b.length && timingSafeEqual(a, b);
}

export function logoutMcpServer(name: string, serverUrl: string, env: NodeJS.ProcessEnv = process.env): boolean {
	let removed = false;
	updateStore(env, (store) => {
		const entry = key(name, serverUrl);
		removed = Boolean(store[entry]);
		delete store[entry];
	});
	return removed;
}
