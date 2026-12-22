import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { renderInstallTemplate } from "../infra/release/release-bundle.mjs";

const ps1Path = fileURLToPath(new URL("../infra/release/install.ps1", import.meta.url));
const shPath = fileURLToPath(new URL("../infra/release/install.sh", import.meta.url));

// A base URL that is obviously not the placeholder. Kept off any real host so an
// accidental network attempt during the execution tests below fails fast.
const BASE_URL = "https://releases.example.test/stepcode";

// Assembled from two literals so this test file cannot itself be rewritten by the
// same token replacement it is guarding against.
const PLACEHOLDER = "__STEP_RELEASE" + "_BASE_URL__";

function commandAvailable(command, ...args) {
	const result = spawnSync(command, args, { stdio: "ignore" });
	return !result.error && result.status === 0;
}

// The execution tests below run the *shipped, unrendered* templates to prove the
// not-configured guard trips. Any `STEP_*` override in the ambient environment
// (CI sets STEP_RELEASE_BASE_URL globally) would supply a real base URL and skip
// the guard, so strip those overrides to reproduce a clean end-user install.
function unconfiguredEnv() {
	const env = { ...process.env };
	for (const key of Object.keys(env)) {
		if (key.startsWith("STEP_")) {
			delete env[key];
		}
	}
	return env;
}

test("install templates embed the base-URL placeholder exactly once (the definition)", async () => {
	for (const scriptPath of [ps1Path, shPath]) {
		const source = await readFile(scriptPath, "utf8");
		const occurrences = source.split(PLACEHOLDER).length - 1;
		assert.equal(
			occurrences,
			1,
			`${scriptPath}: the raw placeholder must appear exactly once (the BASE_URL definition). ` +
				"A second occurrence means a guard or comment was written with the literal token and " +
				"would be clobbered by renderInstallTemplate.",
		);
	}
});

test("renderInstallTemplate substitutes the definition without leaving a raw placeholder", async () => {
	for (const scriptPath of [ps1Path, shPath]) {
		const rendered = renderInstallTemplate(await readFile(scriptPath, "utf8"), BASE_URL);
		assert.ok(rendered.includes(BASE_URL), `${scriptPath}: BASE_URL definition should be substituted`);
		assert.ok(!rendered.includes(PLACEHOLDER), `${scriptPath}: no raw placeholder should survive rendering`);
	}
});

test("rendering does not clobber the not-configured guard (ps1)", async () => {
	const rendered = renderInstallTemplate(await readFile(ps1Path, "utf8"), BASE_URL);
	// The sentinel must survive as a split literal so the renderer cannot rewrite it.
	assert.ok(
		rendered.includes("'__STEP_RELEASE' + '_BASE_URL__'"),
		"ps1 guard must keep its split-literal sentinel intact after rendering",
	);
	// The guard must never end up comparing the base URL against itself (the original bug).
	assert.ok(
		!rendered.includes(`-eq '${BASE_URL}'`) && !rendered.includes(`-match '${BASE_URL}'`),
		"ps1 guard must not be rewritten to compare against the real base URL",
	);
});

test("rendering does not clobber the not-configured guard (sh)", async () => {
	const rendered = renderInstallTemplate(await readFile(shPath, "utf8"), BASE_URL);
	assert.ok(
		rendered.includes("'__STEP_RELEASE''_BASE_URL__'"),
		"sh guard must keep its split-literal sentinel intact after rendering",
	);
	assert.ok(
		!rendered.includes(`unconfigured_base_url='${BASE_URL}'`),
		"sh guard must not be rewritten to compare against the real base URL",
	);
});

test("install.sh ends with the CLI launch command", async () => {
	const source = await readFile(shPath, "utf8");
	const pathSetupIndex = source.lastIndexOf("\tconfigure_shell_path");
	const launchHintIndex = source.lastIndexOf("\tprintf '\\nDone. Run: step\\n'");
	assert.ok(pathSetupIndex >= 0, "main must configure PATH before printing the launch command");
	assert.ok(launchHintIndex > pathSetupIndex, "the final install guidance must tell users to run step");
});

test(
	"unrendered install.sh fails fast with the not-configured error",
	{ skip: commandAvailable("bash", "--version") ? false : "bash unavailable" },
	() => {
		// Running the shipped (unsubstituted) template must trip the guard before any
		// network access, exiting non-zero with the documented message.
		const result = spawnSync("bash", [shPath], { encoding: "utf8", env: unconfiguredEnv() });
		assert.notEqual(result.status, 0, "unrendered install.sh should exit non-zero");
		assert.match(result.stderr, /release base URL was not configured/);
	},
);

test(
	"unrendered install.ps1 fails fast with the not-configured error",
	{ skip: commandAvailable("powershell", "-Help") || commandAvailable("pwsh", "--version") ? false : "powershell unavailable" },
	() => {
		const shell = commandAvailable("powershell", "-Help") ? "powershell" : "pwsh";
		const result = spawnSync(
			shell,
			["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", ps1Path],
			{ encoding: "utf8", env: unconfiguredEnv() },
		);
		assert.notEqual(result.status, 0, "unrendered install.ps1 should exit non-zero");
		assert.match(`${result.stdout}${result.stderr}`, /release base URL was not configured/);
	},
);

// ---------------------------------------------------------------------------
// PATH-persistence coverage (2026-09-09-installer-path-persistence.md).
//
// These target the release scripts directly. step-local-update.test.ts mocks
// installUpdate, so the real installer never runs there — the persistence logic
// added to install.ps1 / install.sh has no other coverage.
//
// PowerShell can run on Linux without Windows registry or filesystem semantics.
// Static and pure string checks stay portable; native Windows checks require
// both Windows and an available PowerShell executable.
// ---------------------------------------------------------------------------

// Drop whole-line PowerShell comments so "does not call X" assertions cannot be
// fooled by X merely being named in an explanatory comment (the install.ps1
// block documents *why* it avoids setx / SetEnvironmentVariable).
function stripPowerShellLineComments(source) {
	return source
		.split("\n")
		.filter((line) => !line.trimStart().startsWith("#"))
		.join("\n");
}

test("install.ps1 persists PATH via HKCU\\Environment with DoNotExpandEnvironmentNames + ExpandString (static)", async () => {
	const rendered = renderInstallTemplate(await readFile(ps1Path, "utf8"), BASE_URL);
	assert.ok(
		rendered.includes("[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($EnvironmentKey, $true)"),
		"must open HKCU\\Environment writable",
	);
	assert.ok(
		rendered.includes("CreateSubKey($EnvironmentKey)"),
		"must create the Environment subkey when a pristine profile lacks it",
	);
	assert.ok(
		rendered.includes("[string]$EnvironmentKey = 'Environment'"),
		"the default key must be Environment",
	);
	assert.ok(
		rendered.includes("GetValue('Path', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)"),
		"must read Path un-expanded (DoNotExpandEnvironmentNames) with a null default to detect absence",
	);
	assert.ok(
		rendered.includes("[Microsoft.Win32.RegistryValueKind]::ExpandString"),
		"must write Path back as ExpandString so %VAR% entries survive",
	);
});

test("install.ps1 does not persist PATH via setx or SetEnvironmentVariable (static)", async () => {
	const code = stripPowerShellLineComments(renderInstallTemplate(await readFile(ps1Path, "utf8"), BASE_URL));
	assert.ok(
		!/\bSetEnvironmentVariable\b/.test(code),
		"must not call SetEnvironmentVariable (flattens REG_EXPAND_SZ %VAR% entries to REG_SZ)",
	);
	assert.ok(!/\bsetx\b/.test(code), "must not call setx (truncates PATH at 1024 chars)");
});

