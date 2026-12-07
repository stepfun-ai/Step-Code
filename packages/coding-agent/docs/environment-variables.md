# Environment Variables

Step reads the variables below. Configuration shared across launches belongs in
`~/.stepcode/config.toml` or the project `.stepcode/config.toml`.

| Variable | Description |
|----------|-------------|
| `STEP_CODING_AGENT_DIR` | Override the agent directory; default is `~/.stepcode/agent` |
| `STEP_CODING_AGENT_SESSION_DIR` | Override session storage; `--session-dir` takes precedence |
| `STEP_CODING_AGENT_PLAN_DIR` | Directory for newly selected native Markdown plan paths; defaults to `<cwd>/.stepcode/plans` |
| `STEP_PERMISSION_PRESET` | Permission tier: `ask`, `approve-for-me`, or `full-access`. Retired `bypass`/`autopilot`/`read-only` tiers reset to `ask` so the user can choose again; `full-access` requires risk acknowledgment |
| `STEP_APPROVAL_MODE` | Low-level approval mode: `confirm` or `auto` (retired `strict` maps to `confirm`) |
| `STEP_AUTO_RESUME` | Model-error continuation override (`1` enables, `0` disables). Enabled by default in Approve for Me and Full Access, inactive in Ask. Does not grant permissions |
| `STEP_AUTOPILOT` | Retired tier selector; resets to Ask. Select a new tier instead |
| `STEP_API_KEY` | StepFun API credential |
| `STEP_BASE_URL` | Override the StepFun API endpoint |
| `STEP_CLIENT` | The product every Step request names in `x-step-client` and in the provider `User-Agent` as `<client>/<version>`: `stepcode-cli` (the default), `stepcode-desktop`, `stepcode-web`; a host that sets it keeps its value |
| `STEP_PROVIDER`, `STEP_MODEL` | Default provider and model selection |
| `VISUAL`, `EDITOR` | External editor fallback when `externalEditor` is unset |
| `HTTP_PROXY`, `HTTPS_PROXY` | Proxy outbound HTTP requests |

For headless plan storage outside a Git worktree, path resolution, and saved
session behavior, see [plan file storage](../../../docs/step-configuration.md#plan-file-storage).

The CLI sets `AI_AGENT=step` and removes an inherited Electron Node-mode selector at
startup. Children that launch user programs, launchers, or our own binaries start from
`childEnvironment()`; only our own Electron binary running a script asks for Node mode
with `nodeModeEnvironment()`. Other variables are preserved. `NODE_OPTIONS` keeps only
preload/loader hooks (`--require`, `--import`, `--loader`, `--experimental-loader`, `-r`);
debugger ports, memory limits and parent-only execution modes are not copied to an
Electron child.
Shell tools do not inject session IDs, transcript paths, model IDs, or reasoning levels
into command environments. Embedded hosts that do not run the CLI bootstrap should
call `stripNodeModeSelector()` once at startup or use `childEnvironment()` at each spawn
boundary.

Custom shell tools can adjust the environment through `spawnHook`:

```typescript
const bashTool = createBashTool(cwd, {
  spawnHook: (ctx) => ({
    ...ctx,
    env: { ...ctx.env, CI: "1" },
  }),
});
```

Terminal images, hyperlinks, truecolor, and the hardware cursor are configured
through [terminal settings](terminal-setup.md#capability-overrides). Escape-key
reassembly uses 100 ms over SSH and 10 ms locally. Provider cache retention defaults
to `short`; SDK callers can set `cacheRetention` explicitly per request.
