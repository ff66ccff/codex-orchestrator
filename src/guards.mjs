import path from 'node:path';
import { countExternalActiveByPrefixes, getThreadSnapshotFromDb } from './state-reader.mjs';

const VALID_SANDBOXES = ['read-only', 'workspace-write', 'danger-full-access'];
const VALID_APPROVAL_POLICIES = ['never', 'on-request', 'untrusted'];

export function parseIntEnv(name, fallback, { min = -Infinity, max = Infinity } = {}) {
  const raw = process.env[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const num = Number(String(raw).trim());
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(num)));
}

export function parseBoolEnv(name, fallback = false) {
  const raw = process.env[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const v = String(raw).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(v)) return true;
  if (['0', 'false', 'no', 'off'].includes(v)) return false;
  return fallback;
}

export function parseListEnv(name) {
  const raw = process.env[name];
  if (!raw || !String(raw).trim()) return [];
  return String(raw)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Parses a rule map from JSON (e.g. '{"provider-a/":2}') or "key=val,key2=val2".
 */
export function parseKeyValueMapEnv(name, { numeric = false, stripTrailingWildcard = false } = {}) {
  const raw = process.env[name];
  if (!raw || !String(raw).trim()) return {};
  const trimmed = String(raw).trim();
  const out = {};

  const assign = (k, v) => {
    let key = String(k ?? '').trim();
    if (stripTrailingWildcard) key = key.replace(/\*+$/, '');
    if (!key) return;
    if (numeric) {
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0) return;
      out[key] = Math.trunc(n);
    } else {
      const val = String(v ?? '').trim();
      if (val) out[key] = val;
    }
  };

  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) assign(k, v);
      }
    } catch {
      return {};
    }
    return out;
  }

  for (const part of trimmed.split(',')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    assign(part.slice(0, idx), part.slice(idx + 1));
  }
  return out;
}

/**
 * Parses model routing pools from env (CODEX_MCP_MODEL_POOLS).
 * Accepted formats:
 *   "astra=ccs-ziro/gpt-6-astra|ccs-ziro/gpt-6.3-astra|ccs-key-ruo/gpt-6.3-astra;fast=ccs-ziro/gpt-6-astra"
 *   '{"astra":["ccs-ziro/gpt-6-astra","ccs-key-ruo/gpt-6.3-astra"]}'
 * A pool is an equivalence class of models. A pending task whose model belongs to a pool
 * may be spawned on ANY provider of that pool that currently has a free concurrency slot
 * (the task's own model is always tried first; the rest of the pool is spillover).
 */
export function parseModelPoolsEnv(name = 'CODEX_MCP_MODEL_POOLS') {
  const raw = process.env[name];
  if (!raw || !String(raw).trim()) return {};
  const trimmed = String(raw).trim();
  const out = {};
  const add = (poolName, models) => {
    const key = String(poolName ?? '').trim();
    if (!key) return;
    const list = (Array.isArray(models) ? models : String(models ?? '').split(/[|,]/))
      .map((m) => String(m).trim())
      .filter(Boolean);
    if (list.length) out[key] = [...new Set(list)];
  };
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) add(k, v);
      }
    } catch {
      return {};
    }
    return out;
  }
  for (const group of trimmed.split(';')) {
    const idx = group.indexOf('=');
    if (idx <= 0) continue;
    add(group.slice(0, idx), group.slice(idx + 1));
  }
  return out;
}

function matchesPattern(value, pattern) {
  if (!value || !pattern) return false;
  const text = String(value);
  const rxMatch = pattern.match(/^\/(.+)\/([a-z]*)$/);
  if (rxMatch) {
    try {
      const flags = rxMatch[2] || 'i';
      return new RegExp(rxMatch[1], flags).test(text);
    } catch {
      return false;
    }
  }
  return text.toLowerCase().includes(pattern.toLowerCase());
}

