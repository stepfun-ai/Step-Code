/**
 * ACP-hosted extension UI context.
 *
 * Only confirmation dialogs have an ACP equivalent (`session/request_permission`).
 * Everything else is a headless no-op: the automation surface deliberately does
 * not expose interactive dialogs, widgets, themes, or terminal input.
 */

import type { RequestPermissionRequest, RequestPermissionResponse } from "@agentclientprotocol/sdk";
import type {
	ExtensionUIContext,
	ExtensionUIDialogOptions,
	ExtensionWidgetOptions,
	WorkingIndicatorOptions,
} from "../../core/extensions/types.ts";
import { type Theme, theme } from "../../theme/theme.ts";

const ALLOW_ONCE_OPTION_ID = "allow-once";

export interface AcpUIContextOptions {
	sessionId: string;
	/** Send `session/request_permission` to the connected ACP client. */
	requestPermission: (params: RequestPermissionRequest, signal?: AbortSignal) => Promise<RequestPermissionResponse>;
	/** Wait until all session updates queued before the prompt have been sent. */
	drainUpdates: () => Promise<void>;
	log: (message: string) => void;
}

function stableToolCallId(title: string, message: string): string {
	let hash = 2166136261;
	const input = `${title}\n${message}`;
	for (let index = 0; index < input.length; index++) {
		hash ^= input.charCodeAt(index);
		hash = Math.imul(hash, 16777619);
	}
	return `step-${(hash >>> 0).toString(16)}`;
}

/** Resolve with the response, or reject as soon as `signal` aborts. */
function withAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
	if (!signal) return promise;
	if (signal.aborted) return Promise.reject(new Error("aborted"));
	return new Promise<T>((resolve, reject) => {
		const onAbort = (): void => reject(new Error("aborted"));
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error: unknown) => {
				signal.removeEventListener("abort", onAbort);
				reject(error instanceof Error ? error : new Error(String(error)));
			},
		);
	});
}

export function createAcpExtensionUIContext(options: AcpUIContextOptions): ExtensionUIContext {
	const noop = (): void => {};
	const noAutocomplete = (): void => {};
	return {
		async select(): Promise<string | undefined> {
			return undefined;
		},

		async confirm(title: string, message: string, opts?: ExtensionUIDialogOptions): Promise<boolean> {
			if (opts?.signal?.aborted) return false;
			try {
				// Ensure the client already observed the matching tool_call update before
				// asking it to approve that call.
				await options.drainUpdates();
			} catch {
				// A failed update drain must not auto-approve anything.
			}
			if (opts?.signal?.aborted) return false;

			const toolCallId = opts?.toolCallId?.trim() || stableToolCallId(title, message);
			const params: RequestPermissionRequest = {
				sessionId: options.sessionId,
				toolCall: {
					toolCallId,
					title,
					status: "pending",
				},
				options: [
					{ optionId: ALLOW_ONCE_OPTION_ID, name: "Allow once", kind: "allow_once" },
					{ optionId: "reject-once", name: "Reject", kind: "reject_once" },
				],
			};
			try {
				const response = await withAbort(options.requestPermission(params, opts?.signal), opts?.signal);
				return response.outcome.outcome === "selected" && response.outcome.optionId === ALLOW_ONCE_OPTION_ID;
			} catch (error) {
				options.log(`acp: permission request failed: ${error instanceof Error ? error.message : String(error)}`);
				return false;
			}
		},

		async input(): Promise<string | undefined> {
			return undefined;
		},

		notify(message: string, type?: "info" | "warning" | "error"): void {
			options.log(`acp: [${type ?? "info"}] ${message}`);
		},

		onTerminalInput(): () => void {
			return () => {};
		},

		setStatus(_key: string, _text: string | undefined): void {},

		setWorkingMessage(_message?: string): void {},

		setWorkingVisible(_visible: boolean): void {},

		setWorkingIndicator(_options?: WorkingIndicatorOptions): void {},

		setHiddenThinkingLabel(_label?: string): void {},

		setWidget(_key: string, _content: unknown, _options?: ExtensionWidgetOptions): void {},

		setFooter(_factory: unknown): void {},

		setHeader(_factory: unknown): void {},

		setTitle(_title: string): void {},

		async custom(): Promise<never> {
			return undefined as never;
		},

		pasteToEditor(text: string): void {
			this.setEditorText(text);
		},

		setEditorText(_text: string): void {},

		getEditorText(): string {
			return "";
		},

		async editor(): Promise<string | undefined> {
			return undefined;
		},

		addAutocompleteProvider: noAutocomplete as never,

		setEditorComponent(_factory: unknown): void {},

		getEditorComponent(): undefined {
			return undefined;
		},

		get theme(): Theme {
			return theme;
		},

		getAllThemes() {
			return [];
		},

		getTheme(_name: string) {
			return undefined;
		},

		setTheme(_theme: string | Theme) {
			return { success: false, error: "Theme switching is not supported in ACP mode" };
		},

		getToolsExpanded() {
			return false;
		},

		setToolsExpanded(_expanded: boolean): void {
			noop();
		},
	};
}