test("install.ps1 updates the session PATH and broadcasts WM_SETTINGCHANGE (static)", async () => {
	const rendered = renderInstallTemplate(await readFile(ps1Path, "utf8"), BASE_URL);
	// Session update appends (addendum 8) so a pre-existing system `step` is not shadowed.
	assert.ok(
		rendered.includes("$env:PATH = ($env:PATH.TrimEnd(';') + ';' + ($missing -join ';'))"),
		"must append the missing dirs to the current session $env:PATH",
	);
	assert.ok(rendered.includes("Send-EnvironmentChangeBroadcast"), "must invoke the broadcast helper");
	assert.ok(rendered.includes("SendMessageTimeout"), "broadcast must use SendMessageTimeout P/Invoke");
	assert.ok(rendered.includes("WM_SETTINGCHANGE") && rendered.includes("0x001A"), "broadcast must send WM_SETTINGCHANGE");
	assert.ok(rendered.includes("HWND_BROADCAST"), "broadcast must target HWND_BROADCAST");
});

test("install.ps1 honors STEP_NO_MODIFY_PATH before opening the registry (static)", async () => {
	const rendered = renderInstallTemplate(await readFile(ps1Path, "utf8"), BASE_URL);
	// Scope to Write-Result: Remove-PathRegistration also opens the same key, and a
	// file-wide indexOf would compare against the wrong occurrence.
	const writeResult = rendered.slice(rendered.indexOf("function Write-Result {"));
	const optOut = writeResult.indexOf("if ($env:STEP_NO_MODIFY_PATH)");
	const openKey = writeResult.indexOf("OpenSubKey($EnvironmentKey, $true)");
	assert.ok(optOut >= 0, "Write-Result must honor STEP_NO_MODIFY_PATH like install.sh does");
	assert.ok(openKey >= 0, "the registry write must still exist");
	assert.ok(
		optOut < openKey,
		"the opt-out check must precede the registry open so an opted-out run cannot mutate PATH partially",
	);
	// The opt-out path returns instead of falling through to the write.
	const optOutBlock = writeResult.slice(optOut, writeResult.indexOf("return", optOut));
	assert.ok(
		optOutBlock.includes("Write-PathAdvisory"),
		"an opted-out run must still print the manual PATH instruction",
	);
});

test("install.ps1 refuses temp, repository and test-shaped PATH candidates (static)", async () => {
	const rendered = renderInstallTemplate(await readFile(ps1Path, "utf8"), BASE_URL);
	assert.ok(rendered.includes("function Get-RefusedPathEntries"), "must define the refusal helper");
	assert.ok(
		rendered.includes("$refused = @(Get-RefusedPathEntries -Candidates $requested)"),
		"Write-Result must filter its candidates through the refusal helper before persisting",
	);
	// The filtered list, never the raw one, reaches the registry write.
	assert.ok(
		rendered.includes("Get-MissingPathEntries -PathValue $currentPath -Candidates $candidates"),
		"the registry write must use the filtered candidate list",
	);
	assert.ok(
		rendered.includes("$testSegments = @('test', 'tests', '__tests__', 'test-workspace', 'tmp')"),
		"refusal must key on test-shaped path segments",
	);
	assert.ok(rendered.includes("[IO.Path]::GetTempPath()"), "refusal must cover the process temp directory");
	assert.ok(rendered.includes("Join-Path $current '.git'"), "refusal must cover repository working trees");
});

test("install.ps1 records PATH ownership and offers -Unregister (static)", async () => {
	const rendered = renderInstallTemplate(await readFile(ps1Path, "utf8"), BASE_URL);
	// Ownership: the exact appended strings plus whether the value was absent, so a
	// later removal can restore the original state instead of leaving '' behind.
	assert.ok(
		rendered.includes("Write-PathOwnership -Directories $missing -PathWasAbsent $pathWasAbsent -OwnershipKey $OwnershipKey"),
		"Write-Result must record exactly the entries it appended",
	);
	assert.ok(
		rendered.includes("$currentPath = $key.GetValue('Path', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)"),
		"absence must be detected with a null default (a '' default cannot distinguish absent from empty)",
	);
	assert.ok(rendered.includes("[Microsoft.Win32.RegistryValueKind]::MultiString"), "owned directories are recorded as MultiString");
	assert.ok(rendered.includes("[string]$OwnershipKey = 'Software\\StepCode\\Command'"), "the ownership key has a stable default");

	// Removal: handled before the base-URL guard so it works offline and unrendered.
	const unregister = rendered.indexOf("if ($Unregister)");
	const baseUrlGuard = rendered.indexOf("if ($BaseUrl -eq $unconfiguredBaseUrl)");
	assert.ok(unregister >= 0, "the installer must handle -Unregister");
	assert.ok(unregister < baseUrlGuard, "-Unregister must be handled before the base-URL guard (offline removal)");
	assert.ok(
		rendered.indexOf("[switch]$Unregister") >= 0,
		"the switch must be declared in param()",
	);
	// Removal is exact-string and kind-preserving.
	assert.ok(rendered.includes("$index = $parts.IndexOf($owned)"), "removal must match the exact recorded string");
	assert.ok(
		rendered.includes("$key.SetValue('Path', ($remaining -join ';'), $kind)"),
		"removal must preserve the value kind that was read",
	);
	assert.ok(rendered.includes("$key.DeleteValue('Path', $false)"), "an originally-absent value must be deleted, not emptied");
	// A missing ownership record must never fall back to guessing: a byte-identical
	// entry on PATH is not evidence that StepCode created it.
	const unregisterBlock = rendered.slice(unregister, baseUrlGuard);
	assert.ok(
		unregisterBlock.includes("if (-not $ownership.Exists)"),
		"the missing-record case must be handled explicitly",
	);
	const missingRecord = unregisterBlock.slice(unregisterBlock.indexOf("if (-not $ownership.Exists)"));
	assert.ok(/\n\s*exit 1/u.test(missingRecord), "the missing-record case must exit non-zero");
	assert.ok(
		!unregisterBlock.includes("OpenSubKey('Environment', $true)"),
		"the missing-record case must not open the registry for writing",
	);
});

test("installLatestStepRelease passes STEP_NO_MODIFY_PATH to the installer (static)", async () => {
	// A self-update installs into dirname(executablePath), which is not necessarily
	// the user's install directory; registering it on PATH would leak a build or
	// test path into the persistent environment. The spawned installer is a
	// downloaded script, so the contract is the environment handed to runCommand.
	const source = await readFile(
		fileURLToPath(new URL("../packages/coding-agent/src/step/local-update.ts", import.meta.url)),
		"utf8",
	);
	// Slice from the installer entry point to the next top-level export so nested
	// `});` closers inside the body cannot truncate the window.
	const start = source.indexOf("export async function installLatestStepRelease");
	assert.ok(start >= 0, "installLatestStepRelease must exist");
	const rest = source.slice(start + 1);
	const end = rest.search(/\nexport (?:async )?(?:function|const|type|interface) /u);
	const body = end >= 0 ? rest.slice(0, end) : rest;
	assert.ok(body.includes("STEP_NO_MODIFY_PATH"), "the self-update installer must opt out of PATH persistence");
	assert.match(body, /STEP_NO_MODIFY_PATH:\s*"1"/, "the opt-out must be the truthy installer value");
});

