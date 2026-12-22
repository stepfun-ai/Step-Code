/** Pure content embedded with the existing built-in marketplace, including standalone binaries. */
const pluginCreator = `---
name: stepcode-plugin-creator
description: Create or update Step Code plugin source, validate its actual components, and guide local installation and testing. Use when creating plugins, changing their capabilities or manifests, or packaging reusable skills, commands and MCP integrations.
---

# Plugin Creator

Modified for Step Code; source and license details: [NOTICE](../../NOTICE.md).

Deliver implemented plugin source and precise instructions to import and try it in Step Code. Use the Step Code declarative plugin format.

The handoff is manual. Do not install, enable, replace, publish or register a marketplace merely because this skill was selected. A skill reference alone contains no requirements: ask what the plugin should do before generating files. Reuse answers already present in the conversation.

## 1. Define the outcome and source

Read the workspace instructions. Confirm purpose, name, components and destination. Define a representative input and an observable expected result; use these for the smoke test and the final trial prompt.

Default source location: \`<workspace>/plugins/<slug>/\`. An explicit directory wins. For an existing plugin, inspect and edit its original source while retaining identity. Do not overwrite another plugin or unrelated work.

Read [the plugin format](references/plugin-format.md) before choosing components. Only declare capabilities the current host actually supports.

## 2. Create and implement

Create \`step.plugin.json\` at the package root and only the required component directories. Keep the directory name and manifest id consistent. Use the available file tools; users do not need a globally installed toolchain just to receive source files.

Implement the requested behavior and replace scaffold descriptions with concrete purposes. An MCP handshake and empty tool list are not a working integration. Never invent an endpoint, OAuth client, API key or successful authorization. Keep secrets out of source and example archives.

Preserve existing source. Normal iteration edits implemented files and increments the semantic version; it does not re-scaffold or force-overwrite. Record blockers rather than removing requested behavior to make validation pass.

## 3. Check what the environment can verify

Check JSON, a safe nonempty id, declared paths, path containment, actual SKILL.md files, command files and unresolved placeholders. For skills, verify frontmatter names and descriptions. Run the representative smoke test when its runtime is available.

Use only validation commands that exist in the current environment. Do not invent a plugin validation subcommand. File inspection, installation, an MCP connection, and successful business operations are different checks. Report unavailable runtime or credential-dependent checks explicitly.

## 4. Prepare a local import

Read [portable ZIP packaging](../../references/portable-zip.md) and [installation and trial](references/installing-and-testing.md) before packaging a portable handoff. Unless source-only delivery was requested, package the reviewed files under one plugin root, with \`/\` in ZIP entry names on every platform. Reopen and inspect the finished ZIP before handing it off.

Do not execute bundled third-party scripts just to create an archive. If you cannot build and inspect a portable ZIP, deliver the source directory and mark packaging as pending. Do not ask the user to install a development environment merely to click through the UI.

If the user explicitly requested a local marketplace, use the format in the reference and preserve unrelated entries, metadata and order. Creating its catalog does not register it or install a plugin.

## 5. Guide the user's import steps

Provide the actual archive path and instruct the user to import it using their host's plugin installation flow and inspect the resulting installation. Respect disabled choices and distinguish installed files from dependency setup and account authorization.

Give a small new-conversation trial prompt and its expected result. Select the installed plugin/skill through the composer only after installation. Never fabricate an installed skill path; a source path is not an installed reference.

## 6. Deliver with accurate status

Reply in the user's language with the source directory, package path, actual plugin id and version, import steps, trial prompt, completed checks and pending checks. Keep installation and user trial pending unless their completion has been observed.

Existing installations are not silently overwritten. Preserve source on failure, diagnose the reported error and correct only the relevant files. Publication, replacement of an installed version and remote writes require separate confirmation.
`;

