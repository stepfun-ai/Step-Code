/**
 * Blocking subagent orchestration: mode selection (single/parallel/chain),
 * task normalization, project-agent confirmation, per-task execution with
 * optional worktree isolation and telemetry, bounded-concurrency fan-out, and
 * result aggregation. Tool registration, rendering, and the child runner stay
 * in step-subagent.ts.
 */

import { randomUUID } from "node:crypto";
import path from "node:path";
import type { AgentToolResult, AgentToolUpdateCallback } from "@step-harness/agent-core";
import { SUBAGENT_SESSION_ID_PREFIX } from "../../core/child-session.ts";
import type { ExtensionContext } from "../../core/extensions/types.ts";
import { type StepTelemetryReporter, trackStepTelemetry } from "../../step/telemetry.ts";
import { availableModels } from "../step-models-catalog.ts";
import {
	cloneUsage,
	emptyUsage,
	finalOutput,
	isFailed,
	makeToolResult,
	resolveSubagentConcurrency,
	resultText,
	type StepDelegatedTaskItem,
	type StepSubagentDetails,
	type StepSubagentExtensionOptions,
	type StepSubagentResultRecord,
	type StepSubagentRunner,
	type StepSubagentRunResult,
	type StepWorktreeLease,
	type StepWorktreeManager,
	type SubagentParams,
	sanitizeLabel,
} from "../step-subagent.ts";
import {
	discoverStepAgents,
	formatStepAgentCatalog,
	resolveStepAgent,
	type StepAgentConfig,
	type StepAgentDiscoveryResult,
	type StepAgentScope,
} from "../step-subagent-agents.ts";
import { acquireWorkflowAdmission } from "../workflow/admission.ts";
import type { WorkflowSemaphore } from "../workflow/budget.ts";
import { truncateText } from "./lane-events.ts";
import { getLiveSubagentSession, type StepSubagentLaneRuntime } from "./lane-lifecycle.ts";
import { matchCatalogRoute, parseSubagentModelRoute, type SubagentModelRoute } from "./model-route.ts";
import { finalRoster, liveRoster } from "./projection.ts";

/**
 * Repaint budget for live frames.
 *
 * A frame is a snapshot for a human watching the UI, not a fact: the transport
 * drops it from the persisted stream unless the host opts in. Recomputing the
 * roster projection per streamed token costs more than a screen can show, and
 * 100ms is the cadence the bash tool already uses.
 */
const LIVE_FRAME_INTERVAL_MS = 100;

export interface StepSubagentTaskInput {
	agent: string;
	task: string;
	description?: string;
	cwd?: string;
	/** Canonical `provider/model` the child must run on, or undefined to inherit. */
	model?: string;
	/**
	 * The route preflight resolved and authorized for this task, carried to the
	 * runner so it can confirm the child's real route before sending a prompt.
	 * Undefined when the task named no route, because pure inheritance is never
	 * gated.
	 */
	authorizedRoute?: SubagentModelRoute;
	contextMode?: "inherit" | "fresh";
	isolateWorkspace?: boolean;
	worktreeName?: string;
	retainWorktree?: boolean;
}

function statusForResult(result: StepSubagentRunResult): StepSubagentResultRecord["status"] {
	if (result.exitCode === -1) return "running";
	if (result.stopReason === "aborted") return "aborted";
	return isFailed(result) ? "failed" : "completed";
}

function resultRecord(
	agent: string,
	task: string,
	result: StepSubagentRunResult,
	extra: Partial<
		Pick<
			StepSubagentResultRecord,
			"agentSource" | "agentColor" | "step" | "worktreePath" | "worktreeBranch" | "sessionId" | "description"
		>
	> = {},
): StepSubagentResultRecord {
	const status = statusForResult(result);
	return {
		agent,
		agentSource: extra.agentSource ?? "unknown",
		task,
		status,
		...result,
		...extra,
		usage: cloneUsage(result.usage),
		...(status === "running" ? {} : { endedAt: Date.now() }),
	};
}