test("install.ps1 guards the registry write and session update on missing entries (idempotency, static)", async () => {
	const rendered = renderInstallTemplate(await readFile(ps1Path, "utf8"), BASE_URL);
	// Missing dirs computed by the extracted helper; both the write and the
	// session update sit inside a single `if ($missing.Count -gt 0)` so a re-run
	// with nothing missing appends nothing (addendum 2).
	assert.ok(
		rendered.includes("Get-MissingPathEntries -PathValue $currentPath -Candidates $candidates"),
		"must compute missing entries via the testable helper",
	);
	assert.ok(rendered.includes("if ($missing.Count -gt 0)"), "must guard persistence on missing being non-empty");
	// The helper compares EXPANDED paths, case-insensitively, trailing-\ trimmed
	// (addendum 1) so a literal candidate matches an existing %VAR% entry.
	assert.match(
		rendered,
		/\[Environment\]::ExpandEnvironmentVariables\(\$entry\)\.TrimEnd\('\\'\)\.ToLowerInvariant\(\)/,
		"existing entries must be expanded + normalized for comparison only",
	);
	assert.match(
		rendered,
		/\[Environment\]::ExpandEnvironmentVariables\(\$candidate\)\.TrimEnd\('\\'\)\.ToLowerInvariant\(\)/,
		"candidates must be expanded + normalized the same way",
	);
});

test("install.ps1 preserves %VAR% entries un-expanded across the round-trip (static)", async () => {
	const rendered = renderInstallTemplate(await readFile(ps1Path, "utf8"), BASE_URL);
	// Read un-expanded, and write back a value derived from the un-expanded
	// $currentPath so an existing %SOMEVAR%\bin survives as-is.
	assert.ok(rendered.includes("DoNotExpandEnvironmentNames"), "read must be un-expanded");
	assert.ok(
		rendered.includes("$trimmed = $currentPath.TrimEnd(';')") &&
			rendered.includes("$key.SetValue('Path', $newPath, [Microsoft.Win32.RegistryValueKind]::ExpandString)"),
		"write must be the original un-expanded PATH plus new dirs, as ExpandString",
	);
	// The helper returns original (un-expanded) candidate strings, never the expanded form.
	assert.ok(rendered.includes("$missing += $candidate"), "helper must append the original candidate string");
});

test("install.ps1 avoids ';;' and leading ';' for malformed User PATH (static)", async () => {
	const rendered = renderInstallTemplate(await readFile(ps1Path, "utf8"), BASE_URL);
	// null coalesced before any string method (StrictMode), trailing ';' trimmed,
	// and an empty base skips the separator entirely.
	assert.ok(rendered.includes("if ($null -eq $PathValue) { $PathValue = '' }"), "helper must null-coalesce PathValue");
	assert.ok(
		rendered.includes("$newPath = if ($trimmed) { $trimmed + ';' + ($missing -join ';') } else { $missing -join ';' }"),
		"join must skip the ';' separator when the existing PATH is empty (no leading ';')",
	);
});

test("install.ps1 persists the resolved $InstallDir/$AgentDir, honoring STEP_INSTALL_DIR (static)", async () => {
	const rendered = renderInstallTemplate(await readFile(ps1Path, "utf8"), BASE_URL);
	// $InstallDir resolves from STEP_INSTALL_DIR when set; persistence uses that
	// variable (and $AgentDir\bin), never a hardcoded default (addendum 5).
	assert.ok(rendered.includes("$env:STEP_INSTALL_DIR"), "InstallDir must be resolvable from STEP_INSTALL_DIR");
	assert.ok(rendered.includes("$managedBin = Join-Path $AgentDir 'bin'"), "managed bin derives from $AgentDir");
	assert.ok(
		rendered.includes("$requested = @($InstallDir, $managedBin)"),
		"PATH candidates must be the resolved variables, not hardcoded paths",
	);
});

test("install.sh persists PATH via a guarded, env-var-honoring # stepcode block (static)", async () => {
	const rendered = renderInstallTemplate(await readFile(shPath, "utf8"), BASE_URL);
	assert.ok(rendered.includes("# stepcode"), "must use the # stepcode marker block");
	assert.ok(rendered.includes("# stepcode end"), "marker block must be terminated");
	assert.ok(
		rendered.includes("grep -qxF '# stepcode'"),
		"must grep for the marker before rewriting the block (idempotent)",
	);
	assert.ok(
		rendered.includes('case ":$PATH:" in'),
		"written block must self-guard so sourcing it twice does not double-prepend",
	);
	assert.ok(
		rendered.includes('export PATH="%s:$PATH"') && rendered.includes('export PATH="%s/bin:$PATH"'),
		"export must use the resolved INSTALL_DIR/AGENT_DIR (honors STEP_INSTALL_DIR/STEP_CODING_AGENT_DIR)",
	);
	assert.ok(rendered.includes('fish_add_path "%s" "%s/bin"'), "fish must be configured via fish_add_path");
	assert.ok(rendered.includes("STEP_NO_MODIFY_PATH"), "must honor the STEP_NO_MODIFY_PATH opt-out");
	assert.ok(rendered.includes("configure_shell_path"), "main must call configure_shell_path");
});

const powershellShell = commandAvailable("pwsh", "--version")
	? "pwsh"
	: commandAvailable("powershell", "-Help")
		? "powershell"
		: null;

const windowsPowerShellSkip = process.platform !== "win32"
	? "Windows registry and filesystem semantics required"
	: powershellShell ? false : "powershell/pwsh unavailable";

function registryFixtureHarness(rootKey, body) {
	// Each fixture owns one random root directly under Software, never a shared
	// StepCode subtree. Cleanup cannot race with unrelated users of shared parents.
	return String.raw`
& {
  $fixtureKey = '${rootKey}'
  try {
${body}
  } finally {
    [Microsoft.Win32.Registry]::CurrentUser.DeleteSubKeyTree($fixtureKey, $false)
  }
}
`;
}

async function writePowerShellTestScript(scriptPath, body) {
	await writeFile(scriptPath, `$ErrorActionPreference = 'Stop'\n${body}`, "utf8");
}

function registryCleanupHarness(rootKey) {
	const owner = `${rootKey}\\owner`;
	const sibling = `${rootKey}\\sibling`;
	const ownerPath = `HKCU:\\${owner}`;
	const siblingPath = `HKCU:\\${sibling}`;
	const rootPath = `HKCU:\\${rootKey}`;
	const failing = registryFixtureHarness(owner, String.raw`
$key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('${owner}')
$key.Close()
throw 'Fixture stopped'
`);
	const script = registryFixtureHarness(rootKey, String.raw`
$key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('${sibling}')
try { $key.SetValue('Keep', 'yes') } finally { $key.Close() }
try { ${failing} } catch { if ($_.Exception.Message -ne 'Fixture stopped') { throw } }
'owner-cleaned={0}' -f (-not (Test-Path -LiteralPath '${ownerPath}'))
'sibling-kept={0}' -f (Test-Path -LiteralPath '${siblingPath}')
$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('${sibling}')
try { 'sibling-value={0}' -f $key.GetValue('Keep') } finally { $key.Close() }
`);
	return `${script}\n'root-cleaned={0}' -f (-not (Test-Path -LiteralPath '${rootPath}'))\n`;
}

test("registry fixture generation expands its Windows paths before execution", () => {
	const script = registryCleanupHarness("Software\\StepCodePathTests-fixture");
	assert.ok(script.includes("HKCU:\\Software\\StepCodePathTests-fixture\\owner"));
	assert.ok(script.includes("HKCU:\\Software\\StepCodePathTests-fixture\\sibling"));
	assert.ok(!script.includes("${owner}"));
	assert.ok(!script.includes("${sibling}"));
});

