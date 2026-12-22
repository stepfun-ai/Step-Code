# StepCode ACP 支持

> 状态：已实现（v1）。本文描述 StepCode 的 ACP 双角色行为与边界。

本文说明 StepCode 对 Agent Client Protocol（ACP v1）的双角色支持：StepCode 作为 **ACP
服务端（Agent）** 被其他 harness / IDE / 编排器调用（`step --mode acp`），以及 StepCode 作为
**ACP 客户端（调用方）** 把外部 ACP agent 当作 subagent 委派任务（`[acp_agents]`）。

## 1. 背景与目标

### 1.1 现状对照

ACP 是 JSON-RPC 2.0、ndjson over stdio 的 agent↔client 标准协议。本机三个参考实现：

| 项目 | ACP 角色 | 入口 / 实现 |
|---|---|---|
| opencode | 仅服务端（Agent 侧） | `opencode acp`；`packages/cli/src/acp/` |
| deepseek-harness（DSH） | 服务端 + 客户端 | `dsh --profile acp`（`@deepseek-ai/dsh-acp`）；`@deepseek-ai/dsh-subagent-acp` |
| StepCode | 服务端 + 客户端 | `step --mode acp`（`packages/coding-agent/src/modes/acp/`）；`[acp_agents]`（`packages/coding-agent/src/features/subagent/acp-runner.ts`） |

StepCode 现有对外通道：TUI、`--print`、`--mode json`、`--mode rpc`（JSONL stdin/stdout）、
`--sdk-stdio`（Step Agent SDK 长度前缀帧）。现有 `subagent` 工具只拉起 StepCode 自己的子进程
（`step --mode rpc`，见 `packages/coding-agent/src/features/subagent/rpc-adapter.ts`）。

DSH 的双角色实现是主要参考：服务端 `packages/acp/acp`（automation-only，只暴露标准 ACP v1
surface），客户端 `packages/subagent/subagent-acp/src/run.ts`（subagent 后端，spawn 外部 ACP
agent）。两者都使用 `@agentclientprotocol/sdk@1.4.0`。

### 1.2 目标

1. **服务端（被调用方）**：`step --mode acp` 提供标准 ACP v1 stdio 接口。任何 ACP 客户端
   （Zed、编排器、其他 harness）可完成 `initialize`、`session/new|list|resume|close`、
   `session/prompt|cancel`、`session/set_config_option`，并接收 `session/update` 与
   `session/request_permission`。
2. **客户端（调用方）**：StepCode 的 `subagent` 体系新增 ACP 后端，可把外部 ACP agent
   （`dsh --profile acp`、`opencode acp` 等）当作子代理委派任务。
3. **复用现有运行时**：`AgentSession` / `AgentSessionRuntime` / `SessionManager` /
   `ModelRuntime` / `StepPermissionController` / subagent 流水线保持不变；ACP 只是传输与协议
   适配层。

### 1.3 非目标（v1）

- 不做交互式编辑器 UI 面：plan、todo、terminal view、commands、modes、elicitation、
  `_meta`、客户端 fs / terminal 方法（`fs/read_text_file`、`terminal/*`）。
- 不支持 `session/load`（历史回放）、fork、delete、`additionalDirectories`、audio /
  embeddedContext 内容块。
- 不支持 `session/new` 里的 `mcpServers` 声明：v1 拒绝非空 `mcpServers`，StepCode 自己的
  `[mcp_servers]` 配置（`packages/coding-agent/src/step/mcp.ts`）照常生效。会话级 MCP 声明
  留待阶段二（见 8）。
- 不发逐 token 的 live delta：与 DSH 一致，只发已提交的语义块。流式打字效果仍走
  `--mode rpc --include-live-events` / `--sdk-stdio`。
- 客户端是「委派型」：每次任务 spawn 一个子进程、下发一个 prompt、拿最终结果；不支持
  keep-alive 多轮续聊。

## 2. 设计不变量

1. **单一权威**：`AgentSession` / `AgentSessionRuntime` 仍是执行、队列、持久化、权限的唯一
   实现；ACP 桥接只编排接口，不复制 agent loop，不另建会话存储。
2. **标准 ACP v1 only**：不添加私有 method / capability / `_meta` 扩展，不消费客户端
   `_meta`；未知方法按 JSON-RPC 错误返回。
3. **能力真实**：`initialize` 只宣告实际挂载的能力；`configOptions` 反映实时模型与思考档位；
   拓扑变化推送完整的 `config_option_update`。
4. **先静默再结算**：`session/prompt` 与 `session/close` 只在准入、run 结算
   （`agent_settled`）、有序更新排空、（close 时）runtime dispose 完成后返回。
5. **失败关闭**：权限应答未知 / 取消 / 失败一律视为拒绝；未信任目录不加载项目配置与扩展；
   非法参数在会话发布前拒绝并回滚。
