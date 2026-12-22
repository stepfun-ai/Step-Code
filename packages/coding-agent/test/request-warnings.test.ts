import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Model, RequestDiagnostic } from "@step-harness/providers";
import { setImageAttachmentResolver } from "@step-harness/providers";
import { describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import type { ExtensionRunner } from "../src/core/extensions/index.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { createRequestWarningHandler } from "../src/core/request-warnings.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { getDefaultSessionDir, SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";

function model(id: string): Model<"openai-completions"> {
	return {
		id,
		name: `Model ${id}`,
		api: "openai-completions",
		provider: "fixture",
		baseUrl: "https://example.invalid",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 16000,
	};
}

const omission: RequestDiagnostic = {
	type: "media_omitted",
	mediaType: "image",
	reason: "unsupported_input",
	messageIndex: 0,
	messageRole: "user",
	count: 1,
};

function runner(hasUI: boolean, notify = vi.fn()): ExtensionRunner {
	return { hasUI: () => hasUI, getUIContext: () => ({ notify }) } as unknown as ExtensionRunner;
}

describe("request compatibility warnings", () => {
	it("notifies once per session/model/category and never for a vision model request", () => {
		const notify = vi.fn();
		const current = { runner: runner(true, notify) };
		const warn = createRequestWarningHandler(() => current.runner);

		warn([omission], model("text-a"));
		warn([{ ...omission, messageIndex: 4, count: 3 }], model("text-a"));
		warn([omission], model("text-b"));
		warn([], model("text-c"));

		expect(notify).toHaveBeenCalledTimes(2);
		expect(notify).toHaveBeenNthCalledWith(1, expect.stringContaining("Model text-a"), "warning", {
			transient: true,
		});
		expect(notify).toHaveBeenNthCalledWith(2, expect.stringContaining("Model text-b"), "warning", {
			transient: true,
		});
	});

	it("reports through the non-UI sink and survives notification failures", () => {
		const hidden = vi.fn();
		const warnHidden = createRequestWarningHandler(() => runner(false), { onNonUiWarning: hidden });
		warnHidden([omission], model("text-a"));
		expect(hidden).toHaveBeenCalledTimes(1);

		const notify = vi.fn(() => {
			throw new Error("UI unavailable");
		});
		const warn = createRequestWarningHandler(() => runner(true, notify));
		expect(() => warn([omission], model("text-a"))).not.toThrow();
	});

	it("warns once through the real provider path without changing persisted history", async () => {
		const root = join(tmpdir(), `pi-request-warning-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		const agentDir = join(root, "agent");
		mkdirSync(agentDir, { recursive: true });
		const settingsManager = SettingsManager.inMemory({
			retry: { enabled: false, provider: { maxRetries: 0 } },
		});
		const authStorage = AuthStorage.inMemory();
		await authStorage.modify("warning-test", async () => ({ type: "api_key", key: "sk-test" }));
		const modelRuntime = await ModelRuntime.create({
			credentials: authStorage,
			modelsPath: join(agentDir, "models.json"),
		});
		modelRuntime.registerProvider("warning-test", {
			baseUrl: "https://api.example.test/v1",
			api: "openai-completions",
			models: [
				{
					id: "vision-model",
					name: "Vision model",
					api: "openai-completions",
					reasoning: false,
					input: ["text", "image"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 32_000,
					maxTokens: 1_000,
					baseUrl: "https://api.example.test/v1",
				},
				{
					id: "text-model",
					name: "Text model",
					api: "openai-completions",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 32_000,
					maxTokens: 1_000,
					baseUrl: "https://api.example.test/v1",
				},
			],
		});
		const resourceLoader = new DefaultResourceLoader({
			cwd: root,
			agentDir,
			settingsManager,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
		});
		await resourceLoader.reload();
		const requestBodies: string[] = [];
		const { session } = await createAgentSession({
			cwd: root,
			agentDir,
			model: modelRuntime.getModel("warning-test", "vision-model"),
			settingsManager,
			sessionManager: SessionManager.create(root, getDefaultSessionDir(root, agentDir)),
			modelRuntime,
			resourceLoader,
			modelFetch: () => async (_input, init) => {
				requestBodies.push(String(init?.body ?? ""));
				return new Response(
					`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "text-model", choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] })}\n\n` +
						`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "text-model", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n` +
						"data: [DONE]\n\n",
					{ status: 200, headers: { "content-type": "text/event-stream" } },
				);
			},
		});
		const notify = vi.fn();
		await session.bindExtensions({
			uiContext: { ...session.extensionRunner.getUIContext(), notify },
		});
		const image = { type: "image" as const, data: "Zml4dHVyZQ==", mimeType: "image/png" };
		let restoreResolver: (() => void) | undefined;
		try {
			await session.prompt("look", { images: [image] });
			expect(notify).not.toHaveBeenCalled();
			const sessionFile = session.sessionManager.getSessionFile();
			expect(sessionFile).toBeDefined();
			const previousLines = readFileSync(sessionFile!, "utf8").split("\n").filter(Boolean);
			const imageLines = previousLines.filter((line) => line.includes('"type":"image"'));
			expect(imageLines.length).toBeGreaterThan(0);

			const readAttachment = vi.fn(() => "Ynl0ZXM=");
			restoreResolver = setImageAttachmentResolver(readAttachment);
			const attachedMessage = {
				role: "user" as const,
				content: [
					{
						type: "image" as const,
						mimeType: "image/png",
						attachment: { id: "sha256:missing", bytes: 3, occurrence: "missing" },
					},
				],
				timestamp: Date.now(),
			};
			session.sessionManager.appendMessage(attachedMessage);
			session.agent.state.messages.push(attachedMessage);

			await session.setModel(modelRuntime.getModel("warning-test", "text-model")!);
			await session.prompt("continue");
			await session.prompt("continue again");
			expect(readAttachment).not.toHaveBeenCalled();
			expect(notify).toHaveBeenCalledTimes(1);
			expect(notify).toHaveBeenCalledWith(expect.stringContaining("Text model"), "warning", { transient: true });

			await session.setModel(modelRuntime.getModel("warning-test", "vision-model")!);
			await session.prompt("continue with vision");
			expect(notify).toHaveBeenCalledTimes(1);

			const textRequests = requestBodies.filter((body) => body.includes('"model":"text-model"'));
			expect(textRequests.length).toBeGreaterThan(0);
			for (const body of textRequests) {
				expect(body).toContain("(image omitted: model does not support images)");
				expect(body).not.toContain("image_url");
			}
			const visionRequests = requestBodies.filter((body) => body.includes('"model":"vision-model"'));
			expect(visionRequests).toHaveLength(2);
			expect(visionRequests.at(-1)).toContain("image_url");

			const users = session.messages.filter((message) => message.role === "user");
			expect(users).toHaveLength(5);
			expect(Array.isArray(users[0]?.content) && users[0].content.some((block) => block.type === "image")).toBe(
				true,
			);
			expect(JSON.stringify(session.sessionManager.getEntries())).not.toContain("Unsupported content was replaced");
			const finalLines = readFileSync(sessionFile!, "utf8").split("\n").filter(Boolean);
			expect(finalLines.slice(0, previousLines.length)).toEqual(previousLines);
			for (const line of imageLines) expect(finalLines).toContain(line);
		} finally {
			restoreResolver?.();
			session.dispose();
			if (existsSync(root)) rmSync(root, { recursive: true, force: true });
		}
	});
});
