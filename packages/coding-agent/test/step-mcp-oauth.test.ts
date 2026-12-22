import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { auth } from "@modelcontextprotocol/sdk/client/auth.js";
import { afterEach, describe, expect, it } from "vitest";
import {
	buildOAuthClientMetadata,
	createStoredMcpOAuthProvider,
	hasStoredMcpOAuthCredential,
	loginMcpServer,
	logoutMcpServer,
	resolveOAuthCallback,
} from "../src/step/mcp-oauth.ts";

function sink(): { calls: string[]; resolve(code: string): void; reject(error: Error): void } {
	const calls: string[] = [];
	return {
		calls,
		resolve: (code) => calls.push(`resolve:${code}`),
		reject: (error) => calls.push(`reject:${error.message}`),
	};
}

function callbackUrl(query: string, path = "/callback"): URL {
	return new URL(`${path}${query}`, "http://127.0.0.1");
}

describe("MCP OAuth callback", () => {
	it("ignores any path other than the callback path", () => {
		const target = sink();

		expect(resolveOAuthCallback(callbackUrl("?code=abc&state=s", "/"), "s", target)).toEqual({
			status: 404,
			body: "Not found",
		});
		expect(target.calls).toEqual([]);
	});

	it("refuses a callback whose state is missing or forged", () => {
		// A page in another tab can reach the loopback port. Without this check it
		// could hand us an authorization code minted for a different client.
		const target = sink();

		expect(resolveOAuthCallback(callbackUrl("?code=abc"), "expected", target).status).toBe(400);
		expect(resolveOAuthCallback(callbackUrl("?code=abc&state=other"), "expected", target)).toEqual({
			status: 400,
			body: "Invalid OAuth state",
		});
		// A prefix must not pass either: the comparison is length-checked first.
		expect(resolveOAuthCallback(callbackUrl("?code=abc&state=expect"), "expected", target).status).toBe(400);
		expect(target.calls).toEqual([]);
	});

	it("reports an authorization error and a missing code separately", () => {
		const denied = sink();
		expect(resolveOAuthCallback(callbackUrl("?error=access_denied&state=s"), "s", denied)).toEqual({
			status: 400,
			body: "Authorization failed",
		});
		expect(denied.calls).toEqual(["reject:OAuth authorization failed: access_denied"]);

		const empty = sink();
		expect(resolveOAuthCallback(callbackUrl("?state=s"), "s", empty)).toEqual({
			status: 400,
			body: "Missing authorization code",
		});
		expect(empty.calls).toEqual([]);
	});

	it("accepts the authorization code when the state matches", () => {
		const target = sink();

		expect(resolveOAuthCallback(callbackUrl("?code=abc&state=s"), "s", target)).toEqual({
			status: 200,
			body: "Authorization received. Return to Step Code to check the connection status.",
		});
		expect(target.calls).toEqual(["resolve:abc"]);
	});
});

describe("MCP OAuth client metadata", () => {
	it("declares the configured scopes so registration requests them too", () => {
		expect(buildOAuthClientMetadata("http://127.0.0.1:1/callback", { scopes: ["read", " ", "write"] })).toMatchObject(
			{
				client_name: "Step Code",
				redirect_uris: ["http://127.0.0.1:1/callback"],
				scope: "read write",
				token_endpoint_auth_method: "none",
			},
		);
	});

	it("omits the scope entirely when none are configured", () => {
		expect(buildOAuthClientMetadata("http://127.0.0.1:1/callback", {})).not.toHaveProperty("scope");
		expect(buildOAuthClientMetadata("http://127.0.0.1:1/callback", { scopes: [" "] })).not.toHaveProperty("scope");
	});

	it("switches the auth method when a client secret is configured", () => {
		expect(buildOAuthClientMetadata("http://127.0.0.1:1/callback", { client_secret: "s" })).toMatchObject({
			token_endpoint_auth_method: "client_secret_post",
		});
	});
});

describe("MCP OAuth login", () => {
	it("fails by name when the declared callback port is unavailable", async () => {
		// A provider that only accepts a pre-registered redirect URI would reject
		// a silently relocated listener, so the taken port has to surface here.
		const occupied = createServer(() => undefined);
		await new Promise<void>((resolve) => occupied.listen(0, "127.0.0.1", resolve));
		const address = occupied.address();
		if (!address || typeof address === "string") throw new Error("no port");

		try {
			await expect(
				loginMcpServer("demo", "https://example.invalid/mcp", { callback_port: address.port }),
			).rejects.toThrow(`Could not open OAuth callback port ${address.port} for 'demo'`);
		} finally {
			await new Promise<void>((resolve) => occupied.close(() => resolve()));
		}
	});
});

