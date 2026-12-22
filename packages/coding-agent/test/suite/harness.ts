import { createInMemoryModelRegistry, createModelRegistry, getModelRuntime } from "../model-runtime-test-utils.ts";
/**
 * Local test harness for the new coding-agent test suite.
 */

import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage, AgentTool } from "@step-harness/agent-core";
import { Agent } from "@step-harness/agent-core";
import type {
	FauxModelDefinition,
	FauxProviderRegistration,
	FauxResponseStep,
	Model,
} from "@step-harness/providers/compat";
import { registerFauxProvider, streamSimple } from "@step-harness/providers/compat";
import { AgentSession, type AgentSessionEvent } from "../../src/core/agent-session.ts";
import { AuthStorage } from "../../src/core/auth-storage.ts";
import type { ExtensionRunner } from "../../src/core/extensions/index.ts";
import { convertToLlm } from "../../src/core/messages.ts";
import { getDefaultSessionDir, SessionManager } from "../../src/core/session-manager.ts";
import type { Settings } from "../../src/core/settings-manager.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import type { SystemPromptProduct } from "../../src/core/system-prompt.ts";
import type { InlineExtension, ResourceLoader } from "../../src/index.ts";
import {
	type CreateTestExtensionsResultInput,
	createTestExtensionsResult,
	createTestResourceLoader,
} from "../utilities.ts";

type MessageTextPart = { type: "text"; text: string };

export function getMessageText(message: unknown): string {
	if (!message || typeof message !== "object" || !("content" in message)) {
		return "";
	}
	const content = (message as { content?: string | Array<{ type: string; text?: string }> }).content;
	if (content === undefined) {
		return "";
	}
	if (typeof content === "string") {
		return content;
	}
	return content
		.filter((part): part is MessageTextPart => part.type === "text")
		.map((part) => part.text)
		.join("\n");
}

export function getUserTexts(harness: Harness): string[] {
	return harness.session.messages
		.filter((message) => message.role === "user")
		.map((message) => getMessageText(message));
}

export function getAssistantTexts(harness: Harness): string[] {
	return harness.session.messages
		.filter((message) => message.role === "assistant")
		.map((message) => getMessageText(message));
}

export interface HarnessOptions {
	models?: FauxModelDefinition[];
	settings?: Partial<Settings>;
	systemPrompt?: string;
	/** Product fragment the session's prompt builder layers on, e.g. Step's operating contract. */
	systemPromptProduct?: SystemPromptProduct;
	/** Prepares the workspace directory before the session is created, e.g. a git repository. */
	setupWorkspace?: (directory: string) => void;
	tools?: AgentTool[];
	initialActiveToolNames?: string[];
	allowedToolNames?: string[];
	excludedToolNames?: string[];
	resourceLoader?: ResourceLoader;
	extensionFactories?: Array<InlineExtension | CreateTestExtensionsResultInput>;
	/** Extension bindings the session gets, as a host would pass them. */
	bindings?: Parameters<AgentSession["bindExtensions"]>[0];
	withConfiguredAuth?: boolean;
	modelsJson?: Record<string, unknown>;
	sessionPersistence?: boolean;
	/** Recreate a pre-runtime-date session header for cache-compatibility regressions. */
	legacyDateContext?: boolean;
	/** Step product tool-search mode, injected through the Step settings facade. */
	toolSearchMode?: string;
	/** Provider API id for the faux stream, e.g. `anthropic-messages` to exercise native capabilities. */
	providerApi?: string;
	/** Extra model fields merged into the first faux model (for example `compat`). */
	modelCompat?: Record<string, unknown>;
	/**
	 * Reopen a session another runtime already wrote. The second runtime must see
	 * the same workspace and the same session file to stand in for a restart.
	 */
	reopen?: { workspace: string; sessionFile: string };
}

export interface Harness {
	session: AgentSession;
	sessionManager: SessionManager;
	settingsManager: SettingsManager;
	authStorage: AuthStorage;
	faux: FauxProviderRegistration;
	models: [Model<string>, ...Model<string>[]];
	getModel(): Model<string>;
	getModel(modelId: string): Model<string> | undefined;
	setResponses: (responses: FauxResponseStep[]) => void;
	appendResponses: (responses: FauxResponseStep[]) => void;
	getPendingResponseCount: () => number;
	events: AgentSessionEvent[];
	eventsOfType<T extends AgentSessionEvent["type"]>(type: T): Extract<AgentSessionEvent, { type: T }>[];
	tempDir: string;
	cleanup: () => void;
}

