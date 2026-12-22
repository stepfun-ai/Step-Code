# Command permissions

Explicit per-tool overrides remain effective, including `deny` and `confirm`
under Full Access. Otherwise, shared command analysis
returns one of three outcomes:

| Analysis | Ask / Approve for Me | Full Access (acknowledged) | Ask / Approve for Me without an approval channel |
| --- | --- | --- | --- |
| A built-in dangerous rule matched | Confirm each call | Run without confirmation | Deny |
| Syntax or executable input could not be fully analyzed | Confirm each call, explaining the uncertainty | Run without confirmation | Deny |
| A statically detected write lands outside the [writable roots](#workspace-write-boundary) | Confirm each call, naming the location | Run without confirmation | Ordinary unattended policy |
| Analysis completed without a rule match | Ordinary tier/tool policy | Run without confirmation | Ordinary unattended policy |

Full Access is the only tier that runs a detected dangerous command or an
unanalyzable one; it requires the one-time risk acknowledgment and is the sole
behavioral difference from Approve for Me. Unresolved analysis is not reported
as a detected dangerous command.
`StepToolDecision.analysisIncomplete` distinguishes it from `hazardous`.
Outside Full Access, neither outcome can use an automatic tool override or unattended `allow`.
Explicit user approval applies only to that call.

`clarify_user` only collects a user decision and is classified with non-mutating
tools. Ask opens its question UI directly rather than first requesting permission
to ask. Explicit `clarify_user: deny` or `confirm` overrides remain effective.

Without an approval channel, a deny ends the run by default. The opt-in
`nonInteractiveDenial: "continue"` (CLI `--non-interactive-denial continue`,
env `STEP_NON_INTERACTIVE_DENIAL=continue`) keeps a recoverable confirmation
blocked but returns it as a failed tool result so the agent can continue.
Unsupported shells and shell-configuration failures still terminate because a
model retry cannot repair the execution environment. Explicit per-tool denial
still terminates, and dangerous commands remain blocked outside Full Access.

## Mirrored Approvals

Interactive tool confirmations explicitly set `mirror: true` on the existing
`ui.confirm` request. A connected Lark screen can answer the same typed request;
it does not change the permission preset or create an unattended approval policy.
The first legal local or remote choice resolves the request and aborts its UI
signal, dismissing the terminal dialog and revoking the remote token. Cancellation
and runtime invalidation fail closed. Disconnect revokes the remote token but
leaves the terminal decision available.

Other extension dialogs are terminal-only unless their caller explicitly opts in
with `mirror: true`. Never opt in secret input, login, or arbitrary custom UI.
The mirror refuses oversized decisions rather than showing a truncated approval.
See [Lark connection](lark-connection.md) for current limits and verification scope.

The product policy in `packages/coding-agent/src/step/permissions.ts` runs through
the existing `tool_call` hook, before foreground/background execution. Clients
render the existing confirmation request; they do not implement another policy.
The Step extension supplies the command tool's shell path and command prefix
from the same settings manager. Analysis uses the shared shell resolver; a custom
non-Bash shell cannot inherit a Bash-only ordinary verdict. Foreground prefixes
are analyzed with the submitted command; background execution currently omits
that prefix, matching the existing tool implementation. Embedders with custom
command execution must supply the corresponding `shellContext` to the controller.
Manual `!` input and RPC `bash` use the separate `user_bash` event and are outside
this agent-tool policy.

## Syntax, command semantics, and rules

`shell-analysis.ts` uses the pinned `unbash` parser and explicitly traverses its
typed AST. Simple commands and executable substitutions are retained; array
elements, arithmetic identifiers, conditional operands, case patterns, parameter
values, and quoted words remain data. Function/compound bodies are conservatively
inspected without evaluating control flow. Nested scripts and lazy word parts
are visited explicitly, including their parse errors and source ownership.

The adapter retains input redirections and pipeline relationships.
`command-policy.ts` separately interprets common wrapper options, Bourne-shell
`-c` arguments, literal interpreter stdin, `find -exec`, `xargs`, and literal
`eval` / `trap` scripts and `let` arithmetic. `builtin` wrappers use the same
dispatch. It never reparses ordinary arguments as command lists.
For example:

| Command | Interpretation |
| --- | --- |
| `bash -ec -- 'rm -rf ./build'` | Inspect the actual command string after shell options |
| `bash script.sh -c 'rm -rf ./build'` | Script filename and positional arguments; file contents are not read |
| `args=(rm -rf ./build); printf '%s\n' "${args[@]}"` | Array data and printing |
| `declare -a args=("$(rm -rf ./build)")` | The substitution is executable |
| `printf '%s\n' "$((rm -rf))"` | Arithmetic data, not an rm invocation |
| `sh <<< 'rm -rf ./build'` | Literal stdin consumed as a shell script |
| `cat <<< 'rm -rf ./build'` | Literal stdin consumed as data |

Quoted heredoc bodies remain data unless they feed a known shell consumer.
Unquoted bodies are inspected for substitutions. Backticks and nested compound
syntax are located by the parser, not by a second bracket/comment scanner.
Wrapper options have explicit operand arity; an unsupported option does not
cause the following words to be guessed as a command.
The supported wrappers include `timeout`, `nice`, `setsid`, and `stdbuf`.
`timeout` consumes its duration before locating the executable; `nice` accepts
`-n`/`--adjustment`, while legacy numeric options require review.
Input-appended or replaced `xargs` operands remain unknown values in argv. They
cannot be treated as literal placeholders or omitted when deciding executable
names, option combinations, or shell command strings. Ordinary data-only
consumers such as `xargs echo` still follow ordinary policy.

## Incomplete analysis

A parser is not an execution oracle. Parse errors, missing nested syntax,
unverified heredoc boundaries, unsupported parser representations, and inspection
budget exhaustion produce an explicit unresolved result. There is no fallback
to the previous handwritten lexer and no parse-error-to-allow path.

The pinned parser has known limitations. The adapter conservatively rejects
confidence in escaped ANSI-C heredoc delimiters, continued heredoc lines, certain
continued expansion openers, truncated substitution nodes, and quoted file
descriptors whose syntax provenance was lost. Ambiguous ANSI word values and
unquoted filename expansions remain nonliteral. If such a value determines the
executable, wrapper layout, dangerous-command options, or interpreter script,
approval is required. Ordinary dynamic data arguments, such as `echo "$VALUE"`,
do not require approval solely for being dynamic.
Filename expansion is checked across the complete word, retaining quote and
escape information. A literal `[` command is not a bracket glob.

An unreliable syntax tree produces unresolved analysis rather than a rule match
from its partial tree. When syntax is reliable, a definite dangerous invocation
can still be reported even if another command's runtime arguments are unknown.

Bash syntax is the supported grammar. Other shell dialects do not receive an
automatic safe verdict from a successful Bash parse. Known rule matches remain
conservative; otherwise PowerShell, fish, zsh, and ksh command strings require
review, as do `sh` and `dash`: their heredoc semantics can differ from Bash.
Integer, nameref, and inherited-attribute declarations require review because their attributes can
make later assignments execute arithmetic expressions. Variable-target builtins
(`unset`, `read`, `printf -v`, declarations, and related APIs) accept ordinary
names and literal numeric subscripts; other target expressions require review.
Scalar declarations retain their known assignment target even when the value is
dynamic. Quoted scalar values remain data; unquoted expansion and quoted `$@`
or array `[@]` require a direct, syntactically recognized declaration assignment
to rule out extra operands. Wrappers do not inherit that assignment context.
Array names established by shell syntax or variable-target builtins are retained
across inspected contexts. A declaration assigning an unknown value to a possible
array requires review, since Bash can parse that value again as a compound array
assignment. Known compound values are inspected as array syntax. This is
conservative across branches, loops, and function scopes; it does not infer the
variable's actual runtime type or erase an array possibility after `unset`.
Callbacks passed to `mapfile`/`readarray` also require review. Data arguments such
as a `read` prompt or plain `printf` output are not promoted to executable input.
Parser limits and unsupported constructs are documented boundaries,
not claims that those programs are necessarily dangerous.

This remains static approval inspection, not a sandbox or full shell evaluation.
It does not resolve aliases, track arbitrary runtime values, read script files,
or inspect programs invoked by a command. All branches and function bodies may
be inspected even when a particular execution would not reach them.

## Rules and extension points

The `recursive-force-remove` rule requires both a recursive flag
(`-r`, `-R`, `--recursive`) and a force flag (`-f`, `--force`) on an actual `rm`
invocation. Its target does not affect the result. Combined/split short options
and long options are supported; `--` ends option parsing. Executable names are
matched without case on Windows and conservatively on macOS, whose filesystems
can resolve case variants to the same program. Other POSIX hosts preserve command
name case. Arguments retain their original case on every platform.

`destructive-git` is also a `shell` rule. It skips git global options before
the subcommand (`-C <path>`, `-c <k=v>`, `--git-dir[=]`, `--work-tree[=]`,
`--namespace[=]`, `--no-pager`, `-P`, `--bare`, ...), so `git -C repo push -f`
and `sudo git -C repo push -f` match like `git push -f`. It matches `push` with
`-f`/`-d` (also inside clusters such as `-uf`), `--force`, `--force-with-lease`,
`--mirror`, `--delete`, or a refspec starting with `+` (forced) or `:` (delete);
`reset --hard`; and `clean` with `-f`/`--force` (`-fdx`). A dynamic word before
the subcommand leaves it unknown and is not reported. Text that only mentions
git, such as `echo "git push -f"` or a remote `ssh host git push -f`, is data
and no longer matches; the former raw-text rule matched it.

`COMMAND_APPROVAL_RULES` contains typed, named rules:

- `shell` predicates consume analyzed command names and argument values.
- `pattern` rules retain the existing conservative raw-text matching for
  filesystem/device and SQL hazards.

A rule ID identifies a known match. The Boolean `isDangerousCommand()` helper is
a detection query, not an authorization API: callers making permission decisions
must handle `analyzeCommandPolicy()`'s unresolved result as well.
In particular, incomplete syntax can make this Boolean return `false` even when
a preceding fragment contains a dangerous command. It does not mean permission
was granted; the permission controller still requires approval or denies the call.

Changes must test executable forms, data-only controls, and incomplete analysis.
`step-command-policy-shell-semantics.test.ts` compares policy with harmless
real-shell execution in an isolated environment. `step-shell-analysis.test.ts`
covers grammar roles and parser boundaries; `step-command-policy-uncertainty.test.ts`
covers confirmation and unattended denial. Tests must not equate an unexecuted
branch with inert data or silently accept unresolved results as successful parsing.

## Workspace write boundary

Approve for Me lets a mutating call run without confirmation only while every
write it is known to make stays inside the writable roots:

- the workspace: the real path of the session working directory;
- the git worktrees of the workspace's repository (the main worktree and each
  `<common git dir>/worktrees/*/gitdir` entry, cached for 5 s per workspace)
  and directories a host passes as `additionalWritableRoots` (no UI sets them);
