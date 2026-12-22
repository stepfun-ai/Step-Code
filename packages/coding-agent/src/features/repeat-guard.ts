import type { AssistantMessage } from "@step-harness/providers";
import type { ExtensionAPI, ExtensionContext, ToolCallEventResult } from "../core/extensions/types.ts";
import type { CustomMessage } from "../core/messages.ts";
import type { GuardStopReason } from "../core/run-failure.ts";
import { RepeatReasoningGuard, type RepeatReasoningProgress } from "./repeat-reasoning.ts";
import { createRepeatSingleTurnGuard, type RepeatSingleTurnGuard } from "./repeat-single-turn.ts";
import { createRepeatToolCallGuard, REPEAT_NOTICE_PREFIX, type RepeatToolCallGuard } from "./repeat-tool-call.ts";
import { askStepClarification } from "./step-questionnaire.ts";

export interface RepeatGuardOptions {
	toolEnabled: () => boolean;
	reasoningEnabled: () => boolean;
	singleTurnEnabled: () => boolean;
	telemetry?: Parameters<typeof askStepClarification>[2];
}

type RepeatSignal = "single_turn" | "tool" | "reasoning" | "both";

interface PendingRepeatDecision {
	signal: RepeatSignal;
	times: number;
	toolNames?: string;
	progress?: RepeatReasoningProgress;
	turnGeneration: number;
}

function hasClarificationUI(ctx: ExtensionContext): boolean {
	return ctx.hasUI && (ctx.mode === "tui" || typeof ctx.ui.clarify === "function");
}

function stopReason(signal: RepeatSignal): GuardStopReason {
	if (signal === "single_turn") return "single_turn_loop";
	if (signal === "tool") return "repeated_tool_calls";
	return "repeated_reasoning_no_progress";
}

function blockedBy(signal: RepeatSignal): string {
	if (signal === "single_turn") return "repeat_single_turn_guard";
	if (signal === "tool") return "repeat_call_guard";
	return "repeat_reasoning_guard";
}

function stopMessage(decision: PendingRepeatDecision): string {
	if (decision.signal === "single_turn") {
		return `${REPEAT_NOTICE_PREFIX} Not run: the model's single-turn output degenerated into a repetition loop.`;
	}
	if (decision.signal === "tool") {
		return `${REPEAT_NOTICE_PREFIX} Not run: ${decision.toolNames ?? "The tool batch"} repeated with unchanged output ${decision.times} times. The user chose to stop the task.`;
	}
	if (decision.signal === "both") {
		return `${REPEAT_NOTICE_PREFIX} Not run: the model repeated the same exposed reasoning ${decision.times} times and repeated a stale tool batch. The user chose to stop the task.`;
	}
	return `${REPEAT_NOTICE_PREFIX} Not run: the model repeated the same exposed reasoning ${decision.times} times without new evidence.`;
}

/** Coordinates tool, cross-turn reasoning, and single-turn repetition signals. */
export class RepeatGuardCoordinator {
	private readonly pi: ExtensionAPI;
	private readonly options: RepeatGuardOptions;
	private readonly toolGuard: RepeatToolCallGuard;
	private readonly reasoningGuard = new RepeatReasoningGuard();
	private readonly singleTurnGuard: RepeatSingleTurnGuard = createRepeatSingleTurnGuard();
	private pending: PendingRepeatDecision | undefined;
	private pendingDecision: Promise<ToolCallEventResult | undefined> | undefined;
	private decisionAbort: AbortController | undefined;
	private turnGeneration = 0;
	private sessionGeneration = 0;
	private unsubscribeAutomaticTurnGuard: (() => void) | undefined;

	constructor(pi: ExtensionAPI, options: RepeatGuardOptions) {
		this.pi = pi;
		this.options = options;
		// Observe raw tool output before the tool guard prepends its persisted notice.
		pi.on("tool_result", (event) => {
			if (this.options.reasoningEnabled()) this.reasoningGuard.observeToolResult(event);
		});
		this.toolGuard = createRepeatToolCallGuard(pi, { enabled: options.toolEnabled });
		this.register();
	}

