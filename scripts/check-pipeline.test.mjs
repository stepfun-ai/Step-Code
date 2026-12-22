import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { selectStagedGuards } from "./check-staged-guards.mjs";

const root = new URL("../", import.meta.url);
const { scripts } = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));

test("checks run source guards and typecheck before browser smoke", () => {
	assert.equal(scripts.check, "pnpm run check:source && pnpm run check:browser-smoke");
	assert.match(scripts["check:source"], /^biome check/u);
	assert.match(scripts["check:source"], /check:node-mode-selector/u);
	assert.match(scripts["check:source"], /check:public-boundary/u);
	assert.match(scripts["check:source"], /check:no-observability/u);
	assert.match(scripts["check:source"], /tsgo --noEmit$/u);
});

test("workspace declaration build is shared by the offline build", () => {
	assert.match(scripts["build:workspace"], /providers && npm run build:offline/u);
	assert.match(scripts["build:workspace"], /apps\/cli && npm run build$/u);
	assert.equal(scripts["build:offline"], "pnpm run build:workspace");
});

test("staged checks select atomic source guards rather than aggregate phases", () => {
	const guards = selectStagedGuards(scripts);
	assert.ok(guards.includes("check:node-mode-selector"));
	assert.ok(guards.includes("check:public-boundary"));
	assert.ok(guards.includes("check:no-observability"));
	assert.ok(guards.includes("check:config-schema"));
	assert.equal(guards.length, 18);
	assert.ok(guards.every((name) => scripts[name] !== undefined));
	assert.deepEqual(
		selectStagedGuards({
			check: "pnpm run check:source && pnpm run check:browser-smoke",
			"check:source": "biome check --write . && pnpm run check:layer-direction && tsgo --noEmit",
		}),
		["check:layer-direction"],
	);
});