- `/tmp` and the OS temporary directory (`os.tmpdir()`, where subagent
  worktrees live on macOS).

A write outside them is confirmed (`action: "confirm"`, `hazardous: false`,
`outsideWorkspace: [paths]`). The reason carries a line
`Outside the workspace: <path>[, <path>…]` (`OUTSIDE_WORKSPACE_REASON_PREFIX`).
Ask already confirms every mutating call; its confirmation carries the same line.
Full Access skips the boundary together with the dangerous-command and
incomplete-analysis gates. The check runs after those gates and before per-tool
overrides, so an `allow` override does not widen it. Reads are never restricted.

| Preset | Write outside the writable roots |
| --- | --- |
| Ask | Confirm, reason names the location |
| Approve for Me | Confirm, reason names the location |
| Full Access | Run without confirmation |
| Without an approval channel | Ordinary unattended policy: denied by default, allowed by `nonInteractiveApproval: "allow"`, reported as a recoverable block with `nonInteractiveDenial: "continue"` |

Containment uses physical paths: each existing path component is resolved
through symlinks (dangling ones too) before `..` is applied, and a missing tail
is appended to its nearest existing ancestor. A symlinked directory inside the
workspace that points elsewhere therefore counts as elsewhere. The comparison is
path-segment aware and case-sensitive, which fails closed on case-insensitive
volumes.