function makeEmptyResult(
	agent: string,
	task: string,
	description?: string,
	agentColor?: string,
): StepSubagentResultRecord {
	return {
		agent,
		agentSource: "unknown",
		...(agentColor === undefined ? {} : { agentColor }),
		task,
		...(description === undefined ? {} : { description }),
		status: "queued",
		exitCode: -1,
		messages: [],
		stderr: "",
		usage: emptyUsage(),
		updatedAt: Date.now(),
	};
}

function makeSkippedResult(record: StepSubagentResultRecord): StepSubagentResultRecord {
	const now = Date.now();
	return { ...record, status: "skipped", updatedAt: now, endedAt: now };
}

/**
 * The parent model only sees `content`, never `details`, so a chain's text must
 * carry both the outcome and the output that matters: the last completed step
 * on success, the stopping step's error otherwise. Earlier step bodies stay in
 * `details.results` instead of piling into the parent's context.
 */
function chainResultText(records: readonly StepSubagentResultRecord[]): string {
	const steps = records.map((record, index) => `${index + 1}. ${record.agent}: ${record.status}`).join("\n");
	const stopped = records.findIndex((record) => record.status !== "completed");
	if (stopped === -1) {
		const last = records.at(-1);
		if (!last) return "(no output)";
		return `Chain: ${records.length}/${records.length} steps completed\n${steps}\n\n### Final output (step ${records.length}, ${last.agent})\n\n${resultText(last)}`;
	}
	const failed = records[stopped];
	const sections = [
		`Chain stopped at step ${stopped + 1}/${records.length} (${failed.agent}: ${failed.status}); the chain did not complete.\n${steps}`,
		`### Error (step ${stopped + 1}, ${failed.agent})\n\n${resultText(failed)}`,
	];
	const previous = stopped > 0 ? records[stopped - 1] : undefined;
	if (previous) {
		sections.push(
			`### Last completed output (step ${stopped}, ${previous.agent})\n\n${truncateText(resultText(previous), 50_000)}`,
		);
	}
	return sections.join("\n\n");
}

function resultDetailsText(details: StepSubagentDetails): string {
	return details.results
		.map((result) => {
			const worktree = result.worktreePath ? ` worktree=${result.worktreePath}` : "";
			return `${result.agent}: ${result.status}${worktree}`;
		})
		.join("; ");
}

function buildDetails(
	mode: StepSubagentDetails["mode"],
	discovery: StepAgentDiscoveryResult,
	scope: StepAgentScope,
	results: StepSubagentResultRecord[],
): StepSubagentDetails {
	return {
		mode,
		agentScope: scope,
		userAgentsDir: discovery.userAgentsDir,
		projectAgentsDir: discovery.projectAgentsDir,
		results,
	};
}

async function mapWithConcurrency<T, R>(
	items: readonly T[],
	concurrency: number,
	fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
	const results = new Array<R>(items.length);
	let next = 0;
	const workers = Array.from({ length: Math.min(Math.max(1, concurrency), items.length) }, async () => {
		while (true) {
			const index = next++;
			if (index >= items.length) return;
			results[index] = await fn(items[index], index);
		}
	});
	await Promise.all(workers);
	return results;
}

function makeFailureResult(
	agent: string,
	task: string,
	message: string,
	source: StepAgentConfig["source"] | "unknown" = "unknown",
	description?: string,
	agentColor?: string,
): StepSubagentResultRecord {
	return resultRecord(
		agent,
		task,
		{
			messages: [],
			stderr: message,
			exitCode: 1,
			usage: emptyUsage(),
			stopReason: "error",
			errorMessage: message,
		},
		{ agentSource: source, ...(agentColor === undefined ? {} : { agentColor }), description },
	);
}

function taskLabel(task: StepSubagentTaskInput, index?: number): string {
	return sanitizeLabel(task.worktreeName ?? task.agent, index === undefined ? "agent" : `agent-${index + 1}`);
}

/** Models sometimes emit an empty optional string; it means inheritance, not a route. */
function normalizeModel(value: string | undefined): string | undefined {
	return value?.trim() || undefined;
}

