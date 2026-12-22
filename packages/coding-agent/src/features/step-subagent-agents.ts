/**
 * Agent definitions used by Step's native subagent extension.
 *
 * Pi's example keeps this discovery helper next to the extension. Step uses
 * the same frontmatter shape, but resolves the product-owned directories
 * through the Step namespace (`.stepcode`) instead of Pi's `.pi` paths.
 */

import type { Dirent } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { CONFIG_DIR_NAME, getAgentDir } from "../config.ts";
import type { StepAcpAgentConfig, StepAcpAgentsConfig } from "../step/acp-agents.ts";
import { parseFrontmatter } from "../utils/frontmatter.ts";
import { readStepSubagentState, stepSubagentStateId } from "./step-subagent-state.ts";

export type StepAgentScope = "user" | "project" | "both";
export type StepAgentSource = "builtin" | "user" | "project";

export interface StepAgentConfig {
	name: string;
	description: string;
	/** Optional display colour label such as "blue". */
	color?: string;
	tools?: string[];
	model?: string;
	/** False while the user-scope definition is disabled in `agents-state.json`; built-ins are always enabled. */
	enabled?: boolean;
	/** Whether the child process loads project/global AGENTS.md context files (default true). */
	injectAgentsMd?: boolean;
	systemPrompt: string;
	source: StepAgentSource;
	/** Undefined for an embedded built-in definition. */
	filePath?: string;
	/** Execution backend; absent or "step" runs a StepCode child process. */
	backend?: "step" | "acp";
	/** External ACP agent declaration when `backend === "acp"`. */
	acp?: StepAcpAgentConfig;
}

export interface StepAgentDiscoveryResult {
	agents: StepAgentConfig[];
	userAgentsDir: string;
	projectAgentsDir: string | null;
}

export interface StepAgentDiscoveryOptions {
	/** Global Step agent root (`~/.stepcode/agent` by default). */
	agentDir?: string;
	/** Project resource directory (`.stepcode` by default). */
	configDirName?: string;
	/** Resource scopes to include. Defaults to both global and project files. */
	scope?: StepAgentScope;
	/** Include the four safe, built-in role definitions. */
	includeBuiltin?: boolean;
	/** Keep disabled user-scope definitions in the result (with `enabled: false`). */
	includeDisabled?: boolean;
	/** External ACP agents declared by trusted `[acp_agents]` configuration. */
	acpAgents?: StepAcpAgentsConfig;
}

type AgentFrontmatter = {
	name?: unknown;
	description?: unknown;
	color?: unknown;
	tools?: unknown;
	model?: unknown;
	injectAgentsMd?: unknown;
};

/** Built-ins make the feature useful on a fresh Step install. User files with
 * the same name override these definitions, then project files override user
 * files when both scopes are selected. */
const BUILTIN_AGENTS: readonly StepAgentConfig[] = [
	{
		name: "general",
		description: "Implementation and edits; full tool access, including file writes",
		tools: undefined,
		injectAgentsMd: true,
		systemPrompt: "Work independently on the delegated task and return a concise, verifiable result.",
		source: "builtin",
	},
	{
		name: "explore",
		description: "Read-only exploration and codebase reconnaissance; cannot edit files or run commands",
		tools: ["read_file", "find_files", "search_files", "list_directory"],
		injectAgentsMd: false,
		systemPrompt:
			"Explore the repository carefully. Do not modify files. Return precise findings and relevant paths.",
		source: "builtin",
	},
	{
		name: "review",
		description: "Read-only review for correctness, regressions, and missing tests; can run commands",
		tools: ["read_file", "find_files", "search_files", "list_directory", "run_command"],
		injectAgentsMd: false,
		systemPrompt:
			"Review the requested change rigorously. Do not modify files; report concrete findings with file references.",
		source: "builtin",
	},
	{
		name: "planner",
		description: "Read-only analysis producing an implementation plan; can run commands",
		tools: ["read_file", "find_files", "search_files", "list_directory", "run_command"],
		injectAgentsMd: false,
		systemPrompt: "Analyze the task and repository, then return a focused implementation plan. Do not modify files.",
		source: "builtin",
	},
];

/**
 * Models often reach for a descriptive form ("general-purpose") rather than the
 * exact built-in name. Keep those forms as aliases while retaining exact
 * matching for user- and project-defined names.
 */
const BUILTIN_AGENT_ALIASES: ReadonlyMap<string, string> = new Map([
	["general-purpose", "general"],
	["general purpose", "general"],
	["general_purpose", "general"],
]);

