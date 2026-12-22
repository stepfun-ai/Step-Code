# Declarative plugin format

The package root contains step.plugin.json. Use a safe lowercase id and an explicit semantic version. The source directory and id should agree.

```json
{
  "id": "example-helper",
  "name": "Example Helper",
  "description": "Describe the concrete task this plugin implements.",
  "version": "0.1.0",
  "skills": ["skills"]
}
```

With this declaration, create skills/example-task/SKILL.md with matching name and a nonempty description. Only declare directories that exist. Paths must be relative and contained in the package; do not use parent traversal, absolute paths or escaping symlinks.

Supported composition:

- skills: directories containing actual SKILL.md resources.
- commands: directories of Markdown prompt templates, not arbitrary shell binaries. Avoid installing the same task twice as both a skill and command without a reason.
- mcpServers: an object of actual server declarations. A local server uses command/args; a remote server uses url. Check the real server contract and dependencies before choosing either. Do not fabricate a working MCP merely by adding an example URL.
- provision: an optional known CLI dependency. It is not permission to execute an arbitrary installer; explain any unsupported dependency rather than bypassing host controls.

Do not assume arbitrary entry scripts, hooks or a plugin SDK run from this declarative manifest. Verify an actual supported integration before promising additional contribution types. Keep secrets and credentials outside the distributable package.

Optional local marketplace, only if requested: place .step-plugin/marketplace.json under the market root with a safe name and plugins entries containing name, description and source such as ./example-helper. Preserve unrelated entries and their order. Catalog creation and registration are separate actions.