function taskFromParams(params: SubagentParams): StepSubagentTaskInput | undefined {
	const task = params.task?.trim();
	const agent = params.agent?.trim();
	if (!task || !agent) return undefined;
	return {
		agent,
		task,
		description: params.description?.trim() || undefined,
		cwd: params.cwd,
		// A route named on the call rides with its task, so single and batch modes
		// carry it the same way and one code path reads it back.
		model: normalizeModel(params.model),
		isolateWorkspace: params.isolateWorkspace,
		worktreeName: params.worktreeName,
		retainWorktree: params.retainWorktree,
	};
}

function normalizeTaskInput(task: StepDelegatedTaskItem): StepSubagentTaskInput {
	return {
		agent: task.agent,
		task: task.task,
		description: task.description?.trim() || undefined,
		cwd: task.cwd,
		// Without this a route named inside `tasks`/`chain` never reaches the child,
		// and the delegation silently falls back to the parent model.
		model: normalizeModel(task.model),
		isolateWorkspace: task.isolateWorkspace,
		worktreeName: task.worktreeName,
		retainWorktree: task.retainWorktree,
	};
}

async function confirmProjectAgents(
	ctx: ExtensionContext,
	params: SubagentParams,
	discovery: StepAgentDiscoveryResult,
	tasks: readonly StepSubagentTaskInput[],
): Promise<boolean> {
	if (params.confirmProjectAgents === false || !ctx.hasUI || ctx.isProjectTrusted()) return true;
	if (params.agentScope === "user") return true;
	const projectNames = [
		...new Set(
			tasks
				.map((task) => resolveStepAgent(discovery.agents, task.agent)?.name ?? task.agent)
				.filter((name) => discovery.agents.some((agent) => agent.name === name && agent.source === "project")),
		),
	];
	if (projectNames.length === 0) return true;
	return ctx.ui.confirm(
		"Run project-local agents?",
		`Agents: ${projectNames.join(", ")}\nSource: ${discovery.projectAgentsDir ?? "(unknown)"}\n\nProject definitions are repository-controlled. Continue only for a trusted repository.`,
	);
}

export type SubagentExecutionOptions = Required<
	Pick<
		StepSubagentExtensionOptions,
		"agentDir" | "configDirName" | "includeBuiltinAgents" | "maxParallelTasks" | "maxConcurrency"
	>
> &
	Pick<StepSubagentExtensionOptions, "maxConcurrencySettings" | "acpAgents"> & {
		worktreeManager: StepWorktreeManager;
		runner: StepSubagentRunner;
		telemetry?: StepTelemetryReporter;
		/** The session's registry of running tasks, so one task can be stopped alone. */
		taskControl?: SubagentTaskControl;
	};

/**
 * Per-task stop. Each running task registers its own controller under its
 * child session id; aborting it stops that child only, while the call's own
 * signal still stops every task.
 */
export interface SubagentTaskControl {
	/** Register a running task; returns the function that unregisters it. */
	register(sessionId: string, controller: AbortController): () => void;
}

/** The error a task stopped on its own reports, so the parent does not mistake it for a crash. */
export const SUBAGENT_TASK_STOPPED_MESSAGE = "Stopped by the user from the app.";

/** A validated, approved call: discovery ran, exactly one mode was selected, and project agents were confirmed. */
export interface PreparedSubagentRun {
	mode: StepSubagentDetails["mode"];
	scope: StepAgentScope;
	discovery: StepAgentDiscoveryResult;
	tasks: StepSubagentTaskInput[];
	/** The parent's tool call that requested this run; stamped on every child session it starts. */
	parentToolCallId?: string;
}

export type SubagentPreflight =
	| { ok: true; run: PreparedSubagentRun }
	| { ok: false; result: AgentToolResult<StepSubagentDetails> };

/**
 * Everything that can reject a call before any child starts: discovery, mode
 * selection, the batch-size limit, and project-agent confirmation. With
 * `requireKnownAgents` an unknown agent name is rejected here as well, instead
 * of surfacing as one failed task; a background lane uses it so a bad call
 * returns an ordinary error and never creates a lane.
 */