const skillCreator = `---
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

For project-specific skills, prefer \`<project>/.agents/skills/<name>/SKILL.md\`; project resources are subject to workspace trust. For a personal cross-project skill, use a user-owned skill directory that the current host discovers, such as \`~/.agents/skills/<name>/\`, only after confirming that scope.

Step Code also has native project/config/agent skill roots, and hosts can override storage locations. Inspect actual paths rather than assuming every host uses the same home directory or precedence. Existing same-name skills can shadow another copy; preserve the original identity and verify which copy is discovered.

### Write SKILL.md

A skill is a directory with \`SKILL.md\` and optional \`references/\`, \`scripts/\` and \`assets/\`. Only include files the skill actually needs.

Required YAML frontmatter:

- \`name\`: lowercase kebab-case, 1–64 characters, matching the directory; no leading/trailing or consecutive hyphens.
- \`description\`: what the skill does and when it should trigger, nonblank and at most 1024 characters. Include realistic user phrasings; do not bury the trigger only in the body.

For most skills these two fields are enough. Do not invent unsupported metadata or claim that a permission field bypasses host approval.

### Progressive disclosure

Keep metadata concise. Put the main workflow in SKILL.md, aiming for fewer than 500 lines. Move domain-specific detail into reference files and say exactly when to read them. Scripts should remove repeated mechanical work, not hide unreviewed network calls, credential access or destructive actions.

Example structure:

\`\`\`text
cloud-deploy/
  SKILL.md
  references/
    aws.md
    gcp.md
\`\`\`

The main skill should route to the relevant provider reference rather than loading every provider document at once. Check that every relative link resolves inside the delivered package.

### Writing style

Use imperative instructions and explain why non-obvious constraints matter. Examples beat long lists of prohibitions. If structured output matters, show a literal example. If a particular tool or command is required, verify that it exists rather than guessing its syntax.

### Test prompts

Propose 2–3 realistic prompts using concrete files, fields and ordinary phrasing, plus a non-trigger or failure case where useful. Reuse the user's examples. Review cases with the user before executing costly or side-effecting work.

Run one case at a time in a fresh context when authorized. Do not start paid model evaluations or parallel agents without consent. A static inspection is not evidence that a model used the skill correctly. If execution is unavailable, provide the cases and expected results and mark the trial pending.

## Reviewing the draft

For each case, confirm that the skill is on disk in a discoverable location. Select it in the composer, or use its actual discovered \`/skill:<name>\` command. Never invent an installed reference or assume writing a source file installed it.

Review the result and the trace with the user: did the skill activate, meet the output contract, and avoid needless rereads, repeated scripts or loops? Remove unclear or excessive instructions rather than adding ceremony. Check both success and failure behavior.

## Improving the skill

Generalize feedback beyond one sample. Keep only guidance that contributes to the result. Explain the reason behind constraints, and turn genuinely repeated mechanical work into a small optional helper with explicit inputs and outputs.

Revise, rerun the agreed cases, show what changed, and stop when the user is satisfied or further changes no longer help. Do not call an unrun case passed.

## Updating an existing skill

Preserve its name and directory instead of creating a \`-v2\` duplicate. Inspect existing content and retain intentional behavior. If its source is read-only or managed by a plugin, do not edit the installed cache: prepare a writable source change and explain the manual import or replacement step.

Do not assume that same-name copies remain separately addressable. Discovery has precedence and collision handling; verify the actual loaded path, and ask before overwriting a user-owned skill. Respect disabled skills and do not silently re-enable them.

## Deliver

Give the actual source path, scope, trigger, example invocation, test cases, validation results and remaining limitations.

For portable handoff, deliver \`SKILL.md\` alone only if it is self-contained. If the skill needs companion files or an archive was requested, follow [portable ZIP packaging](../../references/portable-zip.md), use \`/\` in entry names and inspect the finished package. Preserve the source and mark packaging as pending if you cannot make a checked archive. Guide the user through manual installation in their environment and let them decide whether to acknowledge any third-party notice if shown. Report archive checks, product preflight, actual import and trial separately; file creation does not prove installation or model effectiveness.
`;

