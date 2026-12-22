#!/usr/bin/env node

// Electron Node-mode selector gate.
//
// `ELECTRON_RUN_AS_NODE` says how *this* process was launched. A child that
// inherits it is started the same way, and that is wrong for almost every child:
// a launcher (`open`, `xdg-open`, `explorer.exe`) hands it to the application it
// starts, so an Electron editor starts as Node, finds no script and exits; a shell
// hands it to every command the model runs.
//
// The default for a child is `childEnvironment()` and the few children that really
// need Node mode ask for it with `nodeModeEnvironment()`. This gate enforces that
// rule where it is mechanically checkable:
//
//   1. The selector may only be named in code in the allowlisted files below.
//   2. A spawn of our own binary (`process.execPath`) must pass a safe explicit
//      environment. It is the one child whose correctness depends on the selector.
//   3. A spawn of a desktop launcher (`open`, `xdg-open`, `explorer.exe`,
//      `rundll32`, `cmd`, PowerShell) must pass a safe explicit environment.
//   4. Every runtime spawn/exec must pass a safe explicit environment.
//   5. An explicit environment must not be `process.env`, a spread of it, or a
//      conditional value that can fall back to an inherited environment.
//
// The gate parses TypeScript/JavaScript with the repository's TypeScript compiler.
// It is still not a universal child-environment boundary: a wrapper that takes the
// command and options from its caller can hide a spawn, and an identifier can hide
// an unsafe environment. The runtime default therefore belongs in the shared spawn
// wrapper; this gate prevents direct escapes from reintroducing the regression.
//
// Test files and examples are out of scope: tests assert on the name on purpose,
// and examples must use the same explicit environment helpers as production code.
//
// Zone: packages/*/src, apps/*/src, apps/*/scripts, scripts.
// Run:  node scripts/check-node-mode-selector.mjs
//       node scripts/check-node-mode-selector.mjs --self-test

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDirectory, "..");

const SELECTOR = "ELECTRON_RUN_AS_NODE";
const SPAWN_FAMILY = new Set(["spawn", "spawnSync", "exec", "execFile", "execFileSync", "execSync", "fork"]);
const CHILD_PROCESS_MODULES = new Set(["node:child_process", "child_process"]);
const CROSS_SPAWN_MODULE = "cross-spawn";

/** Files that may name the selector in code, each for one reason. */
const ALLOWED = new Set([
	"packages/agent-core/src/harness/env/child-environment.ts",
	"apps/desktop/src/server-host.ts",
	"apps/desktop/src/node-environment.ts",
	"apps/cli/src/bootstrap/environment.ts",
	"apps/web/src/bootstrap.ts",
	"scripts/check-node-mode-selector.mjs",
]);

/** Launchers that pass their environment on to the application they open. */
const LAUNCHERS = new Set([
	"open",
	"xdg-open",
	"explorer.exe",
	"rundll32",
	"rundll32.exe",
	"cmd",
	"cmd.exe",
	"powershell",
	"powershell.exe",
	"pwsh",
	"pwsh.exe",
	"sh",
	"bash",
	"zsh",
	"fish",
	"dash",
	"ksh",
	"ash",
	"osascript",
]);

/** Files exempt from spawn environment rules because the TUI cannot import the helper. */
const DYNAMIC_COMMAND_ALLOWED = new Set(["packages/tui/src/autocomplete.ts", "packages/tui/src/terminal-image.ts"]);

/** The shared wrapper owns the default and must be able to forward an explicit environment. */
const SPAWN_BOUNDARY_FILES = new Set(["packages/coding-agent/src/utils/child-process.ts"]);

function normalize(path) {
	return path.replace(/\\/g, "/");
}

function isRuntimeSource(repoRelPath) {
	return /^(?:packages|apps)\/[^/]+\/src\//u.test(normalize(repoRelPath));
}

function isTestFile(repoRelPath) {
	const path = normalize(repoRelPath);
	return /(?:^|\/)test\//u.test(path) || /\.(?:test|spec)\.[cm]?(?:ts|js)x?$/u.test(path);
}

function scriptKind(path) {
	if (path.endsWith(".tsx")) return ts.ScriptKind.TSX;
	if (path.endsWith(".jsx")) return ts.ScriptKind.JSX;
	if (path.endsWith(".mts")) return ts.ScriptKind.TS;
	if (path.endsWith(".cts")) return ts.ScriptKind.TS;
	if (path.endsWith(".mjs") || path.endsWith(".cjs")) return ts.ScriptKind.JS;
	if (path.endsWith(".ts")) return ts.ScriptKind.TS;
	return ts.ScriptKind.JS;
}

function unwrapTransparent(node) {
	while (
		ts.isParenthesizedExpression(node) ||
		ts.isAsExpression(node) ||
		ts.isTypeAssertionExpression(node) ||
		ts.isNonNullExpression(node) ||
		ts.isSatisfiesExpression(node) ||
		ts.isAwaitExpression(node)
	) {
		node = node.expression;
	}
	return node;
}

function isChildProcessModule(node) {
	return ts.isStringLiteralLike(node) && CHILD_PROCESS_MODULES.has(node.text);
}