6. **stdout 只走协议帧**：诊断、日志走 stderr。
7. **幂等清理**：`session/close`、连接关闭、stdin EOF 走同一套幂等 teardown。

## 3. 总体架构

### 3.1 服务端

```
外部 ACP 客户端（Zed / 编排器 / DSH subagent-acp / 脚本）
        │  stdio ndjson，JSON-RPC 2.0（ACP v1）
        ▼
step --mode acp
  └─ runAcpMode(options)                     apps/cli/src/modes/acp.ts → coding-agent/src/modes/acp/
        ├─ AgentSideConnection（@agentclientprotocol/sdk，agent() + ndJsonStream）
        ├─ sessions: Map<SessionId, StepAcpSession>
        ├─ activating: Set<SessionId>         resume 中的占位，防并发重入
        └─ 每个 StepAcpSession
              ├─ AgentSessionRuntime（经 createSessionRuntime 工厂按 cwd 创建）
              ├─ ExtensionUIContext（confirm → session/request_permission）
              ├─ 单 prompt 槽位 + 有序 outputTail 更新链
              └─ 幂等 close（runtime.dispose("quit")）
底层：AgentSession / AgentSessionRuntime / SessionManager / ModelRuntime /
      StepPermissionController / MCP 扩展 / subagent 扩展
```

### 3.2 客户端

```
父 StepCode 会话
  └─ subagent 工具 { agent: "<acp agent 名>", task: "..." }
        └─ executeSubagent → runPreparedSubagent（backend === "acp"）
              └─ createAcpSubagentRunner（StepSubagentRunner 实现）
                    ├─ spawn <command> <args>（stdio: stdin/stdout pipe，stderr 管道）
                    ├─ ClientSideConnection（client() + ndJsonStream）
                    ├─ initialize → session/new → session/prompt
                    │      ← session/update（agent_message_chunk / agent_thought_chunk /
                    │                       tool_call / tool_call_update / usage_update）
                    │      ← session/request_permission（按 permission 策略自动应答）
                    ├─ 取消：session/cancel 通知 + 进程 teardown
                    └─ 结束：session/close → stdin.end() → EOF grace → SIGTERM → SIGKILL
```

### 3.3 模块布局

| 文件 | 职责 |
|---|---|
| `packages/coding-agent/src/modes/acp/index.ts` | `runAcpMode(options)`：创建连接、注册 handler、管理 `sessions` / `activating`、连接关闭 / EOF teardown |
| `packages/coding-agent/src/modes/acp/session.ts` | `StepAcpSession`：持有 runtime、单 prompt 槽、有序 `outputTail`、幂等 close |
| `packages/coding-agent/src/modes/acp/updates.ts` | `AgentSessionEvent` → `SessionUpdate` 投影 |
| `packages/coding-agent/src/modes/acp/config-control.ts` | `model` / `thinking_level` 配置项的读取、校验与串行变更 |
| `packages/coding-agent/src/modes/acp/ui-context.ts` | ACP 版 `ExtensionUIContext`（`confirm` → `session/request_permission`） |
| `packages/coding-agent/src/modes/acp/codec.ts` | stopReason、错误、内容块转换（纯函数，便于单测） |
| `apps/cli/src/modes/acp.ts` | `--mode acp` 的 CLI 装配（`acpModeFactory` 实现，与 `apps/cli/src/modes/sdk-stdio.ts` 并列） |
| `packages/coding-agent/src/features/subagent/acp-runner.ts` | 客户端：`StepSubagentRunner` 的 ACP 实现 |

新增依赖 `@agentclientprotocol/sdk` 精确版本 `1.4.0`（`packages/coding-agent/package.json`，
满足 `check:pinned-deps`），与 DSH / opencode 对齐。

## 4. StepCode 作为 ACP 服务端

### 4.1 CLI 接入

- `packages/coding-agent/src/cli/args.ts`：`Mode` 增加 `"acp"`，`--mode` 解析接受 `acp`，帮助文本
  增加说明。
- `resolveAppMode`（`packages/coding-agent/src/main.ts:151`）增加 `if (parsed.mode === "acp") return "rpc"`：
  ACP 走 headless 路径——不读 piped stdin、接管 stdout、不初始化交互主题。`AppMode` 与
  `ExtensionMode` 不新增成员，ACP 以 `mode: "rpc"` 绑定扩展（见 4.9），信任询问、`hasUI`、
  plan mode 等分支与 RPC 宿主一致。
- `prepareMain` 在 `parsed.sdkStdio` 分支（`packages/coding-agent/src/main.ts:1416`）旁新增同构的
  `parsed.mode === "acp"` 分支：通过新的 `MainOptions.acpModeFactory` 把 `runtimeHost` 和
  `createSessionRuntime` 工厂交给宿主，返回 `{ kind: "completed", drainNaturally: true }`。
  `apps/cli/src/main.ts` 传入 `acpModeFactory`（新 `apps/cli/src/modes/acp.ts`）；
  `dispatchStepAppMode` 无需改动。
