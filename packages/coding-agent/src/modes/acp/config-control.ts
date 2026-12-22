/**
 * Standard ACP session configuration options over one AgentSession.
 *
 * `model` and `thinking_level` are projections of the live session state; the
 * session remains the sole authority for changing either value.
 */

import type {
	SessionConfigOption,
	SessionConfigSelectGroup,
	SessionConfigSelectOption,
} from "@agentclientprotocol/sdk";
import type { ThinkingLevel } from "@step-harness/agent-core";
import type { AgentSession } from "../../core/agent-session.ts";

export const MODEL_CONFIG_ID = "model";
export const THINKING_LEVEL_CONFIG_ID = "thinking_level";

/** Caller-correctable session configuration failure. */
export class AcpConfigError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "AcpConfigError";
	}
}

/** Encode the full provider/model route as an opaque select value. */
export function modelConfigValue(provider: string, modelId: string): string {
	return JSON.stringify([provider, modelId]);
}

function parseModelConfigValue(value: string): { provider: string; modelId: string } | undefined {
	try {
		const parsed: unknown = JSON.parse(value);
		if (
			Array.isArray(parsed) &&
			parsed.length === 2 &&
			typeof parsed[0] === "string" &&
			parsed[0].length > 0 &&
			typeof parsed[1] === "string" &&
			parsed[1].length > 0
		) {
			return { provider: parsed[0], modelId: parsed[1] };
		}
	} catch {
		// fall through to invalid option
	}
	return undefined;
}

/** Build the complete standard configuration option state for a session. */
export function buildConfigOptions(session: AgentSession): SessionConfigOption[] {
	const options: SessionConfigOption[] = [];
	const groups = new Map<string, SessionConfigSelectGroup>();
	for (const model of session.modelRuntime.getAvailableSnapshot()) {
		let group = groups.get(model.provider);
		if (!group) {
			group = { group: model.provider, name: model.provider, options: [] };
			groups.set(model.provider, group);
		}
		group.options.push({
			value: modelConfigValue(model.provider, model.id),
			name: model.name || model.id,
		});
	}
	const currentModel = session.model;
	if (currentModel) {
		const currentValue = modelConfigValue(currentModel.provider, currentModel.id);
		const alreadyPresent = [...groups.values()].some((group) =>
			group.options.some((option) => option.value === currentValue),
		);
		if (!alreadyPresent) {
			let group = groups.get(currentModel.provider);
			if (!group) {
				group = { group: currentModel.provider, name: currentModel.provider, options: [] };
				groups.set(currentModel.provider, group);
			}
			group.options.unshift({
				value: currentValue,
				name: currentModel.name || currentModel.id,
			});
		}
		options.push({
			id: MODEL_CONFIG_ID,
			name: "Model",
			category: "model",
			type: "select",
			currentValue,
			options: [...groups.values()].filter((group) => group.options.length > 0),
		});
	} else {
		options.push({
			id: MODEL_CONFIG_ID,
			name: "Model",
			category: "model",
			type: "select",
			currentValue: "",
			options: [...groups.values()].filter((group) => group.options.length > 0),
		});
	}

	const levels = session.getAvailableThinkingLevels();
	const levelOptions: SessionConfigSelectOption[] = levels.map((level) => ({
		value: level,
		name: level,
	}));
	options.push({
		id: THINKING_LEVEL_CONFIG_ID,
		name: "Thinking level",
		category: "thought_level",
		type: "select",
		currentValue: session.thinkingLevel,
		options: levelOptions,
	});
	return options;
}

/** Apply one advertised config option and return the resulting complete state. */
export async function applyConfigOption(
	session: AgentSession,
	configId: string,
	value: unknown,
): Promise<SessionConfigOption[]> {
	if (typeof value !== "string") {
		throw new AcpConfigError(`${configId} requires a select value`);
	}
	if (configId === MODEL_CONFIG_ID) {
		const parsed = parseModelConfigValue(value);
		if (!parsed) throw new AcpConfigError(`unknown model option: ${value}`);
		const available = session.modelRuntime.getAvailableSnapshot();
		const model = available.find(
			(candidate) => candidate.provider === parsed.provider && candidate.id === parsed.modelId,
		);
		if (!model) throw new AcpConfigError(`unknown model option: ${value}`);
		try {
			await session.setModel(model);
		} catch (error) {
			throw new AcpConfigError(error instanceof Error ? error.message : String(error));
		}
		return buildConfigOptions(session);
	}
	if (configId === THINKING_LEVEL_CONFIG_ID) {
		const levels = session.getAvailableThinkingLevels();
		if (!levels.includes(value as ThinkingLevel)) {
			throw new AcpConfigError(`unknown thinking level: ${value}`);
		}
		session.setThinkingLevel(value as ThinkingLevel);
		return buildConfigOptions(session);
	}
	throw new AcpConfigError(`unknown session config option: ${configId}`);
}
