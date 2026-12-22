/**
 * Agent loop that works with AgentMessage throughout.
 * Transforms to Message[] only at the LLM call boundary.
 */

import {
	type AssistantMessage,
	type AssistantMessageEvent,
	type Context,
	classifyIncompleteAssistantTurn,
	classifyProviderError,
	EventStream,
	type ToolResultMessage,
	validateToolArguments,
} from "@step-harness/providers";
import { getDefaultStreamFn } from "./stream-fn.ts";
import { ToolExecutionError } from "./tool-error.ts";
import type {
	AgentContext,
	AgentEvent,
	AgentLoopConfig,
	AgentLoopTurnUpdate,
	AgentMessage,
	AgentTool,
	AgentToolCall,
	AgentToolResult,
	PrepareNextTurnContext,
	StreamFn,
	ToolNotExecuted,
} from "./types.ts";

export type AgentEventSink = (event: AgentEvent) => Promise<void> | void;

/**
 * Start an agent loop with a new prompt message.
 * The prompt is added to the context and events are emitted for it.
 */
export function agentLoop(
	prompts: AgentMessage[],
	context: AgentContext,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
): EventStream<AgentEvent, AgentMessage[]> {
	const stream = createAgentStream();

	void runAgentLoop(
		prompts,
		context,
		config,
		async (event) => {
			stream.push(event);
		},
		signal,
		streamFn,
	).then(
		(messages) => stream.end(messages),
		(error) => stream.fail(error),
	);

	return stream;
}

/**
 * Continue an agent loop from the current context without adding a new message.
 * Used for retries - context already has user message or tool results.
 *
 * **Important:** The last message in context must convert to a `user` or `toolResult` message
 * via `convertToLlm`. If it doesn't, the LLM provider will reject the request.
 * This cannot be validated here since `convertToLlm` is only called once per turn.
 */
export function agentLoopContinue(
	context: AgentContext,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
): EventStream<AgentEvent, AgentMessage[]> {
	if (context.messages.length === 0) {
		throw new Error("Cannot continue: no messages in context");
	}

	if (context.messages[context.messages.length - 1].role === "assistant") {
		throw new Error("Cannot continue from message role: assistant");
	}

	const stream = createAgentStream();

	void runAgentLoopContinue(
		context,
		config,
		async (event) => {
			stream.push(event);
		},
		signal,
		streamFn,
	).then(
		(messages) => stream.end(messages),
		(error) => stream.fail(error),
	);

	return stream;
}

export async function runAgentLoop(
	prompts: AgentMessage[],
	context: AgentContext,
	config: AgentLoopConfig,
	emit: AgentEventSink,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
): Promise<AgentMessage[]> {
	const newMessages: AgentMessage[] = [...prompts];
	const currentContext: AgentContext = {
		...context,
		messages: [...context.messages, ...prompts],
	};

	await emit({ type: "agent_start" });
	await emit({ type: "turn_start" });
	for (const prompt of prompts) {
		await emit({ type: "message_start", message: prompt });
		await emit({ type: "message_end", message: prompt });
	}

	await runLoop(currentContext, newMessages, config, signal, emit, streamFn ?? getDefaultStreamFn());
	return newMessages;
}

export async function runAgentLoopContinue(
	context: AgentContext,
	config: AgentLoopConfig,
	emit: AgentEventSink,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
): Promise<AgentMessage[]> {
	if (context.messages.length === 0) {
		throw new Error("Cannot continue: no messages in context");
	}

	if (context.messages[context.messages.length - 1].role === "assistant") {
		throw new Error("Cannot continue from message role: assistant");
	}

	const newMessages: AgentMessage[] = [];
	const currentContext: AgentContext = { ...context };

	await emit({ type: "agent_start" });
	await emit({ type: "turn_start" });

	await runLoop(currentContext, newMessages, config, signal, emit, streamFn ?? getDefaultStreamFn());
	return newMessages;
}

class AgentLoopStream extends EventStream<AgentEvent, AgentMessage[]> {
	private failed = false;
	private failure: unknown;
	fail(error: unknown): void {
		this.failed = true;
		this.failure = error;
		this.end([]);
	}
	override async *[Symbol.asyncIterator](): AsyncGenerator<AgentEvent> {
		yield* super[Symbol.asyncIterator]();
		if (this.failed) throw this.failure;
	}
	override async result(): Promise<AgentMessage[]> {
		const result = await super.result();
		if (this.failed) throw this.failure;
		return result;
	}
}