- stdout 由 `takeOverStdout()` / `writeRawStdout` 接管（与 `--mode rpc` 相同），保证 ndjson 帧不被
  诊断日志污染。

### 4.2 多会话与 runtime 来源

`prepareMain` 目前总是先创建一个初始 `AgentSessionRuntime`（`packages/coding-agent/src/main.ts:1335`）。
ACP 是「一条连接多会话」的宿主，每个 ACP 会话需要独立的 runtime：

- `createRuntime` 闭包（`packages/coding-agent/src/main.ts:1155`）已经按 `cwd` 参数化
  （`switchSession` / `fork` 复用它重建 cwd 绑定的 settings、resource loader、model catalog）。
  把它以 `CreateAgentSessionRuntimeFactory` 形式通过 `acpModeFactory` 参数暴露给 ACP 宿主。
- `StepAcpSession` 创建时调用
  `createAgentSessionRuntime(factory, { cwd, agentDir, sessionManager, sessionManagerFactory })`
  （`packages/coding-agent/src/core/agent-session-runtime.ts:574`），得到独立 runtime 与
  `AgentSession`；随后像 `rpc-mode.ts` 一样 `session.bindExtensions({ uiContext, mode: "rpc", ... })`。
- 初始 runtime 若未被首个 `session/new` 复用，由宿主 `dispose("quit")` 释放，不写入磁盘
  （`SessionManager` 首次 append 前不落盘）。
- 项目信任仍按会话 `cwd` 走 `resolveProjectTrusted`：ACP 没有交互式信任询问，`hasUI: false`，
  只有已存信任记录（`trust.json`）或 `--approve` 才视为已信任，否则不加载项目配置 / 扩展。
  项目信任按 `cwd` 缓存（与 `main.ts` 的 `projectTrustByCwd` 相同）。

### 4.3 方法矩阵与参数校验

| ACP 方法 | StepCode 映射与校验 |
|---|---|
| `initialize` | 返回见 4.4 |
| `authenticate` | 无条件成功（`authMethods: []`） |
| `session/new` | `cwd` 必须绝对路径且为存在的目录；`additionalDirectories` 非空 → `invalidParams`；`mcpServers` 非空 → `invalidParams`（见 1.3）。生成 `SessionManager.create(cwd, ...)`（带新 id）→ 创建 runtime → `sessionManager.persistNewSessionHeader()` 让空会话立即可被 list/resume → 返回 `{ sessionId, configOptions }`。失败回滚：dispose 未发布的 runtime，不加入 map |
| `session/list` | 可选 `cwd`（绝对路径）过滤，否则全部；`listStepSessions` / `listAllStepSessions`（`packages/coding-agent/src/step/session.ts`）→ 过滤 `isChildAgentSession`（`origin === "subagent"` 或 `subagent-` / `workflow-` 前缀，`packages/coding-agent/src/core/child-session.ts`）→ 排除本连接已激活 / 激活中的会话 → 按 `modified` 降序、id 升序 keyset 分页（默认 100，cursor 为 base64url `[modifiedMs, sessionId]`，严格校验）→ 返回 `{ sessions: [{ sessionId, cwd, title?, updatedAt? }], nextCursor? }` |
| `session/resume` | `cwd` 校验同上；拒绝已激活 / 激活中 id；在 `listStepSessions(cwd)` 中按精确 id 定位（子会话不可 resume）；校验持久化 `cwd` 与请求 `cwd` 物理路径一致（realpath）→ `SessionManager.open(path)` → `createAgentSessionRuntime` → 不重放历史更新 → 返回 `{ configOptions }` |
| `session/close` | `requireSession` → `record.close()`（取消 prompt、等待 idle、排空 `outputTail`、`runtime.dispose("quit")`）→ 从 map 删除；失败返回 `internalError` |
| `session/set_config_option` | `record.setConfig(configId, value, signal)`：`model` / `thinking_level`，未知 id 或值 → `invalidParams`；返回完整 `configOptions` |
| `session/prompt` | `record.prompt(params, requestSignal)`，见 4.6；同一会话已有 in-flight prompt → `invalidParams` |
| `session/cancel`（通知） | `record.cancel()`；无 in-flight prompt 时对自主 run 调 `session.abort()`；未知 sessionId 为 no-op |

### 4.4 `initialize` 能力声明

```jsonc
{
  "protocolVersion": 1,                         // sdk 的 PROTOCOL_VERSION
  "agentInfo": { "name": "stepcode-acp", "version": "<STEPCODE_VERSION>" },
  "agentCapabilities": {
    "promptCapabilities": { "image": true, "audio": false, "embeddedContext": false },
    "mcpCapabilities": {},                      // v1 不接收 mcpServers 声明
    "sessionCapabilities": { "list": {}, "resume": {}, "close": {} }
  },
  "authMethods": []
}
```

