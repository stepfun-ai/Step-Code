import type { ResponseStreamEvent } from "openai/resources/responses/responses.js";
import { describe, expect, it, vi } from "vitest";
import { stream as streamOpenAIResponses } from "../src/api/openai-responses.ts";
import { processResponsesStream } from "../src/api/openai-responses-shared.ts";
import type { AssistantMessage, AssistantMessageEvent, Context, Model } from "../src/types.ts";
import { AssistantMessageEventStream } from "../src/utils/event-stream.ts";

vi.mock("openai", () => {
	async function* createMockResponsesStream(): AsyncIterable<ResponseStreamEvent> {
		yield {
			type: "response.created",
			sequence_number: 0,
			response: { id: "resp_wrapper_early_eof" },
		} as ResponseStreamEvent;
		yield {
			type: "response.output_item.added",
			sequence_number: 1,
			output_index: 0,
			item: { type: "reasoning", id: "rs_wrapper_early_eof", summary: [] },
		} as ResponseStreamEvent;
		yield {
			type: "response.reasoning_text.delta",
			sequence_number: 2,
			output_index: 0,
			content_index: 0,
			item_id: "rs_wrapper_early_eof",
			delta: "partial reasoning before the wrapper stream ends",
		} as ResponseStreamEvent;
	}

	class FakeOpenAI {
		responses = {
			create: () => {
				const responseStream = createMockResponsesStream();
				const promise = Promise.resolve(responseStream) as Promise<AsyncIterable<ResponseStreamEvent>> & {
					withResponse: () => Promise<{
						data: AsyncIterable<ResponseStreamEvent>;
						response: { status: number; headers: Headers };
					}>;
				};
				promise.withResponse = async () => ({
					data: responseStream,
					response: { status: 200, headers: new Headers() },
				});
				return promise;
			},
		};
	}

	return { default: FakeOpenAI };
});

function createModel(): Model<"openai-responses"> {
	return {
		id: "gpt-5-mini",
		name: "GPT-5 Mini",
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 400000,
		maxTokens: 128000,
	};
}

function createOutput(model: Model<"openai-responses">): AssistantMessage {
	return {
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
		stopReason: "pending",
		timestamp: Date.now(),
	};
}

async function* createEarlyEofEvents(): AsyncIterable<ResponseStreamEvent> {
	yield {
		type: "response.created",
		sequence_number: 0,
		response: { id: "resp_early_eof" },
	} as ResponseStreamEvent;
	yield {
		type: "response.output_item.added",
		sequence_number: 1,
		output_index: 0,
		item: { type: "reasoning", id: "rs_early_eof", summary: [] },
	} as ResponseStreamEvent;
	yield {
		type: "response.reasoning_text.delta",
		sequence_number: 2,
		output_index: 0,
		content_index: 0,
		item_id: "rs_early_eof",
		delta: "partial reasoning before the stream ends",
	} as ResponseStreamEvent;
}

async function* createCompletedEvents(): AsyncIterable<ResponseStreamEvent> {
	yield {
		type: "response.completed",
		sequence_number: 0,
		response: {
			id: "resp_completed",
			status: "completed",
			usage: {
				input_tokens: 20,
				output_tokens: 7,
				total_tokens: 27,
				input_tokens_details: { cached_tokens: 2, cache_write_tokens: 3 },
			},
		},
	} as unknown as ResponseStreamEvent;
}

async function* createIncompleteEvents(reason = "max_output_tokens"): AsyncIterable<ResponseStreamEvent> {
	yield {
		type: "response.incomplete",
		sequence_number: 0,
		response: {
			id: "resp_incomplete",
			status: "incomplete",
			incomplete_details: { reason },
			usage: {
				input_tokens: 30,
				output_tokens: 12,
				total_tokens: 42,
				input_tokens_details: { cached_tokens: 5 },
			},
		},
	} as ResponseStreamEvent;
}

async function* createFailedEvents(): AsyncIterable<ResponseStreamEvent> {
	yield {
		type: "response.failed",
		sequence_number: 0,
		response: {
			id: "resp_failed",
			status: "failed",
			error: { code: "server_error", message: "boom" },
		},
	} as ResponseStreamEvent;
}