export function getGuardConfig() {
  const defaultSandboxRaw = (process.env.CODEX_MCP_DEFAULT_SANDBOX || 'danger-full-access').trim();
  const defaultSandbox = VALID_SANDBOXES.includes(defaultSandboxRaw) ? defaultSandboxRaw : 'danger-full-access';

  const defaultApprovalRaw = (process.env.CODEX_MCP_DEFAULT_APPROVAL_POLICY || 'never').trim();
  const defaultApprovalPolicy = VALID_APPROVAL_POLICIES.includes(defaultApprovalRaw)
    ? defaultApprovalRaw
    : 'never';

  return {
    workspaceRoot: path.resolve((process.env.CODEX_MCP_WORKSPACE_ROOT || '').trim() || process.cwd()),
    defaultModel: (process.env.CODEX_MCP_DEFAULT_MODEL || '').trim(),
    defaultSandbox,
    defaultApprovalPolicy,
    allowProviderModelFallback: parseBoolEnv('CODEX_MCP_ALLOW_PROVIDER_MODEL_FALLBACK', false),
    experimentalApi: parseBoolEnv('CODEX_MCP_EXPERIMENTAL_API', true),
    maxConcurrency: parseIntEnv('CODEX_MCP_MAX_CONCURRENCY', 16, { min: 1 }),
    modelConcurrencyLimits: parseKeyValueMapEnv('CODEX_MCP_MODEL_CONCURRENCY_LIMITS', {
      numeric: true,
      stripTrailingWildcard: true,
    }),
    blockedModelPatterns: parseListEnv('CODEX_MCP_BLOCKED_MODEL_PATTERNS'),
    modelPools: parseModelPoolsEnv('CODEX_MCP_MODEL_POOLS'),
    providerNotes: (process.env.CODEX_MCP_PROVIDER_NOTES || '').trim(),
    protectedPaths: parseListEnv('CODEX_MCP_PROTECTED_PATHS'),
    warnWorkspaceRootWrite: parseBoolEnv('CODEX_MCP_WARN_WORKSPACE_ROOT_WRITE', true),
    allowDangerousSandbox: parseBoolEnv('CODEX_MCP_ALLOW_DANGEROUS_SANDBOX', true),
    externalActiveWindowMinutes: parseIntEnv('CODEX_MCP_EXTERNAL_ACTIVE_MINUTES', 10, { min: 1 }),
    defaultWindowMinutes: parseIntEnv('CODEX_MCP_DEFAULT_WINDOW_MINUTES', 15, { min: 1 }),
    modelCatalogPath: (process.env.CODEX_MCP_MODEL_CATALOG_PATH || '').trim(),
    cwdBuckets: parseKeyValueMapEnv('CODEX_MCP_CWD_BUCKETS'),
    initTimeoutMs: parseIntEnv('CODEX_MCP_INIT_TIMEOUT_MS', 20000, { min: 1000 }),
    rpcTimeoutMs: parseIntEnv('CODEX_MCP_RPC_TIMEOUT_MS', 60000, { min: 1000 }),
    defaultTurnWaitMs: parseIntEnv('CODEX_MCP_DEFAULT_WAIT_MS', 90000, { min: 1000 }),
    maxTurnWaitMs: parseIntEnv('CODEX_MCP_MAX_WAIT_MS', 300000, { min: 1000 }),
    defaultEventWaitMs: parseIntEnv('CODEX_MCP_DEFAULT_EVENT_WAIT_MS', 30000, { min: 500 }),
    maxEventWaitMs: parseIntEnv('CODEX_MCP_MAX_EVENT_WAIT_MS', 120000, { min: 500 }),
    defaultExecTimeoutMs: parseIntEnv('CODEX_MCP_DEFAULT_EXEC_TIMEOUT_MS', 30000, { min: 1000 }),
    maxEvents: parseIntEnv('CODEX_MCP_MAX_EVENTS', 500, { min: 10 }),
    maxStderrLines: parseIntEnv('CODEX_MCP_MAX_STDERR_LINES', 80, { min: 10 }),
    maxTextStore: parseIntEnv('CODEX_MCP_MAX_TEXT_STORE', 32768, { min: 256 }),
    maxTextEvent: parseIntEnv('CODEX_MCP_MAX_TEXT_EVENT', 4000, { min: 200 }),
  };
}

export function matchingConcurrencyRules(model, limits = getGuardConfig().modelConcurrencyLimits) {
  if (!model || !limits) return [];
  const norm = String(model).trim().toLowerCase();
  const matched = [];
  for (const [prefix, cap] of Object.entries(limits)) {
    if (norm.startsWith(prefix.toLowerCase())) {
      matched.push({ prefix, cap });
    }
  }
  return matched;
}