- `promptCapabilities.image: true`：`AgentSession.prompt(text, { images })` 接受
  `ImageContent`（`packages/providers/src/types.ts`），图片进入会话 attachment store。
- `audio: false`、`embeddedContext: false`：对应内容块在 4.6 被拒绝。
- 不支持 `loadSession` / fork / delete，不在 `sessionCapabilities` 宣告。

### 4.5 会话持久化、list 与 resume

- 会话文件在 StepCode 默认会话目录下（`createStepSessionManager` /
  `~/.stepcode/agent/sessions/<encoded-cwd>/`），`session/new` 调
  `persistNewSessionHeader()`（`packages/coding-agent/src/core/session-manager.ts:1355`）提前落盘空
  会话头，保证 `session/list` / `session/resume` 在首个 prompt 之前就能看到它。
- `session/list` 的 `title` 取 `SessionInfo.name`（`session_info` 条目）；`updatedAt` 取
  `SessionInfo.modified` 的 ISO 字符串。
- `session/resume` 的 `SessionManager.open(path)` 从文件头恢复 `cwd` / `sessionId`，不重放历史
  更新（客户端只会在后续 prompt 的 `session/update` 里看到新输出）。
- `session/close` 后文件保留，可再次 `session/resume`；`session/list` 不返回本连接已激活或激活中的会话。

### 4.6 `session/prompt` 生命周期与结算

每个 `StepAcpSession` 只有一个 `inflight` 槽位。

1. **准入**
   - 若 `inflight` 已存在 → `invalidParams("a prompt is already in flight for this session")`。
   - 转换 `params.prompt` 内容块（顺序保持）：
     - `text` → 文本段；
     - `image` → `ImageContent`（校验 `mimeType` 为 `image/*`、`data` 非空）；
     - `resource_link` → 文本引用 `[resource_link name="<name>" uri="<uri>"]`（`name` 缺省时用 `title` 或 `uri`；模型用自身工具打开）；
     - `audio` / `resource`（embedded）/ 未知类型 → `invalidParams`；
     - 转换后没有文本也没有图片 → `invalidParams`。
   - 文本段按顺序拼接为一条用户文本；图片作为 `images` 传入。
2. **等待空闲**：若会话正被自主 run 占用（例如后台 subagent lane 的通知触发了新 turn），先
   `await session.waitForIdle()`（可被取消打断），再提交 prompt。若等待与提交之间又出现自主 run
   （`prompt()` 抛 "Agent is already processing"），重试等待一次，仍失败则 `internalError`。
3. **提交**：`await session.prompt(text, { images, source: "rpc", expandPromptTemplates: false })`。
   - `expandPromptTemplates: false`：ACP prompt 是纯文本，不分派扩展斜杠命令、不展开
     skill / prompt 模板（automation-only 面不暴露 StepCode 命令体系）。
   - `source: "rpc"`：与 RPC 宿主一致的非交互来源。
   - `AgentSession.prompt()` 会一直等到 `_runAgentPrompt` 的 `finally` 里发出
     `agent_settled` 后才 resolve（`packages/coding-agent/src/core/agent-session.ts:2924`），所以
     `prompt()` 返回即 run 已结算。
   - 准入阶段抛出的错误映射：内容 / 参数问题 → `invalidParams`；模型未配置、鉴权失败、
     compaction 进行中等服务端状态 → `internalError`，并清空 `inflight`。
4. **结算**：`prompt()` resolve 后，从 `session.messages` 取最后一条 assistant 消息的
   `stopReason` / `errorMessage`，等 `outputTail` 排空（所有已入队 `session/update` 已发出），
   然后返回 `{ stopReason }`：

| 条件 | `stopReason` |
|---|---|
| 被 `session/cancel` 或 `$/cancel_request` 取消 | `cancelled` |
| `agent_settled.failure` 存在，或最后一条 assistant 消息 `stopReason === "error"` | 以 `internalError` 拒绝该请求（不返回 stopReason） |
| 最后一条 assistant 消息 `stopReason === "length"` | `max_tokens` |
| 最后一条 assistant 消息 `stopReason === "aborted"` | `cancelled` |
| 其余（`stop` / `toolUse` / `deferred`） | `end_turn` |

5. **取消**：
   - `session/cancel` 通知 → 若有 `inflight`，标记取消并 `await session.abort()`
     （`packages/coding-agent/src/core/agent-session.ts:4365`：abort run、retry、compaction、bash，
     再 `waitForIdle()`），in-flight `session/prompt` 以 `{ stopReason: "cancelled" }` 返回。
   - `$/cancel_request`（SDK 对 prompt 请求的 `signal` abort）同样触发 `session.abort()`，prompt
     仍以 `cancelled` resolve（不是 JSON-RPC error）。
   - 取消后会话可继续接受下一个 `session/prompt`。