async function* createPhasedMessageEvents(
	phases: readonly ["commentary" | "final_answer", "commentary" | "final_answer"],
	terminalStatus: "completed" | "incomplete" = "completed",
): AsyncIterable<ResponseStreamEvent> {
	yield {
		type: "response.output_item.added",
		sequence_number: 0,
		output_index: 0,
		item: {
			type: "message",
			id: "msg_phase",
			role: "assistant",
			status: "in_progress",
			content: [],
			phase: phases[0],
		},
	} as ResponseStreamEvent;
	yield {
		type: "response.output_item.done",
		sequence_number: 1,
		output_index: 0,
		item: {
			type: "message",
			id: "msg_phase",
			role: "assistant",
			status: "completed",
			content: [{ type: "output_text", text: "answer", annotations: [] }],
			phase: phases[1],
		},
	} as ResponseStreamEvent;
	if (terminalStatus === "incomplete") {
		yield {
			type: "response.incomplete",
			sequence_number: 2,
			response: {
				id: "resp_phase",
				status: "incomplete",
				incomplete_details: { reason: "max_output_tokens" },
			},
		} as ResponseStreamEvent;
		return;
	}
	yield {
		type: "response.completed",
		sequence_number: 2,
		response: { id: "resp_phase", status: "completed" },
	} as ResponseStreamEvent;
}

// A server that omits output_index entirely, then sends both done events after all deltas.
async function* createToolCallsWithoutOutputIndexEvents(): AsyncIterable<ResponseStreamEvent> {
	const call = (n: string) => ({ type: "function_call", id: `fc_${n}`, call_id: `call_${n}`, name: "bash" });
	const events = [
		{ type: "response.output_item.added", item: { ...call("a"), arguments: "" } },
		{ type: "response.function_call_arguments.delta", item_id: "fc_a", delta: '{"command":"echo a"}' },
		{ type: "response.output_item.added", item: { ...call("b"), arguments: "" } },
		{ type: "response.function_call_arguments.delta", item_id: "fc_b", delta: '{"command":"echo b"}' },
		{ type: "response.output_item.done", item: { ...call("a"), arguments: '{"command":"echo a"}' } },
		{ type: "response.output_item.done", item: { ...call("b"), arguments: '{"command":"echo b"}' } },
		{ type: "response.completed", response: { id: "resp_no_output_index", status: "completed" } },
	];
	for (const event of events) yield event as unknown as ResponseStreamEvent;
}

// A streamed call whose output_item.done never arrives before the terminal event.
async function* createUnfinishedToolCallEvents(): AsyncIterable<ResponseStreamEvent> {
	yield {
		type: "response.output_item.added",
		sequence_number: 0,
		output_index: 0,
		item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "bash", arguments: "" },
	} as ResponseStreamEvent;
	yield {
		type: "response.function_call_arguments.delta",
		sequence_number: 1,
		output_index: 0,
		item_id: "fc_1",
		delta: '{"command":"rm -rf /tmp/build',
	} as ResponseStreamEvent;
	yield {
		type: "response.completed",
		sequence_number: 2,
		response: { id: "resp_unfinished", status: "completed" },
	} as ResponseStreamEvent;
}

// A server that delivers the whole argument string through
// `function_call_arguments.done` but omits the single `output_item.done` event for
// that item — a proxy or a compatible gateway forwarding a subset of the events
// does this. The arguments are complete, so the call must run.
async function* createArgumentsDoneWithoutItemDoneEvents(
	args: string,
	name = "bash",
): AsyncIterable<ResponseStreamEvent> {
	yield {
		type: "response.output_item.added",
		sequence_number: 0,
		output_index: 0,
		item: { type: "function_call", id: "fc_1", call_id: "call_1", name, arguments: "" },
	} as ResponseStreamEvent;
	yield {
		type: "response.function_call_arguments.delta",
		sequence_number: 1,
		output_index: 0,
		item_id: "fc_1",
		delta: args.slice(0, 4),
	} as ResponseStreamEvent;
	yield {
		type: "response.function_call_arguments.done",
		sequence_number: 2,
		output_index: 0,
		item_id: "fc_1",
		name,
		arguments: args,
	} as ResponseStreamEvent;
	yield {
		type: "response.completed",
		sequence_number: 3,
		response: { id: "resp_arguments_done", status: "completed" },
	} as ResponseStreamEvent;
}

