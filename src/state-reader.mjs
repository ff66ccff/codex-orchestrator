import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function getCodexHome() {
  return process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
}

function toIso(ts) {
  if (ts === null || ts === undefined) return null;
  let num = Number(ts);
  if (!Number.isFinite(num) || num <= 0) return null;
  if (num < 1e12) num *= 1000;
  return new Date(num).toISOString();
}

function toMs(ts) {
  if (ts === null || ts === undefined) return 0;
  let num = Number(ts);
  if (!Number.isFinite(num) || num <= 0) return 0;
  if (num < 1e12) num *= 1000;
  return num;
}

function cleanCwd(cwd) {
  if (!cwd) return '';
  return String(cwd).replace(/^\\\\\?\\/, '');
}

function openReadOnly(filename) {
  const fullPath = path.join(getCodexHome(), filename);
  if (!fs.existsSync(fullPath)) return null;
  return new DatabaseSync(fullPath, { readOnly: true });
}

function getLatestTurnMap(turnDb, threadIds) {
  const map = new Map();
  if (!turnDb || !threadIds.length) return map;
  const stmt = turnDb.prepare(
    'SELECT turn_id, position, final_agent_ordinal FROM turns WHERE rollout = ? ORDER BY id DESC LIMIT 1'
  );
  for (const id of threadIds) {
    const row = stmt.get(id);
    if (row) {
      map.set(id, {
        turnId: row.turn_id ?? null,
        position: row.position ?? null,
        finalAgentOrdinal: row.final_agent_ordinal ?? null,
      });
    }
  }
  return map;
}

function summarizeThreadRow(row, turnInfo, nowMs, activeWindowMs) {
  const updatedAtMs = toMs(row.updated_at_ms ?? row.updated_at);
  const createdAtMs = toMs(row.created_at_ms ?? row.created_at);
  const ageSec = updatedAtMs ? Math.max(0, Math.round((nowMs - updatedAtMs) / 1000)) : null;
  const hasUnfinishedTurn = turnInfo ? turnInfo.finalAgentOrdinal === null : false;
  const isLikelyActive = !row.archived && hasUnfinishedTurn && ageSec !== null && ageSec * 1000 <= activeWindowMs;
  const preview = row.preview ? String(row.preview).replace(/\s+/g, ' ').slice(0, 180) : '';
  return {
    id: row.id,
    name: row.name || null,
    title: row.title || null,
    model: row.model || null,
    modelProvider: row.model_provider || null,
    reasoningEffort: row.reasoning_effort || null,
    cwd: cleanCwd(row.cwd),
    archived: Boolean(row.archived),
    source: row.source || null,
    tokensUsed: Number(row.tokens_used ?? 0),
    createdAt: toIso(createdAtMs),
    updatedAt: toIso(updatedAtMs),
    ageSec,
    latestTurnId: turnInfo?.turnId ?? null,
    latestTurnFinalOrdinal: turnInfo ? turnInfo.finalAgentOrdinal : undefined,
    isLikelyActive,
    preview,
  };
}

export function readModelCatalog(catalogPath = '') {
  const resolvedPath = (catalogPath || process.env.CODEX_MCP_MODEL_CATALOG_PATH || '').trim();
  if (!resolvedPath) return [];
  const fullPath = path.isAbsolute(resolvedPath)
    ? resolvedPath
    : path.join(getCodexHome(), resolvedPath);
  if (!fs.existsSync(fullPath)) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
    const list = Array.isArray(raw) ? raw : Array.isArray(raw.models) ? raw.models : [];
    return list
      .filter((m) => m && typeof m === 'object')
      .map((m) => ({
        id: m.slug || m.id || m.model || null,
        displayName: m.display_name || m.displayName || m.name || m.slug || m.id || null,
        description: m.description || null,
        reasoningEfforts: Array.isArray(m.supported_reasoning_levels)
          ? m.supported_reasoning_levels.map((r) => (typeof r === 'string' ? r : r?.effort)).filter(Boolean)
          : [],
      }))
      .filter((m) => Boolean(m.id));
  } catch {
    return [];
  }
}

