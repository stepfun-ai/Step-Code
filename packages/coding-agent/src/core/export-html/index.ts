import type { AgentState } from "@step-harness/agent-core";
import { existsSync, readFileSync, writeFileSync } from "fs";
import { basename, join } from "path";
import { APP_NAME, getExportTemplateDir } from "../../config.ts";
import { getCurrentThemeName, getResolvedThemeColors, getThemeExportColors } from "../../theme/theme.ts";
import { normalizePath, resolvePath } from "../../utils/paths.ts";
import { imageDataSync, isAttachedImage } from "../attachments/image-store.ts";
import type { ToolDefinition } from "../extensions/types.ts";
import {
	SESSION_EXPORT_LIMITS,
	type SessionExportSnapshot,
	SessionExportTooLargeError,
	snapshotSessionForExport,
} from "../session-export.ts";
import { assertOutputIsNotInput } from "../session-export-guard.ts";
import { readSessionSnapshot, type SessionEntry, type SessionManager } from "../session-manager.ts";
import { readCommandExecutionOutcome, readToolCommandNotice } from "../tools/command-outcome.ts";

/**
 * Interface for rendering custom tools to HTML.
 * Used by agent-session to pre-render extension tool output.
 */
export interface ToolHtmlRenderer {
	/** Render a tool call to HTML. Returns undefined if tool has no custom renderer. */
	renderCall(toolCallId: string, toolName: string, args: unknown): string | undefined;
	/** Render a tool result to HTML. Returns collapsed/expanded or undefined if tool has no custom renderer. */
	renderResult(
		toolCallId: string,
		toolName: string,
		result: Array<{ type: string; text?: string; data?: string; mimeType?: string }>,
		details: unknown,
		isError: boolean,
	): { collapsed?: string; expanded?: string } | undefined;
}

/** Pre-rendered HTML for a custom tool call and result */
interface RenderedToolHtml {
	callHtml?: string;
	resultHtmlCollapsed?: string;
	resultHtmlExpanded?: string;
}

export interface ExportOptions {
	outputPath?: string;
	themeName?: string;
	/** Optional tool renderer for custom tools */
	toolRenderer?: ToolHtmlRenderer;
	/** App/Host exports are bounded; CLI file exports keep their existing unbounded behavior. */
	enforceLimits?: boolean;
}

const USER_MESSAGE_COLOR_TOKENS = [
	"text",
	"muted",
	"mdHeading",
	"mdTableHeader",
	"mdLink",
	"mdLinkUrl",
	"mdCode",
	"mdCodeBlock",
	"mdCodeBlockBorder",
	"mdQuote",
	"mdQuoteBorder",
	"mdHr",
	"mdListBullet",
	"syntaxComment",
	"syntaxKeyword",
	"syntaxFunction",
	"syntaxVariable",
	"syntaxString",
	"syntaxNumber",
	"syntaxType",
	"syntaxOperator",
	"syntaxPunctuation",
] as const;