function isRequireChildProcess(node) {
	node = unwrapTransparent(node);
	if (!ts.isCallExpression(node) || node.arguments.length !== 1) return false;
	if (ts.isIdentifier(node.expression) && node.expression.text === "require") {
		return isChildProcessModule(node.arguments[0]);
	}
	return (
		ts.isCallExpression(node.expression) &&
		ts.isIdentifier(node.expression.expression) &&
		node.expression.expression.text === "createRequire" &&
		isChildProcessModule(node.arguments[0])
	);
}

function isCrossSpawnModule(node) {
	return ts.isStringLiteralLike(node) && node.text === CROSS_SPAWN_MODULE;
}

function isCrossSpawnRequire(node) {
	node = unwrapTransparent(node);
	if (!ts.isCallExpression(node) || node.arguments.length !== 1) return false;
	if (ts.isIdentifier(node.expression) && node.expression.text === "require") return isCrossSpawnModule(node.arguments[0]);
	return (
		ts.isCallExpression(node.expression) &&
		ts.isIdentifier(node.expression.expression) &&
		node.expression.expression.text === "createRequire" &&
		isCrossSpawnModule(node.arguments[0])
	);
}

function isDynamicImportChildProcess(node) {
	node = unwrapTransparent(node);
	return (
		ts.isCallExpression(node) &&
		node.expression.kind === ts.SyntaxKind.ImportKeyword &&
		node.arguments.length === 1 &&
		isChildProcessModule(node.arguments[0])
	);
}

function isPromisifySpawn(node, aliases, namespaces, sourceFile) {
	if (!ts.isCallExpression(node) || node.arguments.length !== 1) return false;
	const expression = node.expression;
	const isPromisify =
		(ts.isIdentifier(expression) && expression.text === "promisify") ||
		(ts.isPropertyAccessExpression(expression) && expression.name.text === "promisify");
	return isPromisify && isSpawnReference(node.arguments[0], aliases, namespaces, sourceFile);
}

function isBoundSpawn(node, aliases, namespaces, sourceFile) {
	return (
		ts.isCallExpression(node) &&
		ts.isPropertyAccessExpression(node.expression) &&
		node.expression.name.text === "bind" &&
		isSpawnReference(node.expression.expression, aliases, namespaces, sourceFile)
	);
}

function execSpawnKind(node, aliases, namespaces, sourceFile, execAliases) {
	node = unwrapTransparent(node);
	if (ts.isIdentifier(node)) {
		if (node.text === "exec" || node.text === "execSync") return node.text;
		return execAliases.get(node.text) ?? null;
	}
	if (ts.isPropertyAccessExpression(node)) {
		return node.name.text === "exec" || node.name.text === "execSync" ? node.name.text : null;
	}
	if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
		return node.argumentExpression.text === "exec" || node.argumentExpression.text === "execSync"
			? node.argumentExpression.text
			: null;
	}
	if (ts.isCallExpression(node)) {
		const isPromisify =
			(ts.isIdentifier(node.expression) && node.expression.text === "promisify") ||
			(ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "promisify");
		if (isPromisify && node.arguments[0]) {
			return execSpawnKind(node.arguments[0], aliases, namespaces, sourceFile, execAliases);
		}
		if (
			ts.isPropertyAccessExpression(node.expression) &&
			node.expression.name.text === "bind" &&
			isSpawnReference(node.expression.expression, aliases, namespaces, sourceFile)
		) {
			return execSpawnKind(node.expression.expression, aliases, namespaces, sourceFile, execAliases);
		}
	}
	return null;
}

function isSpawnReference(node, aliases, namespaces, sourceFile) {
	node = unwrapTransparent(node);
	if (ts.isIdentifier(node)) return SPAWN_FAMILY.has(node.text) || aliases.has(node.text);
	if (ts.isPropertyAccessExpression(node)) {
		if (!SPAWN_FAMILY.has(node.name.text)) return false;
		const owner = unwrapTransparent(node.expression);
		return (
			namespaces.has(owner.getText(sourceFile)) ||
			isRequireChildProcess(owner) ||
			isDynamicImportChildProcess(owner)
		);
	}
	if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
		if (!SPAWN_FAMILY.has(node.argumentExpression.text)) return false;
		const owner = unwrapTransparent(node.expression);
		const ownerText = owner.getText(sourceFile);
		return (
			namespaces.has(ownerText) ||
			ownerText === "child_process" ||
			ownerText === "nodeChildProcess" ||
			isRequireChildProcess(owner) ||
			isDynamicImportChildProcess(owner)
		);
	}
	return false;
}

