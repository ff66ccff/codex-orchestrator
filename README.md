# codex-orchestrator MCP 插件

这是一个面向 Codex app-server 的 MCP 编排器。它提供线程管理、模型和安全护栏、持久任务队列、策略组预算、自动交接、结果和 PR 追踪，以及 Windows 可用的轻量工作区层。

## 快速开始

1. 复制 `mcp_config.example.json` 为 MCP 客户端使用的配置。
2. 把 `args` 中的 `server.mjs` 改成仓库的绝对路径。
3. 设置 `CODEX_MCP_WORKSPACE_ROOT`。每个工作区第一次启动时会创建 `<workspaceRoot>/.codex-orchestrator/config.json`。
4. 把模型、并发、护栏和编排参数写入这个 `config.json`。环境变量只用于首次引导和兼容路径覆盖，之后配置文件是唯一来源。

## 架构

- `server.mjs` 是保持兼容的 stdio MCP 入口。
- `src/app-server-client.mjs` 管理 app-server JSON-RPC、事件和线程快照。
- `src/guards.mjs` 从工作区配置读取模型、安全、并发和路径护栏。
- `src/orchestrator/orchestrator.mjs` 负责任务状态、调度、续跑、错误动作和 successor 任务。
- `src/config/` 提供配置 schema、原子写入和旧状态迁移。
- `src/policy/` 提供 provider 到策略组映射、预算评估和可配置错误规则。
- `src/workspace/` 提供 LayerFS-inspired 的 no-worktree COW 工作区和 owned-path 检查。
- `lib/*` 继续作为旧导入路径 shim，保留现有集成方式。

## 单一配置文件和工作区隔离

默认路径如下。

```text
<workspaceRoot>/.codex-orchestrator/config.json
<workspaceRoot>/.codex-orchestrator/state.json
```

`CODEX_MCP_CONFIG` 可以覆盖配置文件路径。`CODEX_MCP_ORCH_STATE` 只保留为状态文件兼容覆盖。不同 `workspaceRoot` 的配置、任务和状态互不共享。`updateConfig` 使用锁文件、临时文件和原子替换，guards 与 orchestrator 在下一次读取时都会看到同一份配置。

配置文件的主要结构如下。未知字段会保留，便于逐步扩展。

```json
{
  "version": 2,
  "guards": {
    "defaultModel": "provider/model",
    "maxConcurrency": 16,
    "modelConcurrencyLimits": { "provider/": 1 },
    "modelPools": { "astra": ["provider/model"] },
    "blockedModelPatterns": [],
    "allowDangerousSandbox": true
  },
  "orchestrator": {
    "minRounds": 15,
    "maxFollowups": 12,
    "providerPolicyGroups": { "provider/": "default" },
    "defaultPolicyGroup": "default",
    "rejectScopeConflicts": false
  },
  "policyGroups": {
    "default": {
      "limits": { "maxCalls": 100, "maxAssistantRounds": 100, "maxInputTokens": 250000 },
      "warnRatio": 0.85,
      "autoHandoff": true
    }
  }
}
```

旧版状态文件中的 `settings` 会在首次使用时迁移到配置文件。规范化后的状态文件不再保存 `settings`，但 `codex_orch_status` 继续提供兼容的 `settings.limits` 和 `settings.pools` 派生字段。

## 策略组和错误动作

`providerPolicyGroups` 支持 provider 前缀和 `*` 通配符，最长匹配优先。没有匹配时使用 `defaultPolicyGroup`。每个策略组可定义三个会话指标上限、告警比例、是否自动交接、交接提示、successor 提示以及 `errorPolicy`。

为兼容早期单文件配置，`providerPolicyGroups`、`defaultPolicyGroup` 和 `policyGroups` 也可以放在配置文件顶层。规范化后它们会使用同一份策略配置，嵌套的 `orchestrator` 字段优先。

省略 `errorPolicy` 时使用内置错误规则。显式设置为空数组会关闭该策略组的错误规则。

