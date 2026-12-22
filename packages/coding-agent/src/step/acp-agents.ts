/**
 * Runtime configuration for external ACP agents exposed through the `subagent`
 * tool (`[acp_agents]` in `config.toml`).
 */

export type StepAcpPermissionPolicy = "allow" | "reject";

export interface StepAcpAgentConfig {
	/** Human-readable description shown in the subagent agent catalog. */
	description?: string;
	/** Executable spawned for each delegated task. */
	command: string;
	/** Arguments passed to `command`. */
	args?: string[];
	/** Extra environment variables layered over the cleaned parent environment. */
	env?: Record<string, string>;
	/** How child `session/request_permission` requests are answered (default `reject`). */
	permission?: StepAcpPermissionPolicy;
}

export type StepAcpAgentsConfig = Record<string, StepAcpAgentConfig>;

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

/**
 * Parse the raw `[acp_agents]` table into validated entries.
 *
 * Invalid entries are skipped with a diagnostic while valid siblings stay
 * usable; `step config check` reports the same table against the strict schema.
 */
export function normalizeAcpAgents(value: unknown): { agents: StepAcpAgentsConfig; errors: string[] } | undefined {
	const table = asRecord(value);
	if (!table) return undefined;
	const agents: StepAcpAgentsConfig = {};
	const errors: string[] = [];
	for (const [name, raw] of Object.entries(table)) {
		const entry = asRecord(raw);
		if (!entry) {
			errors.push(`acp_agents.${name}: expected a table`);
			continue;
		}
		if (typeof entry.command !== "string" || entry.command.trim().length === 0) {
			errors.push(`acp_agents.${name}: command must be a non-empty string`);
			continue;
		}
		let args: string[] | undefined;
		if (entry.args !== undefined) {
			if (!Array.isArray(entry.args) || entry.args.some((item) => typeof item !== "string")) {
				errors.push(`acp_agents.${name}: args must be an array of strings`);
				continue;
			}
			args = [...entry.args];
		}
		let env: Record<string, string> | undefined;
		if (entry.env !== undefined) {
			const rawEnv = asRecord(entry.env);
			if (!rawEnv || Object.values(rawEnv).some((item) => typeof item !== "string")) {
				errors.push(`acp_agents.${name}: env must be a table of strings`);
				continue;
			}
			env = Object.fromEntries(Object.entries(rawEnv) as Array<[string, string]>);
		}
		let permission: StepAcpPermissionPolicy | undefined;
		if (entry.permission !== undefined) {
			if (entry.permission !== "allow" && entry.permission !== "reject") {
				errors.push(`acp_agents.${name}: permission must be "allow" or "reject"`);
				continue;
			}
			permission = entry.permission;
		}
		const description =
			typeof entry.description === "string" && entry.description.trim().length > 0
				? entry.description.trim()
				: undefined;
		agents[name] = {
			command: entry.command.trim(),
			...(description ? { description } : {}),
			...(args !== undefined ? { args } : {}),
			...(env !== undefined ? { env } : {}),
			...(permission !== undefined ? { permission } : {}),
		};
	}
	return { agents, errors };
}
