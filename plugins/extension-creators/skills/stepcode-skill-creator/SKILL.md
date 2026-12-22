---
name: stepcode-skill-creator
description: Create new skills, edit existing skills, and iterate wording. Use when writing SKILL.md from scratch, improving existing skills, turning repeated workflows into reusable skills, or refining descriptions to improve trigger reliability.
---

# Skill Creator

Modified for Step Code; source and license details: [NOTICE](../../NOTICE.md).

Author and iteratively improve local Step Code skills. The loop is: understand the task, draft a skill, try 2–3 realistic prompts, review the outputs with the user, and revise. Start where the user already is; do not restart an existing draft or force a formal evaluation when they asked only to discuss an idea.

## Communicating with the user

Users range from experienced authors to first-timers. Explain unfamiliar terms briefly. An evaluation prompt is simply a test message used to check how a skill behaves. Prefer concrete inputs and observable results over abstract instructions.

## Creating a skill

### Capture intent

Extract answers from the conversation first: tools used, order of steps, corrections, input and output formats. A creation button contains no actual task requirements. Confirm missing essentials before drafting:

1. What should the skill enable the agent to do?
2. When should it trigger, and when should it not trigger?
3. What output format is expected?
4. Which example inputs and outputs define success?

### Choose a location

For project-specific skills, prefer `<project>/.agents/skills/<name>/SKILL.md`; project resources are subject to workspace trust. For a personal cross-project skill, use a user-owned skill directory that the current host discovers, such as `~/.agents/skills/<name>/`, only after confirming that scope.

Step Code also has native project/config/agent skill roots, and hosts can override storage locations. Inspect actual paths rather than assuming every host uses the same home directory or precedence. Existing same-name skills can shadow another copy; preserve the original identity and verify which copy is discovered.

### Write SKILL.md

A skill is a directory with `SKILL.md` and optional `references/`, `scripts/` and `assets/`. Only include files the skill actually needs.

Required YAML frontmatter:

- `name`: lowercase kebab-case, 1–64 characters, matching the directory; no leading/trailing or consecutive hyphens.
- `description`: what the skill does and when it should trigger, nonblank and at most 1024 characters. Include realistic user phrasings; do not bury the trigger only in the body.

For most skills these two fields are enough. Do not invent unsupported metadata or claim that a permission field bypasses host approval.

### Progressive disclosure

Keep metadata concise. Put the main workflow in SKILL.md, aiming for fewer than 500 lines. Move domain-specific detail into reference files and say exactly when to read them. Scripts should remove repeated mechanical work, not hide unreviewed network calls, credential access or destructive actions.

Example structure:

```text
cloud-deploy/
  SKILL.md
  references/
    aws.md
    gcp.md
```

The main skill should route to the relevant provider reference rather than loading every provider document at once. Check that every relative link resolves inside the delivered package.

### Writing style

Use imperative instructions and explain why non-obvious constraints matter. Examples beat long lists of prohibitions. If structured output matters, show a literal example. If a particular tool or command is required, verify that it exists rather than guessing its syntax.

### Test prompts

Propose 2–3 realistic prompts using concrete files, fields and ordinary phrasing, plus a non-trigger or failure case where useful. Reuse the user's examples. Review cases with the user before executing costly or side-effecting work.

Run one case at a time in a fresh context when authorized. Do not start paid model evaluations or parallel agents without consent. A static inspection is not evidence that a model used the skill correctly. If execution is unavailable, provide the cases and expected results and mark the trial pending.

## Reviewing the draft

For each case, confirm that the skill is on disk in a discoverable location. Select it in the composer, or use its actual discovered `/skill:<name>` command. Never invent an installed reference or assume writing a source file installed it.

Review the result and the trace with the user: did the skill activate, meet the output contract, and avoid needless rereads, repeated scripts or loops? Remove unclear or excessive instructions rather than adding ceremony. Check both success and failure behavior.

## Improving the skill

Generalize feedback beyond one sample. Keep only guidance that contributes to the result. Explain the reason behind constraints, and turn genuinely repeated mechanical work into a small optional helper with explicit inputs and outputs.

Revise, rerun the agreed cases, show what changed, and stop when the user is satisfied or further changes no longer help. Do not call an unrun case passed.

## Updating an existing skill

Preserve its name and directory instead of creating a `-v2` duplicate. Inspect existing content and retain intentional behavior. If its source is read-only or managed by a plugin, do not edit the installed cache: prepare a writable source change and explain the manual import or replacement step.

Do not assume that same-name copies remain separately addressable. Discovery has precedence and collision handling; verify the actual loaded path, and ask before overwriting a user-owned skill. Respect disabled skills and do not silently re-enable them.

## Deliver

Give the actual source path, scope, trigger, example invocation, test cases, validation results and remaining limitations.

For portable handoff, deliver `SKILL.md` alone only if it is self-contained. If the skill needs companion files or an archive was requested, follow [portable ZIP packaging](../../references/portable-zip.md), use `/` in entry names and inspect the finished package. Preserve the source and mark packaging as pending if you cannot make a checked archive. Guide the user through manual installation in their environment and let them decide whether to acknowledge any third-party notice if shown. Report archive checks, product preflight, actual import and trial separately; file creation does not prove installation or model effectiveness.
