/**
 * Runtime listing of configured custom subagents.
 *
 * The `subagent` tool description stays static (it names only the built-in
 * roles) so the provider's cached tool block never changes with the user's
 * agent files. Instead the custom catalog rides a hidden runtime-context
 * reminder in the conversation, like ZCode's `agent_listing_delta`: the first
 * prompt announces it, later prompts append a new snapshot only when the
 * catalog changed, and a request-local snapshot restores it at the tail when
 * compaction summarized the persisted one away.
 */

import { encodeEnvironmentValue } from "../../step/system-prompt.ts";
import { discoverStepAgents, type StepAgentDiscoveryOptions, type StepAgentSource } from "../step-subagent-agents.ts";

export const STEP_AGENT_LISTING_TYPE = "step-subagent-listing";
export const STEP_AGENT_LISTING_VERSION = 1;

/** Cap a definition's description so one agent cannot flood the prompt. */
const MAX_LISTING_DESCRIPTION = 300;

export interface StepAgentListingEntry {
	readonly name: string;
	readonly description: string;
	readonly source: "user" | "project";
}

export interface StepAgentListingDetails {
	readonly version: typeof STEP_AGENT_LISTING_VERSION;
	readonly agents: readonly StepAgentListingEntry[];
}

export interface StepAgentListingMessage {
	readonly customType: typeof STEP_AGENT_LISTING_TYPE;
	readonly content: string;
	readonly display: false;
	readonly details: StepAgentListingDetails;
}

/** A persisted `custom_message` entry or a request-local `custom` AgentMessage. */
export interface StepAgentListingRecord {
	readonly type?: string;
	readonly role?: string;
	readonly customType?: string;
	readonly details?: unknown;
}

export type StepAgentListingSourceOptions = Pick<StepAgentDiscoveryOptions, "agentDir" | "configDirName" | "acpAgents">;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseEntry(value: unknown): StepAgentListingEntry | undefined {
	if (!isRecord(value)) return undefined;
	const { name, description, source } = value;
	if (typeof name !== "string" || !name.trim()) return undefined;
	if (typeof description !== "string") return undefined;
	if (source !== "user" && source !== "project") return undefined;
	return { name, description, source };
}

export function parseStepAgentListingDetails(value: unknown): StepAgentListingDetails | undefined {
	if (!isRecord(value)) return undefined;
	if (value.version !== STEP_AGENT_LISTING_VERSION || !Array.isArray(value.agents)) return undefined;
	const agents: StepAgentListingEntry[] = [];
	for (const item of value.agents) {
		const entry = parseEntry(item);
		if (!entry) return undefined;
		agents.push(entry);
	}
	return { version: STEP_AGENT_LISTING_VERSION, agents };
}

/** The newest valid persisted/visible listing among the supplied records. */
export function latestStepAgentListing(
	records: readonly StepAgentListingRecord[],
): StepAgentListingDetails | undefined {
	for (let index = records.length - 1; index >= 0; index--) {
		const record = records[index]!;
		if (record.customType !== STEP_AGENT_LISTING_TYPE) continue;
		if (record.type !== undefined && record.type !== "custom_message") continue;
		if (record.role !== undefined && record.role !== "custom") continue;
		const details = parseStepAgentListingDetails(record.details);
		if (details !== undefined) return details;
	}
	return undefined;
}

function listingSignature(listing: StepAgentListingDetails): string {
	return JSON.stringify(listing.agents.map((agent) => [agent.name, agent.description, agent.source] as const));
}

export function sameStepAgentListing(
	left: StepAgentListingDetails | undefined,
	right: StepAgentListingDetails | undefined,
): boolean {
	if (left === undefined || right === undefined) return left === right;
	return listingSignature(left) === listingSignature(right);
}

function normalizeListingDescription(description: string): string {
	const collapsed = description.replace(/\s+/gu, " ").trim();
	const characters = Array.from(collapsed);
	if (characters.length <= MAX_LISTING_DESCRIPTION) return collapsed;
	return `${characters.slice(0, MAX_LISTING_DESCRIPTION).join("")}…`;
}

function listingSource(source: StepAgentSource): StepAgentListingEntry["source"] {
	return source === "project" ? "project" : "user";
}

/**
 * Read the effective custom-agent catalog for `cwd` (user scope first, project
 * scope overriding by name, built-ins excluded because the static tool
 * description already names them). The result is deterministic and sorted by
 * name, so an unchanged catalog is deduplicated byte for byte.
 */
export async function collectStepAgentListing(
	cwd: string,
	options: StepAgentListingSourceOptions,
): Promise<StepAgentListingDetails> {
	const discovery = await discoverStepAgents(cwd, {
		agentDir: options.agentDir,
		configDirName: options.configDirName,
		includeBuiltin: false,
		scope: "both",
		...(options.acpAgents === undefined ? {} : { acpAgents: options.acpAgents }),
	});
	const agents = discovery.agents
		.map(
			(agent): StepAgentListingEntry => ({
				name: agent.name,
				description: normalizeListingDescription(agent.description),
				source: listingSource(agent.source),
			}),
		)
		.sort((left, right) => left.name.localeCompare(right.name));
	return { version: STEP_AGENT_LISTING_VERSION, agents };
}

export function buildStepAgentListingMessage(listing: StepAgentListingDetails): StepAgentListingMessage {
	const lines = ["<system-reminder>"];
	if (listing.agents.length === 0) {
		lines.push(
			"No custom subagents are configured for the subagent tool. Earlier custom subagent listings no longer apply.",
		);
	} else {
		lines.push(
			"Available custom subagents for the subagent tool. Pass the exact name as `agent`.",
			"A task that clearly matches a configured custom subagent's description authorizes delegating it to that subagent, even without an explicit delegation request.",
		);
		for (const agent of listing.agents) {
			const source = agent.source === "project" ? ' [project; set agentScope to "both" or "project"]' : "";
			lines.push(`- ${encodeEnvironmentValue(agent.name)}${source}: ${encodeEnvironmentValue(agent.description)}`);
		}
		lines.push("This list supersedes earlier custom subagent listings.");
	}
	lines.push("</system-reminder>");
	return {
		customType: STEP_AGENT_LISTING_TYPE,
		content: lines.join("\n"),
		display: false,
		details: {
			version: STEP_AGENT_LISTING_VERSION,
			agents: listing.agents.map((agent) => ({ ...agent })),
		},
	};
}