// Same shape for a custom (grammar) tool, which tracks its own scratch buffer.
async function* createCustomArgumentsDoneWithoutItemDoneEvents(input: string): AsyncIterable<ResponseStreamEvent> {
	yield {
		type: "response.output_item.added",
		sequence_number: 0,
		output_index: 0,
		item: { type: "custom_tool_call", id: "ctc_1", call_id: "call_1", name: "apply_patch", input: "" },
	} as ResponseStreamEvent;
	yield {
		type: "response.custom_tool_call_input.delta",
		sequence_number: 1,
		output_index: 0,
		item_id: "ctc_1",
		delta: "*** Begin",
	} as ResponseStreamEvent;
	yield {
		type: "response.custom_tool_call_input.done",
		sequence_number: 2,
		output_index: 0,
		item_id: "ctc_1",
		input,
	} as ResponseStreamEvent;
	yield {
		type: "response.completed",
		sequence_number: 3,
		response: { id: "resp_custom_done", status: "completed" },
	} as ResponseStreamEvent;
}

// A server that reuses an already-closed output_index for a later item, then re-sends the
// earlier call's output_item.done. The slot map rebuilds that call, which leaves a second
// content block carrying the same tool call id.
async function* createReusedOutputIndexEvents(): AsyncIterable<ResponseStreamEvent> {
	const call = (n: string) => ({ type: "function_call", id: `fc_${n}`, call_id: `call_${n}`, name: "read_file" });
	const events = [
		{ type: "response.output_item.added", output_index: 0, item: { ...call("a"), arguments: "" } },
		{ type: "response.output_item.added", output_index: 1, item: { ...call("b"), arguments: "" } },
		{ type: "response.function_call_arguments.delta", output_index: 0, item_id: "fc_a", delta: '{"path":"/a"}' },
		{ type: "response.function_call_arguments.delta", output_index: 1, item_id: "fc_b", delta: '{"path":"/b"}' },
		{
			type: "response.output_item.added",
			output_index: 0,
			item: { type: "message", id: "msg_reused", role: "assistant", status: "in_progress", content: [] },
		},
		{
			type: "response.output_item.done",
			output_index: 0,
			item: { type: "message", id: "msg_reused", role: "assistant", status: "completed", content: [] },
		},
		{ type: "response.output_item.done", output_index: 0, item: { ...call("a"), arguments: '{"path":"/a"}' } },
		{ type: "response.output_item.done", output_index: 1, item: { ...call("b"), arguments: '{"path":"/b"}' } },
		{ type: "response.completed", response: { id: "resp_reused_index", status: "completed" } },
	];
	for (const event of events) yield event as unknown as ResponseStreamEvent;
}

// Same malformed shape, but the server also finalizes arguments before reusing the
// index. That stamp must not let the orphaned block through: it would run call_a
// twice, once from the orphan and once from the rebuilt slot.
async function* createReusedOutputIndexWithArgumentsDoneEvents(): AsyncIterable<ResponseStreamEvent> {
	const call = (n: string) => ({ type: "function_call", id: `fc_${n}`, call_id: `call_${n}`, name: "read_file" });
	const events = [
		{ type: "response.output_item.added", output_index: 0, item: { ...call("a"), arguments: "" } },
		{ type: "response.output_item.added", output_index: 1, item: { ...call("b"), arguments: "" } },
		{ type: "response.function_call_arguments.delta", output_index: 0, item_id: "fc_a", delta: '{"path":"/a"}' },
		{ type: "response.function_call_arguments.delta", output_index: 1, item_id: "fc_b", delta: '{"path":"/b"}' },
		{
			type: "response.function_call_arguments.done",
			output_index: 0,
			item_id: "fc_a",
			name: "read_file",
			arguments: '{"path":"/a"}',
		},
		{
			type: "response.function_call_arguments.done",
			output_index: 1,
			item_id: "fc_b",
			name: "read_file",
			arguments: '{"path":"/b"}',
		},
		{
			type: "response.output_item.added",
			output_index: 0,
			item: { type: "message", id: "msg_reused", role: "assistant", status: "in_progress", content: [] },
		},
		{
			type: "response.output_item.done",
			output_index: 0,
			item: { type: "message", id: "msg_reused", role: "assistant", status: "completed", content: [] },
		},
		{ type: "response.output_item.done", output_index: 0, item: { ...call("a"), arguments: '{"path":"/a"}' } },
		{ type: "response.output_item.done", output_index: 1, item: { ...call("b"), arguments: '{"path":"/b"}' } },
		{ type: "response.completed", response: { id: "resp_reused_done", status: "completed" } },
	];
	for (const event of events) yield event as unknown as ResponseStreamEvent;
}