function collectSpawnAliases(sourceFile) {
	const aliases = new Set();
	const namespaces = new Set();
	const execAliases = new Map();
	let changed = true;
	const addAlias = (name, execKind = null) => {
		if (!aliases.has(name)) {
			aliases.add(name);
			changed = true;
		}
		if (execKind && execAliases.get(name) !== execKind) {
			execAliases.set(name, execKind);
			changed = true;
		}
	};
	const addNamespace = (name) => {
		if (namespaces.has(name)) return;
		namespaces.add(name);
		changed = true;
	};
	const isSpawnValue = (node) =>
		isSpawnReference(node, aliases, namespaces, sourceFile) ||
		isPromisifySpawn(node, aliases, namespaces, sourceFile) ||
		isBoundSpawn(node, aliases, namespaces, sourceFile);

	while (changed) {
		changed = false;
		const visit = (node) => {
			if (ts.isImportDeclaration(node) && isChildProcessModule(node.moduleSpecifier)) {
				const clause = node.importClause;
				if (clause?.name) addNamespace(clause.name.text);
				const bindings = clause?.namedBindings;
				if (bindings && ts.isNamespaceImport(bindings)) addNamespace(bindings.name.text);
				if (bindings && ts.isNamedImports(bindings)) {
					for (const element of bindings.elements) {
						const imported = element.propertyName?.text ?? element.name.text;
						if (SPAWN_FAMILY.has(imported)) {
							addAlias(element.name.text, imported === "exec" || imported === "execSync" ? imported : null);
						}
					}
				}
			}
			if (ts.isImportDeclaration(node) && isCrossSpawnModule(node.moduleSpecifier)) {
				const clause = node.importClause;
				if (clause?.name) {
					addAlias(clause.name.text);
					addNamespace(clause.name.text);
				}
				const bindings = clause?.namedBindings;
				if (bindings && ts.isNamespaceImport(bindings)) addNamespace(bindings.name.text);
				if (bindings && ts.isNamedImports(bindings)) {
					for (const element of bindings.elements) addAlias(element.name.text);
				}
			}
			if (ts.isVariableDeclaration(node) && node.initializer) {
				if (isRequireChildProcess(node.initializer) || isDynamicImportChildProcess(node.initializer)) {
					if (ts.isIdentifier(node.name)) addNamespace(node.name.text);
				}
				if (isCrossSpawnRequire(node.initializer) && ts.isIdentifier(node.name)) {
					addAlias(node.name.text);
					addNamespace(node.name.text);
				}
				if (
					ts.isObjectBindingPattern(node.name) &&
					(isRequireChildProcess(node.initializer) || isDynamicImportChildProcess(node.initializer))
				) {
					for (const element of node.name.elements) {
						const imported = element.propertyName && ts.isIdentifier(element.propertyName) ? element.propertyName.text : undefined;
						if (imported && SPAWN_FAMILY.has(imported) && ts.isIdentifier(element.name)) addAlias(element.name.text);
					}
				}
				if (ts.isIdentifier(node.name) && isSpawnValue(node.initializer)) {
					addAlias(node.name.text, execSpawnKind(node.initializer, aliases, namespaces, sourceFile, execAliases));
				}
			}
			if (
				ts.isBinaryExpression(node) &&
				node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
				ts.isIdentifier(node.left) &&
				isSpawnValue(node.right)
			) {
				addAlias(node.left.text, execSpawnKind(node.right, aliases, namespaces, sourceFile, execAliases));
			}
			if (ts.isParameter(node) && node.initializer && ts.isIdentifier(node.name) && isSpawnValue(node.initializer)) {
				addAlias(node.name.text, execSpawnKind(node.initializer, aliases, namespaces, sourceFile, execAliases));
			}
			ts.forEachChild(node, visit);
		};
		visit(sourceFile);
	}
	return { aliases, namespaces, execAliases };
}

function calledSpawn(node, aliases, namespaces, execAliases, sourceFile) {
	if (!ts.isCallExpression(node)) return null;
	let expression = node.expression;
	let args = node.arguments;
	if (
		ts.isPropertyAccessExpression(expression) &&
		(expression.name.text === "call" || expression.name.text === "apply")
	) {
		expression = expression.expression;
		args = args.slice(1);
	}
	if (ts.isIdentifier(expression)) {
		if (SPAWN_FAMILY.has(expression.text)) return { name: expression.text, args };
		if (aliases.has(expression.text)) return { name: execAliases.get(expression.text) ?? expression.text, args };
		return null;
	}
	if (ts.isPropertyAccessExpression(expression)) {
		const ownerNode = unwrapTransparent(expression.expression);
		const owner = ownerNode.getText(sourceFile);
		if (namespaces.has(owner) && SPAWN_FAMILY.has(expression.name.text)) {
			return { name: expression.name.text, args };
		}
		if ((aliases.has(owner) || namespaces.has(owner)) && expression.name.text === "sync") {
			return { name: "spawnSync", args };
		}
		if (
			(owner === "child_process" ||
				owner === "nodeChildProcess" ||
				isRequireChildProcess(ownerNode) ||
				isDynamicImportChildProcess(ownerNode)) &&
			SPAWN_FAMILY.has(expression.name.text)
		) {
			return { name: expression.name.text, args };
		}
		return null;
	}
	if (ts.isElementAccessExpression(expression) && ts.isStringLiteralLike(expression.argumentExpression)) {
		const ownerNode = unwrapTransparent(expression.expression);
		const owner = ownerNode.getText(sourceFile);
		if (
			SPAWN_FAMILY.has(expression.argumentExpression.text) &&
			(namespaces.has(owner) ||
				owner === "child_process" ||
				owner === "nodeChildProcess" ||
				isRequireChildProcess(ownerNode) ||
				isDynamicImportChildProcess(ownerNode))
		) {
			return { name: expression.argumentExpression.text, args };
		}
	}
	return null;
}

