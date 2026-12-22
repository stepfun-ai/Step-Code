// esbuild settings for the Node bundle of the coding agent (`step` CLI bundle,
// scripts/build-coding-agent-bundle.mjs).

import { isBuiltin } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const aiDir = join(repoRoot, "packages", "providers");

// The bundle is ESM, where CommonJS's `require` and `__dirname` do not exist.
// Bundled CommonJS dependencies (e.g. @larksuiteoapi/node-sdk reads
// `__dirname` while it loads) get them from this banner; `__dirname` is mapped
// through `define` to a uniquely named binding so it cannot collide with a
// dependency's own top-level declaration.
const banner = {
	js: 'import { createRequire as __piCreateRequire } from "node:module"; const require = __piCreateRequire(import.meta.url); const __stepBundleDirname = import.meta.dirname; const __stepBundleFilename = import.meta.filename;',
};

/** Packages a coding-agent bundle may leave as imports; the installed package must provide them. */
export const CODING_AGENT_EXTERNAL_PACKAGES = Object.freeze([
	"@silvia-odwyer/photon-node",
	"jiti",
	// Optional native accelerators. Their callers fall back to JavaScript when absent.
	"bufferutil",
	"utf-8-validate",
	// Optional debug output coloring.
	"supports-color",
]);

const lazyJitiPlugin = {
	name: "lazy-jiti-transform",
	setup(build) {
		build.onResolve({ filter: /^jiti\/static$/ }, () => ({
			namespace: "lazy-jiti",
			path: "jiti/static",
		}));
		build.onLoad({ filter: /.*/, namespace: "lazy-jiti" }, () => ({
			contents: `
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
let createJitiImpl;

export function createJiti(...args) {
	createJitiImpl ??= require("jiti").createJiti;
	return createJitiImpl(...args);
}
`,
			loader: "js",
		}));
	},
};

const httpsProxyAgentNamedExportPlugin = {
	name: "https-proxy-agent-named-export",
	setup(build) {
		build.onResolve({ filter: /^https-proxy-agent$/ }, (args) => {
			if (args.kind !== "dynamic-import") return undefined;
			return {
				namespace: "https-proxy-agent-named-export",
				path: args.path,
			};
		});
		build.onLoad(
			{
				filter: /^https-proxy-agent$/,
				namespace: "https-proxy-agent-named-export",
			},
			() => ({
				contents: 'export { HttpsProxyAgent } from "https-proxy-agent";',
				loader: "js",
				resolveDir: aiDir,
			}),
		);
	},
};

/**
 * esbuild options for a coding-agent bundle. `defines` adds compile-time
 * replacements (the CLI embeds its release identity); `external` names
 * packages left as imports beyond photon-node.
 */
export function codingAgentBuildOptions({ defines = {}, external = [] } = {}) {
	return {
		absWorkingDir: repoRoot,
		banner,
		bundle: true,
		define: {
			STEP_BUNDLED_NODE: "true",
			__dirname: "__stepBundleDirname",
			__filename: "__stepBundleFilename",
			...defines,
		},
		external: ["@silvia-odwyer/photon-node", ...external],
		format: "esm",
		legalComments: "none",
		logLevel: "warning",
		metafile: true,
		minifySyntax: true,
		minifyWhitespace: true,
		platform: "node",
		// The source uses jiti/static so Bun embeds its Babel transform. The Node
		// package replaces it with a synchronous lazy require so jiti loads only
		// when importing an extension; Babel remains deferred until a cache miss
		// needs transformation.
		plugins: [lazyJitiPlugin, httpsProxyAgentNamedExportPlugin],
		sourcemap: false,
		target: "node22.19",
		// Do not apply the monorepo's source-oriented path aliases while bundling
		// compiled output. Release builds must resolve the same package entries as
		// an installed npm package.
		tsconfigRaw: { compilerOptions: {} },
	};
}

/** Throws when a bundle imports a package outside `allowed` (Node built-ins are always allowed). */
export function validateExternalImports(metafiles, allowed = CODING_AGENT_EXTERNAL_PACKAGES) {
	const allowedSet = new Set(allowed);
	const unexpected = new Set();
	for (const metafile of metafiles) {
		for (const input of Object.values(metafile.inputs)) {
			for (const imported of input.imports) {
				if (!imported.external || isBuiltin(imported.path) || allowedSet.has(imported.path)) {
					continue;
				}
				unexpected.add(imported.path);
			}
		}
	}
	if (unexpected.size > 0) {
		throw new Error(`Bundle left unexpected external imports: ${Array.from(unexpected).sort().join(", ")}`);
	}
}

/**
 * The output file that contains `inputSuffix`: a worker resolved through
 * `new URL("./x-worker.js", import.meta.url)` must be emitted beside it.
 */
export function findContainingOutput(metafile, inputSuffix) {
	const normalizedSuffix = inputSuffix.replaceAll("\\", "/");
	for (const [outputPath, output] of Object.entries(metafile.outputs)) {
		if (Object.keys(output.inputs).some((inputPath) => inputPath.replaceAll("\\", "/").endsWith(normalizedSuffix))) {
			return resolve(repoRoot, outputPath);
		}
	}
	throw new Error(`Could not locate bundled output containing ${inputSuffix}`);
}

/** Total bytes of the outputs of `metafiles`. */
export function outputBytes(metafiles) {
	return metafiles.reduce(
		(total, metafile) => total + Object.values(metafile.outputs).reduce((subtotal, output) => subtotal + output.bytes, 0),
		0,
	);
}