6. **自主工作**：后台 subagent lane、cron / goal 触发可能在 prompt 结算之后启动新的 run；它们的
   `session/update` 仍走同一会话更新流（不带关联的 prompt 请求）。下一个 `session/prompt`
   会先等空闲（步骤 2）。

### 4.7 `session/update` 映射

只发**已提交的语义块**，不转发 live frame（`message_update`、`tool_execution_update`）。
所有更新进每会话的 `outputTail` 串行链，`notify` 失败只记日志，不影响 agent 运行。

| `AgentSessionEvent` | `SessionUpdate.sessionUpdate` | 说明 |
|---|---|---|
| `message_end`（`message.role === "assistant"`） | `agent_thought_chunk` / `agent_message_chunk` | 按 content block 顺序：`ThinkingContent` → `agent_thought_chunk`，`TextContent` → `agent_message_chunk`（`content: { type: "text", text }`）；`ToolCall` block 不在这里发（走工具更新） |
| `tool_execution_start` | `tool_call` | `toolCallId`、`title`（工具名）、`kind`（映射见下）、`status: "in_progress"`、`rawInput: args` |
| `tool_execution_end` | `tool_call_update` | `status: isError ? "failed" : "completed"`、`content`（结果文本，截断到有界大小）、`rawOutput`（可选） |
| `thinking_level_changed` / `set_config_option` 之后 | `config_option_update` | 完整 `configOptions` |
| `message_end`（assistant）后按 `session.getContextUsage()` | `usage_update` | `used = tokens`、`size = contextWindow`；`tokens === null` 或 `contextWindow <= 0` 时不发 |

- **无 token delta**：`message_update`（`text_delta` / `thinking_delta`）是 live frame，不出现在
  ACP 更新流；事件粒度是整条 assistant 消息。这是 ACP automation-only 定位的设计约束。
- **工具 kind 映射**（`codec.ts` 纯函数）：
  - `read_file` / `read` → `read`
  - `write_file` / `edit_file` / `apply_patch` / `write` / `edit` → `edit`
  - `search_files` / `find_files` / `list_directory` / `grep` / `find` / `ls` → `search`
  - `run_command` / `bash` / `powershell` → `execute`
  - `search_web` → `fetch`
  - 其余（`subagent`、`agent_send`、`models`、`find_tools`、`clarify_user`、`cron_*`、`task_*`、`*_goal`、`bash_kill`、`bash_list` 等）→ `other`
- **工具结果内容**：`tool_execution_end.result.content` 里的文本块拼成 `ToolCallContent`
  （`{ type: "content", content: { type: "text", text } }`），超过上限截断并附截断标记；不把图片
  内联进 ACP 工具结果。

### 4.8 配置项：`session/set_config_option`

每个会话维护两个标准配置项（由 `config-control.ts` 生成）：

| configId | category | 取值 |
|---|---|---|
| `model` | `model` | 选项值 = `JSON.stringify([provider, modelId])`；options 按 provider 分组（`{ group, name, options: [{ value, name, description? }] }`），来源 `session.modelRuntime.getAvailableSnapshot()`；当前模型即使不在快照中也补进选项。`set` 时解析 value 找到模型后 `await session.setModel(model)`（校验失败 → `invalidParams`） |
| `thinking_level` | `thought_level` | 选项值 = `ThinkingLevel`（`off` / `minimal` / `low` / `medium` / `high` / `xhigh` / `max`），来源 `session.getAvailableThinkingLevels()`；`set` 时校验在可用列表内再 `session.setThinkingLevel(level)` |

- 变更串行化（per-session promise 链），失败不把链卡死。
- `set_config_option` 返回完整 `configOptions`；`thinking_level_changed` 事件也会推
  `config_option_update`（例如外部命令改了档位）。
- 模型选择只影响后续 model step，不打断已开始的请求（`setModel` 的既有语义）。

### 4.9 权限：`session/request_permission`

StepCode 的产品权限策略在 `tool_call` hook 内运行（`packages/coding-agent/src/features/step.ts:589`
调用 `StepPermissionController.handleToolCall`）：需要人工确认时走 `context.ui.confirm(...)`
（`packages/coding-agent/src/step/permissions.ts:788`），无 UI 时按 `nonInteractiveApproval` /
`nonInteractiveDenial` 决策。

ACP 模式沿用 RPC 模式的做法（`packages/coding-agent/src/modes/rpc/rpc-mode.ts:160` 构造自定义
`ExtensionUIContext`，`:363` 调 `bindExtensions({ uiContext, mode: "rpc" })`）：

- 每个会话绑定 ACP 版 `ExtensionUIContext`：`hasUI` 为 true（`ExtensionRunner.hasUI()` 判定
  `uiContext !== noOpUIContext`），因此 `StepPermissionController` 走 `ctx.ui.confirm` 分支。
