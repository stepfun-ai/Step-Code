import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ModelRuntime } from "../src/core/model-runtime.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-ignored-models-json-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function writeModelsJson(): string {
	const path = join(dir, `${Math.random().toString(36).slice(2)}.json`);
	const provider = (id: string) => ({
		api: "openai-completions",
		baseUrl: `https://${id}.example.com/v1`,
		apiKey: "test-key",
		models: [{ id: `${id}-model` }],
	});
	writeFileSync(path, JSON.stringify({ providers: { owned: provider("owned"), custom: provider("custom") } }), "utf8");
	return path;
}

describe("ModelRuntime ignoredModelsJsonProviders", () => {
	it("drops the named declarations on create and on every reload, keeping the others", async () => {
		const runtime = await ModelRuntime.create({
			modelsPath: writeModelsJson(),
			authPath: join(dir, "auth.json"),
			includeDefaultBuiltins: false,
			ignoredModelsJsonProviders: ["owned"],
		});
		const ids = () => runtime.getAvailableSnapshot().map((model) => `${model.provider}/${model.id}`);
		expect(ids()).toEqual(["custom/custom-model"]);
		await runtime.refresh({ allowNetwork: false });
		expect(ids()).toEqual(["custom/custom-model"]);
	});

	it("reads every declaration by default", async () => {
		const runtime = await ModelRuntime.create({
			modelsPath: writeModelsJson(),
			authPath: join(dir, "auth.json"),
			includeDefaultBuiltins: false,
		});
		const ids = runtime.getAvailableSnapshot().map((model) => `${model.provider}/${model.id}`);
		expect(ids.sort()).toEqual(["custom/custom-model", "owned/owned-model"]);
	});
});
