/**
 * Pure codecs for the automation-only ACP v1 surface.
 *
 * The helpers here keep protocol translation testable without a live session:
 * prompt content admission, tool-kind classification, stop-reason mapping, and
 * the opaque `session/list` cursor.
 */

import { Buffer } from "node:buffer";
import type { ContentBlock as AcpContentBlock, StopReason as AcpStopReason, ToolKind } from "@agentclientprotocol/sdk";
import { RequestError } from "@agentclientprotocol/sdk";
import type { ImageContent as ProviderImageContent, StopReason as ProviderStopReason } from "@step-harness/providers";

const MAX_CURSOR_BYTES = 4_096;

export interface AdmittedAcpPrompt {
	text: string;
	images: ProviderImageContent[];
}

/**
 * Validate and translate ACP prompt content blocks into the single user text
 * and image attachments `AgentSession.prompt` accepts.
 */
export function admitPromptContent(blocks: readonly AcpContentBlock[]): AdmittedAcpPrompt {
	const textParts: string[] = [];
	const images: ProviderImageContent[] = [];
	for (const block of blocks) {
		switch (block.type) {
			case "text": {
				if (typeof block.text !== "string") {
					throw RequestError.invalidParams(undefined, "text content must carry a string");
				}
				if (block.text.length > 0) textParts.push(block.text);
				break;
			}
			case "image": {
				if (typeof block.mimeType !== "string" || !block.mimeType.startsWith("image/")) {
					throw RequestError.invalidParams(undefined, "image content must declare an image/* mimeType");
				}
				if (typeof block.data !== "string" || block.data.length === 0) {
					throw RequestError.invalidParams(undefined, "image content must carry base64 data");
				}
				images.push({ type: "image", data: block.data, mimeType: block.mimeType });
				break;
			}
			case "resource_link": {
				if (typeof block.uri !== "string" || block.uri.length === 0) {
					throw RequestError.invalidParams(undefined, "resource_link content must carry a uri");
				}
				const name =
					(typeof block.name === "string" && block.name) ||
					(typeof block.title === "string" && block.title) ||
					block.uri;
				textParts.push(`[resource_link name="${name}" uri="${block.uri}"]`);
				break;
			}
			case "audio":
				throw RequestError.invalidParams(undefined, "audio content is not supported");
			case "resource":
				throw RequestError.invalidParams(undefined, "embedded resource content is not supported");
			default: {
				const unknownType = (block as { type?: unknown }).type;
				throw RequestError.invalidParams(undefined, `unsupported prompt content type: ${String(unknownType)}`);
			}
		}
	}
	if (textParts.length === 0 && images.length === 0) {
		throw RequestError.invalidParams(undefined, "prompt must contain text or an image");
	}
	return { text: textParts.join("\n"), images };
}

/** Map a StepCode tool name onto the closed ACP tool-kind vocabulary. */
export function acpToolKind(toolName: string): ToolKind {
	switch (toolName) {
		case "read_file":
		case "read":
			return "read";
		case "write_file":
		case "edit_file":
		case "apply_patch":
		case "write":
		case "edit":
			return "edit";
		case "search_files":
		case "find_files":
		case "list_directory":
		case "grep":
		case "find":
		case "ls":
			return "search";
		case "run_command":
		case "bash":
		case "powershell":
			return "execute";
		case "search_web":
			return "fetch";
		default:
			return "other";
	}
}

/** Translate one committed assistant stop reason into an ACP terminal reason. */
export function assistantStopReasonToAcp(stopReason: string | undefined): AcpStopReason {
	switch (stopReason) {
		case "length":
			return "max_tokens";
		case "aborted":
			return "cancelled";
		default:
			return "end_turn";
	}
}

export interface AcpTerminalOutcome {
	stopReason: string;
	exitCode: number;
	errorMessage?: string;
}

/** Translate an ACP `session/prompt` stop reason into a subagent result. */
export function acpStopReasonToSubagentResult(reason: AcpStopReason): AcpTerminalOutcome {
	switch (reason) {
		case "end_turn":
			return { stopReason: "stop", exitCode: 0 };
		case "max_tokens":
			return { stopReason: "length", exitCode: 0 };
		case "cancelled":
			return { stopReason: "aborted", exitCode: 0 };
		case "refusal":
			return { stopReason: "error", exitCode: 1, errorMessage: "ACP agent refused the task" };
		case "max_turn_requests":
			return {
				stopReason: "error",
				exitCode: 1,
				errorMessage: "ACP agent exhausted its turn-request budget",
			};
		default:
			return {
				stopReason: "error",
				exitCode: 1,
				errorMessage: `ACP agent stopped with reason: ${String(reason)}`,
			};
	}
}

/** Translate an ACP stop reason into the provider message stop-reason vocabulary. */
export function acpStopReasonToProvider(reason: AcpStopReason): ProviderStopReason {
	switch (reason) {
		case "end_turn":
			return "stop";
		case "max_tokens":
			return "length";
		case "cancelled":
			return "aborted";
		default:
			return "error";
	}
}

export interface SessionListCursor {
	modifiedMs: number;
	sessionId: string;
}

export function encodeSessionListCursor(entry: SessionListCursor): string {
	return Buffer.from(JSON.stringify([entry.modifiedMs, entry.sessionId]), "utf8").toString("base64url");
}

/** Decode and validate the canonical opaque keyset cursor. */
export function decodeSessionListCursor(value: string | null | undefined): SessionListCursor | undefined {
	if (value === undefined || value === null) return undefined;
	if (value.length === 0 || value.length > MAX_CURSOR_BYTES || !/^[A-Za-z0-9_-]+$/u.test(value)) {
		throw new Error("session/list cursor is invalid");
	}
	try {
		const decoded: unknown = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
		const modifiedMs: unknown = Array.isArray(decoded) ? decoded[0] : undefined;
		const sessionId: unknown = Array.isArray(decoded) ? decoded[1] : undefined;
		if (
			!Array.isArray(decoded) ||
			decoded.length !== 2 ||
			typeof modifiedMs !== "number" ||
			!Number.isSafeInteger(modifiedMs) ||
			modifiedMs < 0 ||
			typeof sessionId !== "string" ||
			sessionId.length === 0
		) {
			throw new Error("invalid cursor fields");
		}
		const canonical = Buffer.from(JSON.stringify(decoded), "utf8").toString("base64url");
		if (canonical !== value) throw new Error("non-canonical cursor");
		return { modifiedMs, sessionId };
	} catch {
		throw new Error("session/list cursor is invalid");
	}
}

export function compareSessionIds(left: string, right: string): number {
	return Buffer.compare(Buffer.from(left), Buffer.from(right));
}

export function isAfterSessionListCursor(entry: SessionListCursor, cursor: SessionListCursor): boolean {
	return (
		entry.modifiedMs < cursor.modifiedMs ||
		(entry.modifiedMs === cursor.modifiedMs && compareSessionIds(entry.sessionId, cursor.sessionId) > 0)
	);
}
