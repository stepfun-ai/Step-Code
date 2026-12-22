#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly script_dir
cd "$script_dir"

excludes=()
exclude_count=0
shard=""
shard_requested=false
scopes=()
scope_count=0
while [[ $# -gt 0 ]]; do
	case "$1" in
		--exclude)
			if [[ $# -lt 2 ]]; then
				printf '%s\n' "--exclude requires a package directory" >&2
				exit 2
			fi
			excludes+=("$2")
			exclude_count=$((exclude_count + 1))
			shift 2
			;;
		--exclude=*)
			excludes+=("${1#*=}")
			exclude_count=$((exclude_count + 1))
			shift
			;;
		--shard)
			if [[ $# -lt 2 ]]; then
				printf '%s\n' "--shard requires a value" >&2
				exit 2
			fi
			shard="$2"
			shard_requested=true
			shift 2
			;;
		--shard=*)
			shard="${1#*=}"
			shard_requested=true
			shift
			;;
		--)
			shift
			while [[ $# -gt 0 ]]; do
				scopes+=("$1")
				scope_count=$((scope_count + 1))
				shift
			done
			;;
		*)
			scopes+=("$1")
			scope_count=$((scope_count + 1))
			shift
			;;
	esac
done

if [[ "$shard_requested" == true ]]; then
	if [[ ! "$shard" =~ ^([1-9][0-9]*)/([1-9][0-9]*)$ ]]; then
		printf 'Invalid shard %s; expected <index>/<total>\n' "$shard" >&2
		exit 2
	fi
	shard_index="${BASH_REMATCH[1]}"
	shard_total="${BASH_REMATCH[2]}"
	if (( shard_index > shard_total )); then
		printf 'Invalid shard %s; index exceeds total\n' "$shard" >&2
		exit 2
	fi
	if [[ "$scope_count" -ne 1 ]]; then
		printf '%s\n' "--shard requires exactly one package scope" >&2
		exit 2
	fi
	# coding-agent runs Vitest, whose --shard flag takes <index>/<total>.
	case "${scopes[0]}" in
		packages/coding-agent | ./packages/coding-agent | @step-harness/coding-agent)
			shard_runner=vitest
			;;
		*)
			printf '%s\n' "--shard is supported only for packages/coding-agent" >&2
			exit 2
			;;
	esac
fi
if [[ "$exclude_count" -gt 0 && "$shard_requested" == true ]]; then
	printf '%s\n' "--exclude cannot be combined with --shard" >&2
	exit 2
fi
if [[ "$exclude_count" -gt 0 && "$scope_count" -gt 0 ]]; then
	printf '%s\n' "--exclude cannot be combined with package scopes" >&2
	exit 2
fi
exclude_filters=()
if [[ "$exclude_count" -gt 0 ]]; then
	for exclude in "${excludes[@]}"; do
		exclude="${exclude#./}"
		exclude="${exclude%/}"
		# An exclusion that names no package would silently run everything.
		if [[ -z "$exclude" || ! -f "$exclude/package.json" ]]; then
			printf 'No such package directory to exclude: %s\n' "$exclude" >&2
			exit 2
		fi
		exclude_filters+=(--filter "!./$exclude")
	done
fi

# Tests import workspace packages through their package entrypoints, which
# point at ignored dist/ files. Build those outputs on the first test run in a
# fresh worktree; established worktrees keep the existing fast path.
build_outputs=(
	"packages/tui/dist/index.js"
	"packages/telemetry/dist/index.js"
	"packages/providers/dist/index.js"
	"packages/agent-core/dist/index.js"
	"packages/config/dist/index.js"
	"packages/lark-adapter/dist/index.js"
	"packages/coding-agent/dist/index.js"
	"apps/cli/dist/main.js"
)
needs_build=false
for output in "${build_outputs[@]}"; do
	if [[ ! -f "$output" ]]; then
		needs_build=true
		break
	fi
done

if [[ "$needs_build" == true ]]; then
	echo "Workspace build output is missing; running the offline build before tests."
	pnpm run build:offline
fi

