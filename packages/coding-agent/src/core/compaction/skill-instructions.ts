import { dirname } from "node:path";
import {
	contentText,
	estimateTextTokens,
	type Message,
	type ToolResultMessage,
	truncateTextToTokens,
} from "@step-harness/providers";
import { resolvePath } from "../../utils/paths.ts";
import { type ParsedSkillBlock, parseSkillBlock } from "../../utils/skill-block.ts";

/** Instructions actually loaded in a conversation, including partial reads. */
export interface SkillInstruction {
	location: string;
	content: string;
	/** Read range, omitted for full-file reads and explicit invocations. */
	range?: string;
}

export interface SkillInstructionContext {
	cwd?: string;
	/** Includes single-file skills whose filename is not SKILL.md. */
	skills?: readonly { filePath: string }[];
}

interface SkillRead {
	location: string;
	toolName: string;
	range?: string;
}

/** Identify read results by their call IDs, not by text that resembles a skill. */
export function collectSkillReadResults(
	messages: readonly Message[],
	context: SkillInstructionContext = {},
): Map<ToolResultMessage, SkillRead> {
	const knownPaths = new Set(context.skills?.map((skill) => resolvePath(skill.filePath, context.cwd)));
	const pending = new Map<string, SkillRead>();
	const reads = new Map<ToolResultMessage, SkillRead>();
	for (const message of messages) {
		if (message.role === "toolResult") {
			const call = pending.get(message.toolCallId);
			pending.delete(message.toolCallId);
			if (call && call.toolName === message.toolName && !message.isError) reads.set(message, call);
			continue;
		}
		if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
		for (const call of message.content) {
			if (call.type !== "toolCall") continue;
			pending.delete(call.id);
			if (call.name !== "read" && call.name !== "read_file") continue;
			const path = call.arguments?.path;
			if (typeof path !== "string") continue;
			const location = resolvePath(path, context.cwd);
			if (!/(?:^|[/\\])SKILL\.md$/.test(path) && !knownPaths.has(location)) continue;
			const { offset, limit, start_line, end_line } = call.arguments;
			const start = offset ?? start_line ?? 1;
			const range =
				start <= 1 && limit === undefined && end_line === undefined
					? undefined
					: JSON.stringify({ offset, limit, start_line, end_line });
			pending.set(call.id, { location, toolName: call.name, ...(range ? { range } : {}) });
		}
	}
	return reads;
}

/** Read optional metadata from older or extension-written session files safely. */
export function readSavedSkillInstructions(details: unknown): SkillInstruction[] {
	if (
		!details ||
		typeof details !== "object" ||
		!("activeSkills" in details) ||
		!Array.isArray(details.activeSkills)
	) {
		return [];
	}
	return details.activeSkills.filter(
		(value): value is SkillInstruction =>
			value !== null &&
			typeof value === "object" &&
			typeof value.location === "string" &&
			typeof value.content === "string" &&
			(value.range === undefined || typeof value.range === "string"),
	);
}

/** Preserve loaded content without reading any additional files from disk. */
export function collectSkillInstructions(
	messages: readonly Message[],
	previous: readonly SkillInstruction[] = [],
	context: SkillInstructionContext = {},
): SkillInstruction[] {
	const key = (skill: SkillInstruction) => JSON.stringify([skill.location, skill.range]);
	const instructions = new Map(previous.map((skill) => [key(skill), skill]));
	const reads = collectSkillReadResults(messages, context);
	const remember = (skill: SkillInstruction) => {
		// A fresh full read replaces old instructions, including any old ranges.
		if (!skill.range) {
			for (const [id, existing] of instructions) {
				if (existing.location === skill.location) instructions.delete(id);
			}
		}
		instructions.set(key(skill), skill);
	};

	for (const message of messages) {
		if (message.role === "user") {
			const text = contentText(message.content, "");
			// A message that recorded its skill spans names exactly what it loaded,
			// including several skills in one turn. Slicing the recorded text keeps
			// the instructions byte-identical without reading any file again.
			if (message.skills?.length) {
				for (const skill of message.skills) {
					const content = text.slice(skill.start, skill.end);
					if (content) remember({ location: resolvePath(skill.location, context.cwd), content });
				}
				continue;
			}
			// Only encoded blocks chain: a host writes each selected skill as its own
			// leading block. Text after an unmarked block is the user's own, even when it
			// looks like another skill.
			let block = parseSkillBlock(text);
			while (block) {
				remember({ location: resolvePath(block.location, context.cwd), content: block.content });
				const next: ParsedSkillBlock | null =
					block.encoded && block.userMessage ? parseSkillBlock(block.userMessage) : null;
				block = next?.encoded ? next : null;
			}
		} else if (message.role === "toolResult" && !message.isError) {
			const call = reads.get(message);
			if (!call || call.toolName !== message.toolName) continue;
			const content = contentText(message.content, "");
			if (!content) continue;
			remember({ location: call.location, content, ...(call.range ? { range: call.range } : {}) });
		}
	}
	return [...instructions.values()];
}

