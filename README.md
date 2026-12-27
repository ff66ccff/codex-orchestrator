# codex-orchestrator MCP Plugin

[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-red.svg)](https://github.com/the-shop/mitnc/blob/v1.1/LICENSE)

Zero-dependency MCP server exposing the **Route A** `codex app-server --listen stdio://` JSON-RPC orchestration API alongside read-only SQLite fleet observation.

- **Zero external dependencies**: pure Node.js (v24+ recommended, uses built-in `node:sqlite`).
- **Safe by default**: defaults to `read-only` sandbox, blocks `danger-full-access` unless enabled, and avoids colliding with active external Codex Desktop threads.
- **Fully configurable via environment variables**: no hardcoded workspace paths, private model names, provider limits, or project-specific path rules.

## Quick Start

1. Copy this folder into your MCP client's plugin directory (for example `<workspace>/.agents/plugins/codex-orchestrator/`).
2. Copy `mcp_config.example.json` to `mcp_config.json`.
3. Update `args` to point to your `server.mjs` path and set `CODEX_MCP_WORKSPACE_ROOT` (plus any optional policy/timeout env vars below).

## Configuration (Environment Variables)

### Paths & Runtime

| Env Var | Default | Purpose |
|---|---|---|
| `CODEX_BIN` | auto-detect | Explicit path to `codex` / `codex.exe` binary |
| `CODEX_HOME` | `~/.codex` | Codex data directory containing SQLite state files |
| `CODEX_MCP_WORKSPACE_ROOT` | `process.cwd()` | Default `cwd` for spawned threads/commands and `workspace` bucket |
| `CODEX_MCP_MODEL_CATALOG_PATH` | `""` (disabled) | Optional JSON model catalog file path (absolute or relative to `CODEX_HOME`) used when `preferCache=true` or as fallback |
| `CODEX_MCP_CWD_BUCKETS` | `""` | Optional `label=substring,label2=substring2` (or JSON object) for `codex_fleet_status` `cwd` grouping |

### Thread & Turn Defaults

| Env Var | Default | Purpose |
|---|---|---|
| `CODEX_MCP_DEFAULT_MODEL` | `""` (Codex default) | Default model ID for spawned threads; when empty, `model` is omitted so Codex chooses its default |
| `CODEX_MCP_DEFAULT_SANDBOX` | `read-only` | Default sandbox (`read-only`, `workspace-write`, `danger-full-access`) |
| `CODEX_MCP_DEFAULT_APPROVAL_POLICY` | `never` | Default approval policy (`never`, `on-request`, `untrusted`) |
| `CODEX_MCP_ALLOW_PROVIDER_MODEL_FALLBACK` | `0` | Allow provider model fallback (`1` to enable) |
| `CODEX_MCP_EXPERIMENTAL_API` | `1` | Request `capabilities.experimentalApi` during `initialize` (`0` to disable) |

### Concurrency, Policies & Guardrails

| Env Var | Default | Purpose |
|---|---|---|
| `CODEX_MCP_MAX_CONCURRENCY` | `16` | Max concurrent active managed turns |
| `CODEX_MCP_MODEL_CONCURRENCY_LIMITS` | `""` | Optional per-prefix active-turn caps, e.g. `provider-a/=2,provider-b/=4` or JSON `{"provider-a/":2}` |
| `CODEX_MCP_BLOCKED_MODEL_PATTERNS` | `""` | Optional comma-separated substrings or regexes (`/pattern/i`) to block specific models |
| `CODEX_MCP_PROTECTED_PATHS` | `""` | Optional comma-separated substrings or regexes (`/pattern/i`) blocked under write sandboxes |
| `CODEX_MCP_WARN_WORKSPACE_ROOT_WRITE` | `1` | Emit a warning when write-mode `cwd` equals `CODEX_MCP_WORKSPACE_ROOT` (`0` to disable) |
| `CODEX_MCP_ALLOW_DANGEROUS_SANDBOX` | `0` | Allow `danger-full-access` sandbox (`1` to enable) |
| `CODEX_MCP_EXTERNAL_ACTIVE_MINUTES` | `10` | Window (minutes) to classify unfinished SQLite turns as likely active externally |
| `CODEX_MCP_DEFAULT_WINDOW_MINUTES` | `15` | Default lookback window (minutes) for `codex_fleet_status` |

### Timeouts & Buffer Limits

| Env Var | Default | Purpose |
|---|---|---|
| `CODEX_MCP_INIT_TIMEOUT_MS` | `20000` | `initialize` RPC timeout (ms) |
| `CODEX_MCP_RPC_TIMEOUT_MS` | `60000` | Default JSON-RPC request timeout (ms) |
| `CODEX_MCP_DEFAULT_WAIT_MS` | `90000` | Default `wait=true` timeout for turns (ms) |
| `CODEX_MCP_MAX_WAIT_MS` | `300000` | Maximum `wait=true` timeout for turns (ms) |
| `CODEX_MCP_DEFAULT_EVENT_WAIT_MS` | `30000` | Default timeout for `codex_wait_events` (ms) |
| `CODEX_MCP_MAX_EVENT_WAIT_MS` | `120000` | Maximum timeout for `codex_wait_events` (ms) |
| `CODEX_MCP_DEFAULT_EXEC_TIMEOUT_MS` | `30000` | Default timeout for `codex_command_exec` (ms) |
| `CODEX_MCP_MAX_EVENTS` | `500` | Buffered notification ring size |
| `CODEX_MCP_MAX_STDERR_LINES` | `80` | Max stderr lines retained in memory |
| `CODEX_MCP_MAX_TEXT_STORE` | `32768` | Max characters stored for agent messages and command output |
| `CODEX_MCP_MAX_TEXT_EVENT` | `4000` | Max characters included in buffered event summaries |

## Tools (25)

- **Server & Models**: `codex_server_status`, `codex_server_restart`, `codex_list_models`
- **Observation (Read-only SQLite + live app-server)**: `codex_fleet_status`, `codex_list_threads`, `codex_read_thread`, `codex_search_threads`
- **Lifecycle**: `codex_spawn_thread`, `codex_resume_thread`, `codex_fork_thread`, `codex_set_thread_name`, `codex_update_thread_settings`, `codex_compact_thread`, `codex_archive_thread`, `codex_delete_thread`
- **Turn Control**: `codex_send_turn`, `codex_steer_turn`, `codex_interrupt_turn`
- **Batch / Reactive / Queue / Goal**: `codex_spawn_batch`, `codex_wait_events`, `codex_queue`, `codex_goal`
- **Review / Sandbox / Escape Hatch**: `codex_review`, `codex_command_exec`, `codex_raw_rpc`

## Important Notes

- Never mutate threads actively running in Codex Desktop. State checks read `state_5.sqlite` + `turn_metadata_1.sqlite` in read-only mode (`readOnly: true`) and refuse collisions unless `force=true`.
- `codex_compact_thread` is explicit-only because some upstream providers may return HTTP 400 on context compaction.
- On shutdown (stdin close / SIGINT / SIGTERM), the managed `codex` subprocess tree is terminated cleanly (`taskkill /PID <pid> /T /F` on Windows).

## License

Licensed under the [MIT + No Capture License (MITNC-1.1)](LICENSE) (`SPDX-License-Identifier: LicenseRef-MITNC-1.1`). Source-available license; see [the-shop/mitnc](https://github.com/the-shop/mitnc) for details.