function parseToolList(value: unknown): string[] | undefined {
	const values = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
	const tools = values
		.filter((item): item is string => typeof item === "string")
		.map((item) => item.trim())
		.filter((item) => item.length > 0);
	return tools.length > 0 ? tools : undefined;
}

function parseText(value: unknown): string | undefined {
	return typeof value === "string" ? value.trim() || undefined : undefined;
}

function parseBoolean(value: unknown): boolean | undefined {
	if (typeof value === "boolean") return value;
	if (typeof value === "string") {
		const normalized = value.trim().toLowerCase();
		if (normalized === "true") return true;
		if (normalized === "false") return false;
	}
	return undefined;
}

async function isDirectory(directory: string): Promise<boolean> {
	try {
		return (await stat(directory)).isDirectory();
	} catch {
		return false;
	}
}

async function loadAgentsFromDirectory(directory: string, source: "user" | "project"): Promise<StepAgentConfig[]> {
	let entries: Dirent<string>[];
	try {
		entries = await readdir(directory, { encoding: "utf8", withFileTypes: true });
	} catch {
		return [];
	}

	const agents: StepAgentConfig[] = [];
	for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
		if (!entry.name.endsWith(".md") || (!entry.isFile() && !entry.isSymbolicLink())) continue;
		const filePath = path.join(directory, entry.name);
		let content: string;
		try {
			content = await readFile(filePath, "utf8");
		} catch {
			continue;
		}

		let parsed: ReturnType<typeof parseFrontmatter<AgentFrontmatter>>;
		try {
			parsed = parseFrontmatter<AgentFrontmatter>(content);
		} catch {
			// A malformed definition must not hide the remaining agents.
			continue;
		}
		if (typeof parsed.frontmatter.name !== "string" || typeof parsed.frontmatter.description !== "string") continue;

		const injectAgentsMd = parseBoolean(parsed.frontmatter.injectAgentsMd);
		agents.push({
			name: parsed.frontmatter.name.trim(),
			description: parsed.frontmatter.description.trim(),
			color: parseText(parsed.frontmatter.color),
			tools: parseToolList(parsed.frontmatter.tools),
			model: parseText(parsed.frontmatter.model),
			enabled: true,
			...(injectAgentsMd === undefined ? {} : { injectAgentsMd }),
			systemPrompt: parsed.body,
			source,
			filePath,
		});
	}
	return agents.filter((agent) => agent.name.length > 0 && agent.description.length > 0);
}

async function findNearestProjectAgentsDir(cwd: string, configDirName: string): Promise<string | null> {
	let current = path.resolve(cwd);
	while (true) {
		const candidate = path.join(current, configDirName, "agents");
		if (await isDirectory(candidate)) return candidate;
		const parent = path.dirname(current);
		if (parent === current) return null;
		current = parent;
	}
}

/** Discover built-in, global, and nearest project-local Step definitions. */
export async function discoverStepAgents(
	cwd: string,
	options: StepAgentDiscoveryOptions = {},
): Promise<StepAgentDiscoveryResult> {
	const agentDir = path.resolve(options.agentDir ?? getAgentDir());
	const configDirName = options.configDirName?.trim() || CONFIG_DIR_NAME;
	const userAgentsDir = path.join(agentDir, "agents");
	const projectAgentsDir = await findNearestProjectAgentsDir(cwd, configDirName);
	const includeBuiltin = options.includeBuiltin !== false;

	const definitions: StepAgentConfig[] = [];
	if (includeBuiltin) definitions.push(...BUILTIN_AGENTS);
	for (const [name, acp] of Object.entries(options.acpAgents ?? {})) {
		definitions.push({
			name,
			description: acp.description ?? `ACP agent (${acp.command})`,
			systemPrompt: "",
			source: "user",
			backend: "acp",
			acp,
		});
	}
	// User and project files remain independently discoverable even when the
	// caller later filters by scope.
	definitions.push(...(await loadAgentsFromDirectory(userAgentsDir, "user")));
	if (projectAgentsDir) definitions.push(...(await loadAgentsFromDirectory(projectAgentsDir, "project")));

	const scope = options.scope ?? "both";
	const includeDisabled = options.includeDisabled === true;
	const disabledIds = new Set((await readStepSubagentState(agentDir)).disabledAgentIds);
	const visible = definitions
		.filter((agent) => agent.source === "builtin" || scope === "both" || scope === agent.source)
		.map((agent): StepAgentConfig => {
			if (agent.source === "builtin") return { ...agent, enabled: true };
			const enabled = !disabledIds.has(
				stepSubagentStateId({ name: agent.name, source: agent.source, scope: agent.source }),
			);
			return { ...agent, enabled };
		})
		.filter((agent) => agent.enabled !== false || includeDisabled);
	const byName = new Map<string, StepAgentConfig>();
	for (const agent of visible) {
		// Iteration order encodes precedence: built-in < user < project.
		byName.set(agent.name, agent);
	}

	return { agents: [...byName.values()], userAgentsDir, projectAgentsDir };
}

