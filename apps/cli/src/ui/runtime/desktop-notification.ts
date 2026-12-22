/**
 * desktop-notification.ts — the run-complete desktop notification the
 * interactive host shows when the agent settles.
 *
 * The decision is separated from the delivery so it can be tested without a
 * terminal or a process: `planRunSettledNotification` answers "would this run
 * produce a notification, and with what text", and `sendDesktopNotification`
 * only turns that answer into one detached process.
 *
 * The delivery is deliberately best effort. A notification is an attention aid
 * for a run that already finished; a missing `osascript`, a disabled
 * notification permission, or a headless session must never surface as an
 * error or delay the next prompt.
 */

import { spawn } from "node:child_process";
import { basename } from "node:path";
import { type AgentMessage, childEnvironment } from "@step-harness/agent-core";
import { type AgentSessionEvent, APP_TITLE, type TurnCompleteNotificationMode } from "@step-harness/coding-agent";
import type { TerminalFocusState } from "@step-harness/pi-tui";
import type { RuntimeContext } from "./context.ts";

export interface DesktopNotification {
	title: string;
	body: string;
}

/** What decides whether a settled run is announced. */
export interface RunSettledNotificationRequest {
	mode: TurnCompleteNotificationMode;
	/** The terminal's last focus report; `unknown` until it reports one. */
	focus: TerminalFocusState;
	/** The person stopped the run, so there is nothing to come back to. */
	aborted: boolean;
	/** Why the run ended without a usable answer, when the session knows. */
	failureMessage?: string;
	sessionName?: string;
	cwd: string;
	appTitle: string;
}

/** Longest failure text carried into a notification body. */
const FAILURE_BODY_LIMIT = 160;

/**
 * Whether `mode` allows a notification under `focus`.
 *
 * `unfocused` treats `unknown` as "hold it back": DECSET 1004 reports only
 * changes, so a terminal that has never reported focus may be focused right
 * now, and a notification claiming the person stepped away would be wrong.
 * `always` does not consult focus at all.
 */
export function shouldNotify(mode: TurnCompleteNotificationMode, focus: TerminalFocusState): boolean {
	if (mode === "never") return false;
	if (mode === "always") return true;
	return focus === "unfocused";
}

export function planRunSettledNotification(request: RunSettledNotificationRequest): DesktopNotification | undefined {
	if (request.aborted) return undefined;
	if (!shouldNotify(request.mode, request.focus)) return undefined;

	const sessionName = request.sessionName?.trim();
	return {
		title: sessionName ? sessionName : `${request.appTitle} - ${basename(request.cwd)}`,
		body: request.failureMessage
			? `Run failed: ${truncate(singleLine(request.failureMessage), FAILURE_BODY_LIMIT)}`
			: "Ready for input",
	};
}

function truncate(text: string, limit: number): string {
	return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}

/** Collapse a multi-line message into one line a toast can show. */
function singleLine(text: string): string {
	return text.replace(/\s+/gu, " ").trim();
}

/** The AppUserModelID the Windows toast is attributed to: Windows PowerShell. */
const WINDOWS_TOAST_APP_ID = "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe";

/**
 * A string literal for an AppleScript `-e` program.
 *
 * AppleScript has no way to pass text out of band here: `osascript -e` takes
 * the program itself, so the text is embedded and only `\` and `"` can end it.
 * Control characters are replaced rather than escaped because a raw newline in
 * a notification is meaningless and an escape AppleScript does not define would
 * break the program.
 */
export function appleScriptString(value: string): string {
	let escaped = "";
	for (const char of value) {
		if (char === "\\") escaped += "\\\\";
		else if (char === '"') escaped += '\\"';
		else if (char < " ") escaped += " ";
		else escaped += char;
	}
	return `"${escaped}"`;
}

/** A single-quoted PowerShell literal; `''` is the only escape inside one. */
export function powerShellString(value: string): string {
	let escaped = "";
	for (const char of value) {
		escaped += char === "'" ? "''" : char < " " ? " " : char;
	}
	return `'${escaped}'`;
}

export function macOSNotificationScript(notification: DesktopNotification): string {
	return `display notification ${appleScriptString(notification.body)} with title ${appleScriptString(notification.title)}`;
}