export function listThreadsFromDb(options = {}) {
  const {
    sinceMinutes = null,
    activeOnly = false,
    modelContains = null,
    cwdContains = null,
    archived = false,
    projectId = null,
    search = null,
    limit = 50,
    offset = 0,
    activeWindowMinutes = 10,
  } = options;

  const stateDb = openReadOnly('state_5.sqlite');
  if (!stateDb) return { threads: [], totalReturned: 0, available: false };

  let turnDb = null;
  try {
    turnDb = openReadOnly('turn_metadata_1.sqlite');
    const nowMs = Date.now();
    const activeWindowMs = Math.max(1, Number(activeWindowMinutes)) * 60 * 1000;
    const where = [];
    const params = [];

    if (archived !== null && archived !== undefined) {
      where.push('archived = ?');
      params.push(archived ? 1 : 0);
    }
    if (sinceMinutes !== null && sinceMinutes !== undefined && Number(sinceMinutes) > 0) {
      const cutoffSec = Math.floor((nowMs - Number(sinceMinutes) * 60 * 1000) / 1000);
      where.push('updated_at >= ?');
      params.push(cutoffSec);
    }
    if (modelContains) {
      where.push("lower(coalesce(model, '')) LIKE ?");
      params.push(`%${String(modelContains).toLowerCase()}%`);
    }
    if (cwdContains) {
      where.push("lower(coalesce(cwd, '')) LIKE ?");
      params.push(`%${String(cwdContains).toLowerCase()}%`);
    }
    if (projectId) {
      where.push('project_id = ?');
      params.push(String(projectId));
    }
    if (search) {
      const q = `%${String(search).toLowerCase()}%`;
      where.push(
        "(lower(coalesce(name, '')) LIKE ? OR lower(coalesce(title, '')) LIKE ? OR lower(coalesce(preview, '')) LIKE ? OR lower(coalesce(cwd, '')) LIKE ?)"
      );
      params.push(q, q, q, q);
    }

    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const clampedLimit = Math.min(200, Math.max(1, Number(limit) || 50));
    const fetchLimit = activeOnly ? Math.min(500, clampedLimit * 4) : clampedLimit;
    const sql = `
      SELECT id, name, title, model, model_provider, reasoning_effort, cwd, archived,
             source, tokens_used, created_at, updated_at, created_at_ms, updated_at_ms, preview
      FROM threads
      ${whereSql}
      ORDER BY updated_at DESC
      LIMIT ? OFFSET ?
    `;
    const rows = stateDb.prepare(sql).all(...params, fetchLimit, Math.max(0, Number(offset) || 0));
    const turnMap = getLatestTurnMap(turnDb, rows.map((r) => r.id));

    let items = rows.map((r) => summarizeThreadRow(r, turnMap.get(r.id), nowMs, activeWindowMs));
    if (activeOnly) {
      items = items.filter((t) => t.isLikelyActive).slice(0, clampedLimit);
    }
    return { threads: items, totalReturned: items.length, available: true };
  } finally {
    try { turnDb?.close(); } catch {}
    try { stateDb.close(); } catch {}
  }
}

export function getThreadSnapshotFromDb(threadId, activeWindowMinutes = 10) {
  const stateDb = openReadOnly('state_5.sqlite');
  if (!stateDb) return null;
  let turnDb = null;
  try {
    const row = stateDb.prepare(`
      SELECT id, name, title, model, model_provider, reasoning_effort, cwd, archived,
             source, tokens_used, created_at, updated_at, created_at_ms, updated_at_ms, preview,
             project_id, sandbox_policy, approval_mode, first_user_message
      FROM threads WHERE id = ?
    `).get(String(threadId));
    if (!row) return null;
    turnDb = openReadOnly('turn_metadata_1.sqlite');
    const turnMap = getLatestTurnMap(turnDb, [row.id]);
    const summary = summarizeThreadRow(
      row,
      turnMap.get(row.id),
      Date.now(),
      Math.max(1, activeWindowMinutes) * 60 * 1000
    );
    return {
      ...summary,
      projectId: row.project_id || null,
      sandboxPolicy: row.sandbox_policy || null,
      approvalMode: row.approval_mode || null,
      firstUserMessage: row.first_user_message ? String(row.first_user_message).slice(0, 500) : null,
    };
  } finally {
    try { turnDb?.close(); } catch {}
    try { stateDb.close(); } catch {}
  }
}

