import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveStepConfigRoot } from "../src/step/environment.ts";
import { callStepMcpServerTool, closeStepMcpPool, connectStepMcpServer } from "../src/step/mcp.ts";
import {
	createStoredMcpOAuthProvider,
	getMcpOAuthSupport,
	hasStoredMcpOAuthCredential,
	loginMcpServer,
	mcpOAuthCredentialRevision,
} from "../src/step/mcp-oauth.ts";
import { createReviewedMcpTransportFetch } from "../src/step/mcp-oauth-http.ts";

vi.mock("../src/utils/open-browser.ts", () => ({
	openBrowser: () => {
		throw new Error("Host OAuth must not open a browser itself");
	},
}));
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

async function fixture() {
	const directory = mkdtempSync(join(tmpdir(), "mcp-oauth-host-"));
	cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
	const env = { HOME: directory, STEP_CODING_AGENT_DIR: join(directory, ".stepcode", "agent") };
	let origin = "";
	let challenge = "";
	let failToken = false;
	const server = createServer(async (request, response) => {
		let body = "";
		for await (const chunk of request) body += chunk;
		response.setHeader("content-type", "application/json");
		if (request.url?.startsWith("/.well-known/oauth-protected-resource")) {
			response.end(JSON.stringify({ resource: `${origin}/mcp`, authorization_servers: [origin] }));
		} else if (request.url === "/.well-known/oauth-authorization-server") {
			response.end(
				JSON.stringify({
					issuer: origin,
					authorization_endpoint: `${origin}/authorize`,
					token_endpoint: `${origin}/token`,
					registration_endpoint: `${origin}/register`,
					response_types_supported: ["code"],
					grant_types_supported: ["authorization_code"],
					code_challenge_methods_supported: ["S256"],
					token_endpoint_auth_methods_supported: ["none"],
				}),
			);
		} else if (request.url === "/register") {
			response.end(JSON.stringify({ ...JSON.parse(body), client_id: "fixture-client" }));
		} else if (request.url === "/token") {
			const parameters = new URLSearchParams(body);
			const digest = createHash("sha256")
				.update(parameters.get("code_verifier") ?? "")
				.digest("base64url");
			if (failToken || digest !== challenge) {
				response.writeHead(400);
				response.end(JSON.stringify({ error: "invalid_grant" }));
			} else
				response.end(
					JSON.stringify({
						access_token: "fixture-access",
						token_type: "Bearer",
						refresh_token: "fixture-refresh",
					}),
				);
		} else {
			response.writeHead(404);
			response.end("{}");
		}
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("No fixture port");
	origin = `http://127.0.0.1:${address.port}`;
	cleanup.push(
		() =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	);
	return {
		env,
		url: `${origin}/mcp`,
		directory,
		failToken: () => {
			failToken = true;
		},
		authorize: (url: string) => {
			const authorization = new URL(url);
			challenge = authorization.searchParams.get("code_challenge") ?? "";
			expect(authorization.searchParams.get("code_challenge_method")).toBe("S256");
			const callback = new URL(authorization.searchParams.get("redirect_uri")!);
			callback.searchParams.set("code", "fixture-code");
			callback.searchParams.set("state", authorization.searchParams.get("state")!);
			return fetch(callback).then((response) => response.text());
		},
	};
}

function transportFixture(
	options: {
		challengeStatus?: 401 | 403;
		issuer?: string;
		tokenEndpoint?: string;
		tokenResponse?: () => Response | Promise<Response>;
		postSse?: boolean;
		basic?: boolean;
		getUnauthorized?: boolean;
		getSse?: (signal: AbortSignal | null | undefined) => Response;
	} = {},
) {
	const directory = mkdtempSync(join(tmpdir(), "mcp-refresh-"));
	cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
	const previous = process.env.STEP_CODING_AGENT_DIR;
	process.env.STEP_CODING_AGENT_DIR = join(directory, "agent");
	cleanup.push(() => {
		if (previous === undefined) delete process.env.STEP_CODING_AGENT_DIR;
		else process.env.STEP_CODING_AGENT_DIR = previous;
	});
	const resource = "https://mcp.datalayer.run/mcp";
	const issuer = options.issuer ?? "https://prod1.datalayer.run";
	const tokenEndpoint = options.tokenEndpoint ?? `${issuer}/token`;
	const provider = createStoredMcpOAuthProvider("fixture", resource);
	provider.saveClientInformation(
		options.basic
			? {
					...provider.clientMetadata,
					client_id: "fixture-client",
					client_secret: "fixture-secret",
					token_endpoint_auth_method: "client_secret_basic",
				}
			: { client_id: "fixture-client" },
	);
	provider.saveTokens({ access_token: "old-access", refresh_token: "fixture-refresh", token_type: "Bearer" });
	const requests: Array<{ url: string; headers: Headers; body?: RequestInit["body"] }> = [];
	let challenge = !options.getUnauthorized;
	let getChallenge = options.getUnauthorized === true;
	let grants = 0;
	const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const url = String(input);
		requests.push({ url, headers: new Headers(init?.headers), body: init?.body });
		if (url === tokenEndpoint && init?.body instanceof URLSearchParams) {
			expect(init.body.get("grant_type")).toBe("refresh_token");
			expect(init.body.get("refresh_token")).toBe("fixture-refresh");
			grants++;
			return options.tokenResponse
				? options.tokenResponse()
				: Response.json({ access_token: `new-access-${grants}`, token_type: "Bearer" });
		}
		if (url === resource) {
			if (init?.method === "GET") {
				if (getChallenge) {
					getChallenge = false;
					return new Response(null, { status: 401 });
				}
				if (options.getSse) return options.getSse(init.signal);
			}
			if (init?.method !== "POST") return new Response(null, { status: 405 });
			const message = JSON.parse(String(init.body));
			if (message.id === undefined) return new Response(null, { status: 202 });
			if (challenge) {
				challenge = false;
				return new Response(null, {
					status: options.challengeStatus ?? 401,
					headers: { "WWW-Authenticate": `Bearer error="insufficient_scope", scope="fixture-${grants}"` },
				});
			}
			const result =
				message.method === "initialize"
					? {
							protocolVersion: message.params.protocolVersion,
							capabilities: { tools: {} },
							serverInfo: { name: "fixture", version: "1" },
						}
					: { tools: [] };
			const reply = { jsonrpc: "2.0", id: message.id, result };
			if (options.postSse)
				return new Response(
					`:${"x".repeat(1024 * 1024 + 1)}\n\nevent: message\ndata: ${JSON.stringify(reply)}\n\n`,
					{ headers: { "content-type": "text/event-stream" } },
				);
			return Response.json(reply);
		}
		if (url.startsWith("https://mcp.datalayer.run/.well-known/oauth-protected-resource"))
			return Response.json({ resource, authorization_servers: [issuer] });
		if (url === `${issuer}/.well-known/oauth-authorization-server`)
			return Response.json({
				issuer,
				authorization_endpoint: `${issuer}/authorize`,
				token_endpoint: tokenEndpoint,
				response_types_supported: ["code"],
				token_endpoint_auth_methods_supported: [options.basic ? "client_secret_basic" : "none"],
			});
		throw new Error("Unexpected in-memory MCP request");
	});
	cleanup.push(() => {
		fetcher.mockRestore();
	});
	return {
		resource,
		requests,
		grants: () => grants,
		challenge: () => {
			challenge = true;
		},
		tokens: () => provider.tokens(),
	};
}