内置错误分类包含以下行为。

- safety session blocked 直接 `fail`，避免重复 403。
- 安全审核的暂停时间执行 `pause_provider`，支持 `暂停到 HH:MM`、绝对时间和 fallback 冷却。
- `rotate_required` 执行 successor 交接。
- `429`、并发冲突、5xx、网络超时使用带上限的 backoff，并尊重 Retry-After。
- 自定义规则支持 `retry`、`retry_new_thread`、`fail`、`skip`、`cancel`、`pause_provider`、`handoff`、`handoff_or_fail` 和 `ignore`。

## 自动交接

编排器会记录 API calls、assistant rounds 和有效输入令牌。有效输入令牌取 rollout 使用量、历史值和估算值的最大值。

达到告警比例时，任务在原线程发送策略组的 handoff prompt。这个回合完成后创建 successor。达到硬上限或收到 `X-Pirten-Handoff-Status: rotate_required` 时直接创建 successor。原任务状态为 `handed_off`，不会计入 qualified。

Successor 使用相同的 cwd、模型池、任务 group 和 ownedPaths，并保存 `parentTaskId`。它的提示会先要求读取工作区根目录的 `HANDOFF.md`。文件不存在时会要求根据 git diff、提交和 PR 链接重建进度。

普通任务仍保持 `minRounds=15` 的同线程 follow-up 逻辑。只有策略触发或错误规则触发交接时才创建新任务。

## 任务结果、PR 和 scope

`codex_orch_add_tasks` 支持 `group` 和 `ownedPaths`。重叠 scope 会返回 warnings。设置 `orchestrator.rejectScopeConflicts=true` 后会拒绝入队。

`codex_orch_status` 和 `codex_orch_list_tasks` 会显示 group、policyGroup、ownedPaths、parentTaskId、usage、handoff、结果摘要和 PR URLs。`list_tasks` 支持 status、provider、group、ids、search、limit 和 offset。

每次 turn completion 都会合并 final message、摘要和 GitHub PR 链接。重试和 follow-up 不会丢失历史 PR。

## LayerFS-inspired 工作区工具

以下工具由 `src/workspace/layer-workspace.mjs` 提供。

- `codex_workspace_create`
- `codex_workspace_materialize`
- `codex_workspace_write`
- `codex_workspace_diff`
- `codex_workspace_apply`
- `codex_workspace_dispose`
- `codex_workspace_verify`
- `codex_workspace_scope_check`

工作区使用 no-worktree COW 方式。ownedPaths 会复制成可写文件，其它文件尽量使用 reflink 或 hardlink 引用。写入引用文件时会自动 materialize。Windows 环境不依赖 FUSE，目录和文件操作由 Node.js 完成。硬链接和 base 目录的外部修改可能产生 base corruption warning，因此写入前 materialize 引用文件，并在提交前运行 verify。

## 工具列表

基础工具包括 `codex_server_status`、`codex_server_restart`、`codex_list_models`、`codex_fleet_status`、`codex_list_threads`、`codex_read_thread`、`codex_search_threads`、`codex_spawn_thread`、`codex_resume_thread`、`codex_send_turn`、`codex_steer_turn`、`codex_interrupt_turn`、`codex_fork_thread`、`codex_command_exec`、`codex_raw_rpc`、队列和 goal 工具。

编排工具包括 `codex_orch_status`、`codex_orch_add_tasks`、`codex_orch_list_tasks`、`codex_orch_start`、`codex_orch_pause`、`codex_orch_update_task`、`codex_orch_update_settings` 和 `codex_orch_reset`。

## 验证

```powershell
node --test tests/*.test.mjs
node --check src/orchestrator/orchestrator.mjs
```

测试使用临时目录和 fake app-server client，不连接真实网络、不调用真实 Codex binary，也不写用户工作区的配置和状态。

## 许可证

Apache-2.0，详见 `LICENSE`。