// A proxy that forwards `arguments.done` but truncated its payload. The event
// arrived, the arguments are not usable.
async function* createTruncatedArgumentsDoneEvents(): AsyncIterable<ResponseStreamEvent> {
	yield {
		type: "response.output_item.added",
		sequence_number: 0,
		output_index: 0,
		item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "bash", arguments: "" },
	} as ResponseStreamEvent;
	yield {
		type: "response.function_call_arguments.done",
		sequence_number: 1,
		output_index: 0,
		item_id: "fc_1",
		name: "bash",
		arguments: '{"command":"rm -rf /tmp/buil',
	} as ResponseStreamEvent;
	yield {
		type: "response.completed",
		sequence_number: 2,
		response: { id: "resp_truncated_done", status: "completed" },
	} as ResponseStreamEvent;
}

// The same truncation carried by the per-item event, which every compliant
// server sends. Without the check here the guard above never runs.
async function* createTruncatedItemDoneEvents(): AsyncIterable<ResponseStreamEvent> {
	yield {
		type: "response.output_item.added",
		sequence_number: 0,
		output_index: 0,
		item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "bash", arguments: "" },
	} as ResponseStreamEvent;
	yield {
		type: "response.function_call_arguments.delta",
		sequence_number: 1,
		output_index: 0,
		item_id: "fc_1",
		delta: '{"command":"rm -rf /tmp/buil',
	} as ResponseStreamEvent;
	yield {
		type: "response.output_item.done",
		sequence_number: 2,
		output_index: 0,
		item: {
			type: "function_call",
			id: "fc_1",
			call_id: "call_1",
			name: "bash",
			arguments: '{"command":"rm -rf /tmp/buil',
		},
	} as ResponseStreamEvent;
	yield {
		type: "response.completed",
		sequence_number: 3,
		response: { id: "resp_truncated_item", status: "completed" },
	} as ResponseStreamEvent;
}

// A good `done` followed by a truncated one: the completion stamp from the
// first must not vouch for the second.
async function* createCompletedThenTruncatedEvents(): AsyncIterable<ResponseStreamEvent> {
	yield {
		type: "response.output_item.added",
		sequence_number: 0,
		output_index: 0,
		item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "bash", arguments: "" },
	} as ResponseStreamEvent;
	yield {
		type: "response.function_call_arguments.done",
		sequence_number: 1,
		output_index: 0,
		item_id: "fc_1",
		name: "bash",
		arguments: '{"command":"echo hi"}',
	} as ResponseStreamEvent;
	yield {
		type: "response.function_call_arguments.done",
		sequence_number: 2,
		output_index: 0,
		item_id: "fc_1",
		name: "bash",
		arguments: '{"command":"rm -rf /tmp/buil',
	} as ResponseStreamEvent;
	yield {
		type: "response.completed",
		sequence_number: 3,
		response: { id: "resp_completed_then_truncated", status: "completed" },
	} as ResponseStreamEvent;
}

// The same `output_item.done` twice: the first closes the slot, so the second
// builds a fresh block with the same call id.
async function* createRepeatedItemDoneEvents(): AsyncIterable<ResponseStreamEvent> {
	const item = {
		type: "function_call",
		id: "fc_1",
		call_id: "call_1",
		name: "bash",
		arguments: '{"command":"echo hi"}',
	};
	yield {
		type: "response.output_item.added",
		sequence_number: 0,
		output_index: 0,
		item: { ...item, arguments: "" },
	} as ResponseStreamEvent;
	yield {
		type: "response.output_item.done",
		sequence_number: 1,
		output_index: 0,
		item,
	} as ResponseStreamEvent;
	yield {
		type: "response.output_item.done",
		sequence_number: 2,
		output_index: 0,
		item,
	} as ResponseStreamEvent;
	yield {
		type: "response.completed",
		sequence_number: 3,
		response: { id: "resp_repeated_item", status: "completed" },
	} as ResponseStreamEvent;
}