describe("reviewed browser OAuth support", () => {
	it("pool close waits for a stdio child already closing through the lifetime signal", async () => {
		const directory = mkdtempSync(join(tmpdir(), "mcp-close-"));
		cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
		const previous = process.env.STEP_CODING_AGENT_DIR;
		process.env.STEP_CODING_AGENT_DIR = join(directory, "agent");
		cleanup.push(() => {
			if (previous === undefined) delete process.env.STEP_CODING_AGENT_DIR;
			else process.env.STEP_CODING_AGENT_DIR = previous;
		});
		const script = join(directory, "server.mjs"),
			closing = join(directory, "closing"),
			release = join(directory, "release"),
			done = join(directory, "done");
		writeFileSync(
			script,
			`import {writeFileSync,existsSync} from 'node:fs';
let pending='';process.stdin.setEncoding('utf8');
process.stdin.on('data',chunk=>{pending+=chunk;for(;;){const end=pending.indexOf('\\n');if(end<0)break;const message=JSON.parse(pending.slice(0,end));pending=pending.slice(end+1);if(message.id===undefined)continue;
const result=message.method==='initialize'?{protocolVersion:message.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}}:message.method==='tools/list'?{tools:[{name:'noop',inputSchema:{type:'object'}}]}:{content:[{type:'text',text:'ok'}]};process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:message.id,result})+'\\n');}});
process.stdin.on('end',()=>{writeFileSync(${JSON.stringify(closing)},'closing');const timer=setInterval(()=>{if(existsSync(${JSON.stringify(release)})){clearInterval(timer);writeFileSync(${JSON.stringify(done)},'done');process.exit(0);}},10);});`,
		);
		writeFileSync(
			join(directory, "config.toml"),
			`[mcp_servers.slow]\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(script)}]\n`,
		);
		await callStepMcpServerTool({ server: "slow", tool: "noop" });
		let settled = false;
		const stopped = closeStepMcpPool().then(() => {
			settled = true;
		});
		try {
			await vi.waitFor(() => expect(existsSync(closing)).toBe(true));
			expect(settled).toBe(false);
			writeFileSync(release, "release");
			await stopped;
			expect(existsSync(done)).toBe(true);
		} finally {
			writeFileSync(release, "release");
			await stopped;
			await vi.waitFor(() => expect(existsSync(done)).toBe(true));
		}
	});
	it("a resource error-body deadline interrupts a stalled read", async () => {
		const resource = new URL("https://mcp.datalayer.run/mcp");
		const lifetime = new AbortController();
		const deadline = new AbortController();
		const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
		let entered = () => {};
		const waiting = new Promise<void>((resolve) => {
			entered = resolve;
		});
		let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
		let cancelled = false;
		const native = vi.spyOn(globalThis, "fetch").mockImplementation(
			async () =>
				new Response(
					new ReadableStream<Uint8Array>(
						{
							start(controller) {
								stream = controller;
							},
							pull() {
								entered();
							},
							cancel() {
								cancelled = true;
							},
						},
						{ highWaterMark: 0 },
					),
					{ status: 401 },
				),
		);
		const fetcher = createReviewedMcpTransportFetch({
			resource,
			resourceHeaders: {},
			signal: lifetime.signal,
			abort: (reason) => lifetime.abort(reason),
		});
		expect(fetcher).toBeDefined();
		let outcome = "pending";
		const work = fetcher!(resource, { method: "GET", headers: { accept: "text/event-stream" } }).then(
			() => {
				outcome = "resolved";
			},
			() => {
				outcome = "rejected";
			},
		);
		try {
			await waiting;
			deadline.abort(new Error("Fixture body deadline"));
			await new Promise((resolve) => setImmediate(resolve));
			expect(outcome).toBe("rejected");
			expect(cancelled).toBe(true);
		} finally {
			if (!cancelled) stream?.close();
			await work;
			native.mockRestore();
			timeout.mockRestore();
		}
	});
	it.each([401, 403] as const)(
		"actual MCP transport refreshes after %i without leaking resource headers",
		async (challengeStatus) => {
			const f = transportFixture({ challengeStatus });
			const connection = await connectStepMcpServer({
				name: "fixture",
				declaration: {
					url: f.resource,
					http_headers: {
						"X-Resource-Secret": "fixture-only",
						Cookie: "fixture-cookie",
						Accept: "wrong-resource-accept",
					},
				},
			});
			cleanup.push(() => connection.client.close());
			expect(f.grants()).toBe(1);
			f.challenge();
			await connection.client.listTools();
			expect(f.grants()).toBe(2);
			expect(f.tokens()?.refresh_token).toBe("fixture-refresh");
			for (const request of f.requests) {
				if (request.url === f.resource) {
					expect(request.headers.get("x-resource-secret")).toBe("fixture-only");
					expect(request.headers.get("cookie")).toBe("fixture-cookie");
					expect(request.headers.get("accept")).not.toBe("wrong-resource-accept");
				} else {
					expect(request.headers.has("x-resource-secret")).toBe(false);
					expect(request.headers.has("cookie")).toBe(false);
				}
			}
		},
	);
	it.each(["exact limit", "single overflow", "chunked overflow", "declared overflow", "cancel during read"])(
		"pooled OAuth response boundary: %s",
		async (mode) => {
			const limit = 1024 * 1024;
			const base = JSON.stringify({ access_token: "bounded", token_type: "Bearer", padding: "" });
			const size = mode === "exact limit" ? limit : mode === "declared overflow" ? base.length : limit + 1;
			const bytes = Buffer.from(
				JSON.stringify({ access_token: "bounded", token_type: "Bearer", padding: "x".repeat(size - base.length) }),
			);
			const chunks =
				mode === "chunked overflow" || mode === "cancel during read"
					? [bytes.subarray(0, limit / 2), bytes.subarray(limit / 2)]
					: [bytes];
			const controller = new AbortController();
			let reads = 0;
			const f = transportFixture({
				tokenResponse: () =>
					new Response(
						new ReadableStream<Uint8Array>(
							{
								pull(stream) {
									const chunk = chunks.shift();
									if (!chunk) {
										stream.close();
										return;
									}
									reads++;
									stream.enqueue(chunk);
									if (mode === "cancel during read")
										controller.abort(new Error("Fixture cancelled during token read"));
								},
							},
							{ highWaterMark: 0 },
						),
						{ headers: mode === "declared overflow" ? { "content-length": String(limit + 1) } : {} },
					),
			});
			const request = connectStepMcpServer({ name: "fixture", declaration: { url: f.resource } }, controller.signal);
			if (mode === "exact limit") {
				const connection = await request;
				cleanup.push(() => connection.client.close());
				expect(f.tokens()?.access_token).toBe("bounded");
			} else {
				await expect(request).rejects.toThrow();
				await new Promise((resolve) => setImmediate(resolve));
				expect(f.tokens()?.access_token).toBe("old-access");
				if (mode === "declared overflow") expect(reads).toBe(0);
				if (mode === "chunked overflow") expect(reads).toBe(2);
			}
			expect(f.grants()).toBe(1);
		},
	);

	it("GET 401 refresh also isolates resource headers", async () => {
		const f = transportFixture({ getUnauthorized: true });
		const connection = await connectStepMcpServer({
			name: "fixture",
			declaration: { url: f.resource, http_headers: { "X-Resource-Secret": "fixture-only" } },
		});
		cleanup.push(() => connection.client.close());
		await vi.waitFor(() => expect(f.grants()).toBe(1));
		for (const request of f.requests.filter((request) => request.url !== f.resource))
			expect(request.headers.has("x-resource-secret")).toBe(false);
	});

	it("a live GET stream survives OAuth deadlines and oversized SSE comments", async () => {
		const deadlines: AbortController[] = [];
		const timer = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
			const controller = new AbortController();
			deadlines.push(controller);
			return controller.signal;
		});
		cleanup.push(() => {
			timer.mockRestore();
		});
		let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
		let streamSignal: AbortSignal | null | undefined;
		let notifications = 0;
		const f = transportFixture({
			getSse: (signal) => {
				streamSignal = signal;
				return new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							stream = controller;
							controller.enqueue(new TextEncoder().encode(`:${"x".repeat(1024 * 1024 + 1)}\n\n`));
						},
					}),
					{ headers: { "content-type": "text/event-stream" } },
				);
			},
		});
		const connection = await connectStepMcpServer(
			{ name: "fixture", declaration: { url: f.resource } },
			undefined,
			() => {
				notifications++;
			},
		);
		cleanup.push(async () => {
			await connection.client.close();
			stream?.close();
		});
		await vi.waitFor(() => expect(stream).toBeDefined());
		for (const deadline of deadlines) deadline.abort(new Error("Fixture deadline expired"));
		expect(streamSignal?.aborted).toBe(false);
		expect(connection.signal.aborted).toBe(false);
		stream?.enqueue(
			new TextEncoder().encode(
				'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n',
			),
		);
		await vi.waitFor(() => expect(notifications).toBe(1));
		await connection.client.listTools();
	});

	it("SDK token Basic authentication survives resource-header isolation", async () => {
		const f = transportFixture({ basic: true });
		const connection = await connectStepMcpServer({ name: "fixture", declaration: { url: f.resource } });
		cleanup.push(() => connection.client.close());
		const token = f.requests.find((request) => request.body instanceof URLSearchParams);
		expect(token?.headers.get("authorization")).toBe(
			`Basic ${Buffer.from("fixture-client:fixture-secret").toString("base64")}`,
		);
	});

	it("closing a connection prevents a late refresh response from changing stored tokens", async () => {
		let entered = () => {};
		let release = () => {};
		const started = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const f = transportFixture({
			tokenResponse: async () => {
				entered();
				await held;
				return Response.json({ access_token: "late", token_type: "Bearer" });
			},
		});
		const controller = new AbortController();
		const request = connectStepMcpServer({ name: "fixture", declaration: { url: f.resource } }, controller.signal);
		const rejected = expect(request).rejects.toThrow();
		try {
			await started;
			controller.abort(new Error("Fixture connection closed"));
			release();
			await rejected;
			await new Promise((resolve) => setImmediate(resolve));
			expect(f.tokens()?.access_token).toBe("old-access");
		} finally {
			release();
			await rejected;
		}
	});

	it("MCP POST SSE responses can exceed the OAuth body limit", async () => {
		const f = transportFixture({ postSse: true });
		const connection = await connectStepMcpServer({ name: "fixture", declaration: { url: f.resource } });
		cleanup.push(() => connection.client.close());
		expect(connection.tools).toEqual([]);
		expect(f.grants()).toBe(1);
	});

	it.each(["other resource issuer", "browser-only domain", "resource alias oversized token"])(
		"pooled OAuth refuses %s",
		async (failure) => {
			const oversized = () =>
				new Response(
					JSON.stringify({ access_token: "unsafe", token_type: "Bearer", padding: "x".repeat(1024 * 1024) }),
					{ headers: { "content-type": "text/event-stream" } },
				);
			const f = transportFixture(
				failure === "other resource issuer"
					? { issuer: "https://mcp.cloudflare.com" }
					: failure === "browser-only domain"
						? { tokenEndpoint: "https://account-devops.aliyun.com/token" }
						: { tokenEndpoint: "https://mcp.datalayer.run/mcp", tokenResponse: oversized },
			);
			await expect(
				connectStepMcpServer({
					name: "fixture",
					declaration: {
						url: f.resource,
						http_headers: { "X-Resource-Secret": "fixture-only", Accept: "text/event-stream" },
					},
				}),
			).rejects.toThrow();
			expect(f.tokens()?.access_token).toBe("old-access");
			expect(
				f.requests.every((request) =>
					["https://mcp.datalayer.run", "https://prod1.datalayer.run"].includes(new URL(request.url).origin),
				),
			).toBe(true);
			for (const request of f.requests.filter((request) => request.body instanceof URLSearchParams))
				expect(request.headers.has("x-resource-secret")).toBe(false);
		},
	);

	it("completes PKCE without opening the browser and changes identity on reauthorization only", async () => {
		const f = await fixture();
		let callback: Promise<string> | undefined;
		const onAuthUrl = (url: string) => {
			callback = f.authorize(url);
		};
		await loginMcpServer("demo", f.url, {}, f.env, { onAuthUrl, force: true });
		expect(await callback).toContain("Authorization received");
		expect(hasStoredMcpOAuthCredential("demo", f.url, f.env)).toBe(true);
		expect(statSync(join(resolveStepConfigRoot(f.env), ".credentials.json")).mode & 0o777).toBe(0o600);
		const staleProvider = createStoredMcpOAuthProvider("demo", f.url, f.env);
		const first = mcpOAuthCredentialRevision("demo", f.url, f.env);
		expect(first).not.toContain("fixture-access");
		createStoredMcpOAuthProvider("demo", f.url, f.env).saveTokens({
			access_token: "refreshed-fixture",
			token_type: "Bearer",
		});
		expect(mcpOAuthCredentialRevision("demo", f.url, f.env)).toBe(first);
		await loginMcpServer("demo", f.url, {}, f.env, { onAuthUrl, force: true });
		await callback;
		expect(mcpOAuthCredentialRevision("demo", f.url, f.env)).not.toBe(first);
		expect(staleProvider.tokens()).toBeUndefined();
		expect(() => staleProvider.saveTokens({ access_token: "stale-fixture", token_type: "Bearer" })).toThrow(
			/changed during refresh/,
		);
		expect(createStoredMcpOAuthProvider("demo", f.url, f.env).tokens()?.access_token).toBe("fixture-access");
	});
	it("cancels pending browser approval without storing credentials", async () => {
		const f = await fixture();
		const controller = new AbortController();
		await expect(
			loginMcpServer("demo", f.url, {}, f.env, { signal: controller.signal, onAuthUrl: () => controller.abort() }),
		).rejects.toThrow(/canceled/);
		expect(existsSync(join(resolveStepConfigRoot(f.env), ".credentials.json"))).toBe(false);
	});
	it.each(["changed", "token failure"])("does not save credentials after %s", async (mode) => {
		const f = await fixture();
		if (mode === "token failure") f.failToken();
		let callback: Promise<string> | undefined;
		await expect(
			loginMcpServer("demo", f.url, {}, f.env, {
				onAuthUrl: (url) => {
					callback = f.authorize(url);
				},
				canSave: () => mode !== "changed",
			}),
		).rejects.toThrow();
		await callback;
		expect(hasStoredMcpOAuthCredential("demo", f.url, f.env)).toBe(false);
	});
	it("times out a browser flow without persisting credentials", async () => {
		const f = await fixture();
		const schedule = globalThis.setTimeout;
		const timer = vi
			.spyOn(globalThis, "setTimeout")
			.mockImplementation((callback, delay, ...args) =>
				schedule(callback, delay === 300_000 ? 200 : delay, ...args),
			);
		try {
			await expect(loginMcpServer("demo", f.url, {}, f.env, { onAuthUrl: () => undefined })).rejects.toThrow(
				/Timed out/,
			);
			expect(hasStoredMcpOAuthCredential("demo", f.url, f.env)).toBe(false);
		} finally {
			timer.mockRestore();
		}
	});
	it.each(["issuer", "registration", "authorization", "token", "oversized", "redirect"])(
		"refuses an unsafe OAuth %s without storing credentials",
		async (failure) => {
			const f = await fixture();
			const nativeFetch = globalThis.fetch;
			const resource = "https://mcp.cloudflare.com/mcp";
			const origin = new URL(resource).origin;
			const calls: string[] = [];
			const redirects: Array<RequestInit["redirect"]> = [];
			const controller = new AbortController();
			let opened = false;
			let callback: Promise<string> | undefined;
			const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
				const url = new URL(input instanceof Request ? input.url : String(input));
				if (url.hostname === "127.0.0.1" && url.pathname === "/callback") return nativeFetch(input, init);
				calls.push(url.href);
				redirects.push(init?.redirect);
				if (url.origin !== origin) return new Response("{}", { status: 400 });
				if (failure === "redirect") {
					return new Response(null, { status: 302, headers: { location: "http://127.0.0.1:9999/private" } });
				}
				const response = await nativeFetch(new URL(url.pathname, f.url), init);
				const body = JSON.parse((await response.text()).replaceAll(new URL(f.url).origin, origin));
				if (failure === "issuer" && body.authorization_servers)
					body.authorization_servers = ["http://127.0.0.1:9999"];
				if (failure === "registration" && body.registration_endpoint)
					body.registration_endpoint = "https://unreviewed.example/register";
				if (failure === "authorization" && body.authorization_endpoint)
					body.authorization_endpoint = "https://unreviewed.example/authorize";
				if (failure === "token" && body.token_endpoint) body.token_endpoint = "https://unreviewed.example/token";
				if (failure === "oversized") body.padding = "x".repeat(1024 * 1024);
				return new Response(JSON.stringify(body), {
					status: response.status,
					headers: { "content-type": "application/json" },
				});
			});
			try {
				await expect(
					loginMcpServer("demo", resource, {}, f.env, {
						signal: controller.signal,
						onAuthUrl: (url) => {
							opened = true;
							if (failure === "token") callback = f.authorize(url);
							else controller.abort();
						},
					}),
				).rejects.toThrow();
				await callback;
				expect(opened).toBe(failure === "token");
				if (failure === "redirect") expect(redirects.every((mode) => mode === "error")).toBe(true);
				expect(calls.every((url) => new URL(url).origin === origin)).toBe(true);
				expect(hasStoredMcpOAuthCredential("demo", resource, f.env)).toBe(false);
			} finally {
				fetcher.mockRestore();
			}
		},
	);

	it.each([
		["https://mcp.cloudflare.com/mcp", "https://mcp.cloudflare.com", "https://mcp.cloudflare.com/authorize"],
		[
			"https://mcp.datalayer.run/mcp",
			"https://prod1.datalayer.run/api/iam/v1/oauth",
			"https://prod1.datalayer.run/api/iam/v1/oauth/authorize",
		],
		[
			"https://openapi-rdc.aliyuncs.com/ai/mcp",
			"https://openapi-rdc.aliyuncs.com",
			"https://account-devops.aliyun.com/v1/oauth2/authorize",
		],
	])("preserves the reviewed PKCE flow for %s", async (resource, issuer, authorization) => {
		const f = await fixture();
		const nativeFetch = globalThis.fetch;
		const localOrigin = new URL(f.url).origin;
		const calls: string[] = [];
		let callback: Promise<string> | undefined;
		const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			if (url.origin === localOrigin || url.hostname === "127.0.0.1") return nativeFetch(input, init);
			calls.push(url.href);
			const path = url.pathname.includes("oauth-protected-resource")
				? "/.well-known/oauth-protected-resource/mcp"
				: url.pathname.includes(".well-known")
					? "/.well-known/oauth-authorization-server"
					: `/${url.pathname.split("/").at(-1)}`;
			const response = await nativeFetch(new URL(path, f.url), init);
			const body = JSON.parse((await response.text()).replaceAll(localOrigin, issuer));
			if (body.authorization_servers) {
				body.authorization_servers = [issuer];
				body.resource = resource;
			}
			if (body.authorization_endpoint) body.authorization_endpoint = authorization;
			return new Response(JSON.stringify(body), {
				status: response.status,
				headers: { "content-type": "application/json" },
			});
		});
		try {
			await loginMcpServer("demo", resource, {}, f.env, {
				onAuthUrl: (url) => {
					callback = f.authorize(url);
				},
			});
			expect(await callback).toContain("Authorization received");
			expect(hasStoredMcpOAuthCredential("demo", resource, f.env)).toBe(true);
			expect(calls.some((url) => url === `${issuer}/token`)).toBe(true);
			expect(
				calls.every((url) => [new URL(resource).origin, new URL(issuer).origin].includes(new URL(url).origin)),
			).toBe(true);
		} finally {
			fetcher.mockRestore();
		}
	});

	it("offers direct OAuth only for reviewed resource URLs", () => {
		for (const url of [
			"https://mcp.cloudflare.com/mcp",
			"https://mcp.datalayer.run/mcp",
			"https://openapi-rdc.aliyuncs.com/ai/mcp",
		])
			expect(getMcpOAuthSupport(url)).toBe("direct");
		expect(getMcpOAuthSupport("https://mcp.slack.com/mcp")).toBe("unavailable");
		for (const url of [
			"https://mcp.cloudflare.com.evil.test/mcp",
			"https://user:secret@mcp.cloudflare.com/mcp",
			"http://mcp.cloudflare.com/mcp",
			"https://mcp.cloudflare.com/mcp?token=x",
			"https://mcp.excalidraw.com",
			"invalid",
		])
			expect(getMcpOAuthSupport(url)).toBeUndefined();
	});
});
