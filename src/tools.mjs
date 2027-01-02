import path from 'node:path';
import crypto from 'node:crypto';
import {
  assertApprovalPolicyAllowed,
  assertModelAllowed,
  assertNotExternallyActive,
  assertSandboxAllowed,
  assertWritePathsSafe,
  buildProviderInstructions,
  evaluateModelPolicy,
  getGuardConfig,
  matchingConcurrencyRules,
  normalizeUserInput,
  toSandboxPolicy,
} from './guards.mjs';
import {
  getFleetStatusFromDb,
  getThreadSnapshotFromDb,
  listThreadsFromDb,
  readModelCatalog,
} from './state-reader.mjs';
import {
  applyWorkspaceChanges,
  createLayerWorkspace,
  diffWorkspace,
  disposeLayerWorkspace,
  materializePath,
  verifyLayerWorkspace,
  writeFile as writeLayerFile,
} from './workspace/layer-workspace.mjs';
import { assertPathsWithinScope, findOwnedPathConflicts, normalizeOwnedPaths } from './workspace/scope.mjs';

function compactThread(t) {
  if (!t) return null;
  return {
    id: t.id,
    name: t.name || null,
    model: t.model || null,
    modelProvider: t.modelProvider || null,
    reasoningEffort: t.reasoningEffort || null,
    cwd: t.cwd || null,
    ephemeral: Boolean(t.ephemeral),
    status: t.status?.type || t.status || null,
    activeTurnId: t.activeTurnId || null,
    lastTurnId: t.lastTurnId || null,
    lastTurnStatus: t.lastTurnStatus || null,
    createdAt: t.createdAt || null,
    updatedAt: t.updatedAt || null,
    preview: typeof t.preview === 'string' ? t.preview.slice(0, 180) : undefined,
  };
}

function makeTool(name, description, properties = {}, required = [], handler) {
  return {
    name,
    description,
    inputSchema: {
      type: 'object',
      properties,
      required,
      additionalProperties: false,
    },
    handler,
  };
}