describe("MCP OAuth credential storage", () => {
	const roots: string[] = [];

	function makeEnv(): { env: NodeJS.ProcessEnv; configRoot: string } {
		const root = join(process.cwd(), `test-step-mcp-oauth-${Date.now()}-${Math.random().toString(16).slice(2)}`);
		const configRoot = join(root, ".stepcode");
		mkdirSync(configRoot, { recursive: true });
		roots.push(root);
		return { env: { HOME: root, STEP_CODING_AGENT_DIR: join(configRoot, "agent") }, configRoot };
	}

	afterEach(() => {
		for (const root of roots.splice(0)) {
			if (existsSync(root)) rmSync(root, { recursive: true, force: true });
		}
	});

	it("the actual SDK refreshes stored tokens and preserves or rotates the refresh token", async () => {
		const { env, configRoot } = makeEnv();
		const url = "https://example.invalid/mcp";
		const provider = createStoredMcpOAuthProvider("demo", url, env);
		provider.saveClientInformation({ client_id: "fixture-client" });
		provider.saveTokens({ access_token: "old-access", refresh_token: "refresh-one", token_type: "Bearer" });
		const grants: string[] = [];
		const fetcher: typeof fetch = async (input, init) => {
			const path = new URL(String(input)).pathname;
			if (path.startsWith("/.well-known/oauth-protected-resource"))
				return Response.json({ resource: url, authorization_servers: ["https://example.invalid"] });
			if (path === "/.well-known/oauth-authorization-server")
				return Response.json({
					issuer: "https://example.invalid",
					authorization_endpoint: "https://example.invalid/authorize",
					token_endpoint: "https://example.invalid/token",
					response_types_supported: ["code"],
					token_endpoint_auth_methods_supported: ["none"],
				});
			if (path !== "/token") throw new Error("Unexpected OAuth fixture request");
			const form = new URLSearchParams(String(init?.body));
			expect(form.get("grant_type")).toBe("refresh_token");
			grants.push(form.get("refresh_token") ?? "");
			return Response.json({
				access_token: `access-${grants.length}`,
				token_type: "Bearer",
				...(grants.length === 2 ? { refresh_token: "refresh-two" } : {}),
			});
		};
		for (let index = 0; index < 3; index++)
			expect(await auth(provider, { serverUrl: url, fetchFn: fetcher })).toBe("AUTHORIZED");
		expect(grants).toEqual(["refresh-one", "refresh-one", "refresh-two"]);
		expect(
			JSON.parse(readFileSync(join(configRoot, ".credentials.json"), "utf8"))[`demo|${url}`].tokens.refresh_token,
		).toBe("refresh-two");
	});

	it("a closed provider cannot prepare a grant or overwrite credentials", () => {
		const { env, configRoot } = makeEnv();
		const controller = new AbortController();
		const provider = createStoredMcpOAuthProvider("demo", "https://example.invalid/mcp", env, controller.signal);
		provider.saveTokens({ access_token: "current", refresh_token: "refresh", token_type: "Bearer" });
		const path = join(configRoot, ".credentials.json");
		const before = readFileSync(path);
		controller.abort(new Error("Connection closed"));
		expect(() => provider.prepareTokenRequest()).toThrow("Connection closed");
		expect(() => provider.saveClientInformation({ client_id: "late" })).toThrow("Connection closed");
		expect(() => provider.saveTokens({ access_token: "late", token_type: "Bearer" })).toThrow("Connection closed");
		expect(readFileSync(path)).toEqual(before);
	});

	it("stores credentials beside the config, not inside an injected agent directory", () => {
		const { env, configRoot } = makeEnv();
		const provider = createStoredMcpOAuthProvider("demo", "https://example.invalid/mcp", env);
		expect(provider.clientMetadata.client_name).toBe("Step Code");

		provider.saveTokens({ access_token: "token", token_type: "Bearer" });

		const path = join(configRoot, ".credentials.json");
		expect(existsSync(path)).toBe(true);
		expect(existsSync(join(configRoot, "agent", ".credentials.json"))).toBe(false);
		expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
			"demo|https://example.invalid/mcp": { serverName: "demo", tokens: { access_token: "token" } },
		});
		expect(hasStoredMcpOAuthCredential("demo", "https://example.invalid/mcp", env)).toBe(true);

		expect(logoutMcpServer("demo", "https://example.invalid/mcp", env)).toBe(true);
		expect(logoutMcpServer("demo", "https://example.invalid/mcp", env)).toBe(false);
		expect(hasStoredMcpOAuthCredential("demo", "https://example.invalid/mcp", env)).toBe(false);
	});
});