# Isolate user resources, credentials, temporary files, and tool configuration.
# A suite that launches a source-loaded child creates an IPC socket below TMPDIR
# (`step-test.XXXXXX/tmp/step-source-child-XXXXXX/tsx-NNN/NNNNN.pipe`), and a
# Unix socket path cannot exceed 104 bytes: that suffix alone is 67, so a longer
# parent cannot hold one. The macOS default temp root already exceeds 36 bytes.
temp_parent="${TMPDIR:-/tmp}"
if [[ ${#temp_parent} -gt 36 && -d /tmp ]]; then
	temp_parent=/tmp
fi
temp_parent="${temp_parent%/}"
test_root="$(mktemp -d "$temp_parent/step-test.XXXXXX")"
git_askpass="$(type -P false)"
readonly temp_parent test_root git_askpass

mkdir -p "$test_root/home/.config" "$test_root/tmp" "$test_root/cache/npm"
# Mark the generated root so cleanup can verify ownership before deleting it.
touch "$test_root/.step-test-owned" "$test_root/npm-userconfig" "$test_root/npm-globalconfig"

# Only remove the marked directory created above, never an unverified path.
cleanup() {
	local status=$?
	trap - EXIT

	case "$test_root" in
		"$temp_parent"/step-test.*)
			if [[ -d "$test_root" && ! -L "$test_root" && -f "$test_root/.step-test-owned" ]]; then
				rm -rf -- "$test_root"
			else
				printf "Refusing to remove unverified test directory: %s\n" "$test_root" >&2
				[[ $status -ne 0 ]] || status=1
			fi
			;;
		*)
			printf "Refusing to remove unexpected test directory: %s\n" "$test_root" >&2
			[[ $status -ne 0 ]] || status=1
			;;
	esac

	exit "$status"
}
trap cleanup EXIT

# Start from an empty environment and allow only required platform and test settings.
test_env=(
	"PATH=$PATH"
	"PWD=$PWD"
	"HOME=$test_root/home"
	"USERPROFILE=$test_root/home"
	"TMPDIR=$test_root/tmp"
	"TMP=$test_root/tmp"
	"TEMP=$test_root/tmp"
	"XDG_CONFIG_HOME=$test_root/home/.config"
	"XDG_CACHE_HOME=$test_root/cache"
	"LANG=C"
	"LC_ALL=C"
	"TZ=UTC"
	"GIT_CONFIG_NOSYSTEM=1"
	"GIT_CONFIG_GLOBAL=/dev/null"
	"GIT_TERMINAL_PROMPT=0"
	"GIT_ASKPASS=$git_askpass"
	"GIT_EDITOR=true"
	"GIT_SEQUENCE_EDITOR=true"
	"NPM_CONFIG_USERCONFIG=$test_root/npm-userconfig"
	"NPM_CONFIG_GLOBALCONFIG=$test_root/npm-globalconfig"
	"NPM_CONFIG_CACHE=$test_root/cache/npm"
	"STEP_NO_LOCAL_LLM=1"
	"AWS_EC2_METADATA_DISABLED=true"
)

# The package manager resolves its pinned version from a tool cache under the
# user's home. Keep those caches reachable: with a replaced HOME it would
# download the pinned manager again, which a runner without package registry
# access cannot do.
for name in COREPACK_HOME PNPM_HOME; do
	value="${!name-}"
	[[ -z "$value" ]] || test_env+=("$name=$value")
done
if [[ -z "${COREPACK_HOME-}" && -d "$HOME/.cache/node/corepack" ]]; then
	test_env+=("COREPACK_HOME=$HOME/.cache/node/corepack")
fi
if [[ -z "${PNPM_HOME-}" && -d "$HOME/.local/share/pnpm" ]]; then
	test_env+=("PNPM_HOME=$HOME/.local/share/pnpm")
fi

# Native Windows needs these inherited values to launch child processes.
for name in SystemRoot SYSTEMROOT WINDIR COMSPEC PATHEXT; do
	value="${!name-}"
	[[ -z "$value" ]] || test_env+=("$name=$value")
done

# Preserve CI detection only for runner behavior and test reporting.
for name in CI GITHUB_ACTIONS; do
	value="${!name-}"
	[[ -z "$value" ]] || test_env+=("$name=$value")
done

echo "Running tests without API keys in isolated home: $test_root/home"

# Optional scope: package directories or pnpm selectors. Iteration work runs the
# affected packages; a full run is the evidence for updating a pull request.
# --shard and package scopes leave the scripts suite out; --exclude runs it
# explicitly before the workspace packages that are not excluded.
if [[ "$shard_requested" == true ]]; then
	printf "Sharded test run: %s %s\n" "${scopes[0]}" "$shard"
	env -i "${test_env[@]}" pnpm --filter @step-harness/coding-agent exec vitest --run --shard "$shard"
elif [[ "$exclude_count" -gt 0 ]]; then
	printf "Running scripts and all packages except: %s\n" "${excludes[*]}"
	env -i "${test_env[@]}" pnpm run test:scripts
	env -i "${test_env[@]}" pnpm -r "${exclude_filters[@]}" --if-present test
elif [[ "$scope_count" -gt 0 ]]; then
	test_command=(pnpm -r)
	for scope in "${scopes[@]}"; do
		selector="$scope"
		if [[ -d "$scope" && -f "$scope/package.json" ]]; then
			selector="./$scope"
		elif [[ "$scope" == */* ]]; then
			printf "No such package directory: %s\n" "$scope" >&2
			printf "usage: ./test.sh [--shard <index>/<total>] [--exclude <package-dir> ...] [package-dir|selector ...]\n" >&2
			exit 2
		fi
		# A selector that matches nothing would otherwise exit zero without running a test.
		matched="$(pnpm -r --filter "$selector" ls --depth -1 --json 2>/dev/null || true)"
		if [[ -z "$matched" || "$matched" == "[]" ]]; then
			printf "No workspace package matches: %s\n" "$scope" >&2
			printf "usage: ./test.sh [--shard <index>/<total>] [--exclude <package-dir> ...] [package-dir|selector ...]\n" >&2
			exit 2
		fi
		test_command+=(--filter "$selector")
	done
	test_command+=(--if-present test)
	printf "Scoped test run: %s\n" "${scopes[*]}"
	env -i "${test_env[@]}" "${test_command[@]}"
else
	env -i "${test_env[@]}" npm test
fi