/** Parse a color string to RGB values. Supports hex (#RRGGBB) and rgb(r,g,b) formats. */
function parseColor(color: string): { r: number; g: number; b: number } | undefined {
	const hexMatch = color.match(/^#([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})$/);
	if (hexMatch) {
		return {
			r: Number.parseInt(hexMatch[1], 16),
			g: Number.parseInt(hexMatch[2], 16),
			b: Number.parseInt(hexMatch[3], 16),
		};
	}
	const rgbMatch = color.match(/^rgb\s*\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/);
	if (rgbMatch) {
		return {
			r: Number.parseInt(rgbMatch[1], 10),
			g: Number.parseInt(rgbMatch[2], 10),
			b: Number.parseInt(rgbMatch[3], 10),
		};
	}
	return undefined;
}

/** Calculate relative luminance of a color (0-1, higher = lighter). */
function getLuminance(r: number, g: number, b: number): number {
	const toLinear = (c: number) => {
		const s = c / 255;
		return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
	};
	return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

/** Adjust color brightness. Factor > 1 lightens, < 1 darkens. */
function adjustBrightness(color: string, factor: number): string {
	const parsed = parseColor(color);
	if (!parsed) return color;
	const adjust = (c: number) => Math.min(255, Math.max(0, Math.round(c * factor)));
	return `rgb(${adjust(parsed.r)}, ${adjust(parsed.g)}, ${adjust(parsed.b)})`;
}

/** Derive export background colors from a base color (e.g., userMessageBg). */
function deriveExportColors(baseColor: string): { pageBg: string; cardBg: string; infoBg: string } {
	const parsed = parseColor(baseColor);
	if (!parsed) {
		return {
			pageBg: "rgb(24, 24, 30)",
			cardBg: "rgb(30, 30, 36)",
			infoBg: "rgb(60, 55, 40)",
		};
	}

	const luminance = getLuminance(parsed.r, parsed.g, parsed.b);
	const isLight = luminance > 0.5;

	if (isLight) {
		return {
			pageBg: adjustBrightness(baseColor, 0.96),
			cardBg: baseColor,
			infoBg: `rgb(${Math.min(255, parsed.r + 10)}, ${Math.min(255, parsed.g + 5)}, ${Math.max(0, parsed.b - 20)})`,
		};
	}
	return {
		pageBg: adjustBrightness(baseColor, 0.7),
		cardBg: adjustBrightness(baseColor, 0.85),
		infoBg: `rgb(${Math.min(255, parsed.r + 20)}, ${Math.min(255, parsed.g + 15)}, ${parsed.b})`,
	};
}

/**
 * Generate CSS custom property declarations from theme colors.
 */
function generateThemeVars(themeName?: string): string {
	const colors = getResolvedThemeColors(themeName);
	const lines: string[] = [];
	for (const [key, value] of Object.entries(colors)) {
		lines.push(`--${key}: ${value};`);
	}
	const userMessageColors = getResolvedThemeColors(themeName ?? getCurrentThemeName());
	for (const token of USER_MESSAGE_COLOR_TOKENS) {
		lines.push(`--user${token[0]!.toUpperCase()}${token.slice(1)}: ${userMessageColors[token]};`);
	}

	// Use explicit theme export colors if available, otherwise derive from userMessageBg
	const themeExport = getThemeExportColors(themeName);
	const userMessageBg = colors.userMessageBg || "#343541";
	const derivedColors = deriveExportColors(userMessageBg);

	lines.push(`--exportPageBg: ${themeExport.pageBg ?? derivedColors.pageBg};`);
	lines.push(`--exportCardBg: ${themeExport.cardBg ?? derivedColors.cardBg};`);
	lines.push(`--exportInfoBg: ${themeExport.infoBg ?? derivedColors.infoBg};`);

	return lines.join("\n      ");
}

interface SessionData {
	header: ReturnType<SessionManager["getHeader"]>;
	entries: ReturnType<SessionManager["getEntries"]>;
	leafId: string | null;
	systemPrompt?: string;
	tools?: Array<Pick<ToolDefinition, "name" | "description" | "parameters">>;
	/** Pre-rendered HTML for custom tool calls/results, keyed by tool call ID */
	renderedTools?: Record<string, RenderedToolHtml>;
}

/**
 * Core HTML generation logic shared by both export functions.
 */
function generateHtml(sessionData: SessionData, themeName?: string, maxBytes = Number.POSITIVE_INFINITY): string {
	const templateDir = getExportTemplateDir();
	const template = readFileSync(join(templateDir, "template.html"), "utf-8");
	const templateCss = readFileSync(join(templateDir, "template.css"), "utf-8");
	const templateJs = readFileSync(join(templateDir, "template.js"), "utf-8");
	const markedJs = readFileSync(join(templateDir, "vendor", "marked.min.js"), "utf-8");
	const hljsJs = readFileSync(join(templateDir, "vendor", "highlight.min.js"), "utf-8");

	const themeVars = generateThemeVars(themeName);
	const colors = getResolvedThemeColors(themeName);
	const themeExport = getThemeExportColors(themeName);
	const derivedExportColors = deriveExportColors(colors.userMessageBg || "#343541");
	const bodyBg = themeExport.pageBg ?? derivedExportColors.pageBg;
	const containerBg = themeExport.cardBg ?? derivedExportColors.cardBg;
	const infoBg = themeExport.infoBg ?? derivedExportColors.infoBg;

	// Base64 encode session data to avoid escaping issues.
	const sessionJson = JSON.stringify(sessionData);
	const sessionDataBase64 = Buffer.from(sessionJson).toString("base64");

	// Build the CSS with theme variables injected.
	// Function replacements insert the values verbatim; a string replacement would let a
	// `$&`/`$`/`$'`/`$$` sequence in the injected content be reinterpreted by String.prototype.replace.
	const css = templateCss
		.replace("{{THEME_VARS}}", () => themeVars)
		.replace("{{BODY_BG}}", () => bodyBg)
		.replace("{{CONTAINER_BG}}", () => containerBg)
		.replace("{{INFO_BG}}", () => infoBg);

	const replacements = [
		["{{CSS}}", css],
		["{{JS}}", templateJs],
		["{{SESSION_DATA}}", sessionDataBase64],
		["{{MARKED_JS}}", markedJs],
		["{{HIGHLIGHT_JS}}", hljsJs],
	] as const;
	let outputBytes = Buffer.byteLength(template, "utf8");
	for (const [placeholder, value] of replacements) {
		outputBytes += Buffer.byteLength(value, "utf8") - Buffer.byteLength(placeholder, "utf8");
	}
	if (outputBytes > maxBytes) {
		throw new SessionExportTooLargeError("outputBytes", "Exported session is too large");
	}
	return template
		.replace("{{CSS}}", () => css)
		.replace("{{JS}}", () => templateJs)
		.replace("{{SESSION_DATA}}", () => sessionDataBase64)
		.replace("{{MARKED_JS}}", () => markedJs)
		.replace("{{HIGHLIGHT_JS}}", () => hljsJs);
}

/** Tools rendered directly by the HTML template (not pre-rendered via TUI→ANSI→HTML pipeline) */
const TEMPLATE_RENDERED_TOOLS = new Set(["bash", "read", "write", "edit", "ls"]);

/**
 * Pre-render custom tools to HTML using their TUI renderers.
 */
/**
 * Drop command facts the template cannot describe.
 *
 * The template cannot import the agent-core validator, so an invalid persisted
 * observation must be removed here; otherwise a hand-edited record could render
 * a claim such as "Command exited with code null".
 */
/** Image blocks with their bytes: an exported page is standalone, so attachment images are inlined again. */
function inlineImageContent<T>(content: T, budget: { bytes: number }, enforceLimit: boolean): T {
	if (!Array.isArray(content) || !content.some((block) => isAttachedImage(block))) return content;
	return content.map((block) => {
		if (!isAttachedImage(block)) return block;
		const remaining = SESSION_EXPORT_LIMITS.inlineImageBytes - budget.bytes;
		if (enforceLimit) {
			const encodedBytes =
				typeof block.data === "string" ? block.data.length : Math.ceil(block.attachment.bytes / 3) * 4;
			if (encodedBytes > remaining) {
				throw new SessionExportTooLargeError(
					"inlineImageBytes",
					"Session images are too large to inline for export",
				);
			}
		}
		const data = imageDataSync(
			block,
			enforceLimit ? Math.floor(Math.max(remaining, 0) / 4) * 3 : Number.POSITIVE_INFINITY,
		);
		if (data === undefined) return block;
		budget.bytes += data.length;
		if (enforceLimit && budget.bytes > SESSION_EXPORT_LIMITS.inlineImageBytes) {
			throw new SessionExportTooLargeError("inlineImageBytes", "Session images are too large to inline for export");
		}
		return { type: "image", data, mimeType: block.mimeType };
	}) as T;
}

function withInlineImages(entries: readonly SessionEntry[], enforceLimit: boolean): SessionEntry[] {
	const budget = { bytes: 0 };
	return entries.map((entry) => {
		if (entry.type === "custom_message") {
			const content = inlineImageContent(entry.content, budget, enforceLimit);
			return content === entry.content ? entry : { ...entry, content };
		}
		if (entry.type !== "message" || !("content" in entry.message)) return entry;
		const content = inlineImageContent(entry.message.content, budget, enforceLimit);
		return content === entry.message.content
			? entry
			: ({ ...entry, message: { ...entry.message, content } } as SessionEntry);
	});
}

function withValidatedCommandOutcomes(entries: SessionEntry[]): SessionEntry[] {
	return entries.map((entry) => {
		if (entry.type !== "message") return entry;
		const msg = entry.message;
		if (msg.role === "bashExecution") {
			if (msg.execution === undefined || readCommandExecutionOutcome(msg.execution)) return entry;
			return { ...entry, message: { ...msg, execution: undefined } };
		}
		if (msg.role !== "toolResult") return entry;
		const details = msg.details;
		if (!details || typeof details !== "object") return entry;
		const record = details as { execution?: unknown; thenRun?: unknown };
		let next: Record<string, unknown> | undefined;
		if (record.execution !== undefined && readCommandExecutionOutcome(record.execution) === undefined) {
			next = { ...record };
			delete next.execution;
		}
		const thenRun = record.thenRun;
		if (thenRun && typeof thenRun === "object") {
			const run = thenRun as { execution?: unknown };
			if (run.execution !== undefined && readCommandExecutionOutcome(run.execution) === undefined) {
				next ??= { ...record };
				next.thenRun = { ...run, execution: undefined };
			}
		}
		return next ? { ...entry, message: { ...msg, details: next } } : entry;
	});
}

function preRenderCustomTools(
	entries: SessionEntry[],
	toolRenderer: ToolHtmlRenderer,
): Record<string, RenderedToolHtml> {
	const renderedTools: Record<string, RenderedToolHtml> = {};

	for (const entry of entries) {
		if (entry.type !== "message") continue;
		const msg = entry.message;

		// Find tool calls in assistant messages
		if (msg.role === "assistant" && Array.isArray(msg.content)) {
			for (const block of msg.content) {
				if (block.type === "toolCall" && !TEMPLATE_RENDERED_TOOLS.has(block.name)) {
					const callHtml = toolRenderer.renderCall(block.id, block.name, block.arguments);
					if (callHtml) {
						renderedTools[block.id] = { callHtml };
					}
				}
			}
		}

		// Find tool results
		if (msg.role === "toolResult" && msg.toolCallId) {
			const toolName = msg.toolName || "";
			// Only render if we have a pre-rendered call OR it's not template-rendered
			const existing = renderedTools[msg.toolCallId];
			if (existing || !TEMPLATE_RENDERED_TOOLS.has(toolName)) {
				// A failed command (including a failed embedded check) is a result
				// fact, not an invocation failure; the renderer still needs it to
				// style the card as unsuccessful.
				const isError = msg.isError === true || readToolCommandNotice(msg.details) !== undefined;
				const rendered = toolRenderer.renderResult(msg.toolCallId, toolName, msg.content, msg.details, isError);
				if (rendered) {
					renderedTools[msg.toolCallId] = {
						...existing,
						resultHtmlCollapsed: rendered.collapsed,
						resultHtmlExpanded: rendered.expanded,
					};
				}
			}
		}
	}

	return renderedTools;
}

/** Render a standalone HTML page from an authoritative session snapshot without writing it. */
export async function renderSessionToHtml(
	snapshot: SessionExportSnapshot,
	state?: AgentState,
	options: ExportOptions = {},
): Promise<string> {
	if (options.enforceLimits !== false && snapshot.entries.length > SESSION_EXPORT_LIMITS.entries) {
		throw new SessionExportTooLargeError("entries", "Session has too many entries to export from the app");
	}
	const entries = withInlineImages(
		withValidatedCommandOutcomes([...snapshot.entries]),
		options.enforceLimits !== false,
	);

	// Pre-render custom tools if a tool renderer is provided.
	let renderedTools: Record<string, RenderedToolHtml> | undefined;
	if (options.toolRenderer) {
		renderedTools = preRenderCustomTools(entries, options.toolRenderer);
		if (Object.keys(renderedTools).length === 0) renderedTools = undefined;
	}

	const sessionData: SessionData = {
		header: snapshot.header,
		entries,
		leafId: snapshot.leafId,
		systemPrompt: state?.systemPrompt,
		tools: state?.tools?.map((tool) => ({
			name: tool.name,
			description: tool.description,
			parameters: tool.parameters,
		})),
		renderedTools,
	};
	return generateHtml(
		sessionData,
		options.themeName,
		options.enforceLimits === false ? Number.POSITIVE_INFINITY : SESSION_EXPORT_LIMITS.outputBytes,
	);
}

/**
 * Export session to HTML using SessionManager and AgentState.
 * Used by TUI's /export command.
 */
export async function exportSessionToHtml(
	sm: SessionManager,
	state?: AgentState,
	options?: ExportOptions | string,
): Promise<string> {
	const opts: ExportOptions = typeof options === "string" ? { outputPath: options } : options || {};
	const sessionFile = sm.getSessionFile();
	if (!sessionFile) {
		throw new Error("Cannot export in-memory session to HTML");
	}
	if (!existsSync(sessionFile)) {
		throw new Error("Nothing to export yet - start a conversation first");
	}

	const html = await renderSessionToHtml(snapshotSessionForExport(sm), state, { ...opts, enforceLimits: false });
	let outputPath = opts.outputPath ? normalizePath(opts.outputPath) : undefined;
	if (!outputPath) {
		const sessionBasename = basename(sessionFile, ".jsonl");
		outputPath = `${APP_NAME}-session-${sessionBasename}.html`;
	}
	assertOutputIsNotInput(outputPath, resolvePath(sessionFile));
	writeFileSync(outputPath, html, { encoding: "utf8", mode: 0o600 });
	return outputPath;
}

/**
 * Export session file to HTML (standalone, without AgentState).
 * Reads the source without migrating or repairing it on disk.
 */
export async function exportFromFile(inputPath: string, options?: ExportOptions | string): Promise<string> {
	const opts: ExportOptions = typeof options === "string" ? { outputPath: options } : options || {};
	const resolvedInputPath = resolvePath(inputPath);
	if (!existsSync(resolvedInputPath)) {
		throw new Error(`File not found: ${resolvedInputPath}`);
	}
	const loaded = await readSessionSnapshot(resolvedInputPath);
	if (!loaded) throw new Error(`Session file is not a valid ${APP_NAME} session: ${resolvedInputPath}`);
	const snapshot: SessionExportSnapshot = {
		header: loaded.header,
		entries: loaded.entries,
		branch: loaded.branch,
		leafId: loaded.leafId,
		cwd: loaded.header.cwd ?? "",
		sessionId: loaded.header.id,
	};
	const html = await renderSessionToHtml(snapshot, undefined, { ...opts, enforceLimits: false });
	let outputPath = opts.outputPath ? normalizePath(opts.outputPath) : undefined;
	if (!outputPath) {
		const inputBasename = basename(resolvedInputPath, ".jsonl");
		outputPath = `${APP_NAME}-session-${inputBasename}.html`;
	}
	assertOutputIsNotInput(outputPath, resolvedInputPath);
	writeFileSync(outputPath, html, { encoding: "utf8", mode: 0o600 });
	return outputPath;
}