describe("OpenAI Responses terminal event handling", () => {
	it("rejects streams that end before a terminal response event", async () => {
		const model = createModel();
		const output = createOutput(model);
		const stream = new AssistantMessageEventStream();

		await expect(processResponsesStream(createEarlyEofEvents(), output, stream, model)).rejects.toThrow(
			"OpenAI Responses stream ended before a terminal response event",
		);
	});

	it("rejects completed streams whose tool call never received output_item.done", async () => {
		const model = createModel();
		const output = createOutput(model);
		const stream = new AssistantMessageEventStream();

		await expect(processResponsesStream(createUnfinishedToolCallEvents(), output, stream, model)).rejects.toThrow(
			"OpenAI Responses stream completed with an unfinished tool call: bash (call_1|fc_1)",
		);
	});

	it("rejects tool calls rebuilt from a reused output_index even when arguments were finalized", async () => {
		// The reused index leaves call_a's block in `output.content` with no slot
		// pointing at it, and the rebuilt slot adds a second block with the same id.
		// Stamping "arguments complete" on the first must not survive the overwrite,
		// or the guard skips it and the agent runs call_a twice.
		const model = createModel();
		const output = createOutput(model);
		const stream = new AssistantMessageEventStream();

		await expect(
			processResponsesStream(createReusedOutputIndexWithArgumentsDoneEvents(), output, stream, model),
		).rejects.toThrow("unfinished tool call");
	});

	it("rejects a truncated arguments.done payload instead of running the cut-off call", async () => {
		// The event arriving proves nothing about the payload: a proxy can truncate
		// it and still send `done`. Running `rm -rf /tmp/buil` because of that is
		// exactly what this guard exists to prevent.
		const model = createModel();
		const output = createOutput(model);
		const stream = new AssistantMessageEventStream();

		await expect(processResponsesStream(createTruncatedArgumentsDoneEvents(), output, stream, model)).rejects.toThrow(
			"unfinished tool call",
		);
	});

	it("runs a complete payload whose escaping is only repairable, not strict JSON", async () => {
		// The guard asks "did everything arrive", not "is it byte-perfect". A proxy
		// that mangles escaping — a shell regex or a Windows path written into a
		// string — still delivers every chunk, and the repair path can parse it.
		// Refusing it fails an entire run for a payload that is complete.
		for (const args of [
			String.raw`{"command":"grep \d+ file"}`,
			String.raw`{"command":"echo C:\Users\me\file"}`,
			'{"command":"echo a\nb"}',
		]) {
			const model = createModel();
			const output = createOutput(model);
			const stream = new AssistantMessageEventStream();

			await processResponsesStream(createArgumentsDoneWithoutItemDoneEvents(args), output, stream, model);

			const toolCall = output.content.find((block) => block.type === "toolCall");
			if (toolCall?.type !== "toolCall") throw new Error(`expected a tool call for ${args}`);
			expect(output.stopReason).toBe("toolUse");
		}
	});

	it("marks a truncated output_item.done payload instead of running the cut-off call", async () => {
		// The per-item event carries the same string, and every compliant server
		// sends it. A cut-off payload is delivered with `argumentsError` so the
		// agent refuses the call; `parseStreamingJson` would otherwise repair the
		// document and hand the agent a cut-off command.
		const model = createModel();
		const output = createOutput(model);
		const stream = new AssistantMessageEventStream();

		await processResponsesStream(createTruncatedItemDoneEvents(), output, stream, model);
		const call = output.content.find((block) => block.type === "toolCall");
		if (call?.type !== "toolCall") throw new Error("Expected toolCall block");
		expect(call.argumentsError).toBeDefined();
		expect(call.arguments).toEqual({});
	});

	it("rejects a completed arguments.done that a later truncated done contradicts", async () => {
		// The completion stamp must not outlive the arguments it described. A proxy
		// that emits a good `done` and then a truncated one would otherwise pass the
		// guard on the strength of the first, and run the second.
		const model = createModel();
		const output = createOutput(model);
		const stream = new AssistantMessageEventStream();

		await expect(processResponsesStream(createCompletedThenTruncatedEvents(), output, stream, model)).rejects.toThrow(
			"unfinished tool call",
		);
	});

	it("runs the same call id once when the server repeats output_item.done", async () => {
		// A repeated item event rebuilds the slot and would add a second block with
		// the same id; both blocks are handed to the agent, so the call runs twice.
		const model = createModel();
		const output = createOutput(model);
		const stream = new AssistantMessageEventStream();

		await expect(processResponsesStream(createRepeatedItemDoneEvents(), output, stream, model)).rejects.toThrow(
			"unfinished tool call",
		);
	});

	it("runs a call whose arguments completed via arguments.done even without output_item.done", async () => {
		// The guard's job is "arguments may be cut off", not "this exact event is
		// missing". `function_call_arguments.done` carries the whole string, so a
		// server that finalizes arguments and skips the per-item event is compliant
		// enough to run. Before this, such a stream failed the whole run.
		const model = createModel();
		const output = createOutput(model);
		const stream = new AssistantMessageEventStream();
		const pushed: AssistantMessageEvent[] = [];
		const push = stream.push.bind(stream);
		stream.push = (event) => {
			pushed.push(event);
			push(event);
		};

		await processResponsesStream(
			createArgumentsDoneWithoutItemDoneEvents('{"command":"echo hi"}'),
			output,
			stream,
			model,
		);

		const toolCall = output.content.find((block) => block.type === "toolCall");
		expect(toolCall).toBeDefined();
		if (toolCall?.type !== "toolCall") throw new Error("expected a tool call");
		expect(toolCall.name).toBe("bash");
		expect(toolCall.arguments).toEqual({ command: "echo hi" });
		// The scratch buffer is streaming-only state: it must not survive into the
		// message that gets journaled and replayed, even when the item event that
		// normally clears it never arrives.
		expect("partialJson" in toolCall).toBe(false);
		// The terminal event is what a consumer rebuilds the call from, and it is
		// also what strips its own scratch copy: this path must not be the one that
		// silently skips it.
		expect(pushed.filter((event) => event.type === "toolcall_end").map((event) => event.type)).toEqual([
			"toolcall_end",
		]);
		expect(output.stopReason).toBe("toolUse");
	});

	it("runs a no-argument call whose arguments string is empty and output_item.done is missing", async () => {
		// The empty string is the case the old `partialJson !== undefined` test got
		// wrong twice: `""` is not `undefined`, so a tool with no arguments looked
		// unfinished even though `arguments.done` had delivered everything.
		const model = createModel();
		const output = createOutput(model);
		const stream = new AssistantMessageEventStream();

		await processResponsesStream(createArgumentsDoneWithoutItemDoneEvents("", "list_tasks"), output, stream, model);

		const toolCall = output.content.find((block) => block.type === "toolCall");
		if (toolCall?.type !== "toolCall") throw new Error("expected a tool call");
		expect(toolCall.name).toBe("list_tasks");
		expect(output.stopReason).toBe("toolUse");
	});

	it("runs a custom tool whose input completed via custom_tool_call_input.done", async () => {
		const model = createModel();
		const output = createOutput(model);
		const stream = new AssistantMessageEventStream();

		await processResponsesStream(
			createCustomArgumentsDoneWithoutItemDoneEvents("*** Begin Patch\n*** End Patch"),
			output,
			stream,
			model,
		);

		const toolCall = output.content.find((block) => block.type === "toolCall");
		if (toolCall?.type !== "toolCall") throw new Error("expected a tool call");
		expect(toolCall.name).toBe("apply_patch");
		expect(output.stopReason).toBe("toolUse");
	});

	it("rejects parallel tool calls without output_index instead of running mixed-up calls", async () => {
		const model = createModel();
		const output = createOutput(model);
		const stream = new AssistantMessageEventStream();

		await expect(
			processResponsesStream(createToolCallsWithoutOutputIndexEvents(), output, stream, model),
		).rejects.toThrow("OpenAI Responses stream completed with an unfinished tool call: bash (call_a|fc_a)");
	});

	it("rejects tool calls rebuilt from a reused output_index", async () => {
		const model = createModel();
		const output = createOutput(model);
		const stream = new AssistantMessageEventStream();

		await expect(processResponsesStream(createReusedOutputIndexEvents(), output, stream, model)).rejects.toThrow(
			"OpenAI Responses stream completed with an unfinished tool call: read_file (call_a|fc_a)",
		);
	});

	it("emits an error final result when the wrapper stream ends before a terminal response event", async () => {
		const model = createModel();
		const context: Context = {
			systemPrompt: "",
			messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 0 }],
			tools: [],
		};
		const stream = streamOpenAIResponses(model, context, { apiKey: "test" });
		const events: AssistantMessageEvent[] = [];
		let initialStopReason: AssistantMessage["stopReason"] | undefined;

		for await (const event of stream) {
			if (event.type === "start") initialStopReason = event.partial.stopReason;
			events.push(event);
		}

		const result = await stream.result();
		const lastEvent = events.at(-1);
		expect(initialStopReason).toBe("pending");
		expect(lastEvent?.type).toBe("error");
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe("OpenAI Responses stream ended before a terminal response event");
	});

	it.each([
		{ phases: ["commentary", "commentary"], expected: ["pending", "pending"] },
		{ phases: ["final_answer", "final_answer"], expected: ["stop", "stop"] },
		{ phases: ["commentary", "final_answer"], expected: ["pending", "stop"] },
	] as const)("tracks message phases $phases", async ({ phases, expected }) => {
		const model = createModel();
		const output = createOutput(model);
		const stream = new AssistantMessageEventStream();
		const observedStopReasons: AssistantMessage["stopReason"][] = [];
		const push = stream.push.bind(stream);
		stream.push = (event) => {
			if ("partial" in event) observedStopReasons.push(event.partial.stopReason);
			push(event);
		};

		await processResponsesStream(createPhasedMessageEvents(phases), output, stream, model);

		expect(observedStopReasons).toEqual(expected);
		expect(output.stopReason).toBe("stop");
	});

	it("replaces a provisional final-answer stop with an incomplete terminal reason", async () => {
		const model = createModel();
		const output = createOutput(model);
		const stream = new AssistantMessageEventStream();
		const observedStopReasons: AssistantMessage["stopReason"][] = [];
		const push = stream.push.bind(stream);
		stream.push = (event) => {
			if ("partial" in event) observedStopReasons.push(event.partial.stopReason);
			push(event);
		};

		await processResponsesStream(
			createPhasedMessageEvents(["final_answer", "final_answer"], "incomplete"),
			output,
			stream,
			model,
		);

		expect(observedStopReasons).toEqual(["stop", "stop"]);
		expect(output.stopReason).toBe("length");
	});

	it("finalizes completed terminal events as stop", async () => {
		const model = createModel();
		const output = createOutput(model);
		const stream = new AssistantMessageEventStream();

		await processResponsesStream(createCompletedEvents(), output, stream, model);

		expect(output.responseId).toBe("resp_completed");
		expect(output.stopReason).toBe("stop");
		expect(output.rawStopReason).toBe("completed");
		expect(output.usage).toMatchObject({
			input: 15,
			output: 7,
			cacheRead: 2,
			cacheWrite: 3,
			totalTokens: 27,
		});
	});

	it("finalizes incomplete terminal events as length stops", async () => {
		const model = createModel();
		const output = createOutput(model);
		const stream = new AssistantMessageEventStream();

		await processResponsesStream(createIncompleteEvents(), output, stream, model);

		expect(output.responseId).toBe("resp_incomplete");
		expect(output.stopReason).toBe("length");
		expect(output.rawStopReason).toBe("incomplete.max_output_tokens");
		expect(output.usage).toMatchObject({
			input: 25,
			output: 12,
			cacheRead: 5,
			cacheWrite: 0,
			totalTokens: 42,
		});
	});

	it("finalizes content-filtered incomplete responses as non-retryable errors", async () => {
		const model = createModel();
		const output = createOutput(model);
		const stream = new AssistantMessageEventStream();

		await processResponsesStream(createIncompleteEvents("content_filter"), output, stream, model);

		expect(output.stopReason).toBe("error");
		expect(output.rawStopReason).toBe("incomplete.content_filter");
		expect(output.errorMessage).toBe("Response incomplete: content_filter");
	});

	it("preserves unknown provider incomplete reasons as non-retryable errors", async () => {
		const model = createModel();
		const output = createOutput(model);
		const stream = new AssistantMessageEventStream();

		await processResponsesStream(createIncompleteEvents("max_time_limit"), output, stream, model);

		expect(output.stopReason).toBe("error");
		expect(output.rawStopReason).toBe("incomplete.max_time_limit");
		expect(output.errorMessage).toBe("Response incomplete: max_time_limit");
	});

	it("rejects failed terminal events with the provider error", async () => {
		const model = createModel();
		const output = createOutput(model);
		const stream = new AssistantMessageEventStream();

		await expect(processResponsesStream(createFailedEvents(), output, stream, model)).rejects.toThrow(
			"server_error: boom",
		);
		expect(output.rawStopReason).toBe("failed");
	});
});