/**
 * A WinRT toast through Windows PowerShell.
 *
 * `powershell.exe` rather than `pwsh`: the WinRT projection (`ContentType =
 * WindowsRuntime`) is only available in Windows PowerShell, and that binary
 * ships with every supported Windows.
 */
export function windowsNotificationScript(notification: DesktopNotification): string {
	const title = powerShellString(notification.title);
	const body = powerShellString(notification.body);
	const appId = powerShellString(WINDOWS_TOAST_APP_ID);
	return [
		"[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null",
		"$template = [Windows.UI.Notifications.ToastTemplateType]::ToastText02",
		"$xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent($template)",
		"$text = $xml.GetElementsByTagName('text')",
		`$text.Item(0).AppendChild($xml.CreateTextNode(${title})) > $null`,
		`$text.Item(1).AppendChild($xml.CreateTextNode(${body})) > $null`,
		`[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier(${appId}).Show([Windows.UI.Notifications.ToastNotification]::new($xml))`,
	].join("; ");
}

export interface NotificationCommand {
	command: string;
	args: string[];
}

/**
 * The process that shows `notification` on `platform`, or `undefined` when the
 * platform has no channel StepCode drives.
 */
export function buildNotificationCommand(
	platform: NodeJS.Platform,
	notification: DesktopNotification,
): NotificationCommand | undefined {
	if (platform === "darwin") {
		return { command: "osascript", args: ["-e", macOSNotificationScript(notification)] };
	}
	if (platform === "win32") {
		return {
			command: "powershell.exe",
			args: ["-NoProfile", "-NonInteractive", "-Command", windowsNotificationScript(notification)],
		};
	}
	if (platform === "linux") {
		// `--` ends option parsing: the title is a session name, so a leading `-`
		// would otherwise be read as a notify-send flag.
		return { command: "notify-send", args: ["--", notification.title, notification.body] };
	}
	return undefined;
}

/** Show `notification` on the current platform. Never throws, never blocks. */
export function sendDesktopNotification(
	notification: DesktopNotification,
	platform: NodeJS.Platform = process.platform,
): void {
	const plan = buildNotificationCommand(platform, notification);
	if (!plan) return;
	try {
		const child = spawn(plan.command, plan.args, {
			stdio: "ignore",
			detached: true,
			windowsHide: true,
			env: childEnvironment(),
		});
		// A failed spawn (no osascript, no notify-send) is not worth reporting.
		child.on("error", () => {});
		child.unref();
	} catch {
		// Notifications are an aid to an already-finished run.
	}
}

/**
 * Show the run-complete notification for a session event, if one is due.
 *
 * The settings and the terminal focus are read live, so `/settings` takes
 * effect on the next settled run without a restart. `send` is the seam tests
 * use; hosts get the real desktop channel.
 */
export function notifyRunSettled(
	ctx: RuntimeContext,
	event: Extract<AgentSessionEvent, { type: "agent_settled" }>,
	send: (notification: DesktopNotification) => void = sendDesktopNotification,
): void {
	const last = lastAssistantMessage(ctx);
	const notification = planRunSettledNotification({
		mode: ctx.settingsManager.getTurnCompleteNotification(),
		focus: ctx.ui.getTerminalFocusState(),
		aborted: event.aborted === true || last?.stopReason === "aborted",
		// A provider error is not part of `failure` (the transcript carries it),
		// so read the last answer too: announcing "ready" after a failed request
		// would send the person back to a run that never produced anything.
		failureMessage: event.failure?.message ?? (last?.stopReason === "error" ? last.errorMessage : undefined),
		sessionName: ctx.sessionManager.getSessionName(),
		cwd: ctx.sessionManager.getCwd(),
		appTitle: APP_TITLE,
	});
	if (notification) send(notification);
}

function lastAssistantMessage(ctx: RuntimeContext): Extract<AgentMessage, { role: "assistant" }> | undefined {
	// Optional chaining like the rest of the runtime: a notification must never
	// be the thing that throws on a half-bound host.
	const messages = ctx.session?.agent?.state?.messages;
	if (!messages) return undefined;
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message?.role === "assistant") return message;
	}
	return undefined;
}