const pluginFormat = `# Declarative plugin format

The package root contains step.plugin.json. Use a safe lowercase id and an explicit semantic version. The source directory and id should agree.

\`\`\`json
{
  "id": "example-helper",
  "name": "Example Helper",
  "description": "Describe the concrete task this plugin implements.",
  "version": "0.1.0",
  "skills": ["skills"]
}
\`\`\`

With this declaration, create skills/example-task/SKILL.md with matching name and a nonempty description. Only declare directories that exist. Paths must be relative and contained in the package; do not use parent traversal, absolute paths or escaping symlinks.

Supported composition:

- skills: directories containing actual SKILL.md resources.
- commands: directories of Markdown prompt templates, not arbitrary shell binaries. Avoid installing the same task twice as both a skill and command without a reason.
- mcpServers: an object of actual server declarations. A local server uses command/args; a remote server uses url. Check the real server contract and dependencies before choosing either. Do not fabricate a working MCP merely by adding an example URL.
- provision: an optional known CLI dependency. It is not permission to execute an arbitrary installer; explain any unsupported dependency rather than bypassing host controls.

Do not assume arbitrary entry scripts, hooks or a plugin SDK run from this declarative manifest. Verify an actual supported integration before promising additional contribution types. Keep secrets and credentials outside the distributable package.

Optional local marketplace, only if requested: place .step-plugin/marketplace.json under the market root with a safe name and plugins entries containing name, description and source such as ./example-helper. Preserve unrelated entries and their order. Catalog creation and registration are separate actions.
`;

const installingAndTesting = `# Import and verify a local plugin

For an archive handoff, build and inspect the archive using [portable ZIP packaging](../../../references/portable-zip.md). Hand it to the user for manual import. If a third-party risk notice is shown, the user decides whether to acknowledge it and install. Do not import on their behalf. A passed archive check or product preflight does not mean the plugin was installed.

If a dependency must be installed separately, name that prerequisite rather than silently downloading it during validation.

After import, verify installation in plugin management. An installed plugin can still need dependency setup or account authorization. Existing installed directories are not overwritten by this importer. For an update, explain the conflict and obtain explicit approval before removal/reinstallation; preserve user configuration and source. Do not claim a one-click update workflow that the host does not implement.

Give an example task and its expected output. Use a new conversation, select the actual installed skill or plugin, and let the user send the test. Keep the result pending until observed. Do not invoke a paid model, access an account or run remote writes merely to make a test pass.

If a local marketplace was explicitly requested, supply its actual root, name and plugin id; only describe registration controls or CLI commands that have been verified in this environment. ZIP packaging remains a portable fallback for manual handoff. Public publication requires separate permission.
`;

const portableZip = `# Portable ZIP packages for Step Code

Use this reference when delivering a plugin or skill archive for import. Pack only the reviewed files of one resource, not the whole workspace.

## Archive layout

- **Plugin:** Put \`step.plugin.json\` and its declared files in one root. Import also accepts a single wrapper folder with the same layout.
- **Skill:** Put \`SKILL.md\` and its required references, scripts and assets in one root. A \`.skill\` archive uses ZIP format too. Deliver a standalone \`SKILL.md\` only when it needs no other files.
- On **every** platform, ZIP entry names use \`/\`, for example \`skills/example-task/SKILL.md\`. The importer rejects \`\\\` in a stored name, even on Windows. Keep names relative and portable: no drive letters, leading slash, empty or \`.\`/\`..\` components, Windows reserved names, trailing dots/spaces, links, or duplicate names after case folding and Unicode normalization. Do not use an archiver that emits backslashes.
- Include only required regular files and their required license notices. Exclude credentials, private configuration, caches, \`node_modules\` and version-control data. Keep the output outside the source directory and do not overwrite an existing archive.
- Use an ordinary unencrypted ZIP (stored or deflated, no ZIP64). Upload limit: 32 MiB. Expanded limits: plugins 64 MiB and up to 6000 entries; skills 128 MiB and up to 16000 entries. A skill's \`SKILL.md\` must be at most 512 KiB.

## Make and reopen the archive

If Python 3 is already available, use its standard library as below. Run from the workspace and replace the example root, output and file list with the actual reviewed paths. For a skill, list \`SKILL.md\` and every required companion file instead. Other available tools are fine if they preserve the same stored names and layout.

\`\`\`python
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

root = Path("plugins/example-helper").resolve(strict=True)
output = root.parent / "example-helper-0.1.0.zip"
files = [root / "step.plugin.json", root / "skills/example-task/SKILL.md"]
entries = [(path, path.relative_to(root).as_posix()) for path in files]
for path, name in entries:
    if path.resolve(strict=True) != path or not path.is_file() or "\\\\" in name:
        raise ValueError(f"Not a portable regular file: {name}")

with ZipFile(output, "x", compression=ZIP_DEFLATED, allowZip64=False) as archive:
    for path, name in entries:
        archive.write(path, arcname=name)

with ZipFile(output) as archive:
    stored = [entry.orig_filename for entry in archive.infolist()]
    if stored != [name for _, name in entries] or archive.testzip() is not None:
        raise ValueError("Archive entries or CRC do not match the expected package")
print(output)
\`\`\`

Inspect the finished archive, including stored names, the expected root file and companions. Rebuild it if the names or contents do not match; never deliver a ZIP that failed these checks. When the target build's validator is available, check these exact bytes without installing: \`readPluginZip\` followed by \`preparePluginPackage\`, or \`readPluginZip\` with \`SKILL_ARCHIVE_LIMITS\` followed by \`prepareSkillPackage\`. Do not invent a CLI command for this. Archive inspection alone is not a product preflight, and preflight is not a successful import or run. Report each check separately. If you cannot produce and inspect a portable archive, deliver the source and mark packaging as pending.
`;