	private register(): void {
		this.pi.on("session_start", (_event, ctx) => {
			this.resetDetectors();
			this.unsubscribeAutomaticTurnGuard?.();
			this.unsubscribeAutomaticTurnGuard = ctx.registerAutomaticTurnGuard?.(() => {
				return ctx.isTaskStopped?.() === true || this.pending !== undefined || this.pendingDecision !== undefined;
			});
		});
		this.pi.on("session_shutdown", () => {
			this.sessionGeneration++;
			this.resetDetectors();
			this.unsubscribeAutomaticTurnGuard?.();
			this.unsubscribeAutomaticTurnGuard = undefined;
		});
		this.pi.on("session_compact", () => this.resetDetectors());
		this.pi.on("session_tree", () => this.resetDetectors());
		this.pi.on("model_select", () => this.resetDetectors());
		this.pi.on("thinking_level_select", () => this.resetDetectors());
		this.pi.on("message_start", (event) => {
			if (event.message.role === "assistant") {
				this.turnGeneration++;
				this.cancelPendingDecision();
				this.singleTurnGuard.reset();
				return;
			}
			if (event.message.role === "user" && event.fromUser === true) {
				this.reasoningGuard.reset();
				this.singleTurnGuard.reset();
				this.cancelPendingDecision();
			}
		});
		this.pi.on("message_update", (event) => {
			if (event.message.role !== "assistant" || !this.options.singleTurnEnabled()) return;
			this.singleTurnGuard.observe(event.assistantMessageEvent);
		});
		this.pi.on("message_end", (event, ctx) => {
			if (event.message.role !== "assistant") return;
			this.observeAssistant(event.message, ctx);
		});
		this.pi.on("tool_execution_end", (event) => {
			if (event.executed === false && this.options.reasoningEnabled()) {
				this.reasoningGuard.observeUnexecutedTool();
			}
		});
		this.pi.on("context", (event) => {
			if (!this.options.reasoningEnabled() || this.pending?.signal === "single_turn") return;
			const notice = this.reasoningGuard.getNotice();
			if (!notice) return;
			const message: CustomMessage = {
				role: "custom",
				customType: "step-repeat-reasoning-notice",
				display: false,
				timestamp: Date.now(),
				content: notice,
			};
			return { messages: [...event.messages, message] };
		});
		this.pi.on("tool_call", (event, ctx) => this.decide(event.toolCallId, ctx));
		this.pi.on("turn_end", async (event, ctx) => {
			const result = await this.decide(undefined, ctx);
			if (
				result?.block &&
				(result.terminate || (event.message.role === "assistant" && event.message.stopReason === "length")) &&
				result.blockedBy !== "repeat_guard_stale" &&
				!ctx.isTaskStopped()
			) {
				ctx.stopTask("repeated_tool_calls");
			}
		});
	}

	reset(): void {
		this.resetDetectors();
	}

	private cancelPendingDecision(): void {
		this.pending = undefined;
		this.decisionAbort?.abort();
		this.decisionAbort = undefined;
		this.pendingDecision = undefined;
	}

	private resetDetectors(): void {
		this.sessionGeneration++;
		this.turnGeneration++;
		this.cancelPendingDecision();
		this.toolGuard.reset();
		this.reasoningGuard.reset();
		this.singleTurnGuard.reset();
	}

	private observeAssistant(message: AssistantMessage, ctx: ExtensionContext): void {
		if (message.stopReason === "aborted" || message.stopReason === "error") {
			this.singleTurnGuard.reset();
			return;
		}
		if (this.options.singleTurnEnabled()) this.singleTurnGuard.finish(message);
		else this.singleTurnGuard.reset();
		const reasoning = this.options.reasoningEnabled() ? this.reasoningGuard.finish(message) : {};
		if (!this.options.reasoningEnabled()) this.reasoningGuard.reset();

		const singleTurn = this.singleTurnGuard.result;
		const tool = this.toolGuard.hasPendingDecision() ? this.toolGuard.describePendingDecision() : undefined;
		const reasoningDecision = reasoning.decision;
		let pending: PendingRepeatDecision | undefined;
		if (singleTurn) {
			pending = {
				signal: "single_turn",
				times: singleTurn.count,
				turnGeneration: this.turnGeneration,
			};
		} else if (reasoningDecision && tool) {
			pending = {
				signal: "both",
				times: reasoningDecision.times,
				toolNames: tool.toolNames,
				progress: reasoningDecision.progress,
				turnGeneration: this.turnGeneration,
			};
		} else if (reasoningDecision) {
			pending = {
				signal: "reasoning",
				times: reasoningDecision.times,
				progress: reasoningDecision.progress,
				turnGeneration: this.turnGeneration,
			};
		} else if (tool) {
			pending = {
				signal: "tool",
				times: tool.times,
				toolNames: tool.toolNames,
				turnGeneration: this.turnGeneration,
			};
		}
		if (!pending) return;

		if (!hasClarificationUI(ctx)) {
			if (pending.signal === "single_turn" || (pending.progress === "no_progress" && pending.signal !== "tool")) {
				this.stopTask(ctx, pending);
				return;
			}
			if (pending.signal === "reasoning") return;
		}
		this.pending = pending;
	}

	private stopTask(ctx: ExtensionContext, decision: PendingRepeatDecision): void {
		try {
			ctx.stopTask(stopReason(decision.signal));
		} catch {
			// The session-level stop latch fails closed even if marker persistence fails.
		}
	}

