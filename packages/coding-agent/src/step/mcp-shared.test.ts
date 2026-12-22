import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { InvalidGrantError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createEventBus } from "../core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../core/extensions/loader.ts";
import type { StepConfigDocument } from "./config-toml.ts";
import {
	callStepMcpServerTool,
	closeStepMcpPool,
	configureStepMcpPool,
	createStepMcpExtension,
	createStepMcpHostWarmup,
	getStepMcpPoolSnapshot,
	getStepMcpStatuses,
	StepMcpServerUnavailableError,
	stdioServerCwd,
	verifyStepMcpServer,
} from "./mcp.ts";

const config = vi.hoisted(() => ({ value: {} as StepConfigDocument }));
vi.mock("./config-toml.ts", () => ({ readGlobalStepConfig: () => config.value }));
vi.mock("./plugins.ts", () => ({
	defaultStepPluginsDir: () => "/unused-test-plugins",
	listStepPluginDirectories: async () => [],
	readStepPluginManifest: async () => ({ manifest: undefined, errors: [] }),
	ensureBuiltinPluginsInstalled: async () => ({ installed: [], warnings: [] }),
	provisionBuiltinPlugin: async () => undefined,
}));
const authorization = vi.hoisted(() => ({ revision: "", failRefresh: false }));
vi.mock("./mcp-oauth.ts", () => ({
	hasStoredMcpOAuthCredential: () => Boolean(authorization.revision),
	mcpOAuthCredentialRevision: () => authorization.revision,
	getMcpOAuthSupport: () => "direct",
	createStoredMcpOAuthProvider: () => ({
		tokens: () => {
			if (authorization.failRefresh) throw new InvalidGrantError("fixture expired refresh");
			return { access_token: "fixture", token_type: "Bearer" };
		},
	}),
}));

const cleanups: Array<() => Promise<void>> = [];
beforeEach(() => {
	config.value = {};
	authorization.revision = "";
	authorization.failRefresh = false;
});
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	await closeStepMcpPool();
});