export const BUILTIN_CREATOR_FILES: Readonly<Record<string, string>> = {
	"extension-creators/step.plugin.json": JSON.stringify({
		id: "extension-creators",
		name: "Step Code Creators",
		description: "Create and refine plugins and skills with guided implementation and validation.",
		version: "0.1.0",
		skills: ["skills"],
	}),
	"extension-creators/skills/stepcode-plugin-creator/SKILL.md": pluginCreator,
	"extension-creators/skills/stepcode-plugin-creator/references/plugin-format.md": pluginFormat,
	"extension-creators/skills/stepcode-plugin-creator/references/installing-and-testing.md": installingAndTesting,
	"extension-creators/references/portable-zip.md": portableZip,
	"extension-creators/skills/stepcode-skill-creator/SKILL.md": skillCreator,
	"extension-creators/NOTICE.md":
		"# Creator prompt provenance and modifications\n\nCopyright 2026 Z.AI Co., Ltd\n\nAdapted from https://github.com/zai-org/ZCode/tree/a9fe401eede6e6e5e01be9048679c206fe6f02d9 :\n- apps/zcode-cli/packages/plugin-creator-plugin/skills/plugin-creator/SKILL.md (package 0.1.1)\n- apps/zcode-cli/packages/skill-creator-plugin/skills/skill-creator/SKILL.md (package 0.1.0)\n\nThe package manifests declare MIT. The repository LICENSE and NOTICE declare Apache-2.0 for first-party source; both license texts are retained here. The upstream root NOTICE states that the repository license does not replace independent third-party terms. No helper scripts, icons or binaries from that repository are included.\n\nModified for Step Code: skill names, product wording, discovery paths, declarative manifest, available installation controls, dependency boundaries and validation guidance. The plugin-format and installation references are adapted to this host rather than claiming compatibility with the original product. The authoring, example-driven testing and user-feedback loops are retained. This notice records source provenance, not an endorsement or runtime instruction.\n",
	"extension-creators/LICENSE-MIT.txt":
		'MIT License\n\nCopyright 2026 Z.AI Co., Ltd\n\nPermission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:\n\nThe above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.\n\nTHE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.\n',
	"extension-creators/LICENSE-APACHE-2.0.txt":
		'\n                                 Apache License\n                           Version 2.0, January 2004\n                        http://www.apache.org/licenses/\n\n   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION\n\n   1. Definitions.\n\n      "License" shall mean the terms and conditions for use, reproduction,\n      and distribution as defined by Sections 1 through 9 of this document.\n\n      "Licensor" shall mean the copyright owner or entity authorized by\n      the copyright owner that is granting the License.\n\n      "Legal Entity" shall mean the union of the acting entity and all\n      other entities that control, are controlled by, or are under common\n      control with that entity. For the purposes of this definition,\n      "control" means (i) the power, direct or indirect, to cause the\n      direction or management of such entity, whether by contract or\n      otherwise, or (ii) ownership of fifty percent (50%) or more of the\n      outstanding shares, or (iii) beneficial ownership of such entity.\n\n      "You" (or "Your") shall mean an individual or Legal Entity\n      exercising permissions granted by this License.\n\n      "Source" form shall mean the preferred form for making modifications,\n      including but not limited to software source code, documentation\n      source, and configuration files.\n\n      "Object" form shall mean any form resulting from mechanical\n      transformation or translation of a Source form, including but\n      not limited to compiled object code, generated documentation,\n      and conversions to other media types.\n\n      "Work" shall mean the work of authorship, whether in Source or\n      Object form, made available under the License, as indicated by a\n      copyright notice that is included in or attached to the work\n      (an example is provided in the Appendix below).\n\n      "Derivative Works" shall mean any work, whether in Source or Object\n      form, that is based on (or derived from) the Work and for which the\n      editorial revisions, annotations, elaborations, or other modifications\n      represent, as a whole, an original work of authorship. For the purposes\n      of this License, Derivative Works shall not include works that remain\n      separable from, or merely link (or bind by name) to the interfaces of,\n      the Work and Derivative Works thereof.\n\n      "Contribution" shall mean any work of authorship, including\n      the original version of the Work and any modifications or additions\n      to that Work or Derivative Works thereof, that is intentionally\n      submitted to Licensor for inclusion in the Work by the copyright owner\n      or by an individual or Legal Entity authorized to submit on behalf of\n      the copyright owner. For the purposes of this definition, "submitted"\n      means any form of electronic, verbal, or written communication sent\n      to the Licensor or its representatives, including but not limited to\n      communication on electronic mailing lists, source code control systems,\n      and issue tracking systems that are managed by, or on behalf of, the\n      Licensor for the purpose of discussing and improving the Work, but\n      excluding communication that is conspicuously marked or otherwise\n      designated in writing by the copyright owner as "Not a Contribution."\n\n      "Contributor" shall mean Licensor and any individual or Legal Entity\n      on behalf of whom a Contribution has been received by Licensor and\n      subsequently incorporated within the Work.\n\n   2. Grant of Copyright License. Subject to the terms and conditions of\n      this License, each Contributor hereby grants to You a perpetual,\n      worldwide, non-exclusive, no-charge, royalty-free, irrevocable\n      copyright license to reproduce, prepare Derivative Works of,\n      publicly display, publicly perform, sublicense, and distribute the\n      Work and such Derivative Works in Source or Object form.\n\n   3. Grant of Patent License. Subject to the terms and conditions of\n      this License, each Contributor hereby grants to You a perpetual,\n      worldwide, non-exclusive, no-charge, royalty-free, irrevocable\n      (except as stated in this section) patent license to make, have made,\n      use, offer to sell, sell, import, and otherwise transfer the Work,\n      where such license applies only to those patent claims licensable\n      by such Contributor that are necessarily infringed by their\n      Contribution(s) alone or by combination of their Contribution(s)\n      with the Work to which such Contribution(s) was submitted. If You\n      institute patent litigation against any entity (including a\n      cross-claim or counterclaim in a lawsuit) alleging that the Work\n      or a Contribution incorporated within the Work constitutes direct\n      or contributory patent infringement, then any patent licenses\n      granted to You under this License for that Work shall terminate\n      as of the date such litigation is filed.\n\n   4. Redistribution. You may reproduce and distribute copies of the\n      Work or Derivative Works thereof in any medium, with or without\n      modifications, and in Source or Object form, provided that You\n      meet the following conditions:\n\n      (a) You must give any other recipients of the Work or\n          Derivative Works a copy of this License; and\n\n      (b) You must cause any modified files to carry prominent notices\n          stating that You changed the files; and\n\n      (c) You must retain, in the Source form of any Derivative Works\n          that You distribute, all copyright, patent, trademark, and\n          attribution notices from the Source form of the Work,\n          excluding those notices that do not pertain to any part of\n          the Derivative Works; and\n\n      (d) If the Work includes a "NOTICE" text file as part of its\n          distribution, then any Derivative Works that You distribute must\n          include a readable copy of the attribution notices contained\n          within such NOTICE file, excluding those notices that do not\n          pertain to any part of the Derivative Works, in at least one\n          of the following places: within a NOTICE text file distributed\n          as part of the Derivative Works; within the Source form or\n          documentation, if provided along with the Derivative Works; or,\n          within a display generated by the Derivative Works, if and\n          wherever such third-party notices normally appear. The contents\n          of the NOTICE file are for informational purposes only and\n          do not modify the License. You may add Your own attribution\n          notices within Derivative Works that You distribute, alongside\n          or as an addendum to the NOTICE text from the Work, provided\n          that such additional attribution notices cannot be construed\n          as modifying the License.\n\n      You may add Your own copyright statement to Your modifications and\n      may provide additional or different license terms and conditions\n      for use, reproduction, or distribution of Your modifications, or\n      for any such Derivative Works as a whole, provided Your use,\n      reproduction, and distribution of the Work otherwise complies with\n      the conditions stated in this License.\n\n   5. Submission of Contributions. Unless You explicitly state otherwise,\n      any Contribution intentionally submitted for inclusion in the Work\n      by You to the Licensor shall be under the terms and conditions of\n      this License, without any additional terms or conditions.\n      Notwithstanding the above, nothing herein shall supersede or modify\n      the terms of any separate license agreement you may have executed\n      with Licensor regarding such Contributions.\n\n   6. Trademarks. This License does not grant permission to use the trade\n      names, trademarks, service marks, or product names of the Licensor,\n      except as required for reasonable and customary use in describing the\n      origin of the Work and reproducing the content of the NOTICE file.\n\n   7. Disclaimer of Warranty. Unless required by applicable law or\n      agreed to in writing, Licensor provides the Work (and each\n      Contributor provides its Contributions) on an "AS IS" BASIS,\n      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or\n      implied, including, without limitation, any warranties or conditions\n      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A\n      PARTICULAR PURPOSE. You are solely responsible for determining the\n      appropriateness of using or redistributing the Work and assume any\n      risks associated with Your exercise of permissions under this License.\n\n   8. Limitation of Liability. In no event and under no legal theory,\n      whether in tort (including negligence), contract, or otherwise,\n      unless required by applicable law (such as deliberate and grossly\n      negligent acts) or agreed to in writing, shall any Contributor be\n      liable to You for damages, including any direct, indirect, special,\n      incidental, or consequential damages of any character arising as a\n      result of this License or out of the use or inability to use the\n      Work (including but not limited to damages for loss of goodwill,\n      work stoppage, computer failure or malfunction, or any and all\n      other commercial damages or losses), even if such Contributor\n      has been advised of the possibility of such damages.\n\n   9. Accepting Warranty or Additional Liability. While redistributing\n      the Work or Derivative Works thereof, You may choose to offer,\n      and charge a fee for, acceptance of support, warranty, indemnity,\n      or other liability obligations and/or rights consistent with this\n      License. However, in accepting such obligations, You may act only\n      on Your own behalf and on Your sole responsibility, not on behalf\n      of any other Contributor, and only if You agree to indemnify,\n      defend, and hold each Contributor harmless for any liability\n      incurred by, or claims asserted against, such Contributor by reason\n      of your accepting any such warranty or additional liability.\n\n   END OF TERMS AND CONDITIONS\n\n   APPENDIX: How to apply the Apache License to your work.\n\n      To apply the Apache License to your work, attach the following\n      boilerplate notice, with the fields enclosed by brackets "[]"\n      replaced with your own identifying information. (Don\'t include\n      the brackets!)  The text should be enclosed in the appropriate\n      comment syntax for the file format. We also recommend that a\n      file or class name and description of purpose be included on the\n      same "printed page" as the copyright notice for easier\n      identification within third-party archives.\n\n   Copyright 2026 Z.AI Co., Ltd\n\n   Licensed under the Apache License, Version 2.0 (the "License");\n   you may not use this file except in compliance with the License.\n   You may obtain a copy of the License at\n\n       http://www.apache.org/licenses/LICENSE-2.0\n\n   Unless required by applicable law or agreed to in writing, software\n   distributed under the License is distributed on an "AS IS" BASIS,\n   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.\n   See the License for the specific language governing permissions and\n   limitations under the License.\n',
};