	private card(decision: PendingRepeatDecision): {
		id: string;
		label: string;
		question: string;
		reason: string;
		options: Array<{ label: string; value: string; description: string }>;
		allow_freeform: false;
	} {
		if (decision.signal === "single_turn") {
			return {
				id: "repeat-single-turn",
				label: "单轮内容循环",
				question: "检测到单轮内容循环，是否继续？",
				reason: "模型在本次回复内部重复生成 reasoning/text 或重复工具调用，继续可能耗尽输出预算。",
				options: [
					{ label: "终止任务", value: "stop", description: "停止当前任务与自动续跑" },
					{ label: "继续本次回复", value: "continue", description: "仅豁免本次回复，后续仍会检测" },
				],
				allow_freeform: false,
			};
		}
		if (decision.signal === "tool") {
			return {
				id: "repeat-tool-call",
				label: "重复工具调用",
				question: "检测到重复工具调用，是否继续？",
				reason: `${decision.toolNames ?? "工具批次"} 已使用相同参数连续返回相同结果 ${decision.times} 次。`,
				options: [
					{ label: "终止任务", value: "stop", description: "停止当前任务，不再执行这些重复调用" },
					{ label: "继续本次调用", value: "continue", description: "仅豁免本次重复调用，后续重复仍会提醒" },
				],
				allow_freeform: false,
			};
		}
		const both = decision.signal === "both";
		return {
			id: "repeat-reasoning",
			label: both ? "重复推理与工具调用" : "重复推理",
			question: both ? "检测到重复推理和重复工具调用，是否继续？" : "检测到重复推理，是否继续？",
			reason: both
				? `模型连续 ${decision.times} 次重复同一段暴露推理，同时工具批次也没有获得新结果。`
				: `模型连续 ${decision.times} 次重复同一段暴露推理。继续可能重复消耗资源。`,
			options: [
				{ label: "终止任务", value: "stop", description: "停止当前任务与自动续跑" },
				{ label: "继续本次回复", value: "continue", description: "仅豁免本次回复，后续仍会检测" },
			],
			allow_freeform: false,
		};
	}

	private async resolvePending(
		decision: PendingRepeatDecision,
		ctx: ExtensionContext,
		toolCallId: string | undefined,
		controller: AbortController,
	): Promise<ToolCallEventResult | undefined> {
		const sessionGeneration = this.sessionGeneration;
		if (!hasClarificationUI(ctx)) {
			if (decision.signal === "single_turn" || (decision.progress === "no_progress" && decision.signal !== "tool")) {
				this.stopTask(ctx, decision);
				return this.blockedResult(decision, toolCallId);
			}
			if (decision.signal === "reasoning") return undefined;
			const result = toolCallId ? this.toolGuard.decide(toolCallId) : this.toolGuard.decideCurrentBatch();
			if (result?.block && result.terminate) ctx.stopTask("repeated_tool_calls");
			return result;
		}

		const contextSignal = ctx.signal;
		const abortFromContext = () => controller.abort();
		if (contextSignal?.aborted) controller.abort();
		else contextSignal?.addEventListener("abort", abortFromContext, { once: true });
		let choice: "stop" | "continue";
		try {
			const result = await askStepClarification(
				{ questions: [this.card(decision)] },
				ctx,
				this.options.telemetry,
				controller.signal,
			);
			choice = result.cancelled || result.answers[0]?.value !== "continue" ? "stop" : "continue";
		} catch {
			choice = "stop";
		} finally {
			contextSignal?.removeEventListener("abort", abortFromContext);
		}
		if (sessionGeneration !== this.sessionGeneration || decision.turnGeneration !== this.turnGeneration) {
			return {
				block: true,
				terminate: true,
				stopTurn: true,
				reason: `${REPEAT_NOTICE_PREFIX} Not run: the session changed before the repeat decision resolved.`,
				blockedBy: "repeat_guard_stale",
			};
		}
		if (choice === "continue") {
			this.singleTurnGuard.reset();
			this.reasoningGuard.reset();
			this.toolGuard.continueCurrentTurn();
			return undefined;
		}
		this.stopTask(ctx, decision);
		return this.blockedResult(decision, toolCallId);
	}

	private blockedResult(
		decision: PendingRepeatDecision,
		toolCallId: string | undefined,
	): ToolCallEventResult | undefined {
		if (!toolCallId) return undefined;
		return {
			block: true,
			terminate: true,
			stopTurn: true,
			reason: stopMessage(decision),
			blockedBy: blockedBy(decision.signal),
		};
	}

	decide(toolCallId: string | undefined, ctx: ExtensionContext): Promise<ToolCallEventResult | undefined> {
		if (this.pendingDecision) return this.pendingDecision;
		if (!this.pending) {
			if (!toolCallId) return Promise.resolve(undefined);
			return Promise.resolve(this.toolGuard.decide(toolCallId));
		}
		const decision = this.pending;
		this.pending = undefined;
		const controller = new AbortController();
		this.decisionAbort = controller;
		let wrapped: Promise<ToolCallEventResult | undefined>;
		wrapped = this.resolvePending(decision, ctx, toolCallId, controller).finally(() => {
			if (this.pendingDecision === wrapped) this.pendingDecision = undefined;
			if (this.decisionAbort === controller) this.decisionAbort = undefined;
		});
		this.pendingDecision = wrapped;
		return wrapped;
	}
}
