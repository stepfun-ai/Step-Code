import { describe, expect, it } from "vitest";
import {
	appleScriptString,
	buildNotificationCommand,
	macOSNotificationScript,
	planRunSettledNotification,
	powerShellString,
	type RunSettledNotificationRequest,
	shouldNotify,
	windowsNotificationScript,
} from "../src/ui/runtime/desktop-notification.ts";

function request(overrides: Partial<RunSettledNotificationRequest> = {}): RunSettledNotificationRequest {
	return {
		mode: "unfocused",
		focus: "unfocused",
		aborted: false,
		cwd: "/home/me/project",
		appTitle: "step",
		...overrides,
	};
}

describe("run-complete notification decision", () => {
	it("never notifies when the mode is never", () => {
		expect(shouldNotify("never", "unfocused")).toBe(false);
		expect(shouldNotify("never", "focused")).toBe(false);
		expect(shouldNotify("never", "unknown")).toBe(false);
	});

	it("notifies under always whatever the focus is", () => {
		expect(shouldNotify("always", "unfocused")).toBe(true);
		expect(shouldNotify("always", "focused")).toBe(true);
		expect(shouldNotify("always", "unknown")).toBe(true);
	});

	// DECSET 1004 reports only changes, so an unknown state may well be a focused
	// terminal. Announcing "you were away" there would be a lie.
	it("holds the notification back while the terminal has not reported focus", () => {
		expect(shouldNotify("unfocused", "unknown")).toBe(false);
		expect(shouldNotify("unfocused", "focused")).toBe(false);
		expect(shouldNotify("unfocused", "unfocused")).toBe(true);
	});

	it("does not announce a run the person stopped", () => {
		expect(planRunSettledNotification(request({ aborted: true }))).toBeUndefined();
	});

	it("names the session, or the app and folder when it has no name", () => {
		expect(planRunSettledNotification(request({ sessionName: "Fix login" }))?.title).toBe("Fix login");
		expect(planRunSettledNotification(request({ cwd: "/home/me/project" }))?.title).toBe("step - project");
	});

	it("says the run is ready, or why it failed", () => {
		expect(planRunSettledNotification(request())?.body).toBe("Ready for input");
		const failed = planRunSettledNotification(
			request({ failureMessage: "Repeated tool calls\n  stopped the run" }),
		);
		expect(failed?.body).toBe("Run failed: Repeated tool calls stopped the run");
	});

	it("keeps a long failure message short enough for a toast", () => {
		const body = planRunSettledNotification(request({ failureMessage: "x".repeat(400) }))?.body ?? "";
		expect(body.length).toBeLessThanOrEqual("Run failed: ".length + 160);
		expect(body.endsWith("…")).toBe(true);
	});
});

describe("notification scripts", () => {
	it("escapes an AppleScript string so the text cannot end it", () => {
		expect(appleScriptString('a "quoted" \\ value')).toBe('"a \\"quoted\\" \\\\ value"');
		expect(appleScriptString("line\nbreak")).toBe('"line break"');
		expect(macOSNotificationScript({ title: 'T"', body: "B\\" })).toBe(
			'display notification "B\\\\" with title "T\\""',
		);
	});

	it("escapes a PowerShell literal so the text cannot end it", () => {
		expect(powerShellString("it's")).toBe("'it''s'");
		expect(powerShellString("line\nbreak")).toBe("'line break'");
	});

	it("builds a Windows toast through Windows PowerShell", () => {
		const script = windowsNotificationScript({ title: "StepCode", body: "Ready for input" });
		expect(script).toContain("[Windows.UI.Notifications.ToastNotificationManager");
		expect(script).toContain("ToastText02");
		expect(script).toContain("CreateTextNode('StepCode')");
		expect(script).toContain("CreateTextNode('Ready for input')");
	});
});

describe("platform commands", () => {
	const notification = { title: "step - project", body: "Ready for input" };

	it("uses osascript on macOS", () => {
		const plan = buildNotificationCommand("darwin", notification);
		expect(plan?.command).toBe("osascript");
		expect(plan?.args[0]).toBe("-e");
		expect(plan?.args[1]).toContain('display notification "Ready for input"');
	});

	it("uses a WinRT toast on Windows", () => {
		const plan = buildNotificationCommand("win32", notification);
		expect(plan?.command).toBe("powershell.exe");
		expect(plan?.args.slice(0, 3)).toEqual(["-NoProfile", "-NonInteractive", "-Command"]);
		expect(plan?.args[3]).toContain("ToastNotificationManager");
	});

	it("uses notify-send on Linux", () => {
		expect(buildNotificationCommand("linux", notification)).toEqual({
			command: "notify-send",
			// `--` keeps a session name that starts with `-` from parsing as an option.
			args: ["--", notification.title, notification.body],
		});
		const dashed = buildNotificationCommand("linux", { title: "-u critical", body: "Ready for input" });
		expect(dashed?.args).toEqual(["--", "-u critical", "Ready for input"]);
	});

	it("has no channel on a platform without one", () => {
		expect(buildNotificationCommand("freebsd", notification)).toBeUndefined();
	});
});