- `confirm(title, message, opts)` → 向客户端发 `session/request_permission`：
  - `params.sessionId` = 本会话 id；
  - `params.toolCall.toolCallId` = 待确认工具调用 id（见下）；`title` = 对话框标题；
  - `params.options` 固定为 `[{ optionId: "allow-once", name: "Allow once", kind: "allow_once" },
    { optionId: "reject-once", name: "Reject", kind: "reject_once" }]`（只做一次性决定，不推断
    持久授权）。
  - 应答 `selected` 且 `optionId === "allow-once"` → `true`；`reject-once`、`cancelled`、
    未知 optionId、请求失败 → `false`（失败关闭）。
  - `opts.signal` abort（如 `session/cancel`）→ 等待结束并返回 `false`；迟到的客户端应答丢弃。
  - 客户端返回 `selected` 但选择未知 optionId、或请求本身报错 / 断连，同样按拒绝处理。
  - 发请求前先等 `outputTail` 排空，保证客户端已看到该工具调用的 `tool_call` 更新（
    `tool_execution_start` 在 `beforeToolCall` 之前发出，见
    `packages/agent-core/src/agent-loop.ts:572`）。
- `select` / `input`：ACP automation 面没有对应能力，返回 `undefined`（`StepPermissionController`
  不会用到）；`notify` 写 stderr；`setStatus` / `setWidget` / `setWorkingMessage` /
  `onTerminalInput` 等为 no-op。

**传递 `toolCallId`**：`handleToolCall` 的 `confirm` 目前只有含 `toolCallId.slice(-8)` 的标题与
正文，没有结构化 id。方案：给 `ExtensionUIDialogOptions`（`packages/coding-agent/src/core/extensions/types.ts:102`）
增加可选 `toolCallId` 字段，由 `handleToolCall` 传入 `event.toolCallId`；ACP 的 UI context 读取它
填入 `params.toolCall.toolCallId`，缺失时回退为 `title` 派生的稳定 id。

**不绕过危险命令**：`StepPermissionController` 对 `hazardous` / `analysisIncomplete` 的判定不受
ACP 影响；客户端选 `allow-once` 只对当前这一次调用有效，不写回任何持久授权。`--approval-mode`
等既有预设、`--tool-override` 照常生效。

**plan mode**：`ctx.mode === "rpc"` 时 `plan-mode-tools.ts` 走外部审批交接（不尝试画交互式
review 对话框），ACP 下行为与 RPC 宿主一致。

### 4.10 teardown、并发与错误

- 并发：一条连接上多个会话可同时存在，各自独立的 runtime、prompt 槽与 `outputTail`；同一会话
  同时只允许一个 prompt。
- 连接关闭 / stdin EOF：`connection.closed` 触发 quiesce——对所有会话调用同一套幂等 `close()`
  （取消 prompt、等待 idle、排空更新、`runtime.dispose("quit")`）；汇总失败后记录日志。
- `runtime.dispose("quit")` 触发 `session_shutdown`（reason `quit`），`features/step.ts` 的
  `releaseSessionProcesses` 会 `releaseOwnerGracefully(ownerId)` 释放该会话拥有的后台进程树
  （`packages/coding-agent/src/core/process-registry.ts`）。
- `session/close` 失败返回 `internalError`；失败的会话仍从 map 移除，不阻塞其他会话。
- 协议错误：未知 sessionId → `invalidParams("unknown session: <id>")`；已关闭桥接 → `internalError`。

## 5. StepCode 作为 ACP 客户端

### 5.1 定位

一个 `StepSubagentRunner` 后端：`subagent` 工具按 agent 定义把任务委派给外部 ACP agent 子进程。
每次 run 一个子进程、一个 ACP 会话、一个 prompt，结果回到父会话的 subagent 工具结果里；中间
消息与工具流量不进入父对话（只作为 `onUpdate` 的 live 投影给 UI）。

### 5.2 配置入口

`packages/coding-agent/src/step/config-schema.ts` 的 `ConfigTomlSchema` 增加 `acp_agents` 表（全局
`~/.stepcode/config.toml` 与受信任项目的 `.stepcode/config.toml`，后者覆盖前者）：

```toml
[acp_agents.dsh]
description = "Delegate to DeepSeek Harness over ACP"
command = "dsh"
args = ["--profile", "acp"]
env = { DEEPSEEK_API_KEY = "..." }   # 可选：在清洗后的父环境上叠加
permission = "reject"                # "reject"（默认）| "allow"
```

- `discoverStepAgents`（`packages/coding-agent/src/features/step-subagent-agents.ts`）把
  `[acp_agents]` 条目并入 agent 目录（`StepAgentConfig` 增加可选 `backend?: "step" | "acp"` 与
  `acp?: { command, args?, env?, permission? }`，`source` 为 `user` / `project`），这样 `subagent`
  工具的 `agent` 参数、`/subagents` 列表与既有 agent 定义统一。