Write locations come from:

- the `path` input of `write_file`, `edit_file`, `write`, and `edit`, including
  the mutation half of a `then_run` call;
- every file an `apply_patch` patch names, read from the patch text by the same
  parser the tool executes with: an add, update or delete target and the
  destination of a move. A patch that does not parse names nothing because the
  tool refuses it before writing;
- shell commands (`run_command`, `bash`, and `then_run`), resolved against
  `run_command`'s `cwd` input or the session directory, literal `cd`/`pushd`
  (scoped to subshells, pipelines, and substitutions; a conditional `cd` is
  assumed to run), `env -C`/`sudo -D`, and a leading `~`:
  - output redirections `>`, `>>`, `>|`, `&>`, `&>>`, `<>`, `N>`, `N>>`,
    `>&file`; descriptor duplication (`2>&1`, `>&2`) and `/dev/null`,
    `/dev/stdout`, `/dev/stderr`, `/dev/tty`, `/dev/fd/*` are not writes;
  - path operands of `tee`, `cp`/`mv`/`install` (destination or `-t`), `ln`,
    `touch`, `mkdir`, `rm`, `rmdir`, `chmod`/`chown`/`chgrp`, `truncate`,
    `dd of=`, `sed -i`, `rsync` (local destination), `curl -o`/`--output`,
    `wget -O`/`-P`, extracting `tar` (`-C` or the current directory), and
    `unzip` (`-d` or the current directory), also behind wrappers and inside
    `bash -c`.

A dynamic target contributes its static directory prefix (`/etc/$X` and
`/etc/*.conf` count as writes under `/etc`); a wholly dynamic target
(`> "$LOG"`) or a relative target after an unknown `cd` is not reported.

This is static inspection, not a sandbox. Variables, `eval` of computed text,
script files, `python -c`, build tools, and any program not listed above can
write anywhere without being seen. Use an OS-level sandbox when that matters.