export async function prepareSubagentRun(
	params: SubagentParams,
	ctx: ExtensionContext,
	options: SubagentExecutionOptions,
	preflight: { requireKnownAgents?: boolean } = {},
): Promise<SubagentPreflight> {
	const scope = params.agentScope ?? "user";
	const discovery = await discoverStepAgents(ctx.cwd, {
		agentDir: options.agentDir,
		configDirName: options.configDirName,
		includeBuiltin: options.includeBuiltinAgents,
		scope,
		acpAgents: options.acpAgents?.(),
	});
	const parallelInput = params.tasks;
	const chainInput = params.chain;
	// This mirrors Pi's example: an empty optional array does not select a mode.
	const hasParallelInput = (parallelInput?.length ?? 0) > 0;
	const hasChainInput = (chainInput?.length ?? 0) > 0;
	const single = !hasParallelInput && !hasChainInput ? taskFromParams(params) : undefined;
	const parallel = hasParallelInput ? parallelInput!.map(normalizeTaskInput) : undefined;
	const chain = hasChainInput ? chainInput!.map(normalizeTaskInput) : undefined;
	const modeCount = Number(Boolean(single)) + Number(hasParallelInput) + Number(hasChainInput);
	if (modeCount !== 1) {
		const details = buildDetails("single", discovery, scope, []);
		return {
			ok: false,
			result: makeToolResult(
				details,
				`Invalid parameters. Provide exactly one mode. Available agents: ${formatStepAgentCatalog(discovery.agents)}`,
				true,
			),
		};
	}
	if (parallel && parallel.length > options.maxParallelTasks) {
		const details = buildDetails("parallel", discovery, scope, []);
		return {
			ok: false,
			result: makeToolResult(
				details,
				`Too many parallel tasks (${parallel.length}); maximum is ${options.maxParallelTasks}.`,
				true,
			),
		};
	}
	const tasks = parallel ?? chain ?? [single!];
	const mode: StepSubagentDetails["mode"] = chain ? "chain" : parallel ? "parallel" : "single";
	if (preflight.requireKnownAgents) {
		const unknown = [
			...new Set(tasks.filter((task) => !resolveStepAgent(discovery.agents, task.agent)).map((task) => task.agent)),
		];
		if (unknown.length > 0) {
			return {
				ok: false,
				result: makeToolResult(
					buildDetails(mode, discovery, scope, []),
					`Unknown agent${unknown.length > 1 ? "s" : ""}: ${unknown.map((name) => `"${name}"`).join(", ")}. Available agents: ${formatStepAgentCatalog(discovery.agents)}`,
					true,
				),
			};
		}
	}
	// Resolve the route each task will actually run on, before any child starts.
	//
	// An explicit `model` is new surface, so it is checked against this session's
	// catalog and fails here rather than inside a spawned child: a typo in a model
	// id otherwise costs a process, a failed request, and a confusing provider
	// error. The check accepts whatever the session can run — there is no separate
	// allowlist to configure — and a miss names the models that provider offers.
	//
	// An agent definition's own `model` is host configuration that already worked
	// before this parameter existed, so it is never rejected: a value that resolves
	// exactly to a catalog entry is forwarded canonically (and then verified after
	// the child starts), and anything else is passed through to the CLI exactly as
	// it was, fuzzy matching included.
	const parentRoute: SubagentModelRoute | undefined =
		ctx.model !== undefined ? { provider: ctx.model.provider, model: ctx.model.id } : undefined;
	const catalog = availableModels(ctx);
	for (const [index, task] of tasks.entries()) {
		const definition = resolveStepAgent(discovery.agents, task.agent);
		// External ACP agents own their model configuration; the parent's route
		// catalog does not apply to them.
		if (definition?.backend === "acp") continue;
		const declared = definition?.model;
		// An explicit call parameter wins over the definition's default, matching how
		// the CLI's own `--model` behaves: the definition supplies a default, and a
		// caller that names a route gets it.
		const named = task.model ?? declared;
		if (named === undefined) continue;
		const label = tasks.length === 1 ? "subagent call" : `subagent task ${index + 1}`;
		const explicit = task.model !== undefined;
		const route = parseSubagentModelRoute(named, parentRoute);
		if (route === undefined) {
			if (!explicit) continue;
			return {
				ok: false,
				result: makeToolResult(
					buildDetails(mode, discovery, scope, []),
					`${label}: invalid model "${named}"; use provider/modelId, or a bare model id with a parent provider. Run the models tool to see the exact ids.`,
					true,
				),
			};
		}
		const match = matchCatalogRoute(route, catalog);
		if (explicit) {
			if (match !== undefined && !match.ok) {
				return {
					ok: false,
					result: makeToolResult(
						buildDetails(mode, discovery, scope, []),
						`${label}: ${match.reason}. Run the models tool with provider "${route.provider}" to see the exact ids.`,
						true,
					),
				};
			}
			// Canonical spelling from the catalog when we matched one; otherwise the
			// parsed route, because this host has no catalog to consult.
			const canonical = match?.ok === true ? match.route : route;
			task.model = `${canonical.provider}/${canonical.model}`;
			task.authorizedRoute = canonical;
			continue;
		}
		// Definition-supplied: only pin the route when it resolves exactly.
		if (match?.ok === true) task.authorizedRoute = match.route;
	}

	if (!(await confirmProjectAgents(ctx, params, discovery, tasks))) {
		const details = buildDetails(mode, discovery, scope, []);
		return { ok: false, result: makeToolResult(details, "Canceled: project-local agents not approved.", true) };
	}
	return { ok: true, run: { mode, scope, discovery, tasks } };
}