function createAgentStream(): AgentLoopStream {
	return new AgentLoopStream(
		(event: AgentEvent) => event.type === "agent_end",
		(event: AgentEvent) => (event.type === "agent_end" ? event.messages : []),
	);
}

/** Apply a model/thinking replacement returned by a turn or request preparation hook. */
function applyTurnUpdate(config: AgentLoopConfig, update: AgentLoopTurnUpdate): AgentLoopConfig {
	return {
		...config,
		model: update.model ?? config.model,
		reasoning:
			update.thinkingLevel === undefined
				? config.reasoning
				: update.thinkingLevel === "off"
					? undefined
					: update.thinkingLevel,
	};
}

/**
 * Main loop logic shared by agentLoop and agentLoopContinue.
 */
async function runLoop(
	initialContext: AgentContext,
	newMessages: AgentMessage[],
	initialConfig: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
	streamFunction: StreamFn,
): Promise<void> {
	let currentContext = initialContext;
	let config = initialConfig;
	let lastCompletedTurn: PrepareNextTurnContext | undefined;
	// Check for steering messages at start (user may have typed while waiting)
	let pendingMessages: AgentMessage[] = (await config.getSteeringMessages?.()) || [];

	// Outer loop: continues when queued follow-up messages arrive after agent would stop
	while (true) {
		let hasMoreToolCalls = true;

		// Inner loop: process tool calls and steering messages
		while (hasMoreToolCalls || pendingMessages.length > 0) {
			if (lastCompletedTurn) {
				const nextTurnSnapshot = await config.prepareNextTurn?.(lastCompletedTurn);
				if (nextTurnSnapshot) {
					currentContext = nextTurnSnapshot.context ?? currentContext;
					config = applyTurnUpdate(config, nextTurnSnapshot);
				}
				// Preparation can be long-running (for example, compaction). Pick up steering
				// queued while it ran. Only poll again if the earlier poll returned nothing;
				// otherwise one-at-a-time mode would deliver two messages in this turn.
				if (pendingMessages.length === 0) {
					pendingMessages = (await config.getSteeringMessages?.()) || [];
				}
				await emit({ type: "turn_start" });
			}

			// Process pending messages (inject before next assistant response)
			const injectPending = async (messages: AgentMessage[]) => {
				for (const message of messages) {
					await emit({ type: "message_start", message });
					await emit({ type: "message_end", message });
					currentContext.messages.push(message);
					newMessages.push(message);
				}
			};
			const injectedSteering = pendingMessages.length > 0;
			if (injectedSteering) {
				await injectPending(pendingMessages);
				pendingMessages = [];
			}

			if (config.beforeModelRequest) {
				const requestSnapshot = await config.beforeModelRequest({
					phase: lastCompletedTurn ? "follow-up" : "initial",
					context: currentContext,
					newMessages,
				});
				if (requestSnapshot) {
					currentContext = requestSnapshot.context ?? currentContext;
					config = applyTurnUpdate(config, requestSnapshot);
				}
				// The request hook can be long-running (for example, compaction). As after
				// prepareNextTurn, pick up steering queued while it ran, but only when this
				// turn has not delivered any yet so one-at-a-time mode stays one per turn.
				if (lastCompletedTurn && !injectedSteering && !signal?.aborted) {
					await injectPending((await config.getSteeringMessages?.()) || []);
				}
			}

			// Stream assistant response
			const message = await streamAssistantResponse(currentContext, config, signal, emit, streamFunction);
			newMessages.push(message);

			if (message.stopReason === "error" || message.stopReason === "aborted") {
				await emit({ type: "turn_end", message, toolResults: [] });
				await emit({ type: "agent_end", messages: newMessages });
				return;
			}

			// Check for tool calls
			const toolCalls = message.content.filter((c) => c.type === "toolCall");

			const toolResults: ToolResultMessage[] = [];
			let stopTurn = false;
			hasMoreToolCalls = false;
			if (toolCalls.length > 0) {
				// A "length" stop means the output was cut off by the token limit, so
				// every tool call in the message may carry truncated arguments. Fail
				// them all instead of executing potentially borked calls.
				const executedToolBatch =
					message.stopReason === "length"
						? await failToolCallsFromTruncatedMessage(toolCalls, config, signal, emit)
						: await executeToolCalls(currentContext, message, config, signal, emit);
				toolResults.push(...executedToolBatch.messages);
				hasMoreToolCalls = !executedToolBatch.terminate;
				stopTurn = executedToolBatch.stopTurn === true;

				for (const result of toolResults) {
					currentContext.messages.push(result);
					newMessages.push(result);
				}
			}

			await emit({ type: "turn_end", message, toolResults });

			lastCompletedTurn = {
				message,
				toolResults,
				context: currentContext,
				newMessages,
			};

			// `shouldStopAfterTurn` still runs when the batch requested a barrier: it
			// is the product's hook, and skipping it on exactly the control turns a
			// product cares about would be a silent trap. A cancelled run behaves as
			// it always has: the hook still runs, and `stopTurn` still ends the turn.
			const stopAfterTurn = await config.shouldStopAfterTurn?.(lastCompletedTurn);
			if (stopTurn || stopAfterTurn) {
				await emit({ type: "agent_end", messages: newMessages });
				return;
			}

			pendingMessages = (await config.getSteeringMessages?.()) || [];
		}

		// Agent would stop here. Check for follow-up messages.
		const followUpMessages = (await config.getFollowUpMessages?.()) || [];
		if (followUpMessages.length > 0) {
			// Set as pending so inner loop processes them
			pendingMessages = followUpMessages;
			continue;
		}

		// No more messages, exit
		break;
	}

	await emit({ type: "agent_end", messages: newMessages });
}

