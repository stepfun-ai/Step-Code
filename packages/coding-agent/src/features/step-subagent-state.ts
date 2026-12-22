/**
 * Persistent subagent settings that are not part of an agent's Markdown file:
 * currently the disabled-agent ids. Mirrors ZCode's `agents-state.json`
 * (`disabledAgentIds`), kept in the Step agent root so every host and the CLI
 * children read the same state.
 */

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

export const STEP_SUBAGENT_STATE_FILE = "agents-state.json";

export interface StepSubagentState {
	disabledAgentIds: string[];
}

/** Stable id for a user/project agent definition (`source:scope:name`). */
export function stepSubagentStateId(agent: {
	readonly name: string;
	readonly source: "builtin" | "user" | "project";
	readonly scope: "user" | "project";
}): string {
	return `${agent.source}:${agent.scope}:${agent.name.trim().toLowerCase()}`;
}

async function readStateObject(agentDir: string): Promise<Record<string, unknown>> {
	try {
		const parsed: unknown = JSON.parse(await readFile(path.join(agentDir, STEP_SUBAGENT_STATE_FILE), "utf8"));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}

export async function readStepSubagentState(agentDir: string): Promise<StepSubagentState> {
	const raw = await readStateObject(agentDir);
	const disabled = Array.isArray(raw.disabledAgentIds)
		? raw.disabledAgentIds.filter((value): value is string => typeof value === "string" && value.length > 0)
		: [];
	return { disabledAgentIds: [...new Set(disabled)].sort() };
}

async function writeStateObject(agentDir: string, raw: Record<string, unknown>): Promise<void> {
	await mkdir(agentDir, { recursive: true });
	const file = path.join(agentDir, STEP_SUBAGENT_STATE_FILE);
	const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
	await writeFile(temporary, `${JSON.stringify(raw, null, 2)}\n`, "utf8");
	await rename(temporary, file);
}

/** Add or remove `id` from `disabledAgentIds`, preserving any other state fields. */
export async function setStepSubagentEnabled(agentDir: string, id: string, enabled: boolean): Promise<void> {
	const raw = await readStateObject(agentDir);
	const disabled = new Set(
		Array.isArray(raw.disabledAgentIds)
			? raw.disabledAgentIds.filter((value): value is string => typeof value === "string" && value.length > 0)
			: [],
	);
	let changed = false;
	if (enabled) changed = disabled.delete(id);
	else if (!disabled.has(id)) {
		disabled.add(id);
		changed = true;
	}
	if (!changed) return;
	await writeStateObject(agentDir, { ...raw, disabledAgentIds: [...disabled].sort() });
}