export function evaluateModelPolicy(model, cfg = getGuardConfig()) {
  if (!model) return { allowed: true, reason: 'default-model-will-apply' };

  for (const pattern of cfg.blockedModelPatterns) {
    if (matchesPattern(model, pattern)) {
      return {
        allowed: false,
        reason: `Blocked by CODEX_MCP_BLOCKED_MODEL_PATTERNS rule: ${pattern}`,
      };
    }
  }

  const rules = matchingConcurrencyRules(model, cfg.modelConcurrencyLimits);
  if (rules.length > 0) {
    const tightest = rules.reduce((min, r) => (r.cap < min.cap ? r : min), rules[0]);
    return {
      allowed: tightest.cap > 0,
      concurrencyCap: tightest.cap,
      matchedRules: rules,
      reason: `Matched CODEX_MCP_MODEL_CONCURRENCY_LIMITS (${tightest.prefix}: max ${tightest.cap} concurrent active turns).`,
    };
  }

  return { allowed: true, reason: 'ok' };
}

export function assertModelAllowed(
  model,
  {
    activeManagedTurns = [],
    managedThreadIds = new Set(),
    countTurn = false,
    reservedSlots = 0,
    reservedByRule = {},
  } = {}
) {
  const cfg = getGuardConfig();
  const effectiveModel = (model || cfg.defaultModel || '').trim();
  const pol = evaluateModelPolicy(effectiveModel, cfg);
  if (!pol.allowed) {
    throw new Error(`Model denied (${effectiveModel}): ${pol.reason}`);
  }

  if (countTurn) {
    const totalActive = activeManagedTurns.length + reservedSlots;
    if (totalActive >= cfg.maxConcurrency) {
      throw new Error(
        `Concurrency cap reached (${totalActive}/${cfg.maxConcurrency}). Wait for active turns or raise CODEX_MCP_MAX_CONCURRENCY.`
      );
    }

    const rules = matchingConcurrencyRules(effectiveModel, cfg.modelConcurrencyLimits);
    if (rules.length > 0) {
      const prefixes = rules.map((r) => r.prefix);
      const extCounts = countExternalActiveByPrefixes(
        prefixes,
        managedThreadIds,
        cfg.externalActiveWindowMinutes
      );
      for (const { prefix, cap } of rules) {
        const lower = prefix.toLowerCase();
        const managedCount = activeManagedTurns.filter(
          (t) => typeof t.model === 'string' && t.model.trim().toLowerCase().startsWith(lower)
        ).length;
        const extCount = extCounts[prefix] || 0;
        const reserved = reservedByRule[prefix] || 0;
        const totalForRule = managedCount + extCount + reserved;
        if (totalForRule >= cap) {
          throw new Error(
            `Model concurrency cap reached for "${prefix}" (${totalForRule}/${cap}; managed=${managedCount}, externalActive=${extCount}, reserved=${reserved}).`
          );
        }
      }
    }
  }

  return effectiveModel || null;
}

export function assertSandboxAllowed(sandbox, cfg = getGuardConfig()) {
  const mode = sandbox || cfg.defaultSandbox;
  if (!VALID_SANDBOXES.includes(mode)) {
    throw new Error(`Invalid sandbox mode: ${mode}. Use read-only, workspace-write, or danger-full-access.`);
  }
  if (mode === 'danger-full-access' && !cfg.allowDangerousSandbox) {
    throw new Error('Sandbox danger-full-access is blocked (set CODEX_MCP_ALLOW_DANGEROUS_SANDBOX=1 to override).');
  }
  return mode;
}

export function assertApprovalPolicyAllowed(approvalPolicy, cfg = getGuardConfig()) {
  const policy = approvalPolicy || cfg.defaultApprovalPolicy;
  if (!VALID_APPROVAL_POLICIES.includes(policy)) {
    throw new Error(`Invalid approvalPolicy: ${policy}. Use never, on-request, or untrusted.`);
  }
  return policy;
}

export function toSandboxPolicy(sandbox, extra = {}) {
  if (sandbox === 'danger-full-access') {
    return { type: 'dangerFullAccess' };
  }
  if (sandbox === 'workspace-write') {
    const policy = {
      type: 'workspaceWrite',
      networkAccess: Boolean(extra.networkAccess ?? false),
    };
    if (Array.isArray(extra.writableRoots) && extra.writableRoots.length) {
      policy.writableRoots = extra.writableRoots.map((p) => path.resolve(p));
    }
    return policy;
  }
  return {
    type: 'readOnly',
    networkAccess: Boolean(extra.networkAccess ?? false),
  };
}

function matchProtectedPath(targetPath, patterns) {
  if (!targetPath || !patterns.length) return null;
  const norm = path.resolve(String(targetPath)).replace(/\\/g, '/');
  for (const pattern of patterns) {
    if (matchesPattern(norm, pattern)) return pattern;
  }
  return null;
}

