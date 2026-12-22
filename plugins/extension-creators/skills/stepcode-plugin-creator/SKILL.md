---
name: stepcode-plugin-creator
description: Create or update Step Code plugin source, validate its actual components, and guide local installation and testing. Use when creating plugins, changing their capabilities or manifests, or packaging reusable skills, commands and MCP integrations.
---

# Plugin Creator

Modified for Step Code; source and license details: [NOTICE](../../NOTICE.md).

Deliver implemented plugin source and precise instructions to import and try it in Step Code. Use the Step Code declarative plugin format.

The handoff is manual. Do not install, enable, replace, publish or register a marketplace merely because this skill was selected. A skill reference alone contains no requirements: ask what the plugin should do before generating files. Reuse answers already present in the conversation.

## 1. Define the outcome and source

Read the workspace instructions. Confirm purpose, name, components and destination. Define a representative input and an observable expected result; use these for the smoke test and the final trial prompt.

Default source location: `<workspace>/plugins/<slug>/`. An explicit directory wins. For an existing plugin, inspect and edit its original source while retaining identity. Do not overwrite another plugin or unrelated work.

Read [the plugin format](references/plugin-format.md) before choosing components. Only declare capabilities the current host actually supports.

## 2. Create and implement

Create `step.plugin.json` at the package root and only the required component directories. Keep the directory name and manifest id consistent. Use the available file tools; users do not need a globally installed toolchain just to receive source files.

Implement the requested behavior and replace scaffold descriptions with concrete purposes. An MCP handshake and empty tool list are not a working integration. Never invent an endpoint, OAuth client, API key or successful authorization. Keep secrets out of source and example archives.

Preserve existing source. Normal iteration edits implemented files and increments the semantic version; it does not re-scaffold or force-overwrite. Record blockers rather than removing requested behavior to make validation pass.

## 3. Check what the environment can verify

Check JSON, a safe nonempty id, declared paths, path containment, actual SKILL.md files, command files and unresolved placeholders. For skills, verify frontmatter names and descriptions. Run the representative smoke test when its runtime is available.

Use only validation commands that exist in the current environment. Do not invent a plugin validation subcommand. File inspection, installation, an MCP connection, and successful business operations are different checks. Report unavailable runtime or credential-dependent checks explicitly.

## 4. Prepare a local import

Read [portable ZIP packaging](../../references/portable-zip.md) and [installation and trial](references/installing-and-testing.md) before packaging a portable handoff. Unless source-only delivery was requested, package the reviewed files under one plugin root, with `/` in ZIP entry names on every platform. Reopen and inspect the finished ZIP before handing it off.

Do not execute bundled third-party scripts just to create an archive. If you cannot build and inspect a portable ZIP, deliver the source directory and mark packaging as pending. Do not ask the user to install a development environment merely to click through the UI.

If the user explicitly requested a local marketplace, use the format in the reference and preserve unrelated entries, metadata and order. Creating its catalog does not register it or install a plugin.

## 5. Guide the user's import steps

Provide the actual archive path and instruct the user to import it using their host's plugin installation flow and inspect the resulting installation. Respect disabled choices and distinguish installed files from dependency setup and account authorization.

Give a small new-conversation trial prompt and its expected result. Select the installed plugin/skill through the composer only after installation. Never fabricate an installed skill path; a source path is not an installed reference.

## 6. Deliver with accurate status

Reply in the user's language with the source directory, package path, actual plugin id and version, import steps, trial prompt, completed checks and pending checks. Keep installation and user trial pending unless their completion has been observed.

Existing installations are not silently overwritten. Preserve source on failure, diagnose the reported error and correct only the relevant files. Publication, replacement of an installed version and remote writes require separate confirmation.
