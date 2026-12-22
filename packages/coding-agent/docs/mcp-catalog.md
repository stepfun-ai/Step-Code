# MCP catalogs and tool discovery

Step publishes each MCP server's complete tool catalog after connecting. It follows every `tools/list` cursor, including cursors on empty pages and empty-string cursors. A repeated cursor fails the listing instead of looping. The server's `startup_timeout_sec` covers connection and initial pagination together; shutdown cancels pending discovery. No partial catalog is registered.

The interactive TUI starts before discovery finishes. Each server publishes independently after yielding to the event loop. Print, JSON, and RPC session binding waits for initial discovery to settle. Registering one server's catalog refreshes the tool registry once, regardless of its tool count.

For every catalog, `enabled_tools` is an allow list when present, and `disabled_tools` takes precedence. These filters apply before registration, including during refreshes. Registered names keep the existing `<server>__<sanitized-tool>` convention; calls use the server's original tool name.

Step listens for `notifications/tools/list_changed` from the start of the connection. Bursts are coalesced, with one listing in progress per server and a pending follow-up when notifications arrive during that listing. A successful refresh replaces the server's registered tools in one batch, adding new names, updating definitions, and removing names that disappeared. An empty successful catalog removes all of that server's tools. Pagination or output-schema preparation failures leave the previous catalog and tool count intact and produce a warning; a later notification can retry.

## Tool search metadata

MCP tools are deferred by default when `[tools] tool_search_mode` is not `off`:
they stay registered and executable but leave the resident provider tool list
until `LocalToolSearch`/`ToolSearch` loads them. A server declaration with
`always_load = true` keeps all of its tools resident, and a single tool can opt
out with `_meta["anthropic/alwaysLoad"]`. `_meta["anthropic/searchHint"]` (one
line, whitespace normalized) gives the search score extra keywords for that
tool. Each tool also carries its MCP server and original tool name so a search
result and its announcement can name `mcp__<server>__<tool>` accurately.

## Shared connections

One process keeps one connection per MCP server identity (`src/step/mcp-pool.ts`). The identity is the published name, the normalized declaration, the provision, and a digest of the resolved child environment or stored OAuth state, so a sign-in or edited setting yields a new connection for later sessions while sessions on the old one keep it. Each session leases the connection in `session_start` and publishes the shared catalog into its own registry; a `tools/list_changed` refresh runs once per connection and reaches every lease. Concurrent leases share one connection attempt; a failed attempt leaves the pool, so the next lease retries, unless a host holds the server (below).

Session shutdown cancels only that session's waits and calls and releases its lease. A connection no lease holds closes at once on a quit (or `closeStepMcpPool()`), or after an idle grace (30 s) when a replacement session (`/new`, `/resume`, `/fork`, reload) or a long-running host is expected to lease it again. `shared = false` in a server declaration gives every session a private connection that closes with it. Long-running hosts can hold global servers from startup through `createStepMcpHostWarmup()`; project-plugin servers are still leased on demand. Separate processes, including subagent RPC children, keep separate pools.

### Host recovery