function isProcessObject(node) {
	if (ts.isIdentifier(node)) return node.text === "process";
	if (ts.isPropertyAccessExpression(node)) {
		return (
			ts.isIdentifier(node.expression) &&
			(node.expression.text === "global" || node.expression.text === "globalThis") &&
			node.name.text === "process"
		);
	}
	if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
		return (
			ts.isIdentifier(node.expression) &&
			(node.expression.text === "global" || node.expression.text === "globalThis") &&
			node.argumentExpression.text === "process"
		);
	}
	return false;
}

function isProcessProperty(node, property) {
	if (ts.isPropertyAccessExpression(node)) {
		return isProcessObject(node.expression) && node.name.text === property;
	}
	if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
		return isProcessObject(node.expression) && node.argumentExpression.text === property;
	}
	return false;
}

function referencesProcessEnv(node) {
	if (isProcessProperty(node, "env")) return true;
	if (
		(ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
		isProcessProperty(node.expression, "env")
	) {
		return false;
	}
	let found = false;
	ts.forEachChild(node, (child) => {
		if (!found && referencesProcessEnv(child)) found = true;
	});
	return found;
}

function isEnvProperty(node) {
	node = unwrapTransparent(node);
	if (ts.isPropertyAccessExpression(node)) return node.name.text === "env";
	if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
		return node.argumentExpression.text === "env";
	}
	return false;
}

function isSafeEnvValue(node, envBindings) {
	node = unwrapTransparent(node);
	if (ts.isIdentifier(node)) {
		if (node.text === "undefined") return false;
		return envBindings.get(node.text) === "safe";
	}
	if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
		if (isProcessProperty(node, "env") || isEnvProperty(node)) return false;
		return true;
	}
	if (ts.isObjectLiteralExpression(node)) {
		return node.properties.every((property) => !ts.isSpreadAssignment(property) || isSafeEnvValue(property.expression, envBindings));
	}
	if (ts.isConditionalExpression(node)) {
		return isSafeEnvValue(node.whenTrue, envBindings) && isSafeEnvValue(node.whenFalse, envBindings);
	}
	if (
		ts.isBinaryExpression(node) &&
		(node.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
			node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
			node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)
	) {
		return isSafeEnvValue(node.left, envBindings) && isSafeEnvValue(node.right, envBindings);
	}
	if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.CommaToken) {
		return isSafeEnvValue(node.right, envBindings);
	}
	if (ts.isCallExpression(node)) {
		const name = ts.isIdentifier(node.expression)
			? node.expression.text
			: ts.isPropertyAccessExpression(node.expression)
				? node.expression.name.text
				: null;
		if (
			name === "childEnvironment" ||
			name === "nodeModeEnvironment" ||
			name === "buildSubagentChildEnv" ||
			name === "terminalHelperEnvironment"
		) {
			return true;
		}
		if (referencesProcessEnv(node)) return false;
		return node.arguments.some((argument) => isSafeEnvValue(argument, envBindings));
	}
	if (ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) return false;
	if (
		node.kind === ts.SyntaxKind.TrueKeyword ||
		node.kind === ts.SyntaxKind.FalseKeyword ||
		node.kind === ts.SyntaxKind.NullKeyword
	) {
		return false;
	}
	if (ts.isVoidExpression(node) || ts.isArrayLiteralExpression(node)) return false;
	return false;
}

/**
 * How an options bag treats `env`, using the same rules as an inline literal:
 * `safe` passes a sanitized environment on, `unsafe` names one that must not be
 * inherited, `none` has no `env` at all, and `unknown` is not a literal we can
 * read. The last assignment wins, matching how the values reach the spawn.
 */
function optionsState(expression, envBindings) {
	if (!expression) return "unknown";
	const bag = unwrapTransparent(expression);
	if (!ts.isObjectLiteralExpression(bag)) return "unknown";
	let found = false;
	for (const property of bag.properties) {
		if (ts.isSpreadAssignment(property)) {
			if (!isSafeEnvValue(property.expression, envBindings)) return "unsafe";
			continue;
		}
		if (ts.isShorthandPropertyAssignment(property) && property.name.text === "env") {
			if (envBindings.get("env") !== "safe") return "unsafe";
			found = true;
		}
		if (ts.isPropertyAssignment(property) && propertyName(property.name, bag.getSourceFile()) === "env") {
			if (!isSafeEnvValue(property.initializer, envBindings)) return "unsafe";
			found = true;
		}
	}
	return found ? "safe" : "none";
}

function collectBindings(sourceFile) {
	const finalExpressions = new Map();
	const record = (name, expression) => {
		if (name) finalExpressions.set(name, expression);
	};
	const visit = (node) => {
		if (ts.isParameter(node) && ts.isIdentifier(node.name) && node.initializer) {
			record(node.name.text, node.initializer);
		}
		if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) record(node.name.text, node.initializer);
		if (
			ts.isBinaryExpression(node) &&
			node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
			ts.isIdentifier(node.left)
		) {
			record(node.left.text, node.right);
		}
		ts.forEachChild(node, visit);
	};
	visit(sourceFile);

	const envBindings = new Map();
	for (const [name, expression] of finalExpressions) {
		envBindings.set(name, expression && isSafeEnvValue(expression, envBindings) ? "safe" : "unsafe");
	}
	let changed = true;
	while (changed) {
		changed = false;
		for (const [name, expression] of finalExpressions) {
			if (envBindings.get(name) === "safe" || !expression) continue;
			if (isSafeEnvValue(expression, envBindings)) {
				envBindings.set(name, "safe");
				changed = true;
			}
		}
	}

	const optionBindings = new Map();
	for (const [name, expression] of finalExpressions) optionBindings.set(name, optionsState(expression, envBindings));
	return { envBindings, optionBindings };
}