function escapeAttribute(value: string): string {
	return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Ceilings for instructions re-attached to a summary, matching Claude Code's: one skill, then all of
 * them. A `SKILL.md` can run to tens of thousands of characters, and re-attaching it whole at every
 * compaction grows the summary until the next turn starts from a window that is already half full.
 */
const SKILL_INSTRUCTION_TOKENS = 5_000;
const SKILL_INSTRUCTIONS_TOKENS = 25_000;

function skillAttributes(skill: SkillInstruction): string {
	const range = skill.range ? ` range="${escapeAttribute(skill.range)}"` : "";
	return `location="${escapeAttribute(skill.location)}"${range}`;
}

function truncationNote(location: string, shown: number, total: number): string {
	return `\n\n[... truncated: showing about ${shown} of ${total} estimated tokens. Read ${location} for the rest ...]`;
}

/** Bound one skill to its own ceiling, naming the file so the omitted part stays reachable. */
function fitSkillContent(skill: SkillInstruction): string {
	const total = estimateTextTokens(skill.content);
	if (total <= SKILL_INSTRUCTION_TOKENS) return skill.content;
	// Reserve the note's own size so the finished block, not just its body, stays inside the ceiling.
	const note = estimateTextTokens(truncationNote(skill.location, SKILL_INSTRUCTION_TOKENS, total));
	const content = truncateTextToTokens(skill.content, SKILL_INSTRUCTION_TOKENS - note);
	return content + truncationNote(skill.location, estimateTextTokens(content), total);
}

function skillBlock(skill: SkillInstruction, content: string): string {
	return `<skill ${skillAttributes(skill)}>\nReferences are relative to ${dirname(skill.location)}.\n\n${content}\n</skill>`;
}

function omittedSkillBlock(skill: SkillInstruction): string {
	return `<skill ${skillAttributes(skill)}>\nInstructions omitted to keep the summary small. Read ${skill.location} if this skill applies again.\n</skill>`;
}

export function formatSkillInstructions(skills: readonly SkillInstruction[]): string {
	if (skills.length === 0) return "";
	const fitted = skills.map(fitSkillContent);
	// Budget from the most recently loaded skill backwards: that is the one the next turn is most
	// likely to need, and an entry that does not fit keeps its path so the model can read it again.
	const kept = fitted.map(() => false);
	let remaining = SKILL_INSTRUCTIONS_TOKENS;
	for (let index = skills.length - 1; index >= 0; index--) {
		const cost = estimateTextTokens(skillBlock(skills[index]!, fitted[index]!));
		if (cost > remaining) break;
		kept[index] = true;
		remaining -= cost;
	}
	const blocks = skills.map((skill, index) =>
		kept[index] ? skillBlock(skill, fitted[index]!) : omittedSkillBlock(skill),
	);
	return `\n\n<active_skill_instructions>\nPreviously loaded skill instructions:\n\n${blocks.join("\n\n")}\n</active_skill_instructions>`;
}

/** Keep durable instructions outside the next model-generated summary. */
export function stripSkillInstructions(summary: string, skills: readonly SkillInstruction[]): string {
	const suffix = formatSkillInstructions(skills);
	return suffix && summary.endsWith(suffix) ? summary.slice(0, -suffix.length) : summary;
}
