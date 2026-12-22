import { APP_NAME } from "../config.ts";
import type { SourceInfo } from "./source-info.ts";

export type SlashCommandSource = "extension" | "prompt" | "skill";

export interface SlashCommandInfo {
	name: string;
	description?: string;
	source: SlashCommandSource;
	sourceInfo: SourceInfo;
}

export interface BuiltinSlashCommand {
	name: string;
	description: string;
	argumentHint?: string;
}

export const BUILTIN_SLASH_COMMANDS: ReadonlyArray<BuiltinSlashCommand> = [
	{ name: "settings", description: "Open settings menu" },
	{
		name: "model",
		description: "Select model (opens selector UI)",
		argumentHint: "<provider/model>",
	},
	{ name: "tree", description: "Navigate session tree (switch branches)" },
	{
		name: "effort",
		description: "Set thinking level",
		argumentHint: "<level>",
	},
	{
		name: "scoped-models",
		description: "Enable/disable models for Ctrl+P cycling",
	},
	{
		name: "export",
		description: "Export session (HTML default, or specify path: .html/.jsonl)",
	},
	{
		name: "import",
		description: "Import and resume a session from a JSONL file",
	},
	{ name: "copy", description: "Copy last agent message to clipboard" },
	{ name: "name", description: "Set session display name" },
	{ name: "session", description: "Show session info and stats" },
	{ name: "hotkeys", description: "Show all keyboard shortcuts" },
	{
		name: "fork",
		description: "Create a new fork from a previous user message",
	},
	{
		name: "clone",
		description: "Duplicate the current session at the current position",
	},
	{
		name: "undo",
		description: "Undo the latest message and put it back in the input",
	},
	{
		name: "trust",
		description: "Save project trust decision for future sessions",
	},
	{ name: "login", description: "Sign in with your Step account" },
	{ name: "logout", description: "Sign out from your Step account" },
	{ name: "new", description: "Start a new session" },
	// `/compact` is a kernel command (features/compact.ts) so every host runs the
	// same handler; it is discovered from `getCommands()`, not from this list.
	{
		name: "clm",
		description: "Inspect or enable model-managed working context",
		argumentHint: "[status|on|off|diff|reset]",
	},
	{
		name: "clm-compact",
		description: "Ask the model to organize its working context",
		argumentHint: "[instructions]",
	},
	{ name: "resume", description: "Resume a different session" },
	{
		name: "reload",
		description: "Reload keybindings, extensions, skills, prompts, themes, and context files",
	},
	{ name: "quit", description: `Quit ${APP_NAME}` },
	{ name: "exit", description: `Quit ${APP_NAME} (alias for /quit)` },
];