/** A Streamable HTTP MCP peer that counts `initialize` requests, one per client connection. */
async function countingServer() {
	let unauthorized = false;
	let unavailable = false;
	let initializations = 0;
	const server = createServer(async (req, res) => {
		if (unauthorized) return void res.writeHead(401).end();
		if (unavailable) return void res.writeHead(503).end();
		if (req.method !== "POST") return void res.writeHead(405).end();
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(Buffer.from(chunk));
		const message = JSON.parse(Buffer.concat(chunks).toString()) as { id?: number; method: string };
		if (message.id === undefined) return void res.writeHead(202).end();
		let result: unknown;
		if (message.method === "initialize") {
			initializations++;
			result = {
				protocolVersion: "2025-03-26",
				capabilities: { tools: {} },
				serverInfo: { name: "count", version: "1" },
			};
		} else {
			result = { tools: [{ name: "probe", inputSchema: { type: "object", properties: {} } }] };
		}
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Missing test port");
	cleanups.push(async () => {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});
	return {
		url: `http://127.0.0.1:${address.port}/mcp`,
		initializations: () => initializations,
		setUnauthorized: (value: boolean) => {
			unauthorized = value;
		},
		setUnavailable: (value: boolean) => {
			unavailable = value;
		},
	};
}

/**
 * A Streamable HTTP MCP peer with two tools: `echo` answers its arguments as
 * JSON text, `fail` answers a tool error. Counts `initialize` like `countingServer`.
 */
async function toolServer() {
	let initializations = 0;
	const calls: unknown[] = [];
	const server = createServer(async (req, res) => {
		if (req.method !== "POST") return void res.writeHead(405).end();
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(Buffer.from(chunk));
		const message = JSON.parse(Buffer.concat(chunks).toString()) as {
			id?: number;
			method: string;
			params?: { name?: string; arguments?: unknown };
		};
		if (message.id === undefined) return void res.writeHead(202).end();
		let result: unknown;
		if (message.method === "initialize") {
			initializations++;
			result = {
				protocolVersion: "2025-03-26",
				capabilities: { tools: {} },
				serverInfo: { name: "tools", version: "1" },
			};
		} else if (message.method === "tools/list") {
			result = {
				tools: [
					{ name: "echo", inputSchema: { type: "object", properties: {} } },
					{ name: "fail", inputSchema: { type: "object", properties: {} } },
				],
			};
		} else if (message.method === "tools/call") {
			calls.push(message.params);
			result =
				message.params?.name === "fail"
					? { isError: true, content: [{ type: "text", text: "site not found" }] }
					: { content: [{ type: "text", text: JSON.stringify(message.params?.arguments ?? {}) }] };
		} else {
			result = {};
		}
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Missing test port");
	cleanups.push(async () => {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});
	return { url: `http://127.0.0.1:${address.port}/mcp`, initializations: () => initializations, calls };
}

/** One session: its own extension instance and context, as each Web chat or `/new` creates. */
async function session() {
	const runtime = createExtensionRuntime();
	const extension = await loadExtensionFromFactory(createStepMcpExtension(), process.cwd(), createEventBus(), runtime);
	const notify = vi.fn();
	const ctx = { cwd: process.cwd(), mode: "rpc", isProjectTrusted: () => false, ui: { notify } };
	let stopped = false;
	const stop = async (reason: "quit" | "new" = "quit") => {
		if (stopped) return;
		stopped = true;
		await extension.handlers.get("session_shutdown")![0]({ type: "session_shutdown", reason }, ctx);
	};
	cleanups.push(() => stop());
	await extension.handlers.get("session_start")![0]({ type: "session_start" }, ctx);
	const beforeAgentStart = () => extension.handlers.get("before_agent_start")![0]({ type: "before_agent_start" }, ctx);
	return { extension, stop, beforeAgentStart, notify };
}

test("sessions in one process share one connection per server", async () => {
	const server = await countingServer();
	config.value = { mcp_servers: { docs: { url: server.url } } };
	const first = await session();
	const second = await session();
	expect(first.extension.tools.has("docs__probe")).toBe(true);
	expect(second.extension.tools.has("docs__probe")).toBe(true);
	expect(server.initializations()).toBe(1);
	expect(getStepMcpPoolSnapshot()).toEqual([{ name: "docs", leases: 2, connected: true }]);

	// One session quitting must not close the connection the other still uses.
	await first.stop();
	expect(getStepMcpPoolSnapshot()).toEqual([{ name: "docs", leases: 1, connected: true }]);
	await second.stop();
	expect(getStepMcpPoolSnapshot()).toEqual([]);
});

test("a replacement session reuses the connection the previous one released", async () => {
	const server = await countingServer();
	config.value = { mcp_servers: { docs: { url: server.url } } };
	const first = await session();
	await first.stop("new");
	const replacement = await session();
	expect(replacement.extension.tools.has("docs__probe")).toBe(true);
	expect(server.initializations()).toBe(1);
});

test("shared = false gives each session its own connection", async () => {
	const server = await countingServer();
	config.value = { mcp_servers: { browser: { url: server.url, shared: false } } };
	const first = await session();
	const second = await session();
	expect(first.extension.tools.has("browser__probe")).toBe(true);
	expect(second.extension.tools.has("browser__probe")).toBe(true);
	expect(server.initializations()).toBe(2);
	// A private connection closes with its session even on replacement: nobody else can reuse it.
	await first.stop("new");
	expect(getStepMcpPoolSnapshot()).toHaveLength(1);
});

test("host warmup connects global servers before any session and sessions reuse them", async () => {
	const server = await countingServer();
	config.value = { mcp_servers: { docs: { url: server.url } } };
	const warmup = createStepMcpHostWarmup();
	cleanups.push(() => warmup.release());
	await warmup.sync(process.cwd());
	await vi.waitFor(() => expect(getStepMcpPoolSnapshot()).toEqual([{ name: "docs", leases: 1, connected: true }]));
	expect(server.initializations()).toBe(1);

	const chat = await session();
	expect(chat.extension.tools.has("docs__probe")).toBe(true);
	expect(server.initializations()).toBe(1);
	// The host keeps the server up after the chat quits.
	await chat.stop();
	expect(getStepMcpPoolSnapshot()).toEqual([{ name: "docs", leases: 1, connected: true }]);
});

test("host warmup releases servers removed from the configuration", async () => {
	configureStepMcpPool({ idleMs: 0 });
	cleanups.push(async () => configureStepMcpPool({ idleMs: 30_000 }));
	const kept = await countingServer();
	const removed = await countingServer();
	config.value = { mcp_servers: { kept: { url: kept.url }, removed: { url: removed.url } } };
	const warmup = createStepMcpHostWarmup();
	cleanups.push(() => warmup.release());
	await warmup.sync(process.cwd());
	await vi.waitFor(() => expect(getStepMcpPoolSnapshot().filter((entry) => entry.connected)).toHaveLength(2));

	config.value = { mcp_servers: { kept: { url: kept.url } } };
	await warmup.sync(process.cwd());
	await vi.waitFor(() => expect(getStepMcpPoolSnapshot().map((entry) => entry.name)).toEqual(["kept"]));
});

test("host authorization failure is typed and every explicit authorization gets a fresh connection", async () => {
	const server = await countingServer();
	server.setUnauthorized(true);
	config.value = { mcp_servers: { docs: { url: server.url } } };
	const warmup = createStepMcpHostWarmup();
	cleanups.push(() => warmup.release());
	await warmup.sync(process.cwd());
	await vi.waitFor(() =>
		expect(warmup.statuses()).toEqual([{ name: "docs", status: "failed", toolCount: 0, authRequired: true }]),
	);
	server.setUnauthorized(false);
	authorization.revision = "first-authorization";
	// Existing key configuration is preserved, but no longer blocks the chosen OAuth mode.
	config.value = { mcp_servers: { docs: { url: server.url, bearer_token_env_var: "STEP_TEST_MISSING_OAUTH_KEY" } } };
	await warmup.sync(process.cwd());
	await vi.waitFor(() => expect(warmup.statuses()).toEqual([{ name: "docs", status: "connected", toolCount: 1 }]));
	expect(server.initializations()).toBe(1);
	authorization.revision = "second-authorization";
	await warmup.sync(process.cwd());
	await vi.waitFor(() => expect(server.initializations()).toBe(2));
	await warmup.release();
	expect(warmup.statuses()).toEqual([]);
});

test("expired OAuth grants require authorization without interpreting error prose", async () => {
	const server = await countingServer();
	config.value = { mcp_servers: { docs: { url: server.url } } };
	authorization.revision = "expired-authorization";
	authorization.failRefresh = true;
	const warmup = createStepMcpHostWarmup();
	cleanups.push(() => warmup.release());
	await warmup.sync(process.cwd());
	await vi.waitFor(() =>
		expect(warmup.statuses()).toEqual([{ name: "docs", status: "failed", toolCount: 0, authRequired: true }]),
	);
	expect(server.initializations()).toBe(0);
});

test("a session does not wait for a server the host knows is down, and gains its tools once it recovers", async () => {
	const down = await countingServer();
	const up = await countingServer();
	down.setUnavailable(true);
	config.value = { mcp_servers: { down: { url: down.url }, up: { url: up.url } } };
	const warmup = createStepMcpHostWarmup();
	cleanups.push(() => warmup.release());
	await warmup.sync(process.cwd());
	await vi.waitFor(() =>
		expect(warmup.statuses()).toEqual([
			{ name: "down", status: "failed", toolCount: 0 },
			{ name: "up", status: "connected", toolCount: 1 },
		]),
	);
	// The failed server stays in the pool, recovering, instead of leaving for the next session to start.
	expect(getStepMcpPoolSnapshot()).toEqual([
		{ name: "down", leases: 1, connected: false },
		{ name: "up", leases: 1, connected: true },
	]);

	const chat = await session();
	expect(chat.extension.tools.has("up__probe")).toBe(true);
	expect(chat.extension.tools.has("down__probe")).toBe(false);
	expect(getStepMcpStatuses().find((status) => status.name === "down")?.error).toContain("Retrying in the background");
	// An RPC host transcript keeps notices for good; status surfaces show this state instead.
	expect(chat.notify).not.toHaveBeenCalled();

	// Reconnect (`sync`) retries now; the session publishes the tools without a new prompt.
	down.setUnavailable(false);
	await warmup.sync(process.cwd());
	await vi.waitFor(() => expect(chat.extension.tools.has("down__probe")).toBe(true));
	await vi.waitFor(() =>
		expect(warmup.statuses()).toContainEqual({ name: "down", status: "connected", toolCount: 1 }),
	);
	expect(down.initializations()).toBe(1);
});

test("verifying a server the host holds as recovering answers from a real attempt, not the backoff", async () => {
	const server = await countingServer();
	server.setUnavailable(true);
	config.value = { mcp_servers: { docs: { url: server.url } } };
	const warmup = createStepMcpHostWarmup();
	cleanups.push(() => warmup.release());
	await warmup.sync(process.cwd());
	await vi.waitFor(() => expect(warmup.statuses()).toEqual([{ name: "docs", status: "failed", toolCount: 0 }]));

	// Still down: the failure is reported although the host keeps retrying.
	await expect(verifyStepMcpServer("docs", AbortSignal.timeout(5_000))).rejects.not.toMatchObject({
		name: "TimeoutError",
	});

	server.setUnavailable(false);
	await expect(verifyStepMcpServer("docs", AbortSignal.timeout(5_000))).resolves.toBe(1);
	// The attempt connected the host's own entry, so nothing else has to reconnect it.
	await vi.waitFor(() => expect(warmup.statuses()).toEqual([{ name: "docs", status: "connected", toolCount: 1 }]));
	expect(server.initializations()).toBe(1);
});

test("host warmup skips servers that must not be shared", async () => {
	const server = await countingServer();
	config.value = { mcp_servers: { browser: { url: server.url, shared: false } } };
	const warmup = createStepMcpHostWarmup();
	cleanups.push(() => warmup.release());
	await warmup.sync(process.cwd());
	expect(getStepMcpPoolSnapshot()).toEqual([]);
	expect(server.initializations()).toBe(0);
});

test("a stdio server starts in the host's directory by path, or in home once that path is gone", () => {
	const cwd = vi.spyOn(process, "cwd");
	try {
		cwd.mockReturnValue(tmpdir());
		expect(stdioServerCwd()).toBe(tmpdir());
		// A working directory deleted externally and not recreated.
		cwd.mockReturnValue(join(tmpdir(), "stepcode-deleted-host-cwd-does-not-exist"));
		expect(stdioServerCwd()).toBe(homedir());
		cwd.mockImplementation(() => {
			throw Object.assign(new Error("uv_cwd"), { code: "ENOENT" });
		});
		expect(stdioServerCwd()).toBe(homedir());
	} finally {
		cwd.mockRestore();
	}
});

test("a server added mid-session reuses the connection another session already holds", async () => {
	const server = await countingServer();
	const open = await session();
	config.value = { mcp_servers: { docs: { url: server.url } } };
	const other = await session();
	expect(server.initializations()).toBe(1);

	await open.beforeAgentStart();
	expect(open.extension.tools.has("docs__probe")).toBe(true);
	expect(server.initializations()).toBe(1);
	expect(getStepMcpPoolSnapshot()).toEqual([{ name: "docs", leases: 2, connected: true }]);
	await other.stop();
});

test("a server removed mid-session is released at once but stays open for a session still holding it", async () => {
	const server = await countingServer();
	config.value = { mcp_servers: { docs: { url: server.url } } };
	const first = await session();
	const second = await session();

	config.value = {};
	await first.beforeAgentStart();
	expect(first.extension.tools.has("docs__probe")).toBe(false);
	expect(getStepMcpPoolSnapshot()).toEqual([{ name: "docs", leases: 1, connected: true }]);

	await second.beforeAgentStart();
	expect(second.extension.tools.has("docs__probe")).toBe(false);
	// No idle grace: the identity is no longer configured, so nothing will reuse it.
	expect(getStepMcpPoolSnapshot()).toEqual([]);
});

test("a host tool call reuses the warmed connection and answers the tool's text", async () => {
	const server = await toolServer();
	config.value = { mcp_servers: { pages: { url: server.url } } };
	const warmup = createStepMcpHostWarmup();
	cleanups.push(() => warmup.release());
	await warmup.sync(process.cwd());
	await vi.waitFor(() => expect(getStepMcpPoolSnapshot()).toEqual([{ name: "pages", leases: 1, connected: true }]));

	const result = await callStepMcpServerTool({ server: "pages", tool: "echo", arguments: { site: "42" } });
	expect(JSON.parse(result.text)).toEqual({ site: "42" });
	expect(server.calls).toEqual([{ name: "echo", arguments: { site: "42" } }]);
	// The call borrowed the Host's connection and gave its lease back.
	expect(server.initializations()).toBe(1);
	expect(getStepMcpPoolSnapshot()).toEqual([{ name: "pages", leases: 1, connected: true }]);
});

test("a host tool call tells an unknown server or tool from a tool's own error", async () => {
	const server = await toolServer();
	config.value = { mcp_servers: { pages: { url: server.url }, off: { url: server.url, enabled: false } } };
	await expect(callStepMcpServerTool({ server: "missing", tool: "echo" })).rejects.toMatchObject({
		name: "StepMcpServerUnavailableError",
		reason: "not-configured",
	});
	await expect(callStepMcpServerTool({ server: "off", tool: "echo" })).rejects.toBeInstanceOf(
		StepMcpServerUnavailableError,
	);
	await expect(callStepMcpServerTool({ server: "pages", tool: "absent" })).rejects.toMatchObject({
		reason: "tool-missing",
	});
	const failure = await callStepMcpServerTool({ server: "pages", tool: "fail" }).catch((error: unknown) => error);
	expect(failure).toBeInstanceOf(Error);
	expect(failure).not.toBeInstanceOf(StepMcpServerUnavailableError);
	expect((failure as Error).message).toBe("site not found");
});

test("a host tool call that cannot connect reports the start failure", async () => {
	config.value = { mcp_servers: { pages: { url: "http://127.0.0.1:9/mcp", startup_timeout_sec: 2 } } };
	await expect(callStepMcpServerTool({ server: "pages", tool: "echo" })).rejects.toMatchObject({
		reason: "start-failed",
	});
	// A failed start leaves nothing in the pool for the next call to inherit.
	expect(getStepMcpPoolSnapshot()).toEqual([]);
});
