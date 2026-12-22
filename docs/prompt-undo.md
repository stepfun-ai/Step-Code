# Undoing the latest prompt

`/undo` removes the newest turn from the active branch — the user message, its
assistant replies, tool results and custom messages — and puts the prompt back
into the input. It never physically deletes history: the session file, id and
title stay, model and thinking selection is retained, and the old records remain
on disk for `/tree` and fork.

The kernel owns the transaction (`AgentSession.beginUndo` / `commitUndo`). The
CLI presents the scope choice and restores the text it gets back.

## Flow

1. If a turn is running, it is interrupted and the session waits until it is
   settled: no run, retry, compaction, queued prompt or bash command.
2. The kernel reads the turn's file changes from its recorded tool results and
   returns a preview: the typed prompt, its images, the tracked files, and any
   write it cannot revert.
3. The host asks for a scope only when there is something to decide:
   **conversation only** (default) or **conversation and files**. Cancelling
   leaves the interrupted turn stopped and changes nothing.
4. `commitUndo` checks every file before cutting anything, moves the leaf before
   the user message (`session_tree` with `cause: "prompt-undo"`), writes a
   journal entry as the first record after the cut, restores the files, and
   writes a commit marker.
5. The host puts the text (and images) back into its input and acknowledges the
   operation. Until it does, the next `/undo` replays the same result instead of
   undoing an earlier turn.

## Safety

- A file that no longer matches the turn's patches refuses the whole undo; no
  file is written. The same applies to a missing file.
- Decided by allowlist, not by naming the writers: only tools known to be
  read-only (`read_file`, `search_files`, `list_directory`, `find_files`,
  `find_tools`, `read`/`ls`/`find`/`grep`, and the session-state tools such as
  `task_*`, `get_goal`, `clarify_user`, `exit_plan_mode`) leave the file scope
  available. Anything else may have written the workspace without recording it —
  a command (`run_command`, `bash`, `powershell`), another agent (`subagent`,
  `agent_send`), a workflow, an MCP server's tool (`server__tool`), a plugin's
  tool registered tomorrow — and an `edit`/`write` whose embedded `then_run`
  executed. A new read-only tool only costs a refused file rollback; a new
  writing tool mistaken for read-only would let an undo half-restore a turn.
- When a turn has no tracked file change at all, there is nothing to choose: the
  conversation rollback runs directly and the status names the writes that stay.
- The journal entry carries the restored text, so a crash after the cut is
  finished on the next undo rather than leaving a half-applied branch.
- A surviving active goal is paused, like a prompt rewrite: it must not
  immediately re-run the work that was undone.

## Surface

- CLI: `/undo` in the composer; the scope is a selector, the text goes back into
  the editor and images come back as `[Image #N]` placeholders.

## Boundaries

File restoration covers only paths the turn's own `edit` / `write` (or Step's
`edit_file` / `write_file`) recorded. External side effects — deployments,
messages sent by tools, commands that changed files — are not undone.