- 项目级 `[acp_agents]` 只在项目受信任时加载（与项目 `config.toml` 其他项一致）。
- `model` 参数对 ACP agent 不生效：子进程用自己的模型配置；不把父会话模型/thinking 传给子进程。
- 也支持通过 `StepSubagentExtensionOptions.runner`（`packages/coding-agent/src/features/step-subagent.ts:357`）
  注入自定义 runner（嵌入宿主 / 测试）。

### 5.3 流程（参照 DSH `startAcpRun`）

1. **spawn**：`spawn(command, args, { cwd: input.cwd, shell: false, stdio: ["pipe", "pipe", "pipe"],
   env })`。`env` 用 `childEnvironment()`（`@step-harness/agent-core`，见 `rpc-adapter.ts` 的
   `buildSubagentChildEnv`）清洗父环境后叠加配置的 `env`；不继承父进程的子代理标记 / 路由变量。
   `registerProcess({ pid, kind: "subagent", ownerId: input.parentSessionId ?? HOST_OWNER, label, cwd })`
   注册，父会话 teardown 时一并回收。
2. **连接**：`client() + ndJsonStream(NodeWritable.toWeb(child.stdin), NodeReadable.toWeb(child.stdout))`。
3. **握手**：`agent.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION,
   clientCapabilities: {} })`（不宣告 fs / terminal 能力）；`agent.request(methods.agent.session.new,
   { cwd: input.cwd, mcpServers: [] })` 得到 `sessionId`。失败 → 杀进程并归为启动失败。
4. **prompt**：`agent.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: "text",
   text: input.task }] })`。
5. **并发监听**：`methods.client.session.update` 更新 live 投影；`methods.client.session.request_permission`
   按 `permission` 策略应答。
6. **取消**：`input.signal` abort → 发 `session/cancel` 通知；本地立即以 `aborted` 结算，进程
   teardown 兜底。
7. **收尾**：prompt settle → `session/close`（best-effort，2s 上限）→ 关闭连接 → `child.stdin.end()`
   → EOF grace（6s）→ SIGTERM（grace 3s）→ SIGKILL（grace 1s）；等待进程退出后从进程注册表移除。
8. **失败归类**：`process-start` / `initialize` / `new-session` / `prompt` / `transport` /
   `teardown`，只输出固定结构化事实（stage / category / stopReason / exitCode / signal）；
   stderr 只进有界、脱敏的诊断，不把任务内容或工具输入写进 `errorMessage`。

### 5.4 更新投影（`SessionUpdate` → `StepSubagentRunResult`）

| `SessionUpdate.sessionUpdate` | 投影 |
|---|---|
| `agent_message_chunk`（text） | 追加到 `activeText`（live）；结算后作为最终 assistant 文本 |
| `agent_thought_chunk` | 追加到 `activeThinking` |
| `tool_call` | `activeTool = title`；`activeToolArgs` 取 `rawInput` 的短预览 |
| `tool_call_update`（completed / failed） | `activeToolOutput` = `content` 的文本（有界）；清空 `activeTool` |
| `usage_update` | 记录 `usage` 相关字段（如可用） |
| `config_option_update` | 忽略（模型选择在子进程） |

结算后的 `StepSubagentRunResult`：`messages` 以最后一条非空 `messageId` 的 `agent_message_chunk`
组装为一条 assistant 消息（同时保留 thinking 块）；`stopReason` 按 5.5 映射；`exitCode`、`stderr`
（有界、脱敏）、`sessionId` 为本地生成的 lane id。每次更新直接回调 `onUpdate`，UI 侧的节流由
`execute.ts` 的帧发布逻辑负责。

### 5.5 StopReason 映射

| ACP `StopReason` | `StepSubagentRunResult.stopReason` |
|---|---|
| `end_turn` | `"stop"`（`isFailed` 判定为成功） |
| `max_tokens` | `"length"` |
| `cancelled` | `"aborted"` |
| `refusal` / `max_turn_requests` / 未知值 | `"error"` |

### 5.6 权限策略与多轮限制

- **`reject`（默认）**：对 `session/request_permission` 回 `{ outcome: { outcome: "cancelled" } }`，
  子 agent 的写操作 / 命令执行被拦截。
- **`allow`**：选第一个 `kind === "allow_once" || kind === "allow_always"` 的选项；没有则回
  `cancelled`；`toolCall.kind` 归入固定的 ACP `ToolKind` 词表，未知归 `other`。
- 若宿主提供真实用户界面，可把请求转成 `StepSubagentApprovalPrompt` 交给用户裁决；无 UI 时按
  上面的策略自动应答。
- 每次 run 只能接收一个任务，不能追问续聊；后台 lane 的 `agent_send` `reply` 不支持 keep-alive
  （会 spawn 新进程、丢上下文）。需要多轮对话时由父会话多次调用 `subagent` 或改用 StepCode 自己
  的 RPC 子代理。