test(
	"install.sh persists inherited PATH and preserves malformed user blocks",
	{ skip: commandAvailable("bash", "--version") ? false : "bash unavailable" },
	async () => {
		const source = await readFile(shPath, "utf8");
		const functions = ["path_hint", "profile_targets", "strip_step_block", "configure_shell_path"].map((name) => {
			const match = source.match(new RegExp(name + String.raw`\(\) \{[\s\S]*?\n\}`));
			assert.ok(match, `missing ${name}`);
			return match[0];
		});
		const root = await mkdtemp(join(tmpdir(), "step-installer-path-"));
		try {
			const installDir = join(root, "custom-bin");
			await mkdir(installDir);
			await writeFile(join(installDir, "step"), "#!/bin/sh\nexit 0\n");
			await chmod(join(installDir, "step"), 0o755);
			await writeFile(join(root, ".zshrc"), "export USER_SETTING=keep\n");
			const script = join(root, "test.sh");
			await writeFile(script, `set -euo pipefail\n${functions.join("\n")}\nconfigure_shell_path\nconfigure_shell_path\n`);
			const env = {
				HOME: root, SHELL: "/bin/zsh", PATH: `${installDir}:/usr/bin:/bin`,
				INSTALL_DIR: installDir, AGENT_DIR: join(root, "agent"),
			};
			const result = spawnSync("bash", [script], {
				encoding: "utf8",
				env,
			});
			assert.equal(result.status, 0, result.stderr);
			const profile = await readFile(join(root, ".zshrc"), "utf8");
			assert.equal(profile.match(/^# stepcode$/gm)?.length, 1);
			assert.match(profile, /USER_SETTING=keep/);
			const fresh = spawnSync("/bin/sh", ["-c", '. "$HOME/.zshrc"; . "$HOME/.zshrc"; command -v step'], {
				encoding: "utf8", env: { HOME: root, PATH: "/usr/bin:/bin" },
			});
			assert.equal(fresh.status, 0, fresh.stderr);
			assert.equal(fresh.stdout.trim(), join(installDir, "step"));
			const malformed = "# stepcode\nexport USER_SETTING=keep\n";
			await writeFile(join(root, ".zshrc"), malformed);
			const preserved = spawnSync("bash", [script], { encoding: "utf8", env });
			assert.equal(preserved.status, 0, preserved.stderr);
			assert.equal(await readFile(join(root, ".zshrc"), "utf8"), malformed);
			assert.match(preserved.stderr, /left it unchanged/);
			await rm(join(root, ".zshrc"));
			const unsafe = spawnSync("bash", [script], {
				encoding: "utf8", env: { ...env, INSTALL_DIR: `${root}/unsafe\\` },
			});
			assert.equal(unsafe.status, 0, unsafe.stderr);
			assert.match(unsafe.stderr, /unsafe to write/);
			await assert.rejects(readFile(join(root, ".zshrc")), { code: "ENOENT" });
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	},
);

test(
	"Get-MissingPathEntries is idempotent, null-safe, and normalizes case/trailing-backslash (pwsh)",
	{ skip: powershellShell ? false : "powershell/pwsh unavailable" },
	async () => {
		const source = await readFile(ps1Path, "utf8");
		const match = source.match(/function Get-MissingPathEntries \{[\s\S]*?\n\}/);
		assert.ok(match, "must be able to extract the Get-MissingPathEntries helper from install.ps1");

		// Exercises the helper's own comparison logic across the four plan scenarios.
		// The result is captured into a variable first (the correct way to consume a
		// `return ,$array`) so this isolates the comparison math from the caller's
		// array handling.
		// A: an existing %VAR% entry must match its expanded literal candidate → nothing missing.
		// B: a $null PATH must not throw and yields every candidate.
		// C: case + trailing-backslash differences must still match.
		// D: a partial match returns exactly the genuinely-missing dir.
		const harness = String.raw`
function CountAndJoin($pathValue, $cands) {
  $r = Get-MissingPathEntries -PathValue $pathValue -Candidates $cands
  $arr = @($r)
  return ('' + $arr.Count + '#' + ($arr -join '|'))
}
$var = [Environment]::ExpandEnvironmentVariables('%USERPROFILE%\.stepcode\bin')
$out = [ordered]@{
  a = (CountAndJoin '%USERPROFILE%\.stepcode\bin' @($var))
  b = (CountAndJoin $null @('C:\x\bin','C:\y\bin'))
  c = (CountAndJoin 'C:\FOO\BIN\' @('c:\foo\bin'))
  d = (CountAndJoin 'C:\other;C:\keep\bin' @('C:\keep\bin','C:\new\bin'))
}
$out | ConvertTo-Json -Compress
`;
		const dir = await mkdtemp(join(tmpdir(), "step-ps1-helper-"));
		const scriptPath = join(dir, "helper-test.ps1");
		try {
			await writePowerShellTestScript(scriptPath, `${match[0]}\n${harness}`);
			const result = spawnSync(
				powershellShell,
				["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath],
				{ encoding: "utf8" },
			);
			assert.equal(result.status, 0, `helper harness should exit 0: ${result.stderr}`);
			const json = JSON.parse(result.stdout.trim().match(/\{.*\}/s)[0]);
			assert.equal(json.a, "0#", "A: %VAR% entry matching its expanded candidate must not be re-appended");
			assert.equal(json.b, "2#C:\\x\\bin|C:\\y\\bin", "B: a null PATH is null-safe and returns every candidate");
			assert.equal(json.c, "0#", "C: case + trailing-backslash differences must still match");
			assert.equal(json.d, "1#C:\\new\\bin", "D: only the genuinely-missing dir is returned");
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	},
);

test(
	"install.ps1 Write-Result joins missing dirs onto PATH without array-nesting corruption (pwsh)",
	{ skip: powershellShell ? false : "powershell/pwsh unavailable" },
	async () => {
		const source = await readFile(ps1Path, "utf8");
		const match = source.match(/function Get-MissingPathEntries \{[\s\S]*?\n\}/);
		assert.ok(match, "must be able to extract the Get-MissingPathEntries helper from install.ps1");

		// Reproduces Write-Result's EXACT consumption of the helper (the `$missing =
		// @(Get-MissingPathEntries ...)` assignment and the `$newPath` join, copied
		// verbatim from install.ps1) for a fresh install where PATH has neither dir.
		// The resolved PATH must end with the two literal dirs — never the string
		// 'System.Object[]' that results if the helper's return value is nested.
		const harness = String.raw`
$currentPath = 'C:\Windows;C:\Windows\System32'
$candidates = @('C:\Users\me\.stepcode\bin', 'C:\Users\me\.stepcode\agent\bin')
$missing = @(Get-MissingPathEntries -PathValue $currentPath -Candidates $candidates)
$trimmed = $currentPath.TrimEnd(';')
$newPath = if ($trimmed) { $trimmed + ';' + ($missing -join ';') } else { $missing -join ';' }
$newPath
`;
		const dir = await mkdtemp(join(tmpdir(), "step-ps1-writeresult-"));
		const scriptPath = join(dir, "writeresult-test.ps1");
		try {
			await writePowerShellTestScript(scriptPath, `${match[0]}\n${harness}`);
			const result = spawnSync(
				powershellShell,
				["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath],
				{ encoding: "utf8" },
			);
			assert.equal(result.status, 0, `write-result harness should exit 0: ${result.stderr}`);
			const newPath = result.stdout.trim();
			assert.ok(
				!newPath.includes("System.Object[]"),
				`resolved PATH must not contain a stringified nested array (got: ${newPath})`,
			);
			assert.equal(
				newPath,
				"C:\\Windows;C:\\Windows\\System32;C:\\Users\\me\\.stepcode\\bin;C:\\Users\\me\\.stepcode\\agent\\bin",
				"fresh-install PATH must append both literal dirs",
			);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	},
);

test(
	"Get-RefusedPathEntries refuses temp, repository and test-shaped directories (pwsh)",
	{ skip: windowsPowerShellSkip },
	async () => {
		const source = await readFile(ps1Path, "utf8");
		const helpers = ["Test-RepoTrackedPath", "Get-RefusedPathEntries"].map((name) => {
			const match = source.match(new RegExp("function " + name + String.raw` \{[\s\S]*?\n\}`));
			assert.ok(match, `must be able to extract the ${name} helper from install.ps1`);
			return match[0];
		});

		// The refused directory shapes are decisions about a string, so only the
		// repository rule needs a real `.git` ancestor on disk. Keep that fixture
		// outside the temp root: the helper checks temp first, so a repo fixture in
		// temp would be refused for the wrong reason.
		const repoFixture = join(homedir(), `.step-path-refusal-${Math.random().toString(16).slice(2)}`);
		const scriptPath = join(tmpdir(), `step-path-refusal-${Math.random().toString(16).slice(2)}.ps1`);
		// Forward slashes keep the generated script free of escaping mistakes; the
		// helper normalizes separators before comparing.
		const ps = (value) => value.replaceAll("\\", "/");
		try {
			await mkdir(join(repoFixture, ".git"), { recursive: true });

			// `plain` is a would-be install directory: not temp, no test segment, no
			// .git ancestor. It does not need to exist — the rules are lexical.
			const strongPlain = "C:/ProgramData/StepCodeFixture/bin";
			const harness = String.raw`
$cases = [ordered]@{
  plain   = @('${strongPlain}')
  temp    = @('${ps(join(tmpdir(), "step-refusal-temp", "bin"))}')
  repo    = @('${ps(join(repoFixture, "bin"))}')
  testdir = @('${ps(join("C:/work", "repo", "src", "test", "bin"))}')
  tmpseg  = @('${ps(join("C:/work", "repo", "tmp", "bin"))}')
  mixed   = @('${strongPlain}', '${ps(join(repoFixture, "bin"))}')
}
foreach ($name in $cases.Keys) {
  $refused = @(Get-RefusedPathEntries -Candidates $cases[$name])
  '{0}={1}' -f $name, ($refused.Count)
}
`;
			await writePowerShellTestScript(scriptPath, `${helpers.join("\n")}\n${harness}`);
			const result = spawnSync(
				powershellShell,
				["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath],
				{ encoding: "utf8" },
			);
			assert.equal(result.status, 0, `refusal harness should exit 0: ${result.stderr}`);
			const counts = Object.fromEntries(
				result.stdout
					.trim()
					.split(/\r?\n/u)
					.filter((line) => line.includes("="))
					.map((line) => {
						const [name, count] = line.split("=");
						return [name, Number(count)];
					}),
			);
			assert.equal(counts.plain, 0, "a normal install directory must be accepted");
			assert.equal(counts.temp, 1, "a directory under the process temp root must be refused");
			assert.equal(counts.repo, 1, "a directory inside a .git working tree must be refused");
			assert.equal(counts.testdir, 1, "a directory with a 'test' segment must be refused");
			assert.equal(counts.tmpseg, 1, "a directory with a 'tmp' segment must be refused");
			assert.equal(counts.mixed, 1, "only the offending candidate is refused; the other is kept");
		} finally {
			await rm(repoFixture, { recursive: true, force: true });
			await rm(scriptPath, { force: true });
		}
	},
);

test(
	"PATH append is idempotent per directory and accumulates distinct directories (pwsh)",
	{ skip: windowsPowerShellSkip },
	async () => {
		const source = await readFile(ps1Path, "utf8");
		const match = source.match(/function Get-MissingPathEntries \{[\s\S]*?\n\}/);
		assert.ok(match, "must be able to extract the Get-MissingPathEntries helper from install.ps1");

		// Drives the helper with Write-Result's exact append arithmetic against a
		// scratch key in HKCU\Software, so the documented accumulation behavior is
		// observed rather than assumed. HKCU\Environment is never touched.
		const suffix = Math.random().toString(16).slice(2);
		const keyPath = `HKCU:\\Software\\StepCodePathTests-${suffix}`;
		const subKey = `Software\\StepCodePathTests-${suffix}`;
		// Read through the registry API, exactly as install.ps1 does: Get-ItemProperty
		// would expand REG_EXPAND_SZ and hide whether %VAR% entries survived.
		const harness = String.raw`
$keyPath = '${keyPath}'
$subKey = '${subKey}'
function ReadRawPath {
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($subKey)
  try { return [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames) }
  finally { $key.Close() }
}
function WriteRawPath([string] $value) {
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($subKey, $true)
  try { $key.SetValue('Path', $value, [Microsoft.Win32.RegistryValueKind]::ExpandString) } finally { $key.Close() }
}
function AppendPath([string[]] $candidates) {
  $currentPath = ReadRawPath
  $missing = @(Get-MissingPathEntries -PathValue $currentPath -Candidates $candidates)
  if ($missing.Count -gt 0) {
    $trimmed = $currentPath.TrimEnd(';')
    $newPath = if ($trimmed) { $trimmed + ';' + ($missing -join ';') } else { $missing -join ';' }
    WriteRawPath $newPath
  }
  return $missing.Count
}
New-Item -Path $keyPath -Force | Out-Null
WriteRawPath '%USERPROFILE%\bin;C:\Windows'
$first  = AppendPath @('C:\install\bin', 'C:\install\agent\bin')
$second = AppendPath @('C:\install\bin', 'C:\install\agent\bin')
$third  = AppendPath @('C:\build\tmp1\bin', 'C:\build\tmp1\agent\bin')
'first={0}' -f $first
'second={0}' -f $second
'third={0}' -f $third
$raw = ReadRawPath
'entries={0}' -f (@($raw -split ';') | Where-Object { $_ }).Count
'keepsvar={0}' -f ($raw.Contains('%USERPROFILE%\bin'))
$kindKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($subKey)
try { 'kind={0}' -f $kindKey.GetValueKind('Path') } finally { $kindKey.Close() }
`;
		const dir = await mkdtemp(join(tmpdir(), "step-path-append-"));
		const scriptPath = join(dir, "append-test.ps1");
		try {
			await writePowerShellTestScript(scriptPath, `${match[0]}\n${registryFixtureHarness(subKey, harness)}`);
			const result = spawnSync(
				powershellShell,
				["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath],
				{ encoding: "utf8" },
			);
			assert.equal(result.status, 0, `append harness should exit 0: ${result.stderr}`);
			const values = Object.fromEntries(
				result.stdout
					.trim()
					.split(/\r?\n/u)
					.filter((line) => line.includes("="))
					.map((line) => {
						const [name, value] = line.split("=");
						return [name, value];
					}),
			);
			assert.equal(values.first, "2", "a first install appends both candidates");
			assert.equal(values.second, "0", "re-running for the same directories appends nothing (idempotent)");
			assert.equal(values.third, "2", "a different install directory appends two more entries");
			assert.equal(values.entries, "6", "the appended entries accumulate; nothing is pruned");
			// Regression guard for the user-reported incident: the accumulator itself
			// does not prune, so refusing test-shaped candidates upstream is the only
			// thing that keeps a build path out of the persistent PATH.
			assert.equal(values.keepsvar, "True", "%VAR% entries must survive the round-trip un-expanded");
			assert.equal(values.kind, "ExpandString", "the value kind must stay ExpandString");
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	},
);

test(
	"Write-Result skips the registry when opted out and refuses test-shaped dirs (pwsh)",
	{ skip: windowsPowerShellSkip },
	async () => {
		const source = await readFile(ps1Path, "utf8");
		const functions = [
			"Write-Log",
			"Write-PathAdvisory",
			"Test-RepoTrackedPath",
			"Get-RefusedPathEntries",
			"Get-MissingPathEntries",
			"Read-PathOwnership",
			"Write-PathOwnership",
			"Clear-PathOwnership",
			"Send-EnvironmentChangeBroadcast",
			"Write-Result",
		].map((name) => {
			const match = source.match(new RegExp("function " + name + String.raw` \{[\s\S]*?\n\}`));
			assert.ok(match, `must be able to extract the ${name} function from install.ps1`);
			return match[0];
		});

		// Runs the real Write-Result (not a copy of its arithmetic) against scratch
		// keys supplied through its EnvironmentKey/OwnershipKey parameters. Every call
		// MUST pass both: the parameters have defaults, so a script-scope variable of
		// the same name is shadowed and the write would land in the real
		// HKCU\Environment. A safety assertion compares the real key before and after.
		const suffix = Math.random().toString(16).slice(2);
		const rootPath = `HKCU:\\Software\\StepCodePathTests-${suffix}`;
		const keyPath = rootPath;
		const subKey = `Software\\StepCodePathTests-${suffix}\\Environment`;
		const ownKey = `Software\\StepCodePathTests-${suffix}\\Command`;
		const seededValue = "%USERPROFILE%\\bin;C:\\Windows";
		// A refused candidate must be temp/repo/test-shaped; the repo rule needs a
		// real `.git` ancestor outside the temp root.
		const repoFixture = join(homedir(), `.step-path-writeresult-${suffix}`);
		const harness = String.raw`
$key = '${subKey}'
$own = '${ownKey}'
function ReadRaw {
  $k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($key)
  if (-not $k) { return $null }
  try { return $k.GetValue('Path', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames) }
  finally { $k.Close() }
}
function ReadReal {
  $k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment')
  if (-not $k) { return $null }
  try { return $k.GetValue('Path', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames) }
  finally { $k.Close() }
}
$realBefore = ReadReal

New-Item -Path '${keyPath}' -Force | Out-Null
# Seed the Environment subkey itself: New-Item on the parent does not create it, and
# ReadRaw would otherwise see a key-less state.
$seed = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($key)
try { $seed.SetValue('Path', '${seededValue}', [Microsoft.Win32.RegistryValueKind]::ExpandString) } finally { $seed.Close() }

# 1. Opted out: the registry, the ownership record and the session PATH stay untouched.
$InstallDir = 'C:\ProgramData\StepCodeFixture\bin'
$AgentDir = 'C:\ProgramData\StepCodeFixture\agent'
$env:STEP_NO_MODIFY_PATH = '1'
$sessionBefore = $env:PATH
Write-Result -ResolvedVersion '9.9.9' -EnvironmentKey $key -OwnershipKey $own
'optout-registry-unchanged={0}' -f ((ReadRaw) -eq '${seededValue}')
'optout-session-unchanged={0}' -f ($env:PATH -eq $sessionBefore)
'optout-no-ownership={0}' -f (-not (Read-PathOwnership -OwnershipKey $own).Exists)

# 2. Not opted out, but the candidate is a repository directory: refused, not written.
$env:STEP_NO_MODIFY_PATH = ''
$InstallDir = '${repoFixture.replaceAll("\\", "/")}'
$AgentDir = '${join(repoFixture, "agent").replaceAll("\\", "/")}'
Write-Result -ResolvedVersion '9.9.9' -EnvironmentKey $key -OwnershipKey $own
'@@AFTER@@'
'repo-registry-unchanged={0}' -f ((ReadRaw) -eq '${seededValue}')
'repo-no-ownership={0}' -f (-not (Read-PathOwnership -OwnershipKey $own).Exists)

# 3. A normal install directory is still persisted exactly once, idempotently, and
#    is recorded as owned.
$InstallDir = 'C:\ProgramData\StepCodeFixture\bin'
$AgentDir = 'C:\ProgramData\StepCodeFixture\agent'
Write-Result -ResolvedVersion '9.9.9' -EnvironmentKey $key -OwnershipKey $own
'normal={0}' -f (ReadRaw)
Write-Result -ResolvedVersion '9.9.9' -EnvironmentKey $key -OwnershipKey $own
'idempotent={0}' -f (ReadRaw)
'kind={0}' -f ((Get-Item ('HKCU:\' + $key)).GetValueKind('Path'))
'owned-count={0}' -f (@((Read-PathOwnership -OwnershipKey $own).Directories).Count)
'real-unchanged={0}' -f ((ReadReal) -eq $realBefore)

`;
		const scriptPath = join(tmpdir(), `step-writeresult-${suffix}.ps1`);
		try {
			await mkdir(join(repoFixture, ".git"), { recursive: true });
			await mkdir(join(repoFixture, "agent"), { recursive: true });
			await writePowerShellTestScript(scriptPath, `${functions.join("\n")}\n${registryFixtureHarness(rootPath.slice("HKCU:\\".length), harness)}`);
			const result = spawnSync(
				powershellShell,
				["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath],
				{ encoding: "utf8" },
			);
			assert.equal(result.status, 0, `Write-Result harness should exit 0: ${result.stderr}`);

			// Assertions read the region after the marker so installer banner text
			// cannot be mistaken for a key=value line.
			const afterMarker = result.stdout.split("@@AFTER@@")[1] ?? "";
			const values = Object.fromEntries(
				[...result.stdout.split("@@AFTER@@")[0].split(/\r?\n/u), ...afterMarker.split(/\r?\n/u)]
					.filter((line) => /^(?:optout|repo|normal|idempotent|kind|real|owned)-?(?:[a-z-]+)?=/u.test(line))
					.map((line) => {
						const separator = line.indexOf("=");
						return [line.slice(0, separator), line.slice(separator + 1)];
					}),
			);
			// Fails loudly if a call forgot -EnvironmentKey and hit the real key.
			assert.equal(
				values["real-unchanged"],
				"True",
				"the harness must never modify the real HKCU\\Environment",
			);
			assert.equal(
				values["optout-no-ownership"],
				"True",
				"an opted-out run must not record ownership it never wrote",
			);
			assert.equal(
				values["repo-no-ownership"],
				"True",
				"a refused candidate must not be recorded as owned",
			);
			assert.equal(values["owned-count"], "2", "both appended directories are recorded as owned");
			assert.equal(values["optout-registry-unchanged"], "True", "STEP_NO_MODIFY_PATH must leave the registry alone");
			assert.equal(values["optout-session-unchanged"], "True", "STEP_NO_MODIFY_PATH must leave the session PATH alone");
			assert.equal(values["repo-registry-unchanged"], "True", "a repository candidate must be refused, not persisted");
			assert.equal(
				values.normal,
				// The seeded value keeps its un-expanded %VAR% entry, with the two new
				// directories appended after it.
				`${seededValue};C:\\ProgramData\\StepCodeFixture\\bin;C:\\ProgramData\\StepCodeFixture\\agent\\bin`,
				"a normal install directory is appended after the existing entries",
			);
			assert.equal(
				values.idempotent,
				values.normal,
				"re-running for the same directories must not append again",
			);
			assert.equal(values.kind, "ExpandString", "the value kind must stay ExpandString");
		} finally {
			await rm(repoFixture, { recursive: true, force: true });
			await rm(scriptPath, { force: true });
		}
	},
);

test(
	"Remove-PathRegistration removes only owned entries and restores absent state (pwsh)",
	{ skip: windowsPowerShellSkip },
	async () => {
		const source = await readFile(ps1Path, "utf8");
		const functions = [
			"Write-Log",
			"Read-PathOwnership",
			"Write-PathOwnership",
			"Clear-PathOwnership",
			"Remove-PathRegistration",
		].map((name) => {
			const match = source.match(new RegExp("function " + name + String.raw` \{[\s\S]*?\n\}`));
			assert.ok(match, `must be able to extract the ${name} function from install.ps1`);
			return match[0];
		});

		// Each case gets its own scratch key so ownership records cannot bleed between
		// them. The real environment is compared before and after.
		const suffix = Math.random().toString(16).slice(2);
		const rootPath = `HKCU:\\Software\\StepCodePathTests-${suffix}`;
		const rootKey = `Software\\StepCodePathTests-${suffix}`;
		const harness = String.raw`
$root = '${rootKey}'
$rootPath = '${rootPath}'
New-Item -Path $rootPath -Force | Out-Null

function NewCase([string]$name) {
  return @{ Env = "$root\$name\Environment"; Own = "$root\$name\Command" }
}
function SetPathValue($case, $value) {
  $k = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($case.Env)
  try {
    if ($null -eq $value) { $k.DeleteValue('Path', $false) }
    else { $k.SetValue('Path', $value, [Microsoft.Win32.RegistryValueKind]::ExpandString) }
  } finally { $k.Close() }
}
function ReadPathValue($case) {
  $k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($case.Env)
  if (-not $k) { return '<no-key>' }
  try {
    $v = $k.GetValue('Path', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    if ($null -eq $v) { return '<absent>' }
    return [string]$v
  } finally { $k.Close() }
}
function ReadReal {
  $k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment')
  if (-not $k) { return $null }
  try { return $k.GetValue('Path', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames) }
  finally { $k.Close() }
}
$realBefore = ReadReal

# A. Value absent before the install: after the install writes the entries, removal
#    deletes the value again instead of leaving '' behind.
$a = NewCase 'a'
SetPathValue $a $null
SetPathValue $a 'C:\ProgramData\CaseA\bin;C:\ProgramData\CaseA\agent\bin'
Write-PathOwnership -Directories @('C:\ProgramData\CaseA\bin', 'C:\ProgramData\CaseA\agent\bin') -PathWasAbsent $true -OwnershipKey $a.Own
'absent-recorded={0}' -f (Read-PathOwnership -OwnershipKey $a.Own).PathWasAbsent
$r = Remove-PathRegistration -EnvironmentKey $a.Env -OwnershipKey $a.Own
'absent-removed={0}' -f (@($r.Removed).Count)
'absent-deleted={0}' -f $r.DeletedValue
'absent-final={0}' -f (ReadPathValue $a)
'absent-record-cleared={0}' -f (-not (Read-PathOwnership -OwnershipKey $a.Own).Exists)

# B. Unrelated entries, a user-made duplicate and an empty segment all survive.
$b = NewCase 'b'
SetPathValue $b '%USERPROFILE%\bin;C:\dupe;C:\dupe;;C:\keep;C:\ProgramData\CaseB\bin;C:\ProgramData\CaseB\agent\bin'
Write-PathOwnership -Directories @('C:\ProgramData\CaseB\bin', 'C:\ProgramData\CaseB\agent\bin') -OwnershipKey $b.Own
$r = Remove-PathRegistration -EnvironmentKey $b.Env -OwnershipKey $b.Own
'others-removed={0}' -f (@($r.Removed).Count)
'others-final={0}' -f (ReadPathValue $b)
'others-kind={0}' -f ((Get-Item ('HKCU:\' + $b.Env)).GetValueKind('Path'))

# C. Removal is case-sensitive: a differently-cased entry is not ours.
$c = NewCase 'c'
SetPathValue $c 'C:\PROGRAMDATA\CASEC\BIN'
Write-PathOwnership -Directories @('C:\ProgramData\CaseC\bin') -OwnershipKey $c.Own
$r = Remove-PathRegistration -EnvironmentKey $c.Env -OwnershipKey $c.Own
'case-removed={0}' -f (@($r.Removed).Count)
'case-leftover={0}' -f (@($r.Leftover).Count)
'case-final={0}' -f (ReadPathValue $c)

# D. Running the removal twice is safe and the second run reports nothing.
$d = NewCase 'd'
SetPathValue $d 'C:\keep;C:\ProgramData\CaseD\bin'
Write-PathOwnership -Directories @('C:\ProgramData\CaseD\bin') -OwnershipKey $d.Own
[void](Remove-PathRegistration -EnvironmentKey $d.Env -OwnershipKey $d.Own)
$second = Remove-PathRegistration -EnvironmentKey $d.Env -OwnershipKey $d.Own
'double-second-removed={0}' -f (@($second.Removed).Count)
'double-final={0}' -f (ReadPathValue $d)

'real-unchanged={0}' -f ((ReadReal) -eq $realBefore)
`;
		const scriptPath = join(tmpdir(), `step-unregister-${suffix}.ps1`);
		try {
			await writePowerShellTestScript(scriptPath, `${functions.join("\n")}\n${registryFixtureHarness(rootKey, harness)}`);
			const result = spawnSync(
				powershellShell,
				["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath],
				{ encoding: "utf8" },
			);
			assert.equal(result.status, 0, `unregister harness should exit 0: ${result.stderr}`);
			const values = Object.fromEntries(
				result.stdout
					.trim()
					.split(/\r?\n/u)
					.filter((line) => /^[a-z-]+=/u.test(line))
					.map((line) => {
						const separator = line.indexOf("=");
						return [line.slice(0, separator), line.slice(separator + 1)];
					}),
			);

			assert.equal(values["real-unchanged"], "True", "the harness must never modify the real HKCU\\Environment");
			assert.equal(values["absent-recorded"], "True", "the absent-original state must be recorded");
			assert.equal(values["absent-removed"], "2", "both owned entries are removed");
			assert.equal(values["absent-deleted"], "True", "a value that did not exist before is deleted, not emptied");
			assert.equal(values["absent-final"], "<absent>", "the original state is restored");
			assert.equal(values["absent-record-cleared"], "True", "the ownership record is cleared after removal");
			assert.equal(values["others-removed"], "2", "only the owned entries are removed");
			assert.equal(
				values["others-final"],
				"%USERPROFILE%\\bin;C:\\dupe;C:\\dupe;;C:\\keep",
				"unrelated entries, user duplicates and empty segments survive byte-identically",
			);
			assert.equal(values["others-kind"], "ExpandString", "the value kind is preserved");
			assert.equal(values["case-removed"], "0", "removal compares the exact string, not case-insensitively");
			assert.equal(values["case-leftover"], "1", "the missing entry is reported as released");
			assert.equal(values["case-final"], "C:\\PROGRAMDATA\\CASEC\\BIN", "a differently-cased entry is left alone");
			assert.equal(values["double-second-removed"], "0", "a second removal finds nothing to do");
			assert.equal(values["double-final"], "C:\\keep", "the first removal left the remaining entry intact");
		} finally {
			await rm(scriptPath, { force: true });
		}
	},
);

test(
	"registry fixtures clean only their own subtree after a failure (Windows)",
	{ skip: windowsPowerShellSkip },
	async () => {
		const suffix = Math.random().toString(16).slice(2);
		const rootKey = `Software\\StepCodePathTests-${suffix}`;
		const harness = registryCleanupHarness(rootKey);
		const directory = await mkdtemp(join(tmpdir(), "step-registry-cleanup-"));
		try {
			const scriptPath = join(directory, "cleanup.ps1");
			await writePowerShellTestScript(scriptPath, harness);
			const result = spawnSync(powershellShell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath], { encoding: "utf8" });
			assert.equal(result.status, 0, result.stderr);
			assert.match(result.stdout, /owner-cleaned=True/u);
			assert.match(result.stdout, /sibling-kept=True/u);
			assert.match(result.stdout, /sibling-value=yes/u);
			assert.match(result.stdout, /root-cleaned=True/u);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	},
);

test(
	"strip_step_block is idempotent and never truncates on an unterminated marker (bash)",
	{ skip: commandAvailable("bash", "--version") ? false : "bash unavailable" },
	async () => {
		const source = await readFile(shPath, "utf8");
		const match = source.match(/strip_step_block\(\) \{[\s\S]*?\n\}/);
		assert.ok(match, "must be able to extract strip_step_block from install.sh");

		const dir = await mkdtemp(join(tmpdir(), "step-sh-helper-"));
		const rcWell = join(dir, "rc-well").replace(/\\/g, "/");
		const rcUnterm = join(dir, "rc-unterm").replace(/\\/g, "/");
		const scriptPath = join(dir, "helper-test.sh");
		try {
			// A well-formed "# stepcode ... # stepcode end" block (and the blank line
			// above it) must be removed while surrounding lines survive; a LONE start
			// marker with no end must be preserved verbatim rather than truncating the
			// rest of the rc to EOF (the reviewed data-loss guard).
			const harness = String.raw`
set -euo pipefail
${match[0]}
printf 'keep1\n\n# stepcode\nexport PATH=x\n# stepcode end\nkeep2\n' > "$1"
strip_step_block "$1"
printf '# stepcode\nexport IMPORTANT=keepme\nalias a=b\n' > "$2"
if strip_step_block "$2"; then exit 1; fi
printf 'WELL:%s\n' "$(tr '\n' '|' < "$1")"
printf 'UNTERM_KEEP:%s\n' "$(grep -c 'IMPORTANT=keepme' "$2")"
`;
			await writeFile(scriptPath, harness, "utf8");
			const result = spawnSync("bash", [scriptPath, rcWell, rcUnterm], { encoding: "utf8" });
			assert.equal(result.status, 0, `strip_step_block harness should exit 0: ${result.stderr}`);
			assert.match(
				result.stdout,
				/WELL:keep1\|keep2\|/,
				"well-formed block and its preceding blank must be stripped, surrounding lines intact",
			);
			assert.match(
				result.stdout,
				/UNTERM_KEEP:1/,
				"an unterminated # stepcode marker must not truncate user content below it",
			);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	},
);

// ---------------------------------------------------------------------------
// Bundled search-tool (rg/fd) prefetch — scripts/copy-search-tools.mjs.
// Pre-fetching rg/fd into the archive lets the installer copy them into
// ~/.step-cli/agent/bin with no GitHub download. These assert the asset-naming
// map (pure, no network) and that both installers copy the bundled binary
// before falling back to a download.
// ---------------------------------------------------------------------------

import { assetInfoFor, RG_VERSION, FD_VERSION } from "./copy-search-tools.mjs";

test("copy-search-tools asset naming matches the runtime/installer scheme", () => {
	// ripgrep: musl (static) for linux-x64, gnu for linux-arm64, no tag prefix.
	assert.equal(assetInfoFor("rg", "linux-x64").assetName, `ripgrep-${RG_VERSION}-x86_64-unknown-linux-musl.tar.gz`);
	assert.equal(assetInfoFor("rg", "linux-arm64").assetName, `ripgrep-${RG_VERSION}-aarch64-unknown-linux-gnu.tar.gz`);
	assert.equal(assetInfoFor("rg", "darwin-arm64").assetName, `ripgrep-${RG_VERSION}-aarch64-apple-darwin.tar.gz`);
	assert.equal(assetInfoFor("rg", "darwin-arm64").tag, `${RG_VERSION}`);

	// fd: gnu for linux, v-prefixed tag, .exe on windows.
	assert.equal(assetInfoFor("fd", "linux-x64").assetName, `fd-v${FD_VERSION}-x86_64-unknown-linux-gnu.tar.gz`);
	assert.equal(assetInfoFor("fd", "darwin-x64").tag, `v${FD_VERSION}`);
	assert.equal(assetInfoFor("fd", "windows-x64").assetName, `fd-v${FD_VERSION}-x86_64-pc-windows-msvc.zip`);
	assert.equal(assetInfoFor("fd", "windows-x64").binaryName, "fd.exe");
	assert.equal(assetInfoFor("rg", "windows-arm64").binaryName, "rg.exe");
	// ripgrep has no aarch64 Windows build: windows-arm64 falls back to the x64 asset.
	assert.equal(assetInfoFor("rg", "windows-arm64").assetName, `ripgrep-${RG_VERSION}-x86_64-pc-windows-msvc.zip`);
	assert.equal(assetInfoFor("rg", "linux-x64").binaryName, "rg");

	assert.throws(() => assetInfoFor("rg", "solaris-sparc"), /Unknown target/);
	assert.throws(() => assetInfoFor("awk", "linux-x64"), /Unknown tool/);
});

test("install.sh copies the bundled tool before downloading (static)", async () => {
	const source = await readFile(shPath, "utf8");
	assert.match(
		source,
		/if \[\[ -n "\$bundled_root" && -f "\$\{bundled_root\}\/tools\/\$\{binary\}" \]\]; then/,
		"install.sh must prefer the archive's tools/ binary",
	);
	// The prefer-bundled branch must sit before the GitHub metadata download.
	assert.ok(
		source.indexOf('${bundled_root}/tools/${binary}') < source.indexOf("api.github.com/repos"),
		"the bundled copy must be attempted before the GitHub download fallback",
	);
	assert.match(source, /install_managed_tools "\$archive_root"/, "main must pass the archive root to install_managed_tools");
});

test("install.ps1 copies the bundled tool before downloading (static)", async () => {
	const rendered = renderInstallTemplate(await readFile(ps1Path, "utf8"), BASE_URL);
	assert.ok(
		rendered.includes("$bundled = Join-Path $ExtractDir (Join-Path 'tools' $binaryName)"),
		"install.ps1 must resolve the archive's tools\\ binary",
	);
	assert.ok(
		rendered.indexOf("Join-Path 'tools' $binaryName") < rendered.indexOf("api.github.com/repos"),
		"the bundled copy must be attempted before the GitHub download fallback",
	);
	assert.ok(
		rendered.includes("Install-ManagedTools -TargetId $targetId -WorkDir $workDir -ExtractDir $extractDir"),
		"main must pass the extract dir to Install-ManagedTools",
	);
});
