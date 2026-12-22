# Import and verify a local plugin

For an archive handoff, build and inspect the archive using [portable ZIP packaging](../../../references/portable-zip.md). Hand it to the user for manual import. If a third-party risk notice is shown, the user decides whether to acknowledge it and install. Do not import on their behalf. A passed archive check or product preflight does not mean the plugin was installed.

If a dependency must be installed separately, name that prerequisite rather than silently downloading it during validation.

After import, verify installation in plugin management. An installed plugin can still need dependency setup or account authorization. Existing installed directories are not overwritten by this importer. For an update, explain the conflict and obtain explicit approval before removal/reinstallation; preserve user configuration and source. Do not claim a one-click update workflow that the host does not implement.

Give an example task and its expected output. Use a new conversation, select the actual installed skill or plugin, and let the user send the test. Keep the result pending until observed. Do not invoke a paid model, access an account or run remote writes merely to make a test pass.

If a local marketplace was explicitly requested, supply its actual root, name and plugin id; only describe registration controls or CLI commands that have been verified in this environment. ZIP packaging remains a portable fallback for manual handoff. Public publication requires separate permission.