function propertyName(node, sourceFile) {
	if (ts.isIdentifier(node) || ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) return node.text;
	return node.getText(sourceFile).replace(/^['"]|['"]$/gu, "");
}

function hasSafeEnvironment(options, envBindings, optionBindings) {
	if (!options) return false;
	const node = unwrapTransparent(options);
	if (ts.isIdentifier(node)) return optionBindings.get(node.text) === "safe";
	return optionsState(node, envBindings) === "safe";
}

function optionsArgument(args, spawnName) {
	if (spawnName === "exec" || spawnName === "execSync") {
		const options = args[1];
		return options && ts.isFunctionExpression(options) ? undefined : options;
	}
	if (args.length >= 3) return args[2];
	if (args.length >= 2 && !ts.isArrayLiteralExpression(args[1])) return args[1];
	return undefined;
}

function usesShell(options) {
	if (!options || !ts.isObjectLiteralExpression(options)) return false;
	return options.properties.some(
		(property) =>
			ts.isPropertyAssignment(property) &&
			propertyName(property.name, options.getSourceFile()) === "shell" &&
			property.initializer.kind === ts.SyntaxKind.TrueKeyword,
	);
}

function hasExplicitlyUnsafeEnvironment(options, envBindings, optionBindings) {
	if (!options) return false;
	const node = unwrapTransparent(options);
	if (ts.isIdentifier(node)) return optionBindings.get(node.text) === "unsafe";
	return optionsState(node, envBindings) === "unsafe";
}

function commandRisk(command) {
	if (!command) return "computed";
	if (ts.isStringLiteral(command)) {
		const value = command.text;
		const name = win32.basename(value).toLowerCase();
		return LAUNCHERS.has(name) ? "launcher" : "literal";
	}
	if (isProcessProperty(command, "execPath")) return "execPath";
	return "computed";
}

function selectorLines(sourceFile, repoRelPath) {
	if (ALLOWED.has(normalize(repoRelPath))) return [];
	const lines = new Set();
	const visit = (node) => {
		if (ts.isIdentifier(node) && node.text.toUpperCase() === SELECTOR) {
			lines.add(sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1);
		} else if (ts.isStringLiteralLike(node) && node.text.toUpperCase().includes(SELECTOR)) {
			lines.add(sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1);
		} else if (ts.isRegularExpressionLiteral(node) && node.text.toUpperCase().includes(SELECTOR)) {
			lines.add(sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1);
		} else if (ts.isTemplateExpression(node) && node.getText(sourceFile).toUpperCase().includes(SELECTOR)) {
			lines.add(sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1);
		}
		ts.forEachChild(node, visit);
	};
	visit(sourceFile);
	return [...lines].sort((a, b) => a - b);
}

/** The single decision function: repository-relative path plus text in, violations out. */
export function analyzeFile(repoRelPath, text) {
	const path = normalize(repoRelPath);
	if (isTestFile(path)) return [];
	const violations = [];
	const sourceFile = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, scriptKind(path));

	for (const line of selectorLines(sourceFile, path)) {
		violations.push(
			`${path}:${line}: names ELECTRON_RUN_AS_NODE in code — start the child from childEnvironment() (or nodeModeEnvironment() when it must run as Node) instead`,
		);
	}

	if (!isRuntimeSource(path) || SPAWN_BOUNDARY_FILES.has(path)) return violations;
	const { aliases, namespaces, execAliases } = collectSpawnAliases(sourceFile);
	const { envBindings, optionBindings } = collectBindings(sourceFile);
	const visit = (node) => {
		const spawn = calledSpawn(node, aliases, namespaces, execAliases, sourceFile);
		if (spawn) {
			const options = optionsArgument(spawn.args, spawn.name);
			const safe = hasSafeEnvironment(options, envBindings, optionBindings);
			const risk =
				spawn.name === "exec" || spawn.name === "execSync" || usesShell(options)
					? "shell"
					: commandRisk(spawn.args[0]);
			const explicitlyUnsafe = hasExplicitlyUnsafeEnvironment(options, envBindings, optionBindings);
			if (explicitlyUnsafe || (!safe && !DYNAMIC_COMMAND_ALLOWED.has(path))) {
				const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
				if (risk === "execPath") {
					violations.push(
						`${path}:${line}: spawns process.execPath without a safe explicit environment — decide Node mode here with nodeModeEnvironment() or childEnvironment()`,
					);
				} else if (risk === "launcher") {
					violations.push(
						`${path}:${line}: spawns a launcher without a safe explicit environment — pass childEnvironment() so the launched application does not inherit Node mode`,
					);
				} else if (risk === "shell") {
					violations.push(
						`${path}:${line}: spawns a shell without a safe explicit environment — pass childEnvironment()`,
					);
				} else {
					violations.push(
						`${path}:${line}: spawns a computed command without a safe explicit environment — pass childEnvironment()`,
					);
				}
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(sourceFile);
	return violations;
}

// --- filesystem ----------------------------------------------------------------------

function collectSourceFiles(absoluteDir) {
	const files = [];
	const walk = (dir) => {
		if (!existsSync(dir)) return;
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				if (entry.name !== "node_modules" && entry.name !== "dist" && entry.name !== "release") walk(full);
			} else if (/\.[cm]?(?:ts|js)x?$/u.test(entry.name) && !entry.name.endsWith(".d.ts")) {
				files.push(full);
			}
		}
	};
	walk(absoluteDir);
	return files;
}

function sourceDirectories() {
	const directories = [];
	for (const root of ["packages", "apps", "scripts"]) {
		if (root === "scripts") {
			directories.push(join(repoRoot, "scripts"));
			continue;
		}
		const rootDir = join(repoRoot, root);
		if (!existsSync(rootDir)) continue;
		for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			directories.push(join(rootDir, entry.name, "src"), join(rootDir, entry.name, "scripts"));
		}
	}
	return directories;
}

function runReal() {
	const violations = [];
	for (const directory of sourceDirectories()) {
		for (const file of collectSourceFiles(directory)) {
			for (const violation of analyzeFile(relative(repoRoot, file), readFileSync(file, "utf8"))) {
				violations.push(violation);
			}
		}
	}
	if (violations.length > 0) {
		console.error("node-mode-selector check failed:");
		for (const violation of violations) console.error(`  ${violation}`);
		process.exit(1);
	}
	console.log("node-mode-selector check passed.");
}

// --- self-test -----------------------------------------------------------------------

function runSelfTest() {
	const failures = [];
	for (const allowed of ALLOWED) {
		const app = allowed.match(/^apps\/([^/]+)\//u)?.[1];
		if ((app === "desktop" || app === "web") && !existsSync(join(repoRoot, "apps", app))) continue;
		if (!existsSync(join(repoRoot, allowed))) failures.push(`allowlisted file is missing: ${allowed}`);
	}
	const expectClean = (path, text) => {
		const violations = analyzeFile(path, text);
		if (violations.length > 0) failures.push(`expected clean: ${path} :: ${text} :: ${violations.join(" | ")}`);
	};
	const expectViolation = (path, text) => {
		const violations = analyzeFile(path, text);
		if (violations.length === 0) failures.push(`expected violation: ${path} :: ${text}`);
	};

	expectClean(
		"packages/agent-core/src/harness/env/child-environment.ts",
		'export const ELECTRON_NODE_MODE_VARIABLE = "ELECTRON_RUN_AS_NODE";',
	);
	expectClean("apps/desktop/src/server-host.ts", 'environment.ELECTRON_RUN_AS_NODE = "1";');
	expectClean("apps/cli/src/bootstrap/environment.ts", 'delete process.env[name]; // ELECTRON_RUN_AS_NODE');
	expectClean("apps/web/src/bootstrap.ts", "// starts it as Electron's Node (`ELECTRON_RUN_AS_NODE=1`).");
	expectClean("apps/web/test/open-folder.test.ts", 'process.env.ELECTRON_RUN_AS_NODE = "1";');
	expectClean("apps/cli/src/ui/external-editor.ts", 'const x = 1; // ELECTRON_RUN_AS_NODE is discussed below');
	expectClean(
		"apps/web/src/terminal.ts",
		'const child = spawn(process.execPath, [worker], { env: nodeModeEnvironment(process.env) });',
	);
	expectClean(
		"apps/cli/src/terminal.ts",
		"const env = terminalHelperEnvironment(process.env); spawn(process.execPath, [worker], { env });",
	);
	expectClean("apps/web/src/open-folder.ts", 'run("open", [file], { env: childEnvironment() });');
	expectClean(
		"packages/agent-core/src/harness/env/nodejs.ts",
		'const env = childEnvironment(); spawn(command, args, { env, stdio: "ignore" });',
	);
	expectClean("packages/coding-agent/src/core/exec.ts", 'spawn(command, args, { env: { ...childEnvironment() } });');
	expectClean(
		"packages/coding-agent/src/core/exec.ts",
		'spawn(command, args, { env: { ...childEnvironment(process.env) } });',
	);
	expectClean(
		"apps/cli/src/ui/external-editor.ts",
		'spawn.call(null, editor, args, { env: childEnvironment() });',
	);
	expectClean("packages/coding-agent/src/core/exec.ts", 'exec("echo ok", { env: childEnvironment() });');
	expectClean(
		"packages/coding-agent/src/core/exec.ts",
		'const options = { env: childEnvironment() }; execSync("echo ok", options);',
	);
	expectViolation(
		"packages/coding-agent/src/core/exec.ts",
		'const options = { stdio: "ignore" }; spawn(process.execPath, ["-e", "x"], options);',
	);
	expectViolation(
		"apps/cli/src/ui/external-editor.ts",
		'const options = { env: process.env, stdio: "ignore" }; spawn(editor, args, options);',
	);
	expectViolation(
		"apps/cli/src/ui/external-editor.ts",
		'let options; options = { stdio: "ignore" }; spawn(editor, args, options);',
	);
	expectViolation("packages/coding-agent/src/modes/completion-check.ts", 'spawn("git", ["status"], { stdio: "ignore" });');
	expectClean(
		"packages/coding-agent/src/modes/completion-check.ts",
		'spawn("git", ["status"], { stdio: "ignore", env: childEnvironment() });',
	);
	expectClean("packages/coding-agent/src/utils/parent-death-guard.ts", 'const SOURCE = `spawn(process.execPath, ["-e"]);`;');
	expectClean(
		"packages/agent-core/src/harness/session/types.ts",
		"interface Session { fork(source: TMetadata, options: ForkOptions): Promise<Session<TMetadata>>; }",
	);
	expectClean("packages/agent-core/src/harness/session/jsonl/repo.ts", "async function fork(source, options) {}");
	expectClean("apps/web/src/open-folder.ts", 'const r = /[//]/; run("open", [file], { env: childEnvironment() });');

	expectViolation("apps/web/src/terminal.ts", 'const label = `mode=${process.env.ELECTRON_RUN_AS_NODE}`;');
	expectViolation("apps/web/src/open-folder.ts", 'env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }');
	expectViolation("apps/web/src/terminal.ts", 'const env = { electron_run_as_node: "1" };');
	expectViolation("apps/web/src/terminal.ts", "const selector = /ELECTRON_RUN_AS_NODE/;");
	expectViolation("packages/coding-agent/src/utils/shell.ts", 'if (process.env.ELECTRON_RUN_AS_NODE) return;');
	expectViolation(
		"packages/coding-agent/src/features/subagent/rpc-adapter.ts",
		'spawn(process.execPath, args, { stdio: "pipe" });',
	);
	expectViolation("apps/web/src/open-folder.ts", 'spawn("open", [file], { stdio: "ignore", detached: true });');
	expectViolation("apps/web/src/open-folder.ts", 'spawn("cmd", ["/c", "start"], { stdio: "ignore" });');
	expectViolation("apps/web/src/open-folder.ts", 'spawn("C:\\\\Windows\\\\explorer.exe", [file], { stdio: "ignore" });');
	expectViolation("apps/cli/src/ui/external-editor.ts", 'spawn(editor, args, { env: undefined, stdio: "inherit" });');
	expectViolation("apps/cli/src/ui/external-editor.ts", 'spawn(editor, args, { env: void 0, stdio: "inherit" });');
	expectViolation("apps/cli/src/ui/external-editor.ts", 'spawn(editor, args, { env: null, stdio: "inherit" });');
	expectViolation("apps/cli/src/ui/external-editor.ts", 'spawn(editor, args, { env: false, stdio: "inherit" });');
	expectViolation("apps/cli/src/ui/external-editor.ts", 'spawn(editor, args, { env: process.env, stdio: "inherit" });');
	expectViolation(
		"apps/cli/src/ui/external-editor.ts",
		'spawn(editor, args, { env: process.env as NodeJS.ProcessEnv, stdio: "inherit" });',
	);
	expectViolation(
		"apps/cli/src/ui/external-editor.ts",
		'spawn(editor, args, { env: process.env!, stdio: "inherit" });',
	);
	expectViolation(
		"apps/cli/src/ui/external-editor.ts",
		'spawn(editor, args, { env: process.env satisfies NodeJS.ProcessEnv, stdio: "inherit" });',
	);
	expectViolation(
		"apps/cli/src/ui/external-editor.ts",
		'spawn(editor, args, { env: childEnvironment() && process.env, stdio: "inherit" });',
	);
	expectViolation(
		"apps/cli/src/ui/external-editor.ts",
		'const env = process.env; spawn(editor, args, { env, stdio: "inherit" });',
	);
	expectViolation(
		"apps/cli/src/ui/external-editor.ts",
		'spawn(editor, args, { env: cfg.env, stdio: "inherit" });',
	);
	expectViolation(
		"apps/cli/src/ui/external-editor.ts",
		'function run(editor, args, env) { return spawn(editor, args, { env, stdio: "inherit" }); }',
	);
	expectViolation(
		"apps/cli/src/ui/external-editor.ts",
		'spawn(editor, args, { env: globalThis.process.env, stdio: "inherit" });',
	);
	expectViolation("apps/cli/src/ui/external-editor.ts", 'spawn(editor, args, { env: { ...process.env }, stdio: "inherit" });');
	expectViolation(
		"apps/cli/src/ui/external-editor.ts",
		'spawn(editor, args, { env: Object.assign({}, process.env), stdio: "inherit" });',
	);
	expectViolation(
		"apps/cli/src/ui/external-editor.ts",
		'spawn(editor, args, { env: (0, process.env), stdio: "inherit" });',
	);
	expectViolation(
		"apps/cli/src/ui/external-editor.ts",
		'spawn(editor, args, { env: ok ? childEnvironment() : undefined, stdio: "inherit" });',
	);
	expectViolation(
		"apps/cli/src/ui/external-editor.ts",
		'spawn(editor, args, { env: childEnvironment(), env: process.env, stdio: "inherit" });',
	);
	expectViolation(
		"apps/cli/src/ui/external-editor.ts",
		'spawn(editor, args, { nested: { env: childEnvironment() }, stdio: "inherit" });',
	);
	expectViolation("packages/coding-agent/src/core/exec.ts", 'execSync(`\'$NODE\' -e x`);');
	expectViolation("packages/coding-agent/src/core/exec.ts", 'execSync("bash -c echo hi");');
	expectViolation("packages/coding-agent/src/core/exec.ts", 'exec("bash -c echo hi");');
	expectViolation(
		"packages/coding-agent/src/core/exec.ts",
		'function f(options: { env?: NodeJS.ProcessEnv }) { execSync("echo ok", options); }',
	);
	expectViolation(
		"apps/cli/src/ui/external-editor.ts",
		'import { exec as run } from "node:child_process"; run("bash -c echo hi");',
	);
	expectViolation("packages/coding-agent/src/core/exec.ts", 'spawn("bash", ["-c", command]);');
	expectViolation(
		"packages/coding-agent/src/core/exec.ts",
		'spawn(editor, args, { shell: true, stdio: "inherit" });',
	);
	expectViolation("packages/coding-agent/src/core/exec.ts", "fork(modulePath);");
	expectViolation("apps/web/src/open-folder.ts", 'const r = /[//]/; spawn("open", [file], { stdio: "ignore" });');
	expectViolation(
		"apps/cli/src/ui/external-editor.ts",
		'const child = spawn(editor, [...editorArgs, filePath], { stdio: "inherit" });',
	);
	expectViolation("packages/coding-agent/src/core/exec.ts", 'const proc = spawn(command, args, { cwd, shell: false });');
	expectViolation(
		"apps/cli/src/ui/external-editor.ts",
		'import { spawn as run } from "node:child_process"; run(editor, args, { stdio: "ignore" });',
	);
	expectViolation(
		"apps/cli/src/ui/external-editor.ts",
		'import * as cp from "node:child_process"; cp.spawn(editor, args, { stdio: "ignore" });',
	);
	expectViolation(
		"apps/cli/src/ui/external-editor.ts",
		'const cp = await import("node:child_process"); cp.spawn(editor, args, { stdio: "ignore" });',
	);
	expectViolation(
		"apps/cli/src/ui/external-editor.ts",
		'child_process["spawn"](editor, args, { stdio: "ignore" });',
	);
	expectViolation(
		"apps/cli/src/ui/external-editor.ts",
		'const run = spawn; run(editor, args, { stdio: "ignore" });',
	);
	expectViolation(
		"apps/cli/src/ui/external-editor.ts",
		'const run = spawn.bind(null); run(editor, args, { stdio: "ignore" });',
	);
	expectViolation(
		"apps/cli/src/ui/external-editor.ts",
		'const run = require("node:child_process").spawn; run(editor, args, { stdio: "ignore" });',
	);
	expectViolation(
		"apps/cli/src/ui/external-editor.ts",
		'const run = promisify(require("node:child_process").spawn); run(editor, args, { stdio: "ignore" });',
	);
	expectViolation(
		"apps/cli/src/ui/external-editor.ts",
		'let run; run = spawn; run(editor, args, { stdio: "ignore" });',
	);
	expectViolation(
		"apps/cli/src/ui/external-editor.ts",
		'function f(run = promisify(spawn)) { return run(editor, args, { stdio: "ignore" }); }',
	);
	expectViolation(
		"apps/cli/src/ui/external-editor.ts",
		'import crossSpawn from "cross-spawn"; crossSpawn("open", [file], { stdio: "ignore" });',
	);
	expectViolation(
		"apps/cli/src/ui/external-editor.ts",
		'import crossSpawn from "cross-spawn"; crossSpawn.sync("open", [file], { stdio: "ignore" });',
	);
	expectViolation(
		"apps/cli/src/ui/external-editor.ts",
		'require("node:child_process").spawn(editor, args, { stdio: "ignore" });',
	);
	expectViolation(
		"apps/cli/src/ui/external-editor.ts",
		'createRequire(import.meta.url)("node:child_process").spawn(editor, args, { stdio: "ignore" });',
	);
	expectViolation(
		"apps/cli/src/ui/external-editor.ts",
		'execFile.call(null, editor, args, { stdio: "ignore" });',
	);
	expectViolation(
		"apps/cli/src/ui/external-editor.ts",
		'const execFileAsync = promisify(execFile); execFileAsync(editor, args, { stdio: "ignore" });',
	);
	expectViolation(
		"apps/cli/src/ui/external-editor.ts",
		'const run = util.promisify(spawn); run(editor, args, { stdio: "ignore" });',
	);
	expectViolation(
		"apps/web/src/open-folder.ts",
		'function open(file, run = spawn) { return run("open", [file], { stdio: "ignore" }); }',
	);

	if (failures.length > 0) {
		console.error("node-mode-selector self-test FAILED:");
		for (const failure of failures) console.error(`  ${failure}`);
		process.exit(1);
	}
	console.log("node-mode-selector self-test passed.");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	if (process.argv.includes("--self-test")) runSelfTest();
	else runReal();
}