## 6. 依赖与约束

- **新增依赖**：`@agentclientprotocol/sdk` 精确版本 `1.4.0`（`packages/coding-agent/package.json`），
  `pnpm install --lockfile-only --ignore-scripts` 更新锁文件。
- **层方向**：新文件在 `packages/coding-agent/src/modes/acp/` 与
  `packages/coding-agent/src/features/subagent/`，不引入 `apps/` 包（`check:layer-direction`、
  `check:ui-layer` 通过）；`contracts` 无运行时依赖不变。
- **只用可擦除 TypeScript**：新文件遵循仓库规则（无 enum / 参数属性 / namespace 等），顶层
  import。
- **配置 schema**：`acp_agents` 加进 `ConfigTomlSchema` 后运行 `pnpm run generate:config-schema`
  更新 `packages/coding-agent/schema/`，否则 `check:config-schema` 失败。

## 7. 验证

- **纯函数与配置单测**（`test/acp-codec.test.ts`、`test/acp-config.test.ts`）：内容块转换、
  stopReason / 工具 kind 映射、`session/update` 投影、config options、`[acp_agents]` 解析与
  项目信任合并。
- **UI context 单测**（`test/acp-ui-context.test.ts`）：`confirm` 先排空更新并通过
  `session/request_permission` 传递 `toolCallId`，拒绝 / 取消 / abort / 请求失败均失败关闭。
- **会话与服务端协议单测**（`test/acp-session.test.ts`）：`StepAcpSession` 的 prompt 结算、
  单 prompt 槽位、取消、配置变更、幂等 close；内存 stream 驱动 `runAcpMode` 的 `initialize`、
  `authenticate`、`session/list` 与无效参数 / 未知会话错误。
- **客户端集成测试**（`test/acp-runner.test.ts` + `test/fixtures/fake-acp-agent.mjs`）：真实
  子进程 + ndjson ACP 握手，覆盖正常回合、权限 allow / reject / 宿主审批回调、stopReason 映射、
  `session/cancel` 取消、进程提前退出、启动失败与环境清理。
- **手工端到端互操作**：`step --mode acp` 可被 `dsh --profile acp` 的 `subagent-acp` 客户端
  通过 ACP 调用（含 `session/request_permission` 审批写入文件）；StepCode 的 `[acp_agents]`
  也可通过 `subagent` 工具调用 `opencode acp` 与 `dsh --profile acp`。
- **命令**：`packages/coding-agent` 下 `pnpm exec vitest --run test/acp-*.test.ts`；
  `node scripts/check-layer-direction.mjs`；`node scripts/check-ui-layer.mjs`；
  `pnpm run check:config-schema`；文档改动跑 `git diff --check`。

## 8. 已知限制与开放问题

- **MCP 会话级声明**：支持 `session/new` 的 `mcpServers` 需要给 MCP 扩展加会话级声明注入（当前
  `createStepMcpExtension` 只从 `config.toml` / 插件目录发现服务器），并决定 stdio / HTTP 传输
  与命名冲突规则；v1 先拒绝。
- **是否支持 `session/load`**：StepCode 的 `SessionManager` 能读历史，但回放语义（哪些事件回放、
  `user_message_chunk` 的构造）需要单独设计。
- **流式 delta**：是否在后续版本提供 opt-in 的 `agent_message_chunk` 逐 delta 推送（需处理
  retry / abort 后已发送 chunk 无法撤回的问题）。
- **客户端配置形态**：`[acp_agents]` 配置表 vs agent `.md` frontmatter（`backend: acp` +
  command/args）二选一或并存。
- **`session/set_mode` / plan mode**：是否需要把 StepCode 的 plan mode 映射为 ACP mode。

## 9. 实现与验证记录

1. 依赖：`@agentclientprotocol/sdk@1.4.0` 加入 `packages/coding-agent/package.json`；刷新锁文件。
2. 服务端骨架：`packages/coding-agent/src/modes/acp/`（`codec` → `updates` → `session` →
   `config-control` → `ui-context` → `index`），`--mode acp` 参数与 `resolveAppMode` 分支，
   `MainOptions.acpModeFactory` 与 `apps/cli/src/modes/acp.ts`，`createSessionRuntime` 工厂暴露。
3. 客户端：`packages/coding-agent/src/features/subagent/acp-runner.ts`；`StepAgentConfig` /
   `discoverStepAgents` 接入 `[acp_agents]`；`executeSubagent` 按 `agent.backend` 选择 runner；
   `config-schema.ts` + 重新生成 schema。
4. 文档：`docs/step-configuration.md` 增加 `[acp_agents]` 与 `--mode acp` 段落；本文件随实现更新
   状态。
5. 验证：第 7 节的单测与集成测试；`node scripts/check-layer-direction.mjs`；`git diff --check`。
