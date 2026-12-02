import type * as NodeOs from "node:os";

type ProcessWithOsBuiltinModule = typeof process & {
	getBuiltinModule?: (id: "node:os") => typeof NodeOs;
};

/**
 * Client identity a host appends to the provider `User-Agent`, so the receiving
 * side can attribute a request to the product that sent it instead of only the
 * runtime. Both halves must already be wire-ready: the value is validated, never
 * rewritten.
 */
export interface UserAgentClient {
	/** RFC 9110 product token, such as `stepcode-cli`. */
	readonly name: string;
	/** Release version sent alongside the product token, such as `1.4.2`. */
	readonly version: string;
}

// RFC 9110 product token: tchar only, so the `/` separator stays unambiguous.
const PRODUCT_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,64}$/u;

function loadNodeOs(): typeof NodeOs | null {
	if (typeof process === "undefined" || !(process.versions?.node || process.versions?.bun)) {
		return null;
	}
	return (process as ProcessWithOsBuiltinModule).getBuiltinModule?.("node:os") ?? null;
}

// Keep runtime OS loading browser-safe. A top-level runtime import of node:os breaks browser/Vite builds.
const nodeOs = loadNodeOs();

/** Runtime half of the `User-Agent`: the product name plus the OS facts we always report. */
function runtimeToken(): string {
	return nodeOs ? `stepcode (${nodeOs.platform()} ${nodeOs.release()}; ${nodeOs.arch()})` : "stepcode (browser)";
}

/**
 * Render `name/version` for a host-supplied client.
 *
 * Returns undefined when either half would produce an invalid header value, so
 * a malformed identity drops the client token instead of corrupting the runtime
 * token or injecting extra header syntax.
 */
function clientToken(client: UserAgentClient): string | undefined {
	const name = client.name.trim();
	const version = client.version.trim();
	if (!PRODUCT_TOKEN.test(name) || !PRODUCT_TOKEN.test(version)) return undefined;
	return `${name}/${version}`;
}

/**
 * The provider `User-Agent`: the runtime token, followed by the client's
 * `name/version` when `client` is supplied and valid — for example
 * `stepcode (darwin 25.1.0; arm64) stepcode-cli/1.4.2`.
 */
export function getPiUserAgent(client?: UserAgentClient): string {
	const base = runtimeToken();
	const token = client === undefined ? undefined : clientToken(client);
	return token === undefined ? base : `${base} ${token}`;
}