/**
 * Stream an assistant response from the LLM.
 * This is where AgentMessage[] gets transformed to Message[] for the LLM.
 */
async function streamAssistantResponse(
	context: AgentContext,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
	streamFunction: StreamFn,
): Promise<AssistantMessage> {
	// Apply context transform if configured (AgentMessage[] → AgentMessage[])
	let messages = context.messages;
	if (config.transformContext) {
		messages = await config.transformContext(messages, signal);
	}

	// Convert to LLM-compatible messages (AgentMessage[] → Message[])
	const llmMessages = await config.convertToLlm(messages);

	// Build LLM context
	const llmContext: Context = {
		systemPrompt: context.systemPrompt,
		messages: llmMessages,
		tools: context.tools,
	};

	const response = normalizeProviderStream(
		async () => {
			// Auth refresh and stream construction can throw before the first event.
			const resolvedApiKey =
				(config.getApiKey ? await config.getApiKey(config.model.provider) : undefined) || config.apiKey;
			return streamFunction(config.model, llmContext, { ...config, apiKey: resolvedApiKey, signal });
		},
		config.model,
		signal,
	);

	let partialMessage: AssistantMessage | null = null;
	let addedPartial = false;
	// Consumer/persistence errors must escape. Only the producer normalizes
	// provider exceptions, so a failed message_end cannot emit a second terminal.
	for await (const event of response) {
		switch (event.type) {
			case "start":
				partialMessage = event.partial;
				context.messages.push(partialMessage);
				addedPartial = true;
				await emit({ type: "message_start", message: { ...partialMessage } });
				break;

			case "text_start":
			case "text_delta":
			case "text_end":
			case "thinking_start":
			case "thinking_delta":
			case "thinking_end":
			case "toolcall_start":
			case "toolcall_delta":
			case "toolcall_end":
				if (partialMessage) {
					partialMessage = event.partial;
					context.messages[context.messages.length - 1] = partialMessage;
					await emit({
						type: "message_update",
						assistantMessageEvent: event,
						message: { ...partialMessage },
					});
				}
				break;

			case "done":
			case "error": {
				// The terminal event already carries the final message. Do not wait on
				// result() here: a provider that closes or rejects immediately after
				// emitting the terminal event may leave that promise unresolved.
				const finalMessage = event.type === "done" ? event.message : event.error;
				// Publish the structural fact on the message every consumer already
				// reads, instead of letting each host re-derive it or, worse, letting a
				// host rewrite the provider's stop reason to signal it. The loop itself
				// ignores the field: an incomplete turn still ends normally here, and a
				// product session decides whether to recover it.
				finalMessage.incomplete = classifyIncompleteAssistantTurn(finalMessage);
				if (addedPartial) {
					context.messages[context.messages.length - 1] = finalMessage;
				} else {
					context.messages.push(finalMessage);
				}
				if (!addedPartial) {
					await emit({ type: "message_start", message: { ...finalMessage } });
				}
				await emit({ type: "message_end", message: finalMessage });
				return finalMessage;
			}
		}
	}
	throw new Error("Provider stream ended without a terminal event");
}

