import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { StepSubagentApprovalHandler, StepSubagentRunInput } from "../src/features/step-subagent.ts";
import type { StepAgentConfig } from "../src/features/step-subagent-agents.ts";
import { buildAcpChildEnvironment, runAcpSubagent } from "../src/features/subagent/acp-runner.ts";

const fixture = fileURLToPath(new URL("./fixtures/fake-acp-agent.mjs", import.meta.url));

function agentConfig(env: Record<string, string>, permission: "allow" | "reject" = "reject"): StepAgentConfig {
	return {
		name: "fake-acp",
		description: "fake",
		systemPrompt: "",
		source: "user",
		backend: "acp",
		acp: {
			command: process.execPath,
			args: [fixture],
			env,
			permission,
		},
	};
}

function runInput(env: Record<string, string>, overrides: Partial<StepSubagentRunInput> = {}): StepSubagentRunInput {
	return {
		agent: agentConfig(env, overrides.agent?.acp?.permission ?? "reject"),
		task: "say hello",
		cwd: path.dirname(fixture),
		sessionId: "lane-test",
		...overrides,
	};
}

describe("ACP subagent runner", () => {
	it("runs a full ACP turn and projects live and final updates", async () => {
		const updates: string[] = [];
		const result = await runAcpSubagent(
			runInput(
				{ FAKE_ACP_MODE: "normal" },
				{
					onUpdate: (partial) => {
						if (partial.activeText) updates.push(`text:${partial.activeText}`);
						if (partial.activeTool) updates.push(`tool:${partial.activeTool}`);
						if (partial.activeToolOutput) updates.push(`out:${partial.activeToolOutput}`);
					},
				},
			),
		);
		expect(result.stopReason).toBe("stop");
		expect(result.exitCode).toBe(0);
		expect(result.sessionId).toBe("lane-test");
		expect(result.usage.contextTokens).toBe(123);
		expect(result.messages).toHaveLength(1);
		const assistant = result.messages[0]!;
		expect(assistant.role).toBe("assistant");
		if (assistant.role === "assistant") {
			expect(assistant.stopReason).toBe("stop");
			expect(assistant.content).toEqual([
				{ type: "thinking", thinking: "thinking..." },
				{ type: "text", text: "HELLO" },
			]);
		}
		expect(updates).toContain("text:HELLO");
		expect(updates).toContain("tool:run_command");
		expect(updates).toContain("out:hi");
	});

	it("answers permission requests according to the configured policy", async () => {
		const rejected = await runAcpSubagent(runInput({ FAKE_ACP_MODE: "permission" }, {}));
		expect(rejected.stopReason).toBe("stop");
		const rejectedAssistant = rejected.messages[0]!;
		expect(rejectedAssistant.role === "assistant" ? rejectedAssistant.content : []).toEqual([
			{ type: "text", text: "DENY" },
		]);

		const allowed = await runAcpSubagent({
			...runInput({ FAKE_ACP_MODE: "permission" }),
			agent: agentConfig({ FAKE_ACP_MODE: "permission" }, "allow"),
		});
		const allowedAssistant = allowed.messages[0]!;
		expect(allowedAssistant.role === "assistant" ? allowedAssistant.content : []).toEqual([
			{ type: "text", text: "ALLOW" },
		]);
	});

	it("forwards permission requests to a host approval handler when provided", async () => {
		const requestApproval = vi.fn<StepSubagentApprovalHandler>(async () => true);
		const result = await runAcpSubagent(runInput({ FAKE_ACP_MODE: "permission" }, { requestApproval }));
		expect(requestApproval).toHaveBeenCalledTimes(1);
		expect(requestApproval.mock.calls[0]![0]).toMatchObject({ title: "write_file" });
		const assistant = result.messages[0]!;
		expect(assistant.role === "assistant" ? assistant.content : []).toEqual([{ type: "text", text: "ALLOW" }]);
	});

	it("maps terminal stop reasons", async () => {
		const refusal = await runAcpSubagent(runInput({ FAKE_ACP_MODE: "refusal" }));
		expect(refusal.stopReason).toBe("error");
		expect(refusal.exitCode).toBe(1);
		expect(refusal.errorMessage).toMatch(/refused/);

		const truncated = await runAcpSubagent(runInput({ FAKE_ACP_MODE: "max-tokens" }));
		expect(truncated.stopReason).toBe("length");
		expect(truncated.exitCode).toBe(0);

		const failed = await runAcpSubagent(runInput({ FAKE_ACP_MODE: "error" }));
		expect(failed.stopReason).toBe("error");
		expect(failed.errorMessage).toMatch(/stage: prompt/);
	});

	it("cancels an in-flight prompt through session/cancel and teardown", async () => {
		const controller = new AbortController();
		const pending = runAcpSubagent(runInput({ FAKE_ACP_MODE: "hang" }, { signal: controller.signal }));
		setTimeout(() => controller.abort(), 150);
		const result = await pending;
		expect(result.stopReason).toBe("aborted");
		expect(result.exitCode).toBe(0);
		expect(result.errorMessage).toBe("Subagent was aborted");
	});

	it("classifies process-exit and startup failures with fixed facts", async () => {
		const exited = await runAcpSubagent(runInput({ FAKE_ACP_MODE: "exit-immediately" }));
		expect(exited.stopReason).toBe("error");
		expect(exited.exitCode).not.toBe(0);
		expect(exited.errorMessage).toMatch(
			/^ACP subagent failed \(stage: initialize; category: process-exit; .*exit code: 4/,
		);

		const earlyExit = await runAcpSubagent(runInput({ FAKE_ACP_MODE: "exit" }));
		expect(earlyExit.stopReason).toBe("error");
		expect(earlyExit.errorMessage).toMatch(/stage: prompt/);

		const newError = await runAcpSubagent(runInput({ FAKE_ACP_MODE: "new-error" }));
		expect(newError.stopReason).toBe("error");
		expect(newError.errorMessage).toMatch(/stage: new-session; category: protocol/);

		const initError = await runAcpSubagent(runInput({ FAKE_ACP_MODE: "initialize-error" }));
		expect(initError.stopReason).toBe("error");
		expect(initError.errorMessage).toMatch(/stage: initialize; category: protocol/);

		const missing = await runAcpSubagent({
			...runInput({}),
			agent: {
				...agentConfig({}),
				acp: { command: "/definitely/not/a/real/acp-agent-binary", args: [] },
			},
		});
		expect(missing.stopReason).toBe("error");
		expect(missing.errorMessage).toMatch(/stage: initialize; category: process-start/);
	});

	it("cleans parent subagent markers and routing variables from the child env", () => {
		const previous = process.env.STEPCODE_SUBAGENT_CHILD;
		const previousRoute = process.env.STEPCODE_SUBAGENT_STEP_API_KEY;
		process.env.STEPCODE_SUBAGENT_CHILD = "1";
		process.env.STEPCODE_SUBAGENT_STEP_API_KEY = "secret";
		try {
			const env = buildAcpChildEnvironment({ command: "x", env: { DEEPSEEK_API_KEY: "child-key" } });
			expect(env.STEPCODE_SUBAGENT_CHILD).toBeUndefined();
			expect(env.STEPCODE_SUBAGENT_STEP_API_KEY).toBeUndefined();
			expect(env.DEEPSEEK_API_KEY).toBe("child-key");
		} finally {
			if (previous === undefined) delete process.env.STEPCODE_SUBAGENT_CHILD;
			else process.env.STEPCODE_SUBAGENT_CHILD = previous;
			if (previousRoute === undefined) delete process.env.STEPCODE_SUBAGENT_STEP_API_KEY;
			else process.env.STEPCODE_SUBAGENT_STEP_API_KEY = previousRoute;
		}
	});
});