export function getFleetStatusFromDb({
  windowMinutes = 15,
  activeWindowMinutes = 10,
  workspaceRoot = '',
  cwdBuckets = {},
  modelConcurrencyLimits = {},
} = {}) {
  const stateDb = openReadOnly('state_5.sqlite');
  if (!stateDb) {
    return { available: false, codexHome: getCodexHome(), reason: 'state_5.sqlite not found' };
  }
  let turnDb = null;
  let queueDb = null;
  try {
    turnDb = openReadOnly('turn_metadata_1.sqlite');
    queueDb = openReadOnly('queue_1.sqlite');
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    const totalNonArchived = stateDb.prepare('SELECT COUNT(*) AS c FROM threads WHERE archived = 0').get().c;
    const totalArchived = stateDb.prepare('SELECT COUNT(*) AS c FROM threads WHERE archived = 1').get().c;

    const windows = {};
    for (const m of [1, 5, 15, 60]) {
      windows[`${m}m`] = stateDb.prepare(
        'SELECT COUNT(*) AS c FROM threads WHERE archived = 0 AND updated_at >= ?'
      ).get(nowSec - m * 60).c;
    }

    const recentRows = stateDb.prepare(`
      SELECT id, model, cwd, updated_at, updated_at_ms, archived
      FROM threads
      WHERE archived = 0 AND updated_at >= ?
      ORDER BY updated_at DESC
      LIMIT 300
    `).all(nowSec - Math.max(windowMinutes, activeWindowMinutes) * 60);

    const turnMap = getLatestTurnMap(turnDb, recentRows.map((r) => r.id));
    const activeWindowMs = Math.max(1, activeWindowMinutes) * 60 * 1000;
    const normWs = workspaceRoot ? workspaceRoot.toLowerCase().replace(/\\/g, '/') : '';
    const bucketEntries = Object.entries(cwdBuckets || {}).map(([label, needle]) => [
      label,
      String(needle).toLowerCase().replace(/\\/g, '/'),
    ]);
    const limitPrefixes = Object.keys(modelConcurrencyLimits || {});

    const byModel = {};
    const activeByModel = {};
    const byCwdBucket = {};
    const activeByLimitRule = {};
    let likelyActiveCount = 0;

    for (const r of recentRows) {
      const m = r.model || 'unknown';
      const mLower = m.trim().toLowerCase();
      byModel[m] = (byModel[m] || 0) + 1;
      const cwd = cleanCwd(r.cwd).toLowerCase().replace(/\\/g, '/');
      let bucket = 'other';
      if (normWs && cwd.startsWith(normWs)) {
        bucket = 'workspace';
      } else {
        for (const [label, needle] of bucketEntries) {
          if (needle && cwd.includes(needle)) {
            bucket = label;
            break;
          }
        }
      }
      byCwdBucket[bucket] = (byCwdBucket[bucket] || 0) + 1;

      const t = turnMap.get(r.id);
      const ageMs = nowMs - toMs(r.updated_at_ms ?? r.updated_at);
      if (t && t.finalAgentOrdinal === null && ageMs <= activeWindowMs) {
        likelyActiveCount++;
        activeByModel[m] = (activeByModel[m] || 0) + 1;
        for (const prefix of limitPrefixes) {
          if (mLower.startsWith(prefix.toLowerCase())) {
            activeByLimitRule[prefix] = (activeByLimitRule[prefix] || 0) + 1;
          }
        }
      }
    }

    let queuedItems = null;
    if (queueDb) {
      try {
        queuedItems = queueDb.prepare('SELECT COUNT(*) AS c FROM queued_items').get().c;
      } catch {
        queuedItems = null;
      }
    }

    return {
      available: true,
      codexHome: getCodexHome(),
      observedAt: new Date(nowMs).toISOString(),
      windowMinutes,
      activeWindowMinutes,
      totalNonArchived,
      totalArchived,
      updatedWithin: windows,
      likelyActiveCount,
      likelyActiveByLimitRule: activeByLimitRule,
      recentByModel: byModel,
      likelyActiveByModel: activeByModel,
      recentByCwdBucket: byCwdBucket,
      queuedItems,
    };
  } finally {
    try { queueDb?.close(); } catch {}
    try { turnDb?.close(); } catch {}
    try { stateDb.close(); } catch {}
  }
}

export function countExternalActiveByPrefixes(prefixes = [], managedThreadIds = new Set(), activeWindowMinutes = 10) {
  const counts = {};
  for (const p of prefixes) counts[p] = 0;
  if (!prefixes.length) return counts;

  const stateDb = openReadOnly('state_5.sqlite');
  if (!stateDb) return counts;
  let turnDb = null;
  try {
    turnDb = openReadOnly('turn_metadata_1.sqlite');
    const nowMs = Date.now();
    const cutoffSec = Math.floor((nowMs - Math.max(1, Number(activeWindowMinutes)) * 60 * 1000) / 1000);
    const rows = stateDb.prepare(`
      SELECT id, model, updated_at, updated_at_ms
      FROM threads
      WHERE archived = 0 AND updated_at >= ?
    `).all(cutoffSec);
    if (!rows.length) return counts;

    const candidates = rows.filter((r) => {
      if (managedThreadIds.has(r.id)) return false;
      const mLower = String(r.model || '').trim().toLowerCase();
      return prefixes.some((p) => mLower.startsWith(p.toLowerCase()));
    });
    if (!candidates.length) return counts;

    const turnMap = getLatestTurnMap(turnDb, candidates.map((r) => r.id));
    for (const r of candidates) {
      const t = turnMap.get(r.id);
      if (!t || t.finalAgentOrdinal !== null) continue;
      const mLower = String(r.model || '').trim().toLowerCase();
      for (const p of prefixes) {
        if (mLower.startsWith(p.toLowerCase())) {
          counts[p] += 1;
        }
      }
    }
    return counts;
  } finally {
    try { turnDb?.close(); } catch {}
    try { stateDb.close(); } catch {}
  }
}
