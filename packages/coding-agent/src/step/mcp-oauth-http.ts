import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";

/** Reviewed browser OAuth endpoints; separate IAM hosts do not expand another resource's authority. */
const POLICIES: Readonly<Record<string, { requests: readonly string[]; authorization: readonly string[] }>> = {
	"https://mcp.cloudflare.com/mcp": {
		requests: ["https://mcp.cloudflare.com"],
		authorization: ["https://mcp.cloudflare.com"],
	},
	"https://mcp.datalayer.run/mcp": {
		requests: ["https://mcp.datalayer.run", "https://prod1.datalayer.run"],
		authorization: ["https://prod1.datalayer.run"],
	},
	"https://openapi-rdc.aliyuncs.com/ai/mcp": {
		requests: ["https://openapi-rdc.aliyuncs.com"],
		authorization: ["https://account-devops.aliyun.com"],
	},
};
const MAX_OAUTH_RESPONSE_BYTES = 1024 * 1024;

export function reviewedMcpOAuthPolicy(serverUrl: string) {
	try {
		const url = new URL(serverUrl);
		if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return undefined;
		const resource = url.href.replace(/\/$/u, "");
		return Object.hasOwn(POLICIES, resource) ? POLICIES[resource] : undefined;
	} catch {
		return undefined;
	}
}

export function isReviewedOAuthUrl(url: URL, origins: readonly string[]): boolean {
	return url.protocol === "https:" && !url.username && !url.password && !url.hash && origins.includes(url.origin);
}

function isMcpRequest(init: RequestInit | undefined): boolean {
	if (init?.method === "GET") return !init.body && new Headers(init.headers).get("accept") === "text/event-stream";
	if (init?.method === "DELETE") return !init.body;
	if (init?.method !== "POST" || typeof init.body !== "string") return false;
	try {
		const body: unknown = JSON.parse(init.body);
		const messages: unknown[] = Array.isArray(body) ? body : [body];
		return (
			messages.length > 0 &&
			messages.every(
				(message) =>
					message !== null && typeof message === "object" && "jsonrpc" in message && message.jsonrpc === "2.0",
			)
		);
	} catch {
		return false;
	}
}

/** SDK 1.27 resource calls retain the constructor URL object; OAuth creates new URLs.
 * Identity plus request shape prevents metadata pointing back to the resource from gaining a stream exemption.
 * Actual SDK regressions must protect this coupling when the dependency changes.
 */
export function createReviewedMcpTransportFetch(options: {
	readonly resource: URL;
	readonly resourceHeaders: Readonly<Record<string, string>>;
	readonly signal: AbortSignal;
	readonly abort: (reason: unknown) => void;
}): FetchLike | undefined {
	const href = options.resource.href;
	const policy = reviewedMcpOAuthPolicy(href);
	if (!policy) return undefined;
	return async (input, init) => {
		const signal = AbortSignal.any([options.signal, ...(init?.signal ? [init.signal] : [])]);
		signal.throwIfAborted();
		let resourceResponse: Response | undefined;
		if (input === options.resource && options.resource.href === href && isMcpRequest(init)) {
			const generated = new Headers(init?.headers);
			const headers = new Headers(generated);
			for (const [name, value] of Object.entries(options.resourceHeaders)) headers.set(name, value);
			// These headers are applied by the SDK after configured headers on resource calls.
			for (const name of ["accept", "content-type", "last-event-id"]) {
				const value = generated.get(name);
				if (value !== null) headers.set(name, value);
			}
			resourceResponse = await fetch(input, { ...init, headers, signal, redirect: "error", credentials: "omit" });
			if (resourceResponse.ok) return resourceResponse;
		}
		try {
			if (resourceResponse)
				return await boundedResponse(resourceResponse, AbortSignal.any([signal, AbortSignal.timeout(30_000)]));
			return await fetchReviewedMcpOAuth(input, init, {
				signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
				origins: policy.requests,
			});
		} catch (error) {
			options.abort(error);
			throw error;
		}
	};
}

/** Used only for OAuth documents/exchanges, never for an MCP SSE response. */
export async function fetchReviewedMcpOAuth(
	input: string | URL | Request,
	init: RequestInit | undefined,
	options: { readonly signal: AbortSignal; readonly origins: readonly string[] },
): Promise<Response> {
	options.signal.throwIfAborted();
	const url = new URL(input instanceof Request ? input.url : String(input));
	if (!isReviewedOAuthUrl(url, options.origins)) throw new Error("Unreviewed OAuth request destination");
	const response = await fetch(input, { ...init, signal: options.signal, redirect: "error", credentials: "omit" });
	return boundedResponse(response, options.signal);
}

async function boundedResponse(response: Response, signal: AbortSignal): Promise<Response> {
	if (
		(response.status >= 300 && response.status < 400) ||
		Number(response.headers.get("content-length")) > MAX_OAUTH_RESPONSE_BYTES
	) {
		await response.body?.cancel();
		throw new Error("OAuth response exceeds the permitted boundary");
	}
	if (!response.body) return response;
	const reader = response.body.getReader();
	const cancel = () => {
		void reader.cancel(signal.reason).catch(() => undefined);
	};
	signal.addEventListener("abort", cancel, { once: true });
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		for (;;) {
			signal.throwIfAborted();
			const { done, value } = await reader.read();
			signal.throwIfAborted();
			if (done) break;
			size += value.byteLength;
			if (size > MAX_OAUTH_RESPONSE_BYTES) throw new Error("OAuth response exceeds its size limit");
			chunks.push(value);
		}
		return new Response(Buffer.concat(chunks), {
			status: response.status,
			statusText: response.statusText,
			headers: response.headers,
		});
	} finally {
		signal.removeEventListener("abort", cancel);
		await reader.cancel();
		reader.releaseLock();
	}
}