async function* normalizeProviderStream(
	createStream: () => ReturnType<StreamFn>,
	model: AgentLoopConfig["model"],
	signal: AbortSignal | undefined,
): AsyncGenerator<AssistantMessageEvent> {
	let partial: AssistantMessage | null = null;
	let terminal = false;
	let truncated = false;
	try {
		const response = await createStream();
		for await (const event of response) {
			if ("partial" in event) partial = event.partial;
			terminal = event.type === "done" || event.type === "error";
			yield event;
			if (terminal) return;
		}
		truncated = true;
		throw new Error("The model response ended before completion");
	} catch (error) {
		if (terminal) throw error;
		const message = interruptedResponse(partial, model, signal, error);
		// A stream that closed without a terminal event is a dropped connection.
		const errorKind = signal?.aborted ? undefined : truncated ? "transient" : classifyProviderError(error);
		if (errorKind) message.errorKind = errorKind;
		yield { type: "error", reason: signal?.aborted ? "aborted" : "error", error: message };
	}
}

function interruptedResponse(
	partialMessage: AssistantMessage | null,
	model: AgentLoopConfig["model"],
	signal: AbortSignal | undefined,
	error: unknown,
): AssistantMessage {
	return {
		...(partialMessage ?? {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now(),
		}),
		stopReason: signal?.aborted ? "aborted" : "error",
		errorMessage: error instanceof Error ? error.message : String(error),
	};
}

/**
 * Fail all tool calls from an assistant message that was truncated by the
 * output token limit. A `length` stop says the model was cut off somewhere in
 * this message, so a call can be complete while the reasoning that would have
 * corrected it never arrived. A call whose arguments could not be parsed is
 * refused separately, per call, by `validateToolArguments`.
 *
 * None of them are safe to execute; report each as an error so the model can
 * re-issue them.
 */
async function failToolCallsFromTruncatedMessage(
	toolCalls: AgentToolCall[],
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
): Promise<ExecutedToolCallBatch> {
	const messages: ToolResultMessage[] = [];
	for (const toolCall of toolCalls) {
		await emit({
			type: "tool_execution_start",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
			at: Date.now(),
		});
		const finalized: FinalizedToolCallOutcome = {
			toolCall,
			result: createErrorToolResult(
				`Tool call "${toolCall.name}" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.`,
			),
			isError: true,
			notExecuted: { kind: "not_run", reason: "output_truncated" },
		};
		await emitToolExecutionEnd(finalized, config, signal, emit);
		const toolResultMessage = createToolResultMessage(finalized);
		await emitToolResultMessage(toolResultMessage, emit);
		messages.push(toolResultMessage);
	}
	return { messages, terminate: false };
}

/**
 * Execute tool calls from an assistant message.
 */
function findToolByName(tools: readonly AgentTool<any>[] | undefined, name: string): AgentTool<any> | undefined {
	return tools?.find((tool) => tool.name === name || tool.aliases?.includes(name));
}

async function executeToolCalls(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
): Promise<ExecutedToolCallBatch> {
	const toolCalls = assistantMessage.content.filter((c) => c.type === "toolCall");
	const hasSequentialToolCall = toolCalls.some(
		(tc) => findToolByName(currentContext.tools, tc.name)?.executionMode === "sequential",
	);
	if (config.toolExecution === "sequential" || hasSequentialToolCall) {
		return executeToolCallsSequential(currentContext, assistantMessage, toolCalls, config, signal, emit);
	}
	return executeToolCallsParallel(currentContext, assistantMessage, toolCalls, config, signal, emit);
}

type ExecutedToolCallBatch = {
	messages: ToolResultMessage[];
	terminate: boolean;
	stopTurn?: boolean;
};