export function assertWritePathsSafe(sandbox, cwd, writableRoots = [], cfg = getGuardConfig()) {
  const warnings = [];
  if (sandbox === 'read-only') return warnings;

  const cwdHit = matchProtectedPath(cwd, cfg.protectedPaths);
  if (cwdHit) {
    throw new Error(`Protected path blocked for ${sandbox}: ${cwd} (matched CODEX_MCP_PROTECTED_PATHS rule: ${cwdHit}).`);
  }
  for (const root of writableRoots || []) {
    const rootHit = matchProtectedPath(root, cfg.protectedPaths);
    if (rootHit) {
      throw new Error(`Protected path blocked in writableRoots: ${root} (matched CODEX_MCP_PROTECTED_PATHS rule: ${rootHit}).`);
    }
  }
  if (cfg.warnWorkspaceRootWrite && cwd) {
    const normCwd = path.resolve(cwd).replace(/\\/g, '/').toLowerCase();
    const normWs = path.resolve(cfg.workspaceRoot).replace(/\\/g, '/').toLowerCase();
    if (normCwd === normWs) {
      warnings.push('cwd is workspace root under write mode; ensure edits stay within the intended scope.');
    }
  }
  return warnings;
}

export function assertNotExternallyActive(threadId, managedThreadIds, { force = false, op = 'operate on' } = {}) {
  if (force || managedThreadIds.has(threadId)) return null;
  const cfg = getGuardConfig();
  const snap = getThreadSnapshotFromDb(threadId, cfg.externalActiveWindowMinutes);
  if (snap && snap.isLikelyActive) {
    throw new Error(
      `Refusing to ${op} thread ${threadId}: it appears actively running outside this MCP server ` +
      `(updated ${snap.ageSec}s ago, latest turn final_agent_ordinal=null, model=${snap.model}). ` +
      `Wait until idle or pass force=true if you are certain.`
    );
  }
  return snap;
}

export function normalizeUserInput(prompt, input) {
  if (Array.isArray(input) && input.length > 0) return input;
  if (typeof prompt === 'string' && prompt.length > 0) {
    return [{ type: 'text', text: prompt }];
  }
  throw new Error('Provide either a non-empty prompt string or a non-empty input array.');
}

export function buildProviderInstructions(cfg = getGuardConfig()) {
  const allowed = Object.entries(cfg.modelConcurrencyLimits || {});
  const parts = [];
  parts.push('codex-orchestrator provider policy:');
  if (allowed.length) {
    parts.push(
      'Allowed model prefixes and concurrency caps: ' +
        allowed.map(([prefix, cap]) => `${prefix}* <= ${cap}`).join(', ') +
        ` (global max ${cfg.maxConcurrency} active turns).`
    );
  }
  if (cfg.blockedModelPatterns.length) {
    parts.push('Blocked model patterns: ' + cfg.blockedModelPatterns.join(', ') + '.');
  }
  if (cfg.defaultModel) parts.push('Default model: ' + cfg.defaultModel + '.');
  const poolEntries = Object.entries(cfg.modelPools || {});
  if (poolEntries.length) {
    parts.push(
      'Model routing pools (auto-routing at spawn time): ' +
        poolEntries.map(([name, models]) => `${name} = [${models.join(' | ')}]`).join('; ') +
        '. Enqueue tasks with model="pool:<name>" (or model="auto" / omit model) and the scheduler routes each pending task to the pool member that has a free concurrency slot; a task pinned to a pool member spills over to the other free pool members when its own provider is full. Routing happens only when a thread is spawned (new thread); an active session stays pinned to its provider/model/threadId until qualified.'
    );
  }
  if (cfg.providerNotes) {
    parts.push('');
    parts.push(cfg.providerNotes);
  }
  parts.push('');
  parts.push(
    'Async orchestration: the codex_orch_* tools manage a persistent task queue inside this MCP server; when started, it auto-fills free provider slots (queue order, per-provider caps) and carries every started session to >=15 rounds in the same thread. Use codex_orch_status / codex_orch_list_tasks to inspect state, codex_orch_add_tasks to enqueue work, codex_orch_update_task / codex_orch_update_settings / codex_orch_pause / codex_orch_start to modify it. Existing per-thread tools remain available for direct inspection and steering.'
  );
  return parts.join('\n');
}