function createTempDir(): string {
	const tempDir = join(tmpdir(), `pi-suite-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	mkdirSync(tempDir, { recursive: true });
	return tempDir;
}

export async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
	const tempDir = options.reopen?.workspace ?? createTempDir();
	if (!options.reopen) options.setupWorkspace?.(tempDir);
	const fauxProvider: FauxProviderRegistration = registerFauxProvider({
		models: options.models,
		...(options.providerApi ? { api: options.providerApi } : {}),
	});
	fauxProvider.setResponses([]);
	const model = fauxProvider.getModel();
	if (options.modelCompat) {
		Object.assign(model as unknown as Record<string, unknown>, { compat: options.modelCompat });
	}
	const toolMap = options.tools ? Object.fromEntries(options.tools.map((tool) => [tool.name, tool])) : undefined;
	const withConfiguredAuth = options.withConfiguredAuth ?? true;
	const extensionRunnerRef: { current?: ExtensionRunner } = {};

	// Persisted sessions stay beside the workspace, never in the user's real agent
	// directory (STEP_CODING_AGENT_DIR is inherited when tests run inside StepCode).
	const sessionAgentDir = `${tempDir}-agent`;
	const sessionManager = options.reopen
		? SessionManager.open(options.reopen.sessionFile, sessionAgentDir, tempDir)
		: options.sessionPersistence
			? SessionManager.create(tempDir, getDefaultSessionDir(tempDir, sessionAgentDir))
			: SessionManager.inMemory();
	if (options.legacyDateContext) delete sessionManager.getHeader()!.dateContext;
	const settingsManager = SettingsManager.inMemory(options.settings);
	if (options.toolSearchMode !== undefined) {
		const mode = options.toolSearchMode;
		(settingsManager as unknown as { getStepSettings: () => { toolSearchMode: string } }).getStepSettings = () => ({
			toolSearchMode: mode,
		});
	}

	const authStorage = AuthStorage.inMemory();
	if (withConfiguredAuth) {
		await authStorage.modify(model.provider, async () => ({ type: "api_key", key: "faux-key" }));
	}
	const modelsPath = options.modelsJson === undefined ? undefined : join(tempDir, "models.json");
	if (modelsPath) writeFileSync(modelsPath, JSON.stringify(options.modelsJson));
	const modelRegistry = modelsPath
		? await createModelRegistry(authStorage, modelsPath)
		: await createInMemoryModelRegistry(authStorage);
	if (withConfiguredAuth) {
		modelRegistry.registerProvider(model.provider, {
			baseUrl: model.baseUrl,
			apiKey: "faux-key",
			api: fauxProvider.api,
			models: fauxProvider.models.map((registeredModel) => ({
				id: registeredModel.id,
				name: registeredModel.name,
				api: registeredModel.api,
				reasoning: registeredModel.reasoning,
				input: registeredModel.input,
				cost: registeredModel.cost,
				contextWindow: registeredModel.contextWindow,
				maxTokens: registeredModel.maxTokens,
				baseUrl: registeredModel.baseUrl,
			})),
		});
	}

	const agent = new Agent({
		getApiKey: () => (withConfiguredAuth ? "faux-key" : undefined),
		streamFn: streamSimple,
		initialState: {
			model,
			systemPrompt: options.systemPrompt ?? "You are a test assistant.",
			tools: [],
		},
		convertToLlm,
		onPayload: async (payload) => {
			const runner = extensionRunnerRef.current;
			if (!runner?.hasHandlers("before_provider_request")) {
				return payload;
			}
			return runner.emitBeforeProviderRequest(payload);
		},
		onResponse: async (response) => {
			const runner = extensionRunnerRef.current;
			if (!runner?.hasHandlers("after_provider_response")) {
				return;
			}
			await runner.emit({
				type: "after_provider_response",
				status: response.status,
				headers: response.headers,
			});
		},
		transformContext: async (messages: AgentMessage[]) => {
			const runner = extensionRunnerRef.current;
			if (!runner) return messages;
			return runner.emitContext(messages);
		},
	});
	const extensionsResult = options.extensionFactories
		? await createTestExtensionsResult(options.extensionFactories, tempDir)
		: undefined;
	const resourceLoader =
		options.resourceLoader ?? createTestResourceLoader(extensionsResult ? { extensionsResult } : undefined);

	const session = new AgentSession({
		agent,
		sessionManager,
		settingsManager,
		cwd: tempDir,
		modelRuntime: getModelRuntime(modelRegistry),
		resourceLoader,
		baseToolsOverride: toolMap,
		initialActiveToolNames: options.initialActiveToolNames,
		allowedToolNames: options.allowedToolNames,
		excludedToolNames: options.excludedToolNames,
		extensionRunnerRef,
		systemPromptProduct: options.systemPromptProduct,
	});

	const events: AgentSessionEvent[] = [];
	session.subscribe((event) => {
		events.push(event);
	});

	// A resumed process binds its host and replays session_start, which is how
	// extensions rebuild their branch state; the workspace and file are the same.
	// Binding twice would emit session_start twice.
	if (options.reopen) await session.bindExtensions(options.bindings ?? {});
	else if (options.bindings) await session.bindExtensions(options.bindings);
	// Resume the way a new process does: hand the reopened transcript to the agent.
	if (options.reopen) agent.state.messages = sessionManager.buildSessionContext().messages;

	return {
		session,
		sessionManager,
		settingsManager,
		authStorage,
		faux: fauxProvider,
		models: fauxProvider.models,
		getModel: fauxProvider.getModel,
		setResponses: fauxProvider.setResponses,
		appendResponses: fauxProvider.appendResponses,
		getPendingResponseCount: fauxProvider.getPendingResponseCount,
		events,
		eventsOfType<T extends AgentSessionEvent["type"]>(type: T) {
			return events.filter((event): event is Extract<AgentSessionEvent, { type: T }> => event.type === type);
		},
		tempDir,
		cleanup() {
			session.dispose();
			fauxProvider.unregister();
			// A reopened runtime borrows the first one's workspace and session file.
			if (options.reopen) return;
			if (existsSync(tempDir)) {
				rmSync(tempDir, { recursive: true });
			}
			rmSync(sessionAgentDir, { recursive: true, force: true });
		},
	};
}