async function executeToolCallsSequential(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	toolCalls: AgentToolCall[],
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
): Promise<ExecutedToolCallBatch> {
	const finalizedCalls: FinalizedToolCallOutcome[] = [];
	const messages: ToolResultMessage[] = [];
	let stopTurn = false;

	for (const toolCall of toolCalls) {
		await emit({
			type: "tool_execution_start",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
			at: Date.now(),
		});

		const preparation: PreparedToolCall | ImmediateToolCallOutcome = stopTurn
			? {
					kind: "immediate",
					// The call never ran, so it is reported as an error, but not as a
					// policy denial: no `terminate`, so callers that map terminating
					// blocks to exit codes do not count the barrier as a failure.
					result: createErrorToolResult("This tool call was skipped because a control tool ended the turn."),
					isError: true,
					notExecuted: { kind: "not_run", reason: "skipped_after_stop" },
				}
			: await prepareToolCall(currentContext, assistantMessage, toolCall, config, signal);
		let finalized: FinalizedToolCallOutcome;
		if (preparation.kind === "immediate") {
			finalized = {
				toolCall,
				result: preparation.result,
				isError: preparation.isError,
				notExecuted: preparation.notExecuted,
			};
		} else {
			const executed = await executePreparedToolCall(preparation, assistantMessage, config, signal, emit);
			finalized = await finalizeExecutedToolCall(
				currentContext,
				assistantMessage,
				preparation,
				executed,
				config,
				signal,
			);
		}

		await emitToolExecutionEnd(finalized, config, signal, emit);
		const toolResultMessage = createToolResultMessage(finalized);
		await emitToolResultMessage(toolResultMessage, emit);
		finalizedCalls.push(finalized);
		messages.push(toolResultMessage);
		stopTurn ||= finalized.result.stopTurn === true;

		if (signal?.aborted) {
			break;
		}
	}

	return {
		messages,
		terminate: shouldTerminateToolBatch(finalizedCalls),
		stopTurn,
	};
}

async function executeToolCallsParallel(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	toolCalls: AgentToolCall[],
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
): Promise<ExecutedToolCallBatch> {
	const finalizedCalls: FinalizedToolCallEntry[] = [];
	let stopTurn = false;

	for (const toolCall of toolCalls) {
		await emit({
			type: "tool_execution_start",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
			at: Date.now(),
		});

		const preparation: PreparedToolCall | ImmediateToolCallOutcome = stopTurn
			? skippedAfterStopOutcome()
			: await prepareToolCall(currentContext, assistantMessage, toolCall, config, signal);
		if (preparation.kind === "immediate") {
			const finalized = {
				toolCall,
				result: preparation.result,
				isError: preparation.isError,
				notExecuted: preparation.notExecuted,
			} satisfies FinalizedToolCallOutcome;
			await emitToolExecutionEnd(finalized, config, signal, emit);
			finalizedCalls.push(finalized);
			stopTurn ||= preparation.result.stopTurn === true;
			if (signal?.aborted) {
				break;
			}
			continue;
		}

		finalizedCalls.push(async () => {
			if (stopTurn) {
				const skipped = skippedAfterStopOutcome();
				const finalized = {
					toolCall,
					result: skipped.result,
					isError: skipped.isError,
					notExecuted: skipped.notExecuted,
				} satisfies FinalizedToolCallOutcome;
				await emitToolExecutionEnd(finalized, config, signal, emit);
				return finalized;
			}
			const executed = await executePreparedToolCall(preparation, assistantMessage, config, signal, emit);
			const finalized = await finalizeExecutedToolCall(
				currentContext,
				assistantMessage,
				preparation,
				executed,
				config,
				signal,
			);
			await emitToolExecutionEnd(finalized, config, signal, emit);
			return finalized;
		});
		if (signal?.aborted) {
			break;
		}
	}

	const orderedFinalizedCalls = await Promise.all(
		finalizedCalls.map((entry) => (typeof entry === "function" ? entry() : Promise.resolve(entry))),
	);
	const messages: ToolResultMessage[] = [];
	for (const finalized of orderedFinalizedCalls) {
		const toolResultMessage = createToolResultMessage(finalized);
		await emitToolResultMessage(toolResultMessage, emit);
		messages.push(toolResultMessage);
	}

	return {
		messages,
		terminate: shouldTerminateToolBatch(orderedFinalizedCalls),
		stopTurn: orderedFinalizedCalls.some((call) => call.result.stopTurn === true),
	};
}

