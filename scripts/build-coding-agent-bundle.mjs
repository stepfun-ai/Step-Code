#!/usr/bin/env node

import { chmodSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join, relative } from "node:path";
import { build } from "esbuild";
import { readUsageTelemetryConfig } from "./load-usage-telemetry-config.mjs";
import {
	codingAgentBuildOptions,
	findContainingOutput,
	outputBytes,
	repoRoot,
	validateExternalImports,
} from "./node-bundle-options.mjs";

const codingAgentDir = join(repoRoot, "packages", "coding-agent");
// The process entry moved to the @step-harness/cli app (S3). The bundle's `step`
// entry is that app's compiled main; the `index` library entry stays here. The
// package directory is parameterised so a future move only touches this const.
const appEntryDir = join(repoRoot, "apps", "cli");
const appEntryDistDir = join(appEntryDir, "dist");
const codingAgentDistDir = join(codingAgentDir, "dist");
const bundleDir = join(codingAgentDistDir, "bundle");
const stepBuildDefines = readStepBuildDefines();

function commonBuildOptions() {
	return codingAgentBuildOptions({ defines: stepBuildDefines });
}

/**
 * Embed release identity in the Step bundle. Esbuild does not inherit Bun's
 * compile-time environment substitution, so a Node-installed `step` package
 * would otherwise fall back to the Pi package version (or to a stale runtime
 * environment) after publishing. Keep the defines conditional so local builds
 * still allow explicit runtime overrides.
 */
function readStepBuildDefines() {
	const defines = {};
	const version = process.env.STEPCODE_BUILD_VERSION;
	const channel = process.env.STEPCODE_BUILD_CHANNEL;
	const commit = process.env.STEPCODE_BUILD_COMMIT;
	// When this artifact was produced; a report from a stale install is a
	// different investigation than one from the build that just shipped.
	const buildTime = process.env.STEPCODE_BUILD_TIME;
	const feedbackEndpoint = process.env.STEPCODE_FEEDBACK_ENDPOINT;
	const feedbackBundleEndpoint = process.env.STEPCODE_FEEDBACK_BUNDLE_ENDPOINT;
	const aliases = [
		["STEPCODE_BUILD_VERSION", version],
		["STEPCODE_BUILD_CHANNEL", channel],
		["STEPCODE_BUILD_COMMIT", commit],
		["STEPCODE_BUILD_TIME", buildTime],
		["STEPCODE_FEEDBACK_ENDPOINT", feedbackEndpoint],
		["STEPCODE_FEEDBACK_BUNDLE_ENDPOINT", feedbackBundleEndpoint],
	];
	for (const [name, value] of aliases) {
		if (typeof value === "string" && value.trim()) {
			defines[`process.env.${name}`] = JSON.stringify(value.trim());
		}
	}
	// Usage telemetry: one embedded JSON document from config/usage-telemetry.yaml
	// (or STEPCODE_USAGE_TELEMETRY_CONFIG). Absent in a public build, which then
	// reports nothing.
	const usageTelemetry = readUsageTelemetryConfig();
	if (Object.keys(usageTelemetry).length > 0) {
		defines["process.env.STEPCODE_BUILD_USAGE_TELEMETRY"] = JSON.stringify(JSON.stringify(usageTelemetry));
	}
	return defines;
}

// The bundle's `step` entry is the compiled app. Compile it here (against the
// coding-agent dist produced by build:unbundled) so coding-agent's `build`
// stays self-contained despite the entry now living in the app package. Always
// rebuild rather than trusting a pre-existing dist/main.js: a stale app compile
// from an earlier checkout would otherwise be baked into the bundle.
execFileSync("npm", ["--prefix", appEntryDir, "run", "build"], {
	stdio: "inherit",
	cwd: repoRoot,
	shell: process.platform === "win32",
});

for (const entry of [
	join(appEntryDistDir, "main.js"),
	join(codingAgentDistDir, "index.js"),
	join(codingAgentDistDir, "utils", "image-resize-worker.js"),
]) {
	if (!existsSync(entry)) {
		throw new Error(`Bundle input is missing: ${relative(repoRoot, entry)}. Build the workspace packages first.`);
	}
}

rmSync(bundleDir, { force: true, recursive: true });
mkdirSync(bundleDir, { recursive: true });

const mainResult = await build({
	...commonBuildOptions(),
	entryNames: "[name]",
	entryPoints: {
		step: join(appEntryDistDir, "main.js"),
		index: join(codingAgentDistDir, "index.js"),
	},
	outdir: bundleDir,
	chunkNames: "chunks/[name]-[hash]",
	splitting: true,
});

const imageResizeOutput = findContainingOutput(mainResult.metafile, "packages/coding-agent/dist/utils/image-resize.js");
const activityOutput = findContainingOutput(mainResult.metafile, "packages/coding-agent/dist/step/usage/activity.js");
const sessionIndexOutput = findContainingOutput(mainResult.metafile, "packages/coding-agent/dist/core/session-index/client.js");

// The image-resize worker is reached through a worker URL, so the main bundle
// cannot follow it. Emit a self-contained worker file beside the code that
// resolves it (the image-resize implementation).
const lazyResult = await build({
	...commonBuildOptions(),
	entryNames: "[name]",
	entryPoints: {
		"image-resize-worker": join(codingAgentDistDir, "utils", "image-resize-worker.js"),
	},
	outdir: dirname(imageResizeOutput),
	splitting: false,
});

validateExternalImports([mainResult.metafile, lazyResult.metafile]);
const activityResult = await build({ ...commonBuildOptions(), entryNames: "[name]", entryPoints: { "activity-worker": join(codingAgentDistDir, "step", "usage", "activity-worker.js") }, outdir: dirname(activityOutput), splitting: false });
validateExternalImports([activityResult.metafile]);
// The session index worker owns its SQLite connection; emit it beside the client that resolves its URL.
const sessionIndexResult = await build({
	...commonBuildOptions(),
	entryNames: "[name]",
	entryPoints: {
		"session-index-worker": join(codingAgentDistDir, "core", "session-index", "session-index-worker.js"),
	},
	outdir: dirname(sessionIndexOutput),
	splitting: false,
});
validateExternalImports([sessionIndexResult.metafile]);
chmodSync(join(bundleDir, "step.js"), 0o755);

const files = new Set([...Object.keys(mainResult.metafile.outputs), ...Object.keys(lazyResult.metafile.outputs), ...Object.keys(activityResult.metafile.outputs), ...Object.keys(sessionIndexResult.metafile.outputs)]).size;
const mib = outputBytes([mainResult.metafile, lazyResult.metafile, activityResult.metafile, sessionIndexResult.metafile]) / (1024 * 1024);
console.log(`Built ${relative(repoRoot, bundleDir)} (${files} files, ${mib.toFixed(1)} MiB)`);