A server the host holds whose start fails stays in the pool, marked recovering, and reconnects in the background: after 1 s, doubling to 5 min, eight attempts in a row; after that it tries once more whenever a session leases it or the host syncs (the settings screen's Reconnect calls `sync`, which also retries a recovering server at once). Every attempt is bounded by the server's own `startup_timeout_sec`, so a server that never answers costs one background process per attempt, never a waiting session; a server that needs longer than that to start still needs a larger `startup_timeout_sec`. An authentication failure is not retried: authorizing yields a new identity, which connects afresh. A connection the host held that drops is held again at once and recovers the same way.

A session leasing a recovering server does not wait for it, in any mode: `session_start` (and a reconciliation that leases it) settles at once for it, reports it failed with a note that it is retrying, and publishes its catalog without a new prompt when a background attempt connects; tools then reach the next model request. Only a server whose first attempt is still running holds up `session_start`, as before. Releasing the host's lease (the server was removed or the host shuts down) ends the retries; sessions still waiting for that server then see the failure. `callStepMcpServerTool` answers `start-failed` for a recovering server at once instead of waiting for an attempt. The TUI and one-shot modes hold no host lease, so they keep the plain behavior: a failed start leaves the pool.

A closed connection removes its tools and changes its status to failed. Session shutdown removes its MCP registrations and closes the clients. Results that settle after cancellation or connection closure cannot publish a catalog. Calls already in progress retain their captured tool definition when a live catalog is updated or a tool is removed. Outside a host's recovery (above), a session does not reconnect a dropped server.

A host can call one tool of a global server outside any session with `callStepMcpServerTool({ server, tool, arguments, signal, timeoutMs })` (`src/step/mcp.ts`). It discovers the server's enabled declaration, leases it from the same pool (so it reuses the connection the host warmed or a session holds), waits for the connection, calls the tool and releases the lease, at once for a `shared = false` server. It answers the result's text blocks joined, plus `structuredContent` when the server sent one; a result flagged `isError` throws an `Error` carrying that text. `StepMcpServerUnavailableError.reason` says why no call was made: `not-configured` (no enabled declaration under that name), `start-failed` (the connection failed; the message is the startup diagnosis) or `tool-missing`. These calls are not agent tool calls: no session records them, Step's `tool_call` permission policy and the model-facing output retention do not apply, and nothing is published to a catalog. A host uses them only for actions its user performs directly.

## Changes during a session

A running session picks up MCP changes without a new session, in every host (TUI, print, RPC, and SDK embeddings). Before each prompt (`before_agent_start`) and after each turn that ran tools (`turn_end`), the session re-reads the plugin roots and `config.toml` and reconciles them with its leases:

- a newly declared server is leased from the pool (connecting it, or reusing a connection another session or the host already holds) and its catalog is published;
- a server whose declaration or credentials changed is released and leased again under its new identity;
- a removed or disabled server withdraws its tools and is released at once, so a connection no other lease holds closes without the idle grace.

Both hooks are awaited before the next model request snapshots its tools, so a server installed by `/plugin install`, the settings screen, `step mcp add` in another terminal, or a tool call in the current run is callable in the next request. The hook waits only for the servers that pass started, bounded by each one's `startup_timeout_sec`; after a tool-running turn the run's abort signal also ends the wait, while the pre-prompt wait has no run signal yet and lasts at most that timeout. A server that has not connected when the wait ends keeps connecting in the background and publishes for a later request. An initial server still connecting in the TUI stays in the background. A request already sent keeps its tools. An unchanged declaration set registers nothing and keeps the prompt cache; a server that failed is not retried by the session until its declaration changes or a new session starts (a host may still recover it, see Host recovery). Discovery reads directories and small files only and does not watch the file system.

`find_tools` reads the currently active session tools on every invocation, so late MCP and extension registrations become discoverable. Inactive and removed tools disappear from search. Each match includes its callable name, description, and JSON parameter schema. The optional `ExtensionContext.getToolCatalog()` accessor supplies this metadata through the runner's existing session actions. Direct SDK callers whose context does not provide that accessor retain the builtin Step catalog fallback.

Extensions can replace part of their own catalog with the existing batch API:

```ts
pi.registerTools(nextDefinitions, { remove: previousNames });
```

Removal affects only the calling extension's registrations. Names supplied in both lists receive the new definition. The registry refreshes once after the batch, so callers see the finished replacement. Removing a winning extension definition can reveal another extension or builtin definition under the existing precedence rules. Empty batches and removal of names the caller does not own do not refresh the registry. Stale extension APIs reject the operation.

MCP input schemas pass unchanged through registration to the existing agent-core/provider argument-validation boundary. The regression tests exercise integers and bounds, nested required properties, additional properties, nullable enums, array constraints, `anyOf`, `oneOf`, `allOf`, and local `definitions`/`$defs` references. Provider coercion and optional-null handling still apply; preserving JSON Schema does not make validation a strict, non-coercing JSON Schema validator. Format and dialect support remain those of the installed validator. In particular, an unregistered custom format is retained in the schema but is not thereby enforced.

Both session tools and the one-shot remote MCP client use the same catalog and call adapters. With MCP SDK 1.27.1, `client.listTools()` replaces its cached output validators and task metadata for each page, and `client.callTool()` reads those mutable validators after receiving a response. Step stages pages with the public `client.request()` and `ListToolsResultSchema` instead. Each callable definition captures its own output validator using the SDK's public `AjvJsonSchemaValidator`, with isolated schema-ID scope. A failed refresh or a later schema using the same `$id` cannot change an older call's validation. Successful schema-bearing calls must return matching `structuredContent`; error results may omit it. Output-schema support remains that of the SDK's default validator, without a blanket guarantee for arbitrary dialects or external references.

Tools declaring required task execution continue to fail before sending a normal tool call, with an explicit task-execution error. This adapter does not implement the SDK's experimental task execution protocol. The SDK version remains 1.27.1.

Focused regressions are in `src/step/mcp-catalog.test.ts`, `src/step/mcp-startup.test.ts`, and `test/extensions-tool-catalog.test.ts`. They use a real HTTP/SSE MCP peer, the installed SDK, real session registry actions, provider argument validation, and the agent loop.