type PreparedToolCall = {
	kind: "prepared";
	toolCall: AgentToolCall;
	tool: AgentTool<any>;
	args: unknown;
};

type ImmediateToolCallOutcome = {
	kind: "immediate";
	result: AgentToolResult<any>;
	isError: boolean;
	notExecuted: ToolNotExecuted;
};

type ExecutedToolCallOutcome = {
	result: AgentToolResult<any>;
	isError: boolean;
};

type FinalizedToolCallOutcome = {
	toolCall: AgentToolCall;
	result: AgentToolResult<any>;
	isError: boolean;
	/** Set when the call never executed. */
	notExecuted?: ToolNotExecuted;
};

type FinalizedToolCallEntry = FinalizedToolCallOutcome | (() => Promise<FinalizedToolCallOutcome>);

function shouldTerminateToolBatch(finalizedCalls: FinalizedToolCallOutcome[]): boolean {
	return (
		finalizedCalls.some((finalized) => finalized.result.stopTurn === true) ||
		(finalizedCalls.length > 0 && finalizedCalls.every((finalized) => finalized.result.terminate === true))
	);
}

function prepareToolCallArguments(tool: AgentTool<any>, toolCall: AgentToolCall): AgentToolCall {
	if (!tool.prepareArguments) {
		return toolCall;
	}
	const preparedArguments = tool.prepareArguments(toolCall.arguments);
	if (preparedArguments === toolCall.arguments) {
		return toolCall;
	}
	return {
		...toolCall,
		arguments: preparedArguments as Record<string, any>,
	};
}

async function prepareToolCall(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	toolCall: AgentToolCall,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
): Promise<PreparedToolCall | ImmediateToolCallOutcome> {
	const tool = findToolByName(currentContext.tools, toolCall.name);
	if (!tool) {
		return notExecutedOutcome(`Tool ${toolCall.name} not found`, { kind: "not_run", reason: "tool_not_found" });
	}

	let validatedArgs: unknown;
	try {
		const preparedToolCall = prepareToolCallArguments(tool, toolCall);
		validatedArgs = validateToolArguments(tool, preparedToolCall);
	} catch (error) {
		return notExecutedOutcome(errorText(error), { kind: "not_run", reason: "invalid_arguments" });
	}

	if (config.beforeToolCall) {
		let beforeResult: Awaited<ReturnType<NonNullable<AgentLoopConfig["beforeToolCall"]>>>;
		try {
			beforeResult = await config.beforeToolCall(
				{
					assistantMessage,
					toolCall,
					args: validatedArgs,
					context: currentContext,
				},
				signal,
			);
		} catch (error) {
			// A hook that fails cannot vouch for the call, so the call is blocked.
			return notExecutedOutcome(errorText(error), { kind: "blocked", by: "hook_error" });
		}
		if (signal?.aborted) {
			return notExecutedOutcome("Operation aborted", { kind: "not_run", reason: "aborted_before_start" });
		}
		if (beforeResult?.block) {
			const outcome = notExecutedOutcome(beforeResult.reason || "Tool execution was blocked", {
				kind: "blocked",
				...(beforeResult.blockedBy ? { by: beforeResult.blockedBy } : {}),
			});
			if (beforeResult.terminate === true) {
				outcome.result.terminate = true;
			}
			if (beforeResult.stopTurn === true) {
				outcome.result.stopTurn = true;
			}
			return outcome;
		}
	}
	if (signal?.aborted) {
		return notExecutedOutcome("Operation aborted", { kind: "not_run", reason: "aborted_before_start" });
	}
	return {
		kind: "prepared",
		toolCall,
		tool,
		args: validatedArgs,
	};
}

function notExecutedOutcome(message: string, notExecuted: ToolNotExecuted): ImmediateToolCallOutcome {
	return { kind: "immediate", result: createErrorToolResult(message), isError: true, notExecuted };
}