/**
 * Built-in agent guidance for the `subagent` tool description.
 *
 * Derived from BUILTIN_AGENTS so the tool description cannot drift from the
 * catalog, and capability-annotated because agent choice happens before any
 * catalog is shown: `formatStepAgentCatalog` is only reached on the
 * unknown-agent error path, so a caller picking an agent otherwise sees four
 * bare names and no access levels, and defaults to "general" for work that
 * should have been read-only.
 */
export function formatBuiltinAgentGuidance(): string {
	const listed = BUILTIN_AGENTS.map((agent) => `"${agent.name}" (${agent.description})`).join(", ");
	return [
		`Built-in agents, by exact name: ${listed}.`,
		"Pass the quoted name only; the parenthetical is a capability note, never a name.",
		'Prefer a read-only agent for review, audit, or exploration work; "general" is the only built-in that can modify files.',
	].join(" ");
}

export function formatStepAgentCatalog(agents: readonly StepAgentConfig[], maxItems = 8): string {
	if (agents.length === 0) return "none";
	// Pipe-separated: descriptions carry their own semicolons and commas, so a
	// "; " joiner made entry boundaries ambiguous in the unknown-agent error.
	const listed = agents.slice(0, maxItems).map((agent) => `${agent.name} (${agent.source}): ${agent.description}`);
	const suffix = agents.length > maxItems ? ` | ... +${agents.length - maxItems} more` : "";
	return `${listed.join(" | ")}${suffix}`;
}

/**
 * Normalize a model-supplied agent name for a tolerant match: NFKC, lowercase,
 * and drop whitespace, dashes and underscores. `Finance Search`,
 * `finance_search` and `FINANCE-SEARCH` all become `financesearch`.
 */
export function normalizeStepAgentNameForMatch(value: string): string | undefined {
	const normalized = value
		.trim()
		.normalize("NFKC")
		.toLowerCase()
		.replace(/[\p{White_Space}\p{Pd}_]+/gu, "");
	return normalized.length > 0 ? normalized : undefined;
}

/**
 * Resolve an exact agent name, then a compatibility alias for a built-in, then
 * a normalized unique match (case/separator tolerant for custom definitions).
 * An ambiguous normalized match is rejected rather than guessed.
 */
export function resolveStepAgent(
	agents: readonly StepAgentConfig[],
	requestedName: string,
): StepAgentConfig | undefined {
	const exact = agents.find((agent) => agent.name === requestedName);
	if (exact) return exact;
	const canonicalName = BUILTIN_AGENT_ALIASES.get(requestedName.trim().toLowerCase());
	if (canonicalName) {
		const alias = agents.find((agent) => agent.name === canonicalName);
		if (alias) return alias;
	}
	const normalized = normalizeStepAgentNameForMatch(requestedName);
	if (!normalized) return undefined;
	const matches = agents.filter((agent) => normalizeStepAgentNameForMatch(agent.name) === normalized);
	return matches.length === 1 ? matches[0] : undefined;
}

export const builtinStepAgents: readonly StepAgentConfig[] = BUILTIN_AGENTS;

/** The fields a user-written agent definition file keeps in frontmatter and body. */
export interface StepAgentFileFields {
	name: string;
	description: string;
	color?: string;
	model?: string;
	tools?: readonly string[];
	injectAgentsMd?: boolean;
	systemPrompt: string;
}

/**
 * Render a user agent definition in the frontmatter shape
 * `loadAgentsFromDirectory` reads. JSON syntax is valid YAML, so quoting
 * through JSON keeps colons, quotes and commas safe in every field.
 */
export function serializeStepAgentMarkdown(agent: StepAgentFileFields): string {
	const lines = ["---", `name: ${JSON.stringify(agent.name)}`, `description: ${JSON.stringify(agent.description)}`];
	if (agent.color) lines.push(`color: ${JSON.stringify(agent.color)}`);
	if (agent.model) lines.push(`model: ${JSON.stringify(agent.model)}`);
	if (agent.tools && agent.tools.length > 0) lines.push(`tools: ${JSON.stringify(agent.tools)}`);
	if (agent.injectAgentsMd !== undefined) lines.push(`injectAgentsMd: ${agent.injectAgentsMd ? "true" : "false"}`);
	lines.push("---", "");
	const body = agent.systemPrompt.trim();
	return body ? `${lines.join("\n")}\n${body}\n` : `${lines.join("\n")}\n`;
}