export function buildTools(client, orchestrator = null) {
  const tools = [
    makeTool(
      'codex_workspace_create',
      'Create a no-worktree copy-on-write layered workspace. Owned paths are copied for safe writes. Other files use hardlink/reflink references where available, so materialize a referenced file before writing it. This is scope-safe and has no FUSE dependency on Windows.',
      {
        baseDir: { type: 'string' },
        workspaceDir: { type: 'string' },
        ownedPaths: { type: 'array', items: { type: 'string' } },
        metadataDir: { type: 'string' },
        git: { type: 'boolean' },
      },
      ['baseDir', 'workspaceDir'],
      async (args) => createLayerWorkspace({
        baseDir: path.resolve(args.baseDir),
        workspaceDir: path.resolve(args.workspaceDir),
        ownedPaths: args.ownedPaths || [],
        ...(args.metadataDir ? { metadataDir: path.resolve(args.metadataDir) } : {}),
        git: args.git !== false,
      }),
    ),
    makeTool(
      'codex_workspace_materialize',
      'Materialize one referenced file in a no-worktree COW layer before editing it. Paths are validated relative to the layered workspace.',
      { workspace: { type: 'string' }, path: { type: 'string' } },
      ['workspace', 'path'],
      async (args) => materializePath(args.workspace, args.path),
    ),
    makeTool(
      'codex_workspace_write',
      'Write a file inside a no-worktree COW layer. Referenced files are materialized automatically, with path traversal and .git writes rejected.',
      { workspace: { type: 'string' }, path: { type: 'string' }, data: { type: 'string' }, encoding: { type: 'string' } },
      ['workspace', 'path', 'data'],
      async (args) => ({ path: writeLayerFile(args.workspace, args.path, args.data, args.encoding || 'utf8') }),
    ),
    makeTool(
      'codex_workspace_diff',
      'Return additions, modifications, deletions, unchanged count, and scope/reference warnings for a no-worktree COW layer.',
      { workspace: { type: 'string' } },
      ['workspace'],
      async (args) => diffWorkspace(args.workspace),
    ),
    makeTool(
      'codex_workspace_apply',
      'Apply a layered workspace diff to a target directory with validated relative paths. This copies changes and does not create a worktree.',
      { workspace: { type: 'string' }, targetDir: { type: 'string' } },
      ['workspace', 'targetDir'],
      async (args) => applyWorkspaceChanges(args.workspace, path.resolve(args.targetDir)),
    ),
    makeTool(
      'codex_workspace_dispose',
      'Dispose a no-worktree COW layer and its manifest. The base directory is protected from disposal.',
      { workspace: { type: 'string' }, removeDir: { type: 'boolean' } },
      ['workspace'],
      async (args) => { disposeLayerWorkspace(args.workspace, { removeDir: args.removeDir !== false }); return { ok: true }; },
    ),
    makeTool(
      'codex_workspace_verify',
      'Verify a no-worktree COW layer for missing files, base corruption risk, and owned-scope violations. Windows uses ordinary files and links because FUSE is unavailable.',
      { workspace: { type: 'string' } },
      ['workspace'],
      async (args) => verifyLayerWorkspace(args.workspace),
    ),
    makeTool(
      'codex_workspace_scope_check',
      'Check owned-path overlap between tasks or return paths outside an owned scope before applying changes.',
      {
        tasks: { type: 'array', items: { type: 'object' } },
        paths: { type: 'array', items: { type: 'string' } },
        ownedPaths: { type: 'array', items: { type: 'string' } },
      },
      [],
      async (args) => ({
        conflicts: args.tasks ? findOwnedPathConflicts(args.tasks) : [],
        outsideScope: args.paths ? assertPathsWithinScope(args.paths, normalizeOwnedPaths(args.ownedPaths || [])) : [],
      }),
    ),
    makeTool(
      'codex_server_status',
      'Return managed codex app-server status (running, PID, active turns, latestSeq, stderr tail) plus active guardrails and configuration.',
      {},
      [],
      async () => ({
        server: client.getStatus(),
        guards: getGuardConfig(),
      })
    ),

    makeTool(
      'codex_server_restart',
      'Restart the managed codex app-server stdio process cleanly (clears in-memory managed thread tracking).',
      {},
      [],
      async () => client.restart()
    ),

    makeTool(
      'codex_list_models',
      'List available Codex models annotated with configured model policies (blocked patterns and per-prefix concurrency limits).',
      {
        preferCache: { type: 'boolean', description: 'Read optional catalog JSON configured by CODEX_MCP_MODEL_CATALOG_PATH without starting app-server.' },
        includeHidden: { type: 'boolean' },
        limit: { type: 'number', description: 'Maximum models to request from app-server (default 50).' },
      },
      [],
      async (args) => {
        const cfg = getGuardConfig();
        let models = [];
        let source = 'app-server';
        if (args.preferCache && !client.isRunning()) {
          models = readModelCatalog(cfg.modelCatalogPath);
          source = models.length ? 'catalog-cache' : 'catalog-cache-empty';
        } else {
          try {
            const res = await client.request('model/list', {
              limit: Math.min(200, Math.max(1, Number(args.limit) || 50)),
              ...(args.includeHidden !== undefined ? { includeHidden: Boolean(args.includeHidden) } : {}),
            });
            models = (res?.data || []).map((m) => ({
              id: m.id || m.model,
              displayName: m.displayName || m.id || m.model,
              description: m.description || null,
              isDefault: Boolean(m.isDefault),
              hidden: Boolean(m.hidden),
              supportedReasoningEfforts: (m.supportedReasoningEfforts || []).map((r) => r.reasoningEffort || r),
            }));
          } catch (err) {
            models = readModelCatalog(cfg.modelCatalogPath);
            source = `catalog-fallback (${err.message})`;
          }
        }
        return {
          source,
          defaultModel: cfg.defaultModel || null,
          providerRules: buildProviderInstructions(cfg),
          models: models.map((m) => ({ ...m, policy: evaluateModelPolicy(m.id, cfg) })),
        };
      }
    ),

    makeTool(
      'codex_fleet_status',
      'Unified fleet summary combining managed app-server active turns and read-only SQLite observations of Desktop/other Codex threads.',
      {
        windowMinutes: { type: 'number', description: 'Lookback window for model/cwd breakdown (defaults to CODEX_MCP_DEFAULT_WINDOW_MINUTES).' },
        activeWindowMinutes: { type: 'number', description: 'Window to classify unfinished turns as likely active (defaults to CODEX_MCP_EXTERNAL_ACTIVE_MINUTES).' },
      },
      [],
      async (args) => {
        const cfg = getGuardConfig();
        return {
          managed: {
            running: client.isRunning(),
            pid: client.child?.pid ?? null,
            managedThreadCount: client.threads.size,
            activeTurnCount: client.getActiveTurns().length,
            activeTurns: client.getActiveTurns(),
            latestSeq: client.seq,
          },
          db: getFleetStatusFromDb({
            windowMinutes: args.windowMinutes ?? cfg.defaultWindowMinutes,
            activeWindowMinutes: args.activeWindowMinutes ?? cfg.externalActiveWindowMinutes,
            workspaceRoot: cfg.workspaceRoot,
            cwdBuckets: cfg.cwdBuckets,
            modelConcurrencyLimits: cfg.modelConcurrencyLimits,
          }),
          guards: {
            maxConcurrency: cfg.maxConcurrency,
            modelConcurrencyLimits: cfg.modelConcurrencyLimits,
            blockedModelPatterns: cfg.blockedModelPatterns,
            protectedPaths: cfg.protectedPaths,
            defaultSandbox: cfg.defaultSandbox,
            defaultApprovalPolicy: cfg.defaultApprovalPolicy,
          },
        };
      }
    ),

    makeTool(
      'codex_list_threads',
      'List Codex threads. source="auto" (default) returns managed threads merged with read-only SQLite threads so Desktop threads are visible safely.',
      {
        source: { type: 'string', enum: ['auto', 'db', 'managed', 'app-server'] },
        sinceMinutes: { type: 'number' },
        activeOnly: { type: 'boolean' },
        modelContains: { type: 'string' },
        cwdContains: { type: 'string' },
        archived: { type: 'boolean' },
        search: { type: 'string' },
        limit: { type: 'number' },
        offset: { type: 'number' },
        cursor: { type: 'string' },
      },
      [],
      async (args) => {
        const source = args.source || 'auto';
        const cfg = getGuardConfig();
        if (source === 'managed') {
          let list = client.listManagedThreads().map(compactThread);
          if (args.activeOnly) list = list.filter((t) => Boolean(t.activeTurnId));
          if (args.modelContains) {
            const q = args.modelContains.toLowerCase();
            list = list.filter((t) => (t.model || '').toLowerCase().includes(q));
          }
          if (args.cwdContains) {
            const q = args.cwdContains.toLowerCase();
            list = list.filter((t) => (t.cwd || '').toLowerCase().includes(q));
          }
          return { source: 'managed', threads: list.slice(0, args.limit || 50) };
        }

        if (source === 'app-server') {
          const res = await client.request('thread/list', {
            ...(args.archived !== undefined ? { archived: Boolean(args.archived) } : {}),
            ...(args.cwdContains ? { cwd: args.cwdContains } : {}),
            ...(args.search ? { searchTerm: args.search } : {}),
            ...(args.cursor ? { cursor: args.cursor } : {}),
            limit: Math.min(100, Math.max(1, Number(args.limit) || 30)),
          });
          return {
            source: 'app-server',
            nextCursor: res?.nextCursor || null,
            threads: (res?.data || []).map(compactThread),
          };
        }

        const dbRes = listThreadsFromDb({
          sinceMinutes: args.sinceMinutes ?? null,
          activeOnly: Boolean(args.activeOnly),
          modelContains: args.modelContains || null,
          cwdContains: args.cwdContains || null,
          archived: args.archived !== undefined ? Boolean(args.archived) : false,
          search: args.search || null,
          limit: args.limit || 50,
          offset: args.offset || 0,
          activeWindowMinutes: cfg.externalActiveWindowMinutes,
        });

        const managedIds = client.getManagedThreadIds();
        const threads = dbRes.threads.map((t) => {
          const m = client.getManagedThread(t.id);
          return m
            ? { ...t, managed: true, liveStatus: m.status, activeTurnId: m.activeTurnId, lastTurnStatus: m.lastTurnStatus }
            : { ...t, managed: false };
        });

        if (source === 'auto') {
          const seen = new Set(threads.map((t) => t.id));
          for (const m of client.listManagedThreads()) {
            if (seen.has(m.id)) continue;
            if (args.activeOnly && !m.activeTurnId) continue;
            if (args.modelContains && !(m.model || '').toLowerCase().includes(args.modelContains.toLowerCase())) continue;
            if (args.cwdContains && !(m.cwd || '').toLowerCase().includes(args.cwdContains.toLowerCase())) continue;
            if (args.search) {
              const q = args.search.toLowerCase();
              const hay = `${m.name || ''} ${m.cwd || ''} ${m.lastAgentMessage || ''}`.toLowerCase();
              if (!hay.includes(q)) continue;
            }
            threads.unshift({ ...compactThread(m), managed: true, isLikelyActive: Boolean(m.activeTurnId) });
          }
        }
        return { source, managedCount: managedIds.size, threads: threads.slice(0, args.limit || 50) };
      }
    ),

    makeTool(
      'codex_read_thread',
      'Read thread metadata, recent turns, and final agent message. Safe on active external threads when source="auto" (uses read-only SQLite).',
      {
        threadId: { type: 'string' },
        source: { type: 'string', enum: ['auto', 'app-server', 'db'] },
        includeTurns: { type: 'boolean', description: 'When using app-server, load turns/items.' },
        turnLimit: { type: 'number' },
        itemLimit: { type: 'number' },
      },
      ['threadId'],
      async (args) => {
        const { threadId } = args;
        const source = args.source || 'auto';
        const managed = client.getManagedThread(threadId);
        const cfg = getGuardConfig();

        if (source === 'db') {
          const snap = getThreadSnapshotFromDb(threadId, cfg.externalActiveWindowMinutes);
          if (!snap) throw new Error(`Thread not found in SQLite: ${threadId}`);
          return { source: 'db', thread: snap };
        }

        if (source === 'auto' && !managed) {
          const snap = getThreadSnapshotFromDb(threadId, cfg.externalActiveWindowMinutes);
          if (snap?.isLikelyActive) {
            return {
              source: 'db-external-active',
              note: 'Thread appears active outside this MCP server; skipped app-server RPC to avoid interference.',
              thread: snap,
            };
          }
        }

        if (source === 'auto' && managed) {
          const out = {
            source: 'managed',
            thread: {
              ...compactThread(managed),
              lastAgentMessage: managed.lastAgentMessage,
              lastError: managed.lastError,
              tokenUsage: managed.tokenUsage,
              itemCount: managed.itemCount,
              recentItems: managed.recentItems.slice(-Math.min(30, Number(args.itemLimit) || 10)),
            },
          };
          if (args.includeTurns && !managed.ephemeral) {
            const turnsRes = await client.request('thread/turns/list', {
              threadId,
              limit: Math.min(20, Math.max(1, Number(args.turnLimit) || 5)),
              sortDirection: 'desc',
            });
            out.turns = turnsRes?.data || [];
          }
          return out;
        }

        const res = await client.request('thread/read', {
          threadId,
          includeTurns: Boolean(args.includeTurns),
        });
        const out = { source: 'app-server', thread: res?.thread || res };
        if (args.turnLimit) {
          const turnsRes = await client.request('thread/turns/list', {
            threadId,
            limit: Math.min(20, Math.max(1, Number(args.turnLimit))),
            sortDirection: 'desc',
          });
          out.turns = turnsRes?.data || [];
        }
        return out;
      }
    ),

    makeTool(
      'codex_search_threads',
      'Search saved Codex threads by keyword (uses app-server thread/search with SQLite fallback).',
      {
        searchTerm: { type: 'string' },
        archived: { type: 'boolean' },
        limit: { type: 'number' },
        cursor: { type: 'string' },
      },
      ['searchTerm'],
      async (args) => {
        const cfg = getGuardConfig();
        try {
          const res = await client.request('thread/search', {
            searchTerm: args.searchTerm,
            ...(args.archived !== undefined ? { archived: Boolean(args.archived) } : {}),
            limit: Math.min(100, Math.max(1, Number(args.limit) || 20)),
            ...(args.cursor ? { cursor: args.cursor } : {}),
          });
          return { source: 'app-server', ...res };
        } catch (err) {
          const dbRes = listThreadsFromDb({
            search: args.searchTerm,
            archived: args.archived !== undefined ? Boolean(args.archived) : null,
            limit: args.limit || 20,
            activeWindowMinutes: cfg.externalActiveWindowMinutes,
          });
          return { source: `db-fallback (${err.message})`, threads: dbRes.threads };
        }
      }
    ),

    makeTool(
      'codex_spawn_thread',
      'Create a new managed Codex thread via thread/start, optionally name it and send the initial turn immediately. Enforces configured model policies, concurrency caps, sandbox defaults, and protected path rules.',
      {
        name: { type: 'string' },
        prompt: { type: 'string', description: 'Optional initial prompt to start Turn 1 immediately.' },
        model: { type: 'string' },
        effort: { type: 'string', description: 'Reasoning effort (e.g. low, medium, high, max).' },
        cwd: { type: 'string' },
        sandbox: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'] },
        approvalPolicy: { type: 'string', enum: ['never', 'on-request', 'untrusted'] },
        networkAccess: { type: 'boolean' },
        writableRoots: { type: 'array', items: { type: 'string' } },
        runtimeWorkspaceRoots: { type: 'array', items: { type: 'string' } },
        ephemeral: { type: 'boolean', description: 'If true, do not persist thread history to disk.' },
        developerInstructions: { type: 'string' },
        baseInstructions: { type: 'string' },
        projectId: { type: 'string' },
        config: { type: 'object' },
        multiAgentMode: { type: 'string' },
        wait: { type: 'boolean', description: 'If true and prompt is set, block until Turn 1 completes or timeoutMs expires.' },
        timeoutMs: { type: 'number' },
      },
      [],
      async (args) => {
        const cfg = getGuardConfig();
        const cwd = path.resolve(args.cwd || cfg.workspaceRoot);
        const sandbox = assertSandboxAllowed(args.sandbox, cfg);
        const warnings = assertWritePathsSafe(sandbox, cwd, args.writableRoots, cfg);
        const model = assertModelAllowed(args.model, {
          activeManagedTurns: client.getActiveTurns(),
          managedThreadIds: client.getManagedThreadIds(),
          countTurn: Boolean(args.prompt),
        });
        const approvalPolicy = assertApprovalPolicyAllowed(args.approvalPolicy, cfg);

        const startParams = {
          cwd,
          sandbox,
          approvalPolicy,
          ephemeral: Boolean(args.ephemeral),
          allowProviderModelFallback: cfg.allowProviderModelFallback,
          ...(model ? { model } : {}),
          ...(args.developerInstructions ? { developerInstructions: args.developerInstructions } : {}),
          ...(args.baseInstructions ? { baseInstructions: args.baseInstructions } : {}),
          ...(args.projectId ? { projectId: args.projectId } : {}),
          ...(args.runtimeWorkspaceRoots ? { runtimeWorkspaceRoots: args.runtimeWorkspaceRoots } : {}),
          ...(args.config ? { config: args.config } : {}),
          ...(args.multiAgentMode ? { multiAgentMode: args.multiAgentMode } : {}),
        };

        const thRes = await client.request('thread/start', startParams);
        const threadId = thRes?.thread?.id;
        if (!threadId) throw new Error('thread/start did not return thread.id');

        const effectiveModel = thRes.model || model || null;
        client.ensureThreadEntry(threadId, {
          name: args.name || thRes.thread?.name || null,
          model: effectiveModel,
          modelProvider: thRes.modelProvider || null,
          reasoningEffort: args.effort || thRes.reasoningEffort || null,
          cwd: thRes.cwd || cwd,
          sandbox,
          approvalPolicy,
          ephemeral: Boolean(args.ephemeral),
          status: thRes.thread?.status?.type || 'idle',
        });

        if (args.name) {
          try {
            await client.request('thread/name/set', { threadId, name: args.name });
          } catch (err) {
            warnings.push(`thread/name/set warning: ${err.message}`);
          }
        }

        const out = {
          threadId,
          name: args.name || null,
          model: effectiveModel,
          cwd: thRes.cwd || cwd,
          sandbox,
          approvalPolicy,
          ephemeral: Boolean(args.ephemeral),
          latestSeq: client.seq,
          ...(warnings.length ? { warnings } : {}),
        };

        if (args.prompt) {
          const turnRes = await client.request('turn/start', {
            threadId,
            input: normalizeUserInput(args.prompt),
            sandboxPolicy: toSandboxPolicy(sandbox, {
              networkAccess: args.networkAccess,
              writableRoots: args.writableRoots,
            }),
            ...(args.effort ? { effort: args.effort } : {}),
            ...(args.model && model ? { model } : {}),
          });
          const turnId = turnRes?.turn?.id || null;
          out.turnId = turnId;
          if (args.wait) {
            out.turnResult = await client.waitForTurn(threadId, turnId, args.timeoutMs ?? cfg.defaultTurnWaitMs);
          }
        }
        return out;
      }
    ),

    makeTool(
      'codex_resume_thread',
      'Load/resume an existing saved thread into the managed app-server. Refuses externally active threads unless force=true.',
      {
        threadId: { type: 'string' },
        model: { type: 'string' },
        cwd: { type: 'string' },
        sandbox: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'] },
        approvalPolicy: { type: 'string', enum: ['never', 'on-request', 'untrusted'] },
        excludeTurns: { type: 'boolean' },
        force: { type: 'boolean' },
      },
      ['threadId'],
      async (args) => {
        const cfg = getGuardConfig();
        assertNotExternallyActive(args.threadId, client.getManagedThreadIds(), {
          force: Boolean(args.force),
          op: 'resume',
        });
        const params = { threadId: args.threadId };
        if (args.model) {
          const checkedModel = assertModelAllowed(args.model);
          if (checkedModel) params.model = checkedModel;
        }
        if (args.sandbox) params.sandbox = assertSandboxAllowed(args.sandbox, cfg);
        if (args.cwd) params.cwd = path.resolve(args.cwd);
        if (args.approvalPolicy) params.approvalPolicy = assertApprovalPolicyAllowed(args.approvalPolicy, cfg);
        if (args.excludeTurns !== undefined) params.excludeTurns = Boolean(args.excludeTurns);

        const res = await client.request('thread/resume', params);
        const t = res?.thread || {};
        client.ensureThreadEntry(args.threadId, {
          name: t.name || undefined,
          model: res?.model || t.model || args.model || undefined,
          cwd: res?.cwd || t.cwd || args.cwd || undefined,
          sandbox: args.sandbox || undefined,
          approvalPolicy: args.approvalPolicy || undefined,
          status: t.status?.type || 'idle',
        });
        return { threadId: args.threadId, thread: compactThread(client.getManagedThread(args.threadId)) };
      }
    ),

    makeTool(
      'codex_fork_thread',
      'Fork an existing thread into a new managed thread, optionally sending an immediate prompt.',
      {
        threadId: { type: 'string' },
        name: { type: 'string' },
        beforeTurnId: { type: 'string' },
        lastTurnId: { type: 'string' },
        model: { type: 'string' },
        effort: { type: 'string' },
        cwd: { type: 'string' },
        sandbox: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'] },
        ephemeral: { type: 'boolean' },
        prompt: { type: 'string' },
        wait: { type: 'boolean' },
        timeoutMs: { type: 'number' },
      },
      ['threadId'],
      async (args) => {
        const cfg = getGuardConfig();
        const sandbox = args.sandbox ? assertSandboxAllowed(args.sandbox, cfg) : cfg.defaultSandbox;
        const forkCwd = args.cwd ? path.resolve(args.cwd) : null;
        if (forkCwd) assertWritePathsSafe(sandbox, forkCwd, [], cfg);
        const checkedModel = args.model ? assertModelAllowed(args.model) : null;
        const params = {
          threadId: args.threadId,
          ephemeral: Boolean(args.ephemeral),
          sandbox,
          ...(args.beforeTurnId ? { beforeTurnId: args.beforeTurnId } : {}),
          ...(args.lastTurnId ? { lastTurnId: args.lastTurnId } : {}),
          ...(forkCwd ? { cwd: forkCwd } : {}),
          ...(checkedModel ? { model: checkedModel } : {}),
        };
        const res = await client.request('thread/fork', params);
        const newId = res?.thread?.id;
        if (!newId) throw new Error('thread/fork did not return new thread.id');
        client.ensureThreadEntry(newId, {
          name: args.name || res.thread?.name || null,
          model: res.model || checkedModel || null,
          cwd: res.cwd || args.cwd || null,
          sandbox,
          ephemeral: Boolean(args.ephemeral),
          status: 'idle',
        });
        if (args.name) {
          try { await client.request('thread/name/set', { threadId: newId, name: args.name }); } catch {}
        }
        const out = { threadId: newId, forkedFrom: args.threadId, name: args.name || null };
        if (args.prompt) {
          const turnRes = await client.request('turn/start', {
            threadId: newId,
            input: normalizeUserInput(args.prompt),
            sandboxPolicy: toSandboxPolicy(sandbox),
            ...(args.effort ? { effort: args.effort } : {}),
          });
          out.turnId = turnRes?.turn?.id || null;
          if (args.wait) out.turnResult = await client.waitForTurn(newId, out.turnId, args.timeoutMs ?? cfg.defaultTurnWaitMs);
        }
        return out;
      }
    ),

    makeTool(
      'codex_send_turn',
      'Send a new turn (turn/start) to a thread. Auto-resumes if not yet loaded (unless externally active).',
      {
        threadId: { type: 'string' },
        prompt: { type: 'string' },
        input: { type: 'array', items: { type: 'object' } },
        model: { type: 'string' },
        effort: { type: 'string' },
        cwd: { type: 'string' },
        sandbox: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'] },
        networkAccess: { type: 'boolean' },
        writableRoots: { type: 'array', items: { type: 'string' } },
        outputSchema: { type: 'object' },
        autoResume: { type: 'boolean' },
        wait: { type: 'boolean' },
        timeoutMs: { type: 'number' },
        force: { type: 'boolean' },
      },
      ['threadId'],
      async (args) => {
        const cfg = getGuardConfig();
        const { threadId } = args;
        assertNotExternallyActive(threadId, client.getManagedThreadIds(), {
          force: Boolean(args.force),
          op: 'send turn to',
        });

        let managed = client.getManagedThread(threadId);
        if (!managed && args.autoResume !== false) {
          const res = await client.request('thread/resume', { threadId });
          managed = client.ensureThreadEntry(threadId, {
            name: res?.thread?.name || null,
            model: res?.model || res?.thread?.model || cfg.defaultModel || null,
            cwd: res?.cwd || res?.thread?.cwd || cfg.workspaceRoot,
            status: res?.thread?.status?.type || 'idle',
          });
        }

        const effectiveModel = assertModelAllowed(args.model || managed?.model, {
          activeManagedTurns: client.getActiveTurns(),
          managedThreadIds: client.getManagedThreadIds(),
          countTurn: true,
        });
        const sandbox = assertSandboxAllowed(args.sandbox || managed?.sandbox, cfg);
        const cwd = args.cwd ? path.resolve(args.cwd) : managed?.cwd || cfg.workspaceRoot;
        const warnings = assertWritePathsSafe(sandbox, cwd, args.writableRoots, cfg);

        const params = {
          threadId,
          input: normalizeUserInput(args.prompt, args.input),
          sandboxPolicy: toSandboxPolicy(sandbox, {
            networkAccess: args.networkAccess,
            writableRoots: args.writableRoots,
          }),
          ...(args.model && effectiveModel ? { model: effectiveModel } : {}),
          ...(args.effort ? { effort: args.effort } : {}),
          ...(args.cwd ? { cwd } : {}),
          ...(args.outputSchema ? { outputSchema: args.outputSchema } : {}),
        };
        const turnRes = await client.request('turn/start', params);
        const turnId = turnRes?.turn?.id || null;
        const out = {
          threadId,
          turnId,
          model: effectiveModel,
          sandbox,
          latestSeq: client.seq,
          ...(warnings.length ? { warnings } : {}),
        };
        if (args.wait) {
          out.turnResult = await client.waitForTurn(threadId, turnId, args.timeoutMs ?? cfg.defaultTurnWaitMs);
        }
        return out;
      }
    ),

    makeTool(
      'codex_steer_turn',
      'Inject mid-turn steering instructions into an active managed turn via turn/steer (Route A feature).',
      {
        threadId: { type: 'string' },
        prompt: { type: 'string' },
        expectedTurnId: { type: 'string', description: 'Optional; defaults to the tracked activeTurnId.' },
      },
      ['threadId', 'prompt'],
      async (args) => {
        const managed = client.getManagedThread(args.threadId);
        const expectedTurnId = args.expectedTurnId || managed?.activeTurnId;
        if (!expectedTurnId) {
          throw new Error(`No active turn tracked for ${args.threadId}. Pass expectedTurnId explicitly or use codex_send_turn.`);
        }
        const res = await client.request('turn/steer', {
          threadId: args.threadId,
          expectedTurnId,
          input: normalizeUserInput(args.prompt),
        });
        return { ok: true, threadId: args.threadId, expectedTurnId, result: res };
      }
    ),

    makeTool(
      'codex_interrupt_turn',
      'Interrupt an active managed turn via turn/interrupt.',
      {
        threadId: { type: 'string' },
        turnId: { type: 'string', description: 'Optional; defaults to the tracked activeTurnId.' },
      },
      ['threadId'],
      async (args) => {
        const managed = client.getManagedThread(args.threadId);
        const turnId = args.turnId || managed?.activeTurnId;
        if (!turnId) throw new Error(`No active turn tracked for ${args.threadId}. Pass turnId explicitly.`);
        const res = await client.request('turn/interrupt', { threadId: args.threadId, turnId });
        return { ok: true, threadId: args.threadId, turnId, result: res };
      }
    ),

    makeTool(
      'codex_set_thread_name',
      'Rename a Codex thread via thread/name/set.',
      {
        threadId: { type: 'string' },
        name: { type: 'string' },
      },
      ['threadId', 'name'],
      async (args) => {
        const res = await client.request('thread/name/set', { threadId: args.threadId, name: args.name });
        if (client.getManagedThread(args.threadId)) client.ensureThreadEntry(args.threadId, { name: args.name });
        return { ok: true, threadId: args.threadId, name: args.name, result: res };
      }
    ),

    makeTool(
      'codex_update_thread_settings',
      'Update thread settings (model, effort, sandbox, approvalPolicy, cwd, multiAgentMode, personality, summary).',
      {
        threadId: { type: 'string' },
        model: { type: 'string' },
        effort: { type: 'string' },
        sandbox: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'] },
        approvalPolicy: { type: 'string', enum: ['never', 'on-request', 'untrusted'] },
        cwd: { type: 'string' },
        multiAgentMode: { type: 'string' },
        personality: { type: 'string' },
        summary: { type: 'string' },
        force: { type: 'boolean' },
      },
      ['threadId'],
      async (args) => {
        const cfg = getGuardConfig();
        assertNotExternallyActive(args.threadId, client.getManagedThreadIds(), {
          force: Boolean(args.force),
          op: 'update settings of',
        });
        const params = { threadId: args.threadId };
        if (args.model) {
          const checkedModel = assertModelAllowed(args.model);
          if (checkedModel) params.model = checkedModel;
        }
        if (args.effort) params.effort = args.effort;
        if (args.sandbox) {
          const s = assertSandboxAllowed(args.sandbox, cfg);
          params.sandboxPolicy = toSandboxPolicy(s);
        }
        if (args.approvalPolicy) params.approvalPolicy = assertApprovalPolicyAllowed(args.approvalPolicy, cfg);
        if (args.cwd) params.cwd = path.resolve(args.cwd);
        if (args.multiAgentMode) params.multiAgentMode = args.multiAgentMode;
        if (args.personality) params.personality = args.personality;
        if (args.summary) params.summary = args.summary;
        const res = await client.request('thread/settings/update', params);
        return { ok: true, threadId: args.threadId, result: res };
      }
    ),

    makeTool(
      'codex_compact_thread',
      'Explicitly trigger context compaction (thread/compact/start). Never auto-triggered because some upstream providers may return HTTP 400 on compaction.',
      {
        threadId: { type: 'string' },
        force: { type: 'boolean' },
      },
      ['threadId'],
      async (args) => {
        assertNotExternallyActive(args.threadId, client.getManagedThreadIds(), {
          force: Boolean(args.force),
          op: 'compact',
        });
        const res = await client.request('thread/compact/start', { threadId: args.threadId });
        return { ok: true, threadId: args.threadId, result: res };
      }
    ),

    makeTool(
      'codex_archive_thread',
      'Archive or unarchive a thread via thread/archive or thread/unarchive.',
      {
        threadId: { type: 'string' },
        archived: { type: 'boolean', description: 'true to archive (default), false to unarchive.' },
        force: { type: 'boolean' },
      },
      ['threadId'],
      async (args) => {
        const archived = args.archived !== false;
        assertNotExternallyActive(args.threadId, client.getManagedThreadIds(), {
          force: Boolean(args.force),
          op: archived ? 'archive' : 'unarchive',
        });
        const method = archived ? 'thread/archive' : 'thread/unarchive';
        const res = await client.request(method, { threadId: args.threadId });
        return { ok: true, threadId: args.threadId, archived, result: res };
      }
    ),

    makeTool(
      'codex_delete_thread',
      'Permanently delete a saved thread via thread/delete. Requires confirm=true.',
      {
        threadId: { type: 'string' },
        confirm: { type: 'boolean' },
      },
      ['threadId', 'confirm'],
      async (args) => {
        if (args.confirm !== true) throw new Error('codex_delete_thread requires confirm=true.');
        assertNotExternallyActive(args.threadId, client.getManagedThreadIds(), {
          force: false,
          op: 'delete',
        });
        const res = await client.request('thread/delete', { threadId: args.threadId });
        client.threads.delete(args.threadId);
        return { ok: true, threadId: args.threadId, result: res };
      }
    ),

    makeTool(
      'codex_spawn_batch',
      'Launch multiple Codex threads concurrently with atomic model policy and global concurrency enforcement.',
      {
        tasks: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              prompt: { type: 'string' },
              model: { type: 'string' },
              effort: { type: 'string' },
              cwd: { type: 'string' },
              sandbox: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'] },
              approvalPolicy: { type: 'string', enum: ['never', 'on-request', 'untrusted'] },
              ephemeral: { type: 'boolean' },
              developerInstructions: { type: 'string' },
            },
            required: ['prompt'],
          },
        },
      },
      ['tasks'],
      async (args) => {
        const cfg = getGuardConfig();
        const tasks = Array.isArray(args.tasks) ? args.tasks : [];
        if (!tasks.length) throw new Error('tasks array is empty.');
        let reservedSlots = 0;
        const reservedByRule = {};
        const plans = [];

        for (let i = 0; i < tasks.length; i++) {
          const t = tasks[i];
          try {
            const cwd = path.resolve(t.cwd || cfg.workspaceRoot);
            const sandbox = assertSandboxAllowed(t.sandbox, cfg);
            const approvalPolicy = assertApprovalPolicyAllowed(t.approvalPolicy, cfg);
            const warnings = assertWritePathsSafe(sandbox, cwd, [], cfg);
            const model = assertModelAllowed(t.model, {
              activeManagedTurns: client.getActiveTurns(),
              managedThreadIds: client.getManagedThreadIds(),
              countTurn: true,
              reservedSlots,
              reservedByRule,
            });
            reservedSlots += 1;
            for (const rule of matchingConcurrencyRules(model, cfg.modelConcurrencyLimits)) {
              reservedByRule[rule.prefix] = (reservedByRule[rule.prefix] || 0) + 1;
            }
            plans.push({ idx: i, task: t, cwd, sandbox, approvalPolicy, model, warnings });
          } catch (err) {
            plans.push({ idx: i, task: t, error: err.message });
          }
        }

        const results = await Promise.all(plans.map(async (p) => {
          if (p.error) return { idx: p.idx, name: p.task.name || null, ok: false, error: p.error };
          try {
            const thRes = await client.request('thread/start', {
              cwd: p.cwd,
              sandbox: p.sandbox,
              approvalPolicy: p.approvalPolicy,
              ephemeral: Boolean(p.task.ephemeral),
              allowProviderModelFallback: cfg.allowProviderModelFallback,
              ...(p.model ? { model: p.model } : {}),
              ...(p.task.developerInstructions ? { developerInstructions: p.task.developerInstructions } : {}),
            });
            const threadId = thRes?.thread?.id;
            if (!threadId) throw new Error('thread/start did not return thread.id');
            const effectiveModel = thRes?.model || p.model || null;
            client.ensureThreadEntry(threadId, {
              name: p.task.name || null,
              model: effectiveModel,
              cwd: p.cwd,
              sandbox: p.sandbox,
              approvalPolicy: p.approvalPolicy,
              ephemeral: Boolean(p.task.ephemeral),
              status: 'idle',
            });
            if (p.task.name) {
              try { await client.request('thread/name/set', { threadId, name: p.task.name }); } catch {}
            }
            const turnRes = await client.request('turn/start', {
              threadId,
              input: normalizeUserInput(p.task.prompt),
              sandboxPolicy: toSandboxPolicy(p.sandbox),
              ...(p.task.effort ? { effort: p.task.effort } : {}),
            });
            return {
              idx: p.idx,
              name: p.task.name || null,
              ok: true,
              threadId,
              turnId: turnRes?.turn?.id || null,
              model: effectiveModel,
              ...(p.warnings.length ? { warnings: p.warnings } : {}),
            };
          } catch (err) {
            return { idx: p.idx, name: p.task.name || null, ok: false, error: err.message };
          }
        }));
        return {
          total: tasks.length,
          launched: results.filter((r) => r.ok).length,
          latestSeq: client.seq,
          results,
        };
      }
    ),

    makeTool(
      'codex_wait_events',
      'Wait reactively for buffered app-server notifications after sinceSeq (e.g. turn/completed, item/completed, error).',
      {
        sinceSeq: { type: 'number', description: 'Return events strictly after this seq.' },
        threadIds: { type: 'array', items: { type: 'string' } },
        eventTypes: { type: 'array', items: { type: 'string' } },
        waitForTurnComplete: { type: 'boolean', description: 'Shortcut filter for turn/completed, error, server/exit.' },
        timeoutMs: { type: 'number', description: 'Max wait in ms (defaults to CODEX_MCP_DEFAULT_EVENT_WAIT_MS, capped by CODEX_MCP_MAX_EVENT_WAIT_MS).' },
      },
      [],
      async (args) => {
        const cfg = getGuardConfig();
        return client.waitForEvents({
          sinceSeq: Number(args.sinceSeq || 0),
          threadIds: args.threadIds || null,
          eventTypes: args.eventTypes || null,
          waitForTurnComplete: Boolean(args.waitForTurnComplete),
          timeoutMs: args.timeoutMs ?? cfg.defaultEventWaitMs,
        });
      }
    ),

    makeTool(
      'codex_queue',
      'Manage thread queued messages via thread/queue/{add,list,start,update,delete,reorder}.',
      {
        action: { type: 'string', enum: ['add', 'list', 'start', 'update', 'delete', 'reorder'] },
        threadId: { type: 'string' },
        prompt: { type: 'string' },
        queuedSubmissionId: { type: 'string' },
        queuedSubmissionIds: { type: 'array', items: { type: 'string' } },
        limit: { type: 'number' },
        cursor: { type: 'string' },
      },
      ['action', 'threadId'],
      async (args) => {
        const { action, threadId } = args;
        if (action === 'add') {
          return client.request('thread/queue/add', {
            threadId,
            clientUserMessageId: crypto.randomUUID(),
            input: normalizeUserInput(args.prompt),
          });
        }
        if (action === 'list') {
          return client.request('thread/queue/list', {
            threadId,
            ...(args.limit ? { limit: Number(args.limit) } : {}),
            ...(args.cursor ? { cursor: args.cursor } : {}),
          });
        }
        if (action === 'start') {
          return client.request('thread/queue/start', {
            threadId,
            ...(args.queuedSubmissionId ? { queuedSubmissionId: args.queuedSubmissionId } : {}),
          });
        }
        if (action === 'update') {
          if (!args.queuedSubmissionId) throw new Error('queuedSubmissionId is required for queue update');
          return client.request('thread/queue/update', {
            threadId,
            queuedSubmissionId: args.queuedSubmissionId,
            input: normalizeUserInput(args.prompt),
          });
        }
        if (action === 'delete') {
          if (!args.queuedSubmissionId) throw new Error('queuedSubmissionId is required for queue delete');
          return client.request('thread/queue/delete', {
            threadId,
            queuedSubmissionId: args.queuedSubmissionId,
          });
        }
        if (action === 'reorder') {
          if (!Array.isArray(args.queuedSubmissionIds)) throw new Error('queuedSubmissionIds array is required for reorder');
          return client.request('thread/queue/reorder', {
            threadId,
            queuedSubmissionIds: args.queuedSubmissionIds,
          });
        }
        throw new Error(`Unknown queue action: ${action}`);
      }
    ),

    makeTool(
      'codex_goal',
      'Get, set, or clear thread goals via thread/goal/{get,set,clear}.',
      {
        action: { type: 'string', enum: ['get', 'set', 'clear'] },
        threadId: { type: 'string' },
        objective: { type: 'string' },
        status: { type: 'string' },
        tokenBudget: { type: 'number' },
      },
      ['action', 'threadId'],
      async (args) => {
        if (args.action === 'get') return client.request('thread/goal/get', { threadId: args.threadId });
        if (args.action === 'clear') return client.request('thread/goal/clear', { threadId: args.threadId });
        if (args.action === 'set') {
          return client.request('thread/goal/set', {
            threadId: args.threadId,
            ...(args.objective !== undefined ? { objective: args.objective } : {}),
            ...(args.status !== undefined ? { status: args.status } : {}),
            ...(args.tokenBudget !== undefined ? { tokenBudget: Number(args.tokenBudget) } : {}),
          });
        }
        throw new Error(`Unknown goal action: ${args.action}`);
      }
    ),

    makeTool(
      'codex_review',
      'Run a Codex code review turn via review/start.',
      {
        threadId: { type: 'string' },
        target: { type: 'object', description: 'e.g. {"type":"uncommittedChanges"}, {"type":"baseBranch","branch":"main"}, {"type":"commit","sha":"..."}' },
        delivery: { type: 'string', enum: ['inline'] },
      },
      ['threadId', 'target'],
      async (args) => client.request('review/start', {
        threadId: args.threadId,
        target: args.target,
        ...(args.delivery ? { delivery: args.delivery } : {}),
      })
    ),

    makeTool(
      'codex_command_exec',
      'Execute a command inside Codex app-server sandbox (command/exec).',
      {
        command: { type: 'array', items: { type: 'string' }, description: 'Argv array, e.g. ["pwsh", "-NoProfile", "-Command", "git status"]' },
        cwd: { type: 'string' },
        sandbox: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'] },
        timeoutMs: { type: 'number' },
      },
      ['command'],
      async (args) => {
        const cfg = getGuardConfig();
        const sandbox = assertSandboxAllowed(args.sandbox, cfg);
        const cwd = path.resolve(args.cwd || cfg.workspaceRoot);
        assertWritePathsSafe(sandbox, cwd, [], cfg);
        const execTimeout = Number(args.timeoutMs ?? cfg.defaultExecTimeoutMs);
        const res = await client.request(
          'command/exec',
          {
            command: args.command,
            cwd,
            sandboxPolicy: toSandboxPolicy(sandbox),
            ...(args.timeoutMs !== undefined ? { timeoutMs: execTimeout } : {}),
          },
          Math.max(15000, execTimeout + 10000)
        );
        const maxLen = cfg.maxTextStore;
        const cap = (s) => (typeof s === 'string' && s.length > maxLen ? s.slice(0, maxLen) + `\n... [truncated ${s.length - maxLen} chars]` : s);
        return {
          ...res,
          ...(res && typeof res.stdout === 'string' ? { stdout: cap(res.stdout) } : {}),
          ...(res && typeof res.stderr === 'string' ? { stderr: cap(res.stderr) } : {}),
        };
      }
    ),

    makeTool(
      'codex_raw_rpc',
      'Advanced escape hatch calling any codex app-server JSON-RPC method directly. Applies basic guards to thread/delete, thread/start, and turn/start.',
      {
        method: { type: 'string' },
        params: { type: 'object' },
        confirm: { type: 'boolean', description: 'Required for destructive methods such as thread/delete.' },
        timeoutMs: { type: 'number' },
      },
      ['method'],
      async (args) => {
        const method = String(args.method);
        const params = args.params || {};
        const cfg = getGuardConfig();
        if (method === 'thread/delete' && args.confirm !== true) {
          throw new Error('codex_raw_rpc thread/delete requires confirm=true.');
        }
        if (method === 'thread/start' || method === 'turn/start') {
          if (params.model) assertModelAllowed(params.model);
          if (params.sandbox) assertSandboxAllowed(params.sandbox, cfg);
          if (params.sandboxPolicy?.type === 'dangerFullAccess' && !cfg.allowDangerousSandbox) {
            throw new Error('dangerFullAccess blocked (set CODEX_MCP_ALLOW_DANGEROUS_SANDBOX=1 to override).');
          }
          const effSandbox =
            params.sandbox ||
            (params.sandboxPolicy?.type === 'dangerFullAccess'
              ? 'danger-full-access'
              : params.sandboxPolicy?.type === 'workspaceWrite'
                ? 'workspace-write'
                : params.sandboxPolicy?.type === 'readOnly'
                  ? 'read-only'
                  : cfg.defaultSandbox);
          if (params.cwd) assertWritePathsSafe(effSandbox, params.cwd, params.sandboxPolicy?.writableRoots || [], cfg);
          if (method === 'turn/start' && params.threadId) {
            assertNotExternallyActive(params.threadId, client.getManagedThreadIds(), { force: false, op: 'raw turn/start on' });
          }
        }
        const rpcTimeout = Math.min(180000, Math.max(5000, Number(args.timeoutMs ?? cfg.rpcTimeoutMs)));
        return client.request(method, params, rpcTimeout);
      }
    ),
  ];

  // Async orchestration tools (task queue + automatic slot filling + state control).
  if (orchestrator) {
    for (const def of orchestrator.getToolDefs()) {
      tools.push({ ...def, handler: (args) => orchestrator._serialize(() => def.handler(args || {})) });
    }
  }

  // Surface provider rules on the tools that choose or continue threads so
  // any MCP client sees them even if it ignores initialize.instructions.
  const noted = new Set([
    'codex_server_status',
    'codex_list_models',
    'codex_fleet_status',
    'codex_spawn_thread',
    'codex_spawn_batch',
    'codex_send_turn',
    'codex_resume_thread',
    'codex_fork_thread',
    'codex_orch_status',
    'codex_orch_add_tasks',
    'codex_orch_start',
    'codex_orch_pause',
  ]);
  const providerNote = buildProviderInstructions();
  if (providerNote) {
    for (const t of tools) {
      if (noted.has(t.name)) t.description = `${t.description}\n\n[Provider rules]\n${providerNote}`;
    }
  }

  return tools;
}