function skippedAfterStopOutcome(): ImmediateToolCallOutcome {
	return notExecutedOutcome("This tool call was skipped because a control tool ended the turn.", {
		kind: "not_run",
		reason: "skipped_after_stop",
	});
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Tell the host a tool is starting. Observability only: a failing callback must not stop the tool. */
function notifyToolExecutionStarted(
	config: AgentLoopConfig,
	assistantMessage: AssistantMessage,
	toolCall: AgentToolCall,
): void {
	if (!config.onToolExecutionStarted) return;
	try {
		config.onToolExecutionStarted({ assistantMessage, toolCall, at: Date.now() });
	} catch {
		// The callback records timing; ignoring its failure leaves execution unchanged.
	}
}

/**
 * Run one prepared tool call, forwarding its progress as session events.
 *
 * Progress is a *replacement snapshot*: the next frame supersedes this one, so
 * an intermediate frame may be dropped without losing information. That is not
 * true of the result, which is returned to the loop and persisted as a message.
 *
 * The consequence for this function is that it must not accumulate one promise
 * per progress callback. A tool that streams for a minute would otherwise hold
 * every frame — and every consumer slow enough to fall behind — in memory, which
 * is exactly how a large live payload turns into an OOM. Instead at most one
 * frame is in flight; a frame arriving while another is being delivered replaces
 * it, and the newest snapshot wins.
 */
async function executePreparedToolCall(
	prepared: PreparedToolCall,
	assistantMessage: AssistantMessage,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
): Promise<ExecutedToolCallOutcome> {
	let acceptingUpdates = true;
	let delivering = false;
	let pending: unknown;
	let hasPending = false;
	let idle: Promise<void> | undefined;
	// Wrapped so a listener that throws `undefined` is still recorded as a failure.
	let deliveryFailure: { error: unknown } | undefined;
	let completedResult: AgentToolResult<any> | undefined;

	const deliver = async (): Promise<void> => {
		delivering = true;
		try {
			// Drain whatever is pending, even if the tool has already returned: that
			// frame is the newest state and is exactly what the caller must see before
			// the result. `acceptingUpdates` only rejects frames arriving afterwards.
			while (hasPending) {
				const partialResult = pending;
				pending = undefined;
				hasPending = false;
				await emit({
					type: "tool_execution_update",
					toolCallId: prepared.toolCall.id,
					toolName: prepared.toolCall.name,
					args: prepared.toolCall.arguments,
					partialResult,
				});
			}
		} finally {
			delivering = false;
		}
	};

	const forward = (partialResult: unknown): void => {
		if (!acceptingUpdates) return;
		// Only the newest frame matters while one is in flight; that replacement is
		// what keeps a fast producer from queueing a promise per token. Once the
		// drain finishes, the next frame has to start a new one — caching the handle
		// from the first frame and never clearing it silently stops forwarding.
		pending = partialResult;
		hasPending = true;
		if (delivering) return;
		idle = deliver().catch((error: unknown) => {
			// Updates are not awaited by the tool. Retain listener failures for the
			// awaited drain so a later frame cannot erase them or leave a rejection
			// unobserved while the tool is still running.
			deliveryFailure ??= { error };
		});
	};

	try {
		notifyToolExecutionStarted(config, assistantMessage, prepared.toolCall);
		const result = await prepared.tool.execute(prepared.toolCall.id, prepared.args as never, signal, forward);
		completedResult = result;
		// Stop accepting frames, then let the last one land before returning the
		// result, so a consumer sees progress and then completion, not the reverse.
		acceptingUpdates = false;
		await idle;
		if (deliveryFailure) throw deliveryFailure.error;
		return { result, isError: result.isError === true };
	} catch (error) {
		acceptingUpdates = false;
		await idle;
		// A typed execution failure already carries its own diagnostic as
		// `result.content[0]`, so only a second cause (event delivery) may be
		// prepended; repeating the tool's message would duplicate the output.
		if (error instanceof ToolExecutionError) {
			const deliveryCause = deliveryFailure && deliveryFailure.error !== error ? deliveryFailure.error : undefined;
			const result = deliveryCause
				? createErrorToolResult(
						deliveryCause instanceof Error ? deliveryCause.message : String(deliveryCause),
						error.result,
					)
				: error.result;
			return { result, isError: true };
		}
		// The tool's own failure is what stopped the call; a listener failure is a
		// second cause and must not be hidden by it (or repeat it).
		const causes = deliveryFailure && deliveryFailure.error !== error ? [error, deliveryFailure.error] : [error];
		return {
			result: createErrorToolResult(
				causes.map((cause) => (cause instanceof Error ? cause.message : String(cause))).join("\n"),
				completedResult,
			),
			isError: true,
		};
	}
}

async function finalizeExecutedToolCall(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	prepared: PreparedToolCall,
	executed: ExecutedToolCallOutcome,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
): Promise<FinalizedToolCallOutcome> {
	let result = executed.result;
	let isError = executed.isError;

	if (config.afterToolCall) {
		try {
			const afterResult = await config.afterToolCall(
				{
					assistantMessage,
					toolCall: prepared.toolCall,
					args: prepared.args,
					result,
					isError,
					context: currentContext,
				},
				signal,
			);
			if (afterResult) {
				result = {
					...result,
					content: afterResult.content ?? result.content,
					details: afterResult.details ?? result.details,
					usage: afterResult.usage ?? result.usage,
					terminate: afterResult.terminate ?? result.terminate,
					stopTurn: afterResult.stopTurn ?? result.stopTurn,
				};
				isError = afterResult.isError ?? isError;
			}
		} catch (error) {
			// `observed` carries the tool's own result, so a `stopTurn` the tool
			// already requested survives the hook failure.
			result = createErrorToolResult(error instanceof Error ? error.message : String(error), result);
			isError = true;
		}
	}

	return {
		toolCall: prepared.toolCall,
		result,
		isError,
	};
}

function createErrorToolResult(message: string, observed?: AgentToolResult<any>): AgentToolResult<any> {
	return {
		...observed,
		isError: true,
		content: [
			{
				type: "text",
				text: observed
					? `${message}\nThe tool may already have run; check its effects before repeating a state-changing call.`
					: message,
			},
			...(observed?.content ?? []),
		],
		details: observed?.details ?? {},
	};
}

async function emitToolExecutionEnd(
	finalized: FinalizedToolCallOutcome,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
): Promise<void> {
	if (config.transformToolResult) {
		try {
			const content = await config.transformToolResult(finalized.result.content ?? [], signal);
			finalized.result = { ...finalized.result, content };
		} catch (error) {
			const reason = error instanceof Error ? error.message.slice(0, 512) : "Unknown output processing error";
			finalized.result = {
				...finalized.result,
				content: [
					{
						type: "text",
						text: `Tool output could not be prepared: ${reason}. The tool may already have run; check its effects before repeating a state-changing call.`,
					},
					...(Array.isArray(finalized.result.content)
						? finalized.result.content.filter((part) => part?.type === "image")
						: []),
				],
			};
			finalized.isError = true;
		}
	}
	finalized.result = { ...finalized.result, isError: finalized.isError };
	await emit({
		type: "tool_execution_end",
		toolCallId: finalized.toolCall.id,
		toolName: finalized.toolCall.name,
		result: finalized.result,
		isError: finalized.isError,
		at: Date.now(),
		executed: finalized.notExecuted === undefined,
		...(finalized.notExecuted ? { notExecuted: finalized.notExecuted } : {}),
	});
}

function createToolResultMessage(finalized: FinalizedToolCallOutcome): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: finalized.toolCall.id,
		toolName: finalized.toolCall.name,
		// Untyped tools (JS extensions) can return results without content; normalize
		// so the null never enters session history or provider payloads.
		content: finalized.result.content ?? [],
		details: finalized.result.details,
		usage: finalized.result.usage,
		...(finalized.result.addedToolNames?.length ? { addedToolNames: finalized.result.addedToolNames } : {}),
		...(finalized.result.toolReferences?.length ? { toolReferences: finalized.result.toolReferences } : {}),
		...(finalized.toolCall.modelCallWrapper ? { modelCallWrapper: finalized.toolCall.modelCallWrapper } : {}),
		isError: finalized.isError,
		timestamp: Date.now(),
	};
}

async function emitToolResultMessage(toolResultMessage: ToolResultMessage, emit: AgentEventSink): Promise<void> {
	await emit({ type: "message_start", message: toolResultMessage });
	await emit({ type: "message_end", message: toolResultMessage });
}
