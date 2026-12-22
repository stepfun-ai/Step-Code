import { describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "../src/core/extensions/types.ts";
import { askStepClarification } from "../src/features/step-questionnaire.ts";

const params = {
	questions: [
		{
			id: "repeat-tool-call",
			label: "重复工具调用",
			question: "检测到重复工具调用，是否继续？",
			reason: "read_file 已使用相同参数连续返回相同结果 3 次。",
			options: [
				{ label: "终止任务", value: "stop" },
				{ label: "继续本次调用", value: "continue" },
			],
			allow_freeform: false,
		},
	],
};

describe("repeat guard clarification transport", () => {
	it("uses the Web clarification broker when no native TUI dialog exists", async () => {
		type Question = (typeof params.questions)[number];
		const clarify = vi.fn(async (_questions: Question[], _signal?: AbortSignal) => ({
			answers: [{ id: "repeat-tool-call", value: "continue", label: "继续本次调用", wasCustom: false, index: 2 }],
			cancelled: false,
		}));
		const ctx = {
			hasUI: true,
			mode: "rpc",
			signal: undefined,
			ui: { clarify, custom: undefined },
		} as unknown as ExtensionContext;

		const result = await askStepClarification(params, ctx);

		expect(clarify).toHaveBeenCalledTimes(1);
		expect(clarify.mock.calls[0]?.[0]?.[0]).toMatchObject({
			id: "repeat-tool-call",
			label: "重复工具调用",
			question: "检测到重复工具调用，是否继续？",
			reason: "read_file 已使用相同参数连续返回相同结果 3 次。",
			options: params.questions[0]!.options,
			allowFreeform: false,
		});
		expect(result.answers[0]?.value).toBe("continue");
		expect(result.cancelled).toBe(false);
	});

	it("does not read a stale context after the Web broker resolves", async () => {
		let stale = false;
		const clarify = vi.fn(async () => ({ answers: [], cancelled: true }));
		const ctx = {
			get hasUI() {
				if (stale) throw new Error("stale ctx");
				return true;
			},
			get mode() {
				if (stale) throw new Error("stale ctx");
				return "rpc";
			},
			get signal() {
				if (stale) throw new Error("stale ctx");
				return undefined;
			},
			ui: { clarify },
		} as unknown as ExtensionContext;

		const pending = askStepClarification(params, ctx);
		await vi.waitFor(() => expect(clarify).toHaveBeenCalledTimes(1));
		stale = true;
		await expect(pending).resolves.toMatchObject({ cancelled: true });
	});
});