export async function executeSubagent(
	params: SubagentParams,
	signal: AbortSignal | undefined,
	onUpdate: AgentToolUpdateCallback<StepSubagentDetails> | undefined,
	ctx: ExtensionContext,
	options: SubagentExecutionOptions,
	laneRuntime?: StepSubagentLaneRuntime,
	parentToolCallId?: string,
): Promise<AgentToolResult<StepSubagentDetails>> {
	const preflight = await prepareSubagentRun(params, ctx, options);
	if (!preflight.ok) return preflight.result;
	return runPreparedSubagent(
		parentToolCallId ? { ...preflight.run, parentToolCallId } : preflight.run,
		signal,
		onUpdate,
		ctx,
		options,
		laneRuntime,
	);
}

export async function runPreparedSubagent(
	prepared: PreparedSubagentRun,
	signal: AbortSignal | undefined,
	onUpdate: AgentToolUpdateCallback<StepSubagentDetails> | undefined,
	ctx: ExtensionContext,
	options: SubagentExecutionOptions,
	laneRuntime?: StepSubagentLaneRuntime,
): Promise<AgentToolResult<StepSubagentDetails>> {
	const parentCwd = ctx.cwd,
		parentSessionId = ctx.sessionManager?.getSessionId?.();
	const { mode, scope, discovery, tasks } = prepared;
	const parallel = mode === "parallel" ? tasks : undefined;
	const chain = mode === "chain" ? tasks : undefined;

	const records = tasks.map((task) => {
		const definition = resolveStepAgent(discovery.agents, task.agent);
		return makeEmptyResult(task.agent, task.task, task.description, definition?.color);
	});
	let lastFrameAt = 0;
	let pendingFrame: ReturnType<typeof setTimeout> | undefined;
	const execution = laneRuntime ? "background" : "blocking";
	const createdAt = tasks.map(() => Date.now());
	const createdTasks = new Set<number>();
	const reportCreated = (agent: StepAgentConfig, index: number, selectedModel?: string): void => {
		if (!options.telemetry) return;
		createdTasks.add(index);
		trackStepTelemetry(options.telemetry, "subagent_task_created", {
			execution,
			agent_type: agent.name,
			model_profile:
				selectedModel ?? agent.model ?? (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "inherited"),
		});
		createdAt[index] = Date.now();
	};
	const reportFinished = (record: StepSubagentResultRecord, index: number): void => {
		if (!options.telemetry || !createdTasks.has(index)) return;
		const status =
			record.status === "completed" ? "completed" : record.status === "aborted" ? "interrupted" : "error";
		trackStepTelemetry(options.telemetry, "subagent_task_finished", {
			execution,
			status,
			duration_ms: Math.max(0, Date.now() - (createdAt[index] ?? Date.now())),
		});
	};
	/**
	 * Publish one live frame.
	 *
	 * A frame is a replacement snapshot for a human watching the UI. It is
	 * explicitly *not* a fact the model or a log needs: the transport drops it
	 * from the persisted stream unless the host asks for live events, and the
	 * terminal result restates everything worth keeping. That is why the two
	 * knobs here are latency and repaint cost, not durability.
	 *
	 * The window is a repaint budget: recomputing a roster projection per streamed
	 * token costs more than the UI can show, and 100ms is the cadence the bash
	 * tool already uses. It is not a log-safety mechanism — nothing here reaches
	 * a log file by default — so it can be tuned or removed without affecting
	 * what gets persisted.
	 */
	const emit = (mode: StepSubagentDetails["mode"]): void => {
		if (!onUpdate) return;
		const wait = LIVE_FRAME_INTERVAL_MS - (Date.now() - lastFrameAt);
		if (wait > 0) {
			// The newest roster wins; an intermediate frame is stale by definition.
			pendingFrame ??= setTimeout(() => {
				pendingFrame = undefined;
				publishFrame(mode);
			}, wait);
			pendingFrame.unref?.();
			return;
		}
		publishFrame(mode);
	};

	const publishFrame = (mode: StepSubagentDetails["mode"]): void => {
		if (!onUpdate) return;
		lastFrameAt = Date.now();
		const roster = liveRoster(records);
		const details = buildDetails(mode, discovery, scope, roster.results);
		onUpdate(
			makeToolResult(
				roster.omittedResults === undefined ? details : { ...details, omittedResults: roster.omittedResults },
				resultDetailsText(details),
			),
		);
	};

	const runOne = async (
		task: StepSubagentTaskInput,
		index: number,
		admission?: WorkflowSemaphore,
	): Promise<StepSubagentResultRecord> => {
		const agent = resolveStepAgent(discovery.agents, task.agent);
		if (!agent) {
			const failed = makeFailureResult(
				task.agent,
				task.task,
				`Unknown agent: "${task.agent}". Available agents: ${formatStepAgentCatalog(discovery.agents)}`,
				"unknown",
				task.description,
			);
			records[index] = failed;
			emit(mode);
			reportFinished(failed, index);
			return failed;
		}
		reportCreated(agent, index, task.model);
		// The route preflight authorized, if any, is the child's model. Setting it
		// on the child's own definition makes an explicit call parameter outrank
		// the definition's default, and keeps a canonical route from being
		// re-resolved (or fuzzily matched) inside the CLI.
		const childAgent = task.model === undefined ? agent : { ...agent, model: task.model };
		// A parallel batch shares the process-wide window with workflow nodes. The
		// window's capacity is the smallest ceiling among the runs attached, so a batch
		// and a workflow running together are bound by the more conservative of the two.
		// The task stays queued until admitted.
		let releaseSlot: (() => void) | undefined;
		if (admission) {
			try {
				releaseSlot = await admission.acquire(signal);
			} catch (error) {
				const aborted = resultRecord(
					agent.name,
					task.task,
					{
						messages: [],
						stderr: "",
						exitCode: 1,
						usage: emptyUsage(),
						stopReason: "aborted",
						errorMessage: error instanceof Error ? error.message : String(error),
					},
					{
						agentSource: agent.source,
						...(agent.color === undefined ? {} : { agentColor: agent.color }),
						description: task.description,
					},
				);
				records[index] = aborted;
				emit(mode);
				reportFinished(aborted, index);
				return aborted;
			}
		}
		let requestEpoch = admission?.epoch ?? 0;
		const sessionId = laneRuntime?.sessionId
			? index === 0
				? laneRuntime.sessionId
				: `${laneRuntime.sessionId}-${index}`
			: `${SUBAGENT_SESSION_ID_PREFIX}${randomUUID()}`;
		// Flip the queued placeholder before spawning, so the step reads as running
		// (with a clock) from the moment it is dispatched, not from its first event.
		records[index] = {
			...records[index],
			agentSource: agent.source,
			...(agent.color === undefined ? {} : { agentColor: agent.color }),
			sessionId,
			status: "running",
			startedAt: Date.now(),
			updatedAt: Date.now(),
		};
		emit(mode);
		// This task's own stop. The call's signal still stops every task; the
		// registered controller lets the page stop this one child without
		// touching its siblings in the same parallel call or lane.
		const taskController = new AbortController();
		const forwardAbort = (): void => taskController.abort();
		if (signal?.aborted) taskController.abort();
		else signal?.addEventListener("abort", forwardAbort, { once: true });
		const unregisterTask = options.taskControl?.register(sessionId, taskController);
		const taskSignal = taskController.signal;
		const stoppedAlone = (): boolean => taskSignal.aborted && signal?.aborted !== true;
		const baseCwd = path.resolve(ctx.cwd, task.cwd ?? ".");
		let worktree: StepWorktreeLease | undefined;
		let childCwd = baseCwd;
		try {
			if (task.isolateWorkspace) {
				worktree = await options.worktreeManager.allocate(baseCwd, taskLabel(task, index));
				childCwd = worktree.path;
			}
			const withSession = (result: StepSubagentRunResult): StepSubagentRunResult => ({
				...result,
				sessionId,
			});
			const seenResponses = new Set<string>();
			const observedMessages = new WeakSet<StepSubagentRunResult["messages"][number]>();
			const retainCompletedResponses = (result: StepSubagentRunResult): void => {
				if (!laneRuntime?.onCompletedResponse) return;
				for (const message of result.messages) {
					if (message.role !== "assistant" || message.stopReason !== "stop" || observedMessages.has(message))
						continue;
					observedMessages.add(message);
					const output = message.content
						.filter((part) => part.type === "text")
						.map((part) => part.text)
						.join("\n");
					const key = `${message.timestamp}:${output}`;
					if (!output || seenResponses.has(key)) continue;
					seenResponses.add(key);
					laneRuntime.onCompletedResponse({
						agent: agent.name,
						task: task.task,
						taskIndex: index,
						sessionId,
						timestamp: message.timestamp,
						output,
					});
				}
			};
			const update = (partial: StepSubagentRunResult): void => {
				retainCompletedResponses(partial);
				records[index] = resultRecord(agent.name, task.task, withSession(partial), {
					agentSource: agent.source,
					...(agent.color === undefined ? {} : { agentColor: agent.color }),
					sessionId,
					description: task.description,
					worktreePath: worktree?.path,
					worktreeBranch: worktree?.branch,
				});
				emit(mode);
			};
			const child = await options.runner({
				parentCwd,
				parentSessionId,
				...(prepared.parentToolCallId ? { parentToolCallId: prepared.parentToolCallId } : {}),
				agent: childAgent,
				task: task.task,
				cwd: childCwd,
				model: task.model ?? (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined),
				expectedModelRoute: task.authorizedRoute,
				thinkingLevel: ctx.thinkingLevel,
				signal: taskSignal,
				onUpdate: update,
				onNeedsInput: laneRuntime?.onNeedsInput,
				onChildRespawn: laneRuntime?.onChildRespawn,
				sessionId,
				keepAlive: laneRuntime?.keepAlive === true,
				...(laneRuntime?.turnTimeoutMs ? { turnTimeoutMs: laneRuntime.turnTimeoutMs } : {}),
				// An admitted child keeps its shared slot until its process has exited.
				...(admission ? { awaitExit: true } : {}),
				...(admission
					? {
							onModelRequest: (event) => {
								if (event.type === "started") requestEpoch = admission.epoch;
								else if (event.type === "succeeded") admission.succeeded(requestEpoch);
								else admission.throttle(requestEpoch, event.delayMs);
								if (event.type !== "started") requestEpoch = admission.epoch;
							},
						}
					: {}),
			});
			retainCompletedResponses(child);
			// A parallel or chain lane never replies to one of its tasks, so a child
			// stopped alone would only idle until the lane's TTL; end it now.
			if (stoppedAlone() && laneRuntime?.keepAlive && mode !== "single") {
				getLiveSubagentSession(sessionId)?.stop();
			}
			const settled =
				child.stopReason === "aborted" && stoppedAlone()
					? { ...child, errorMessage: SUBAGENT_TASK_STOPPED_MESSAGE }
					: child;
			const completed = resultRecord(agent.name, task.task, withSession(settled), {
				agentSource: agent.source,
				...(agent.color === undefined ? {} : { agentColor: agent.color }),
				sessionId,
				description: task.description,
				worktreePath: worktree?.path,
				worktreeBranch: worktree?.branch,
			});
			records[index] = completed;
			emit(mode);
			// Cleanup is best effort: a worktree that cannot be removed (Windows file locks)
			// must not turn a completed child into a failed one.
			if (worktree && task.retainWorktree === false) await worktree.cleanup().catch(() => undefined);
			reportFinished(completed, index);
			return completed;
		} catch (error) {
			if (worktree && task.retainWorktree === false) await worktree.cleanup().catch(() => undefined);
			const message = error instanceof Error ? error.message : String(error);
			const failed = {
				...makeFailureResult(agent.name, task.task, message, agent.source, task.description, agent.color),
				sessionId,
			};
			records[index] = failed;
			emit(mode);
			reportFinished(failed, index);
			return failed;
		} finally {
			signal?.removeEventListener("abort", forwardAbort);
			unregisterTask?.();
			releaseSlot?.();
		}
	};

	// Publish the roster before dispatching. Every other emit happens inside
	// runOne, so without this the first update waits on a child's first streamed
	// event — process spawn, its mcp servers, then a first token — and the live
	// list stays invisible for the tens of seconds a caller most wants it. The
	// records are already seeded by makeEmptyResult, so this renders every lane
	// at 0s, including ones still queued behind maxConcurrency.
	emit(mode);
	if (parallel) {
		// Plain default plus an optional configured value; no CPU- or provider-derived
		// ceiling. Both inputs are validated here so an invalid host option cannot reach
		// the shared window as a non-positive capacity.
		const configured = options.maxConcurrencySettings?.()?.maxConcurrency;
		const ceiling = Math.min(
			resolveSubagentConcurrency(configured, options.maxConcurrency),
			options.maxParallelTasks,
		);
		const lease = acquireWorkflowAdmission(ceiling);
		try {
			await mapWithConcurrency(parallel, ceiling, (task, index) => runOne(task, index, lease.semaphore));
		} finally {
			lease.release();
		}
	} else if (chain) {
		let previous = "";
		for (let index = 0; index < chain.length; index++) {
			const task = {
				...chain[index],
				// Function replacement inserts `previous` verbatim. A string replacement would
				// let $-patterns in the prior subagent's output ($&, $`, $', $$) be reinterpreted
				// by String.prototype.replace, corrupting the next task's prompt.
				task: chain[index].task.replace(/\{previous\}/g, () => previous),
			};
			const record = await runOne(task, index);
			previous = finalOutput(record.messages) || resultText(record);
			if (record.status !== "completed") {
				for (let rest = index + 1; rest < chain.length; rest++) records[rest] = makeSkippedResult(records[rest]);
				emit(mode);
				break;
			}
		}
	} else await runOne(tasks[0], 0);
	if (pendingFrame) {
		clearTimeout(pendingFrame);
		pendingFrame = undefined;
		publishFrame(mode);
	}
	const finalDetails = buildDetails(mode, discovery, scope, finalRoster(records));
	if (mode === "parallel") {
		const success = records.filter((record) => record.status === "completed").length;
		const summaries = records.map(
			(record) => `### ${record.agent} (${record.status})\n\n${truncateText(resultText(record), 50_000)}`,
		);
		return makeToolResult(
			finalDetails,
			`Parallel: ${success}/${records.length} succeeded\n\n${summaries.join("\n\n---\n\n")}`,
		);
	}
	if (mode === "chain") return makeToolResult(finalDetails, chainResultText(records));
	const record = records[0];
	return makeToolResult(finalDetails, record ? resultText(record) : "(no output)");
}
