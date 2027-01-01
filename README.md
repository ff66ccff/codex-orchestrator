# codex-orchestrator MCP 插件

[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-red.svg)](https://github.com/the-shop/mitnc/blob/v1.1/LICENSE)

零依赖的 MCP 服务器，通过 stdio 暴露 **Route A** `codex app-server --listen stdio://` 的 JSON-RPC 编排接口，并结合只读 SQLite 提供统一的 Codex 线程/任务状态观测能力。

- **零外部依赖**：纯 Node.js 实现（推荐 v24+，使用内置 `node:sqlite`）。
- **Windows 友好默认**：默认 `danger-full-access`，未显式关闭时允许 `danger-full-access`（避免 Codex 在 Windows 下对 `workspace-write`/`read-only` 调用受限令牌沙箱导致串行卡顿）；同时保留可选的受保护路径校验、模型禁用规则和只读 SQLite 外部活跃检测。
- **完全参数化**：不硬编码工作区路径、私有模型名、供应商限流或项目专属路径规则，所有策略与超时均可通过环境变量配置。

## 快速开始

1. 克隆本仓库或解压 Release 中的 `codex-orchestrator.zip`，将目录放到 MCP 客户端的插件目录中（例如 `<workspace>/.agents/plugins/codex-orchestrator/`）。
2. 将 `mcp_config.example.json` 复制为 `mcp_config.json`。
3. 修改 `args` 中的 `server.mjs` 路径，并按需设置 `CODEX_MCP_WORKSPACE_ROOT` 及下列环境变量。

## 项目结构

- `src/` 保存现代化实现。`src/server.mjs` 是 MCP stdio 服务主体，基础模块位于 `src/`，编排器位于 `src/orchestrator/`。
- `server.mjs` 保持原有入口路径并转入 `src/server.mjs`。
- `lib/` 保留兼容 shim，旧的 `lib/*.mjs` 导入会 re-export 到 `src/` 实现。
- `src/config/`、`src/policy/` 和 `src/workspace/` 为后续模块预留目录。
- 运行完整测试使用 `npm test`，也可以直接运行 `node --test tests/*.test.mjs`。

## 环境变量配置

### 路径与运行时

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `CODEX_BIN` | 自动探测 | 显式指定 `codex` / `codex.exe` 可执行文件路径 |
| `CODEX_HOME` | `~/.codex` | Codex 数据目录（包含 SQLite 状态数据库） |
| `CODEX_MCP_WORKSPACE_ROOT` | `process.cwd()`（留空自动同步 harness 工作区） | 新建线程/执行命令的默认 `cwd`，以及 `workspace` 分桶基准路径；同时作为 `codex app-server` 子进程的默认 `cwd` 保持与 harness 工作区同步 |
| `CODEX_MCP_MODEL_CATALOG_PATH` | `""`（禁用） | 可选的 JSON 模型目录文件路径（绝对路径或相对 `CODEX_HOME`），用于 `preferCache=true` 或 `model/list` 失败时的回退 |
| `CODEX_MCP_CWD_BUCKETS` | `""` | 可选的 `cwd` 分桶规则，支持 `label=substring,label2=substring2` 或 JSON 对象，供 `codex_fleet_status` 使用 |

### 线程与回合默认值

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `CODEX_MCP_DEFAULT_MODEL` | `""`（沿用 Codex 默认） | 新建线程的默认模型 ID；留空时不传 `model` 字段，交由 Codex 自行选择默认模型 |
| `CODEX_MCP_DEFAULT_SANDBOX` | `danger-full-access` | 默认沙箱模式（`read-only`、`workspace-write`、`danger-full-access`；Windows 下避免受限令牌沙箱串行） |
| `CODEX_MCP_DEFAULT_APPROVAL_POLICY` | `never` | 默认审批策略（`never`、`on-request`、`untrusted`） |
| `CODEX_MCP_ALLOW_PROVIDER_MODEL_FALLBACK` | `0` | 是否允许供应商模型回退（设为 `1` 开启） |
| `CODEX_MCP_EXPERIMENTAL_API` | `1` | 初始化时是否请求 `capabilities.experimentalApi`（设为 `0` 关闭） |

### 并发控制、策略与安全护栏

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `CODEX_MCP_MAX_CONCURRENCY` | `16` | 本 MCP 进程托管的最大并发活跃回合数 |
| `CODEX_MCP_MODEL_CONCURRENCY_LIMITS` | `""` | 可选的按模型前缀并发上限，如 `provider-a/=2,provider-b/=4` 或 JSON `{"provider-a/":2}`（前缀大小写不敏感；设为 `0` 可禁用该前缀） |
| `CODEX_MCP_BLOCKED_MODEL_PATTERNS` | `""` | 可选的逗号分隔禁用模型规则，支持子串匹配或正则（`/pattern/i`） |
| `CODEX_MCP_MODEL_POOLS` | `""` | 可选的自动路由模型池，如 `astra=provider-a/model-1\|provider-a/model-2\|provider-b/model-3;small=...` 或 JSON `{"astra":["...","..."]}`（不同模型共享同一池，见下文“自动路由”） |
| `CODEX_MCP_PROTECTED_PATHS` | `""` | 可选的逗号分隔受保护路径规则（子串或 `/pattern/i`），在写沙箱下拒绝写入 |
| `CODEX_MCP_WARN_WORKSPACE_ROOT_WRITE` | `1` | 写模式下若 `cwd` 等于 `CODEX_MCP_WORKSPACE_ROOT` 是否输出警告（设为 `0` 关闭） |
| `CODEX_MCP_ALLOW_DANGEROUS_SANDBOX` | `1` | 是否允许 `danger-full-access` 沙箱（默认允许；设为 `0` 禁用） |
| `CODEX_MCP_EXTERNAL_ACTIVE_MINUTES` | `10` | 将 SQLite 中未完成回合判定为“外部活跃”的时间窗口（分钟） |
| `CODEX_MCP_DEFAULT_WINDOW_MINUTES` | `15` | `codex_fleet_status` 默认统计回溯窗口（分钟） |

### 超时与缓冲区限制

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `CODEX_MCP_INIT_TIMEOUT_MS` | `20000` | `initialize` 握手超时时间（毫秒） |
| `CODEX_MCP_RPC_TIMEOUT_MS` | `60000` | 默认 JSON-RPC 请求超时时间（毫秒） |
| `CODEX_MCP_DEFAULT_WAIT_MS` | `90000` | 回合 `wait=true` 默认等待超时（毫秒） |
| `CODEX_MCP_MAX_WAIT_MS` | `300000` | 回合 `wait=true` 最大等待超时（毫秒） |
| `CODEX_MCP_DEFAULT_EVENT_WAIT_MS` | `30000` | `codex_wait_events` 默认超时（毫秒） |
| `CODEX_MCP_MAX_EVENT_WAIT_MS` | `120000` | `codex_wait_events` 最大超时（毫秒） |
| `CODEX_MCP_DEFAULT_EXEC_TIMEOUT_MS` | `30000` | `codex_command_exec` 默认超时（毫秒） |
| `CODEX_MCP_MAX_EVENTS` | `500` | 内存事件环形缓冲区大小 |
| `CODEX_MCP_MAX_STDERR_LINES` | `80` | 保留的 stderr 日志最大行数 |
| `CODEX_MCP_MAX_TEXT_STORE` | `32768` | 存储的 Agent 消息与命令输出最大字符数 |
| `CODEX_MCP_MAX_TEXT_EVENT` | `4000` | 事件摘要中包含的最大字符数 |

## 异步任务编排（内置 Orchestrator）

MCP 服务器进程内自带一个持久化任务队列引擎（`lib/orchestrator.mjs`），开启后**自动补发 provider 槽位**，无需外部驱动脚本：

- `codex_orch_add_tasks` 入队任务（`title` / `prompt` / `model` / `effort` / `cwd` / `name`），`codex_orch_start` 启动、`codex_orch_pause` 暂停。
- 每轮调度（默认事件等待 15s 超时后触发）按队列顺序从 `pending` 取任务，在 `CODEX_MCP_MODEL_CONCURRENCY_LIMITS`（或 `settings.limits` 覆盖）允许的并发内调用 `codex_spawn_thread`；`settings.targets[provider]` 达到后不再为该 provider 拉新任务。
- **自动路由（`CODEX_MCP_MODEL_POOLS`）**：把等价模型配成一个池（如 `astra=ccs-ziro/gpt-6-astra|ccs-ziro/gpt-6.3-astra|ccs-key-ruo/gpt-6.3-astra|ccs-api/gpt-6.3-astra`）。入队时 `model` 可写 `pool:astra`（或 `auto` / 留空）——调度器每次派发时实时读取各 provider 的空闲并发（`cap - active`，同时避开冷却中/cap 0/target 已满/被禁用的 provider），把任务路由到池内**当前有空闲槽位**的模型；指定了池内某个具体模型的任务先尝试自身模型，自身 provider 满了就**溢出**到池内其它有空位的模型。路由只发生在**派发新线程那一刻**；一旦线程启动，该会话就固定在这个 provider/model/threadId 上续跑到合格（不换模型、不压缩上下文）。被溢出过的任务会记住 `requestedModel`，`retry` 重新入队时恢复原始模型重新路由；`codex_orch_status` 的 `providers[*].free` 与 `pools` 可查看实时空闲槽位与池配置；`codex_orch_update_settings({pools:{...}})` 可在运行时整体替换池（`{}` 关闭）。
- 会话一旦打通（rollout 中助手消息 + 工具调用 ≥ 1 轮）就被绑定到该任务，**必须在同一 threadId 上续跑到合格**：回合失败/中断 → 退避后对同一线程 `codex_send_turn`；回合完成但总轮数 < `minRounds`（默认 15）→ 同线程追加复核轮次（`followups`），直到 ≥ `minRounds` 才标记 `qualified`。只有 0 轮就失败的才允许换新线程重试（`maxZeroRoundRetries`，默认 6 次后 `skipped`）。
- 换 API key 后旧线程续跑报 `invalid_vault_reference` 时自动作废旧线程并为同一任务重开新线程。
- 状态持久化到 `CODEX_MCP_ORCH_STATE`（默认 `<workspaceRoot>/.codex-orchestrator/state.json`），MCP 重启后自动把 `active` 任务标记为待续跑并用原 threadId 恢复；`running` 标志也被持久化。`CODEX_MCP_ORCH_AUTOSTART=1` 强制启动时开启。
- 模型可随时用 `codex_orch_status` / `codex_orch_list_tasks` 查看状态，用 `codex_orch_update_task`（`update` / `retry` / `cancel` / `remove` / `interrupt` / `move`）、`codex_orch_update_settings`（`minRounds` / `maxFollowups` / `maxZeroRoundRetries` / `spawnGapMs` / `targets` / `limits` / 提示词模板等）和 `codex_orch_reset` 修改状态；原有的线程级工具（`codex_read_thread` / `codex_send_turn` / `codex_interrupt_turn` 等）继续可用。

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `CODEX_MCP_ORCH_STATE` | `<workspaceRoot>/.codex-orchestrator/state.json` | Orchestrator 状态文件路径 |
| `CODEX_MCP_ORCH_AUTOSTART` | `0` | 设为 `1` 时 MCP 启动即开启编排循环（否则沿用状态文件里的 `running` 标志） |
| `CODEX_MCP_PROVIDER_NOTES` | `""` | 追加到 MCP `initialize.instructions` 与相关工具描述中的 provider/会话规则文本 |

## 工具列表（25 + 8 个编排工具）

- **服务与模型**：`codex_server_status`、`codex_server_restart`、`codex_list_models`
- **状态观测（只读 SQLite + 实时 app-server）**：`codex_fleet_status`、`codex_list_threads`、`codex_read_thread`、`codex_search_threads`
- **线程生命周期**：`codex_spawn_thread`、`codex_resume_thread`、`codex_fork_thread`、`codex_set_thread_name`、`codex_update_thread_settings`、`codex_compact_thread`、`codex_archive_thread`、`codex_delete_thread`
- **回合控制**：`codex_send_turn`、`codex_steer_turn`、`codex_interrupt_turn`
- **批量 / 事件等待 / 队列 / 目标**：`codex_spawn_batch`、`codex_wait_events`、`codex_queue`、`codex_goal`
- **审查 / 沙箱命令 / 底层透传**：`codex_review`、`codex_command_exec`、`codex_raw_rpc`

## 注意事项

- 请勿直接操作正在 Codex Desktop 中运行中的线程。服务端会以只读模式（`readOnly: true`）检查 `state_5.sqlite` 与 `turn_metadata_1.sqlite`，检测到外部活跃时默认拒绝操作（除非显式传入 `force=true`）。
- `codex_compact_thread` 仅支持显式手动触发，因为部分上游中转服务在上下文压缩时可能返回 HTTP 400。
- 服务退出时（stdin 关闭 / `SIGINT` / `SIGTERM`），会干净清理托管的 `codex` 子进程树（Windows 下通过 `taskkill /PID <pid> /T /F` 结束进程树）。

## 开源协议

本项目采用 [MIT + No Capture License (MITNC-1.1)](LICENSE)（`SPDX-License-Identifier: LicenseRef-MITNC-1.1`），属于 Source-Available 协议。详情请参阅 [the-shop/mitnc](https://github.com/the-shop/mitnc)。

