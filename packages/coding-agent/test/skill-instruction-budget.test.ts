/**
 * Bounds on the skill instructions re-attached to a compaction summary. A `SKILL.md` can be tens of
 * thousands of characters, and carrying it whole into every summary grows the next turn's context
 * until it re-fills the window the compaction just cleared.
 */
import { estimateTextTokens } from "@step-harness/providers";
import { describe, expect, it } from "vitest";
import {
	formatSkillInstructions,
	type SkillInstruction,
	stripSkillInstructions,
} from "../src/core/compaction/skill-instructions.ts";

function location(name: string): string {
	return `/repo/.stepcode/skills/${name}/SKILL.md`;
}

/** ASCII filler: four bytes per estimated token. */
function filler(tokens: number): string {
	return "x".repeat(tokens * 4);
}

describe("skill instruction budget", () => {
	it("carries a small skill through unchanged and strips it back off", () => {
		const skills: SkillInstruction[] = [{ location: location("small"), content: "# Small\nDo the thing." }];
		const text = formatSkillInstructions(skills);

		expect(text).toContain("Do the thing.");
		expect(text).toContain(`<skill location="${location("small")}">`);
		expect(estimateTextTokens(text)).toBeLessThan(200);
		expect(stripSkillInstructions(`summary${text}`, skills)).toBe("summary");
	});

	it("bounds one huge skill to its own ceiling and names where the rest is", () => {
		const skills: SkillInstruction[] = [{ location: location("huge"), content: filler(20_000) }];
		const text = formatSkillInstructions(skills);

		// The block, not just its body, stays inside the ceiling plus the surrounding wrapper.
		expect(estimateTextTokens(text)).toBeLessThanOrEqual(5_200);
		expect(text).toContain("truncated");
		expect(text).toContain("estimated tokens");
		// The omitted part is still reachable from the summary.
		expect(text).toContain(location("huge"));
		expect(stripSkillInstructions(`summary${text}`, skills)).toBe("summary");
	});

	it("keeps the most recently loaded skills and reduces the older ones to their path", () => {
		const skills: SkillInstruction[] = Array.from({ length: 8 }, (_unused, index) => ({
			location: location(`skill-${index}`),
			content: `MARKER-${index}\n${filler(4_900)}`,
		}));
		const text = formatSkillInstructions(skills);

		expect(estimateTextTokens(text)).toBeLessThanOrEqual(25_200);
		// The newest skill is the one the next turn is most likely to need.
		expect(text).toContain("MARKER-7");
		expect(text).toContain("MARKER-4");
		expect(text).not.toContain("MARKER-0");
		// What was dropped is still named, so the model can read it again instead of guessing.
		expect(text).toContain(`location="${location("skill-0")}"`);
		expect(text).toContain("Instructions omitted");
		expect(stripSkillInstructions(`summary${text}`, skills)).toBe("summary");
	});

	it("keeps the read range an instruction came from", () => {
		const skills: SkillInstruction[] = [
			{ location: location("ranged"), content: filler(9_000), range: '{"offset":1,"limit":900}' },
		];
		const text = formatSkillInstructions(skills);

		expect(text).toContain('range="{&quot;offset&quot;:1,&quot;limit&quot;:900}"');
		expect(estimateTextTokens(text)).toBeLessThanOrEqual(5_200);
	});
});
