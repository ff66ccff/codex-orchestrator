import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { evaluateModelPolicy } from '../guards.mjs';
import { ensureConfig, loadConfig, resolvePaths, updateConfig } from '../config/workspace-config.mjs';
import { evaluateUsage, formatHandoffPrompt, formatSuccessorPrompt, resolvePolicyGroup } from '../policy/policy-groups.mjs';
import { classifyError } from '../policy/error-policy.mjs';
import { computeEffectiveUsage, parseHandoffHeader, parseRolloutFile } from './usage.mjs';
import { extractResult, formatResultSummary, mergeTaskResult } from './results.mjs';
import { findOwnedPathConflicts, normalizeOwnedPaths } from '../workspace/scope.mjs';

/**
 * Async task orchestration for codex-orchestrator.
 *
 * Keeps a persistent task queue and auto-fills provider slots (up to the
 * configured per-provider concurrency caps) using codex_spawn_thread /
 * codex_send_turn. A task that has started (>=1 assistant/tool round in its
 * rollout) is always continued in the SAME thread until its turn completes
 * with >= minRounds total rounds; only tasks that never got going are retried
 * with a fresh thread. All state lives in a JSON file and every action the
 * model performs through codex_orch_* tools is persisted immediately.
 */

const DEFAULT_FOLLOWUP_PROMPT = (title) => `Follow-up verification pass in this SAME session (no context compression, no model switch, same worktree). Do not start over; the implementation for "${title}" is presumably already committed. Do each step and report real command outputs:
1. Re-read your committed diff (git show --stat and the full diff against the branch base) and check it critically against the subtask requirements and code conventions; list any gap, bug, or unintended change you find.
2. Exercise at least three concrete edge cases or paths relevant to the change (standalone harness where possible, compile/syntax checks, grep-based assertions, or careful source-traced reasoning for code that cannot be executed), and add regression tests or defensive tweaks for any real issue you find.
3. Re-run all verification commands you used and confirm they still pass; run git status to confirm the worktree is clean.
4. If you changed anything, commit with a concise English message (no AI attribution).
Report: findings per step, any new commit hash, exact commands and true results, remaining limitations.`;

const DEFAULT_RESUME_PROMPT = (title) => `Your previous turn was cut off by a coordinator restart or transient provider error (not your fault). Continue the SAME subtask "${title}" in this SAME session and worktree; do NOT start over, do NOT compress context, do NOT switch models.
First re-check the worktree state (git status --short, git log --oneline -3, git diff --stat) to see what you already implemented and committed. Finish what remains: complete the implementation, run verification (edge cases, compile/syntax checks, git diff --check), commit with a concise English message (no AI attribution), then reply with the concise report (files changed, verification commands + true results, commit hash, limitations).
If you were interrupted during verification only, redo a thorough verification pass including at least three concrete edge cases relevant to the change and report real outputs. If you approach ~78 assistant/tool rounds or large context, write HANDOFF.md in the worktree root and stop.`;

const TERMINAL = new Set(['qualified', 'skipped', 'failed', 'cancelled', 'handed_off']);

function nowIso() { return new Date().toISOString(); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function defaultSettings() {
  return {
    minRounds: 15,
    maxFollowups: 12,
    maxZeroRoundRetries: 6,
    spawnGapMs: 3500,
    taskPromptHeader: '',
    sandbox: '',
    approvalPolicy: '',
    targets: {}, // provider prefix -> max qualifying sessions (0/absent = unlimited)
    limits: {}, // provider prefix -> concurrency cap override (absent = CODEX_MCP_MODEL_CONCURRENCY_LIMITS)
    followupPrompt: '',
    resumePrompt: '',
    defaultPolicyGroup: 'default',
    providerPolicyGroups: {},
    policyGroups: {},
    rejectScopeConflicts: false,
  };
}

function configSettings(config) {
  const guards = config?.guards || {};
  const orchestrator = config?.orchestrator || {};
  return {
    ...defaultSettings(),
    ...orchestrator,
    limits: { ...(guards.modelConcurrencyLimits || {}) },
    pools: { ...(guards.modelPools || {}) },
    policyGroups: config?.policyGroups || {},
  };
}

export class Orchestrator {
  constructor({ client, callTool, stateFile, countRounds } = {}) {
    this._lockToken = randomUUID();
    this.client = client;
    this.callTool = callTool;
    this.workspaceRoot = resolvePaths().workspaceRoot;
    this.stateFile = stateFile || resolveStateFile();
    this.config = ensureConfig({
      workspaceRoot: this.workspaceRoot,
      env: { ...process.env, ...(stateFile ? { CODEX_MCP_ORCH_STATE: stateFile } : {}) },
    });
    this._countRoundsOverride = countRounds || null;
    this._rolloutCache = new Map();
    this._lastSeq = 0;
    this._lastActionAt = 0;
    this._loopAlive = false;
    this._loopPromise = null;
    this._saveTimer = null;
    this._chain = Promise.resolve();
    this._providerErrorStreak = {};
    this._cooldown = {};
    this.state = this._loadState();
  }

  _reloadConfig() {
    this.config = loadConfig({ workspaceRoot: this.workspaceRoot, reload: true });
    this.state.settings = configSettings(this.config);
    return this.config;
  }

  _guardConfig() {
    this._reloadConfig();
    return { ...this.config.guards, workspaceRoot: this.workspaceRoot };
  }

  _policyFor(task) {
    const resolved = resolvePolicyGroup(task?.provider || this.providerOf(task?.model), this.config || {});
    task.policyGroup = resolved.name;
    return resolved;
  }

  /* ------------------------------------------------------------------ */
  /* persistence                                                         */
  /* ------------------------------------------------------------------ */

  _loadState() {
    let loaded = null;
    try {
      if (fs.existsSync(this.stateFile)) loaded = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
    } catch (err) {
      loaded = null;
      this._loadError = err.message;
    }
    const base = {
      version: 1,
      running: false,
      tasks: [],
      stats: {},
      history: [],
      log: [],
      nextTaskId: 1,
    };
    const state = { ...base, ...(loaded || {}) };
    state.settings = configSettings(this.config);
    if (loaded?.settings && !fs.existsSync(resolvePaths({ workspaceRoot: this.workspaceRoot }).configFile)) {
      state.settings = { ...state.settings, ...loaded.settings };
    }
    state.tasks = Array.isArray(state.tasks) ? state.tasks : [];
    state.stats = state.stats && typeof state.stats === 'object' ? state.stats : {};
    state.history = Array.isArray(state.history) ? state.history : [];
    state.log = Array.isArray(state.log) ? state.log : [];
    const loadedIds = state.tasks.map((t) => Number(String(t.id || '').replace(/^t-/, '')) || 0);
    state.nextTaskId = Math.max(Number(state.nextTaskId) || 1, ...loadedIds, 1) + 1;
    // A fresh app-server has no in-flight turns from before: every active task waits for a resume turn.
    for (const t of state.tasks) {
      if (t.status === 'active') {
        t.turnActive = false;
        t.needsResume = true;
      }
    }
    return state;
  }

  _isDriver() {
    // Truthy when this process holds (or was unable to check) the driver lock.
    return !(this._lockChecked && !this._lockFile);
  }

  _writeStateFile() {
    try {
      const dir = path.dirname(this.stateFile);
      fs.mkdirSync(dir, { recursive: true });
      const tmp = `${this.stateFile}.tmp-${process.pid}`;
      const persisted = { ...this.state };
      delete persisted.settings;
      fs.writeFileSync(tmp, JSON.stringify(persisted, null, 2));
      fs.renameSync(tmp, this.stateFile);
      try { this._knownMtime = fs.statSync(this.stateFile).mtimeMs; } catch {}
    } catch (err) {
      // Never break the MCP server because of a state write error.
      this.state.log.push({ ts: nowIso(), msg: `state save failed: ${err.message}` });
      if (this.state.log.length > 300) this.state.log.splice(0, this.state.log.length - 300);
    }
  }

  _save() {
    // External (non-driver) mutations write while holding the short-lived
    // .flock and while _inExternalMutate is set.
    if (this._inExternalMutate) { this._writeStateFile(); return; }
    // A server that does not hold the driver lock must never overwrite the
    // shared state file from its background loop (its in-memory copy may be stale).
    if (!this._isDriver()) return;
    this._writeStateFile();
  }

  /** Parse the state file into a normalized object without touching driver-only task flags. */
  _readDiskState() {
    try {
      const disk = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      if (!disk || typeof disk !== 'object') return null;
      delete disk.settings;
      if (!Array.isArray(disk.tasks)) disk.tasks = [];
      if (!disk.stats || typeof disk.stats !== 'object') disk.stats = {};
      if (!Array.isArray(disk.history)) disk.history = [];
      if (!Array.isArray(disk.log)) disk.log = [];
      disk.settings = configSettings(this.config);
      return disk;
    } catch {
      return null;
    }
  }

  _sleepSync(ms) {
    try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
    catch { const end = Date.now() + ms; while (Date.now() < end) { /* busy wait */ } }
  }

  _acquireFileLock(lockFile, timeoutMs = 5000) {
    const start = Date.now();
    let forced = false;
    for (;;) {
      try {
        const fd = fs.openSync(lockFile, 'wx');
        try { fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: nowIso() })); } catch {}
        return fd;
      } catch (err) {
        if (!err || err.code !== 'EEXIST') return null;
        try {
          const st = fs.statSync(lockFile);
          if (Date.now() - st.mtimeMs > 10000) fs.unlinkSync(lockFile);
        } catch {}
        if (Date.now() - start > timeoutMs) {
          if (forced) return null;
          forced = true;
          try { fs.unlinkSync(lockFile); } catch {}
          continue;
        }
        this._sleepSync(15);
      }
    }
  }

  _releaseFileLock(lockFile, fd) {
    try { if (fd !== null && fd !== undefined) fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(lockFile); } catch {}
  }

  /**
   * Run a tool-facing mutation. The driver process mutates its own state and saves.
   * Any other MCP server process takes the short .flock, re-reads the latest state from
   * disk, applies the mutation and writes it back, so its changes are never lost.
   */
  _mutate(fn) {
    if (this._isDriver() || this._inExternalMutate) {
      const result = fn();
      if (this._isDriver()) this._save();
      return result;
    }
    const lockFile = `${this.stateFile}.flock`;
    const fd = this._acquireFileLock(lockFile);
    if (fd === null) {
      throw new Error(`Timed out acquiring state lock: ${lockFile}`);
    }
    this._inExternalMutate = true;
    try {
      const disk = this._readDiskState();
      if (disk) this.state = disk;
      const result = fn();
      this._writeStateFile();
      return result;
    } finally {
      this._inExternalMutate = false;
      this._releaseFileLock(lockFile, fd);
    }
  }

  /** Non-driver reads should reflect the latest persisted state. */
  _refreshForRead() {
    if (this._inExternalMutate || this._isDriver()) return;
    const disk = this._readDiskState();
    if (disk) this.state = disk;
  }

  /** Driver: reload tasks/settings when another MCP server process mutated the state file. */
  _syncFromDiskIfChanged() {
    if (!this._lockFile) return false;
    try {
      const m = fs.statSync(this.stateFile).mtimeMs;
      if (this._knownMtime && m === this._knownMtime) return false;
      const disk = this._readDiskState();
      if (!disk) return false;
      // The driver owns runtime flags of its live turns. A non-driver process that
      // read the file while a turn was active still has turnActive:true, so never let
      // an external write flip the driver's turnActive/needsResume for tasks that are
      // active both in memory and on disk.
      const memById = new Map(this.state.tasks.map((t) => [t.id, t]));
      for (const dt of disk.tasks) {
        const mt = memById.get(dt.id);
        if (!mt) continue;
        if (mt.status === 'active' && dt.status === 'active') {
          dt.turnActive = Boolean(mt.turnActive);
          dt.needsResume = Boolean(mt.needsResume);
          dt.threadId = mt.threadId;
          dt.followups = mt.followups;
          dt.rounds = mt.rounds;
          dt.note = mt.note;
        }
      }
      this.state = disk;
      this._knownMtime = m;
      return true;
    } catch {
      return false;
    }
  }

  _log(msg) {
    const line = { ts: nowIso(), msg: String(msg).slice(0, 500) };
    this.state.log.push(line);
    if (this.state.log.length > 300) this.state.log.splice(0, this.state.log.length - 300);
    if (this._saveTimer) clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => { this._saveTimer = null; this._save(); }, 250);
    if (this._saveTimer.unref) this._saveTimer.unref();
  }

  /* ------------------------------------------------------------------ */
  /* helpers                                                             */
  /* ------------------------------------------------------------------ */

  providerOf(model) {
    const cfg = this._guardConfig();
    const m = String(model || '').trim().toLowerCase();
    let best = null;
    let bestLen = -1;
    for (const prefix of Object.keys(cfg.modelConcurrencyLimits || {})) {
      const p = String(prefix).toLowerCase();
      // A rule may be a model prefix ("ccs-ziro/gpt-6-astra/") or an exact model id
      // ("ccs-ziro/gpt-6-astra"); accept both forms.
      const bare = p.replace(/\/+$/, '');
      const match = p.endsWith('/') ? (m === bare || m.startsWith(p)) : (m === p || m.startsWith(p + '/'));
      if (match && bare.length > bestLen) { best = prefix; bestLen = bare.length; }
    }
    if (best) return best;
    return model && model.includes('/') ? `${String(model).split('/')[0]}/` : String(model || 'default');
  }

  providerCap(provider) {
    const cfg = this._guardConfig();
    const override = cfg.modelConcurrencyLimits?.[provider];
    if (override !== undefined && override !== null && Number.isFinite(Number(override))) return Math.max(0, Math.trunc(Number(override)));
    const lower = String(provider).toLowerCase();
    for (const [prefix, cap] of Object.entries(cfg.modelConcurrencyLimits || {})) {
      if (String(prefix).toLowerCase() === lower) return Math.max(0, Number(cap) || 0);
    }
    return Math.max(1, Number(cfg.maxConcurrency) || 1);
  }

  _pools() {
    // The workspace config is canonical. An empty object disables routing pools.
    const src = this._guardConfig().modelPools || {};
    const out = {};
    for (const [name, models] of Object.entries(src || {})) {
      if (Array.isArray(models) && models.length) out[name] = models.slice();
    }
    return out;
  }

  /**
   * Pick the model/provider a pending task should be spawned on, honouring routing pools.
   * - model="pool:<name>" / "auto" / empty: any model of the pool, first one with a free slot.
   * - model=<member of a pool>: the task's own model first, then spill over to the other
   *   pool members that have a free slot.
   * - anything else: only itself.
   * Returns { model, provider, pool, rerouted } or null when every candidate is full,
   * cooling down, capped (cap 0 / target reached) or denied by policy.
   * Routing only happens at spawn time; an active task stays on its provider/model/thread.
   */
  _routeFor(task, now = Date.now()) {
    const cfg = this._guardConfig();
    const pools = this._pools();
    const wanted = String(task.model || '').trim();
    const isAuto = !wanted || wanted === 'auto' || wanted === '*' || wanted.startsWith('pool:');
    let pool = null;
    let candidates;
    if (isAuto) {
      const name = wanted.startsWith('pool:') ? wanted.slice(5).trim() : '';
      if (name) {
        if (!pools[name]) return null;
        pool = { name, models: pools[name] };
      } else {
        const models = [];
        for (const list of Object.values(pools)) for (const m of list) if (!models.includes(m)) models.push(m);
        if (!models.length) return null;
        pool = { name: 'auto', models };
      }
      candidates = pool.models.slice();
    } else {
      for (const [name, models] of Object.entries(pools)) {
        if (models.some((m) => m.toLowerCase() === wanted.toLowerCase())) { pool = { name, models }; break; }
      }
      candidates = pool ? [wanted, ...pool.models.filter((m) => m.toLowerCase() !== wanted.toLowerCase())] : [wanted];
    }
    for (const cand of candidates) {
      if (!cand) continue;
      const pol = evaluateModelPolicy(cand, cfg);
      if (!pol.allowed) continue;
      const provider = this.providerOf(cand);
      if (this._targetReached(provider)) continue;
      if ((this._cooldown[provider] || 0) > now) continue;
      const cap = this.providerCap(provider);
      if (cap <= 0) continue;
      if (this._activeTasks(provider).length >= cap) continue;
      return {
        model: cand,
        provider,
        pool: pool ? pool.name : null,
        rerouted: !isAuto && cand.toLowerCase() !== wanted.toLowerCase(),
      };
    }
    return null;
  }

  _stats(provider) {
    if (!this.state.stats[provider]) this.state.stats[provider] = { qualifying: 0, done: 0, failed: 0, attempts: 0 };
    return this.state.stats[provider];
  }

  _activeTasks(provider = null) {
    return this.state.tasks.filter((t) => t.status === 'active' && (!provider || t.provider === provider));
  }

  _pendingTasks() {
    return this.state.tasks.filter((t) => t.status === 'pending');
  }

  _findTask(id) {
    return this.state.tasks.find((t) => t.id === id) || null;
  }

  _findActiveByThread(threadId) {
    return this.state.tasks.find((t) => t.status === 'active' && t.threadId === threadId) || null;
  }

  _targetFor(provider) {
    const raw = this.config.orchestrator.targets?.[provider];
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
  }

  _targetReached(provider) {
    const target = this._targetFor(provider);
    if (!target) return false;
    return this._stats(provider).qualifying >= target;
  }

  _sessionDir() {
    const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
    return path.join(home, 'sessions');
  }

  _findRollout(threadId) {
    if (this._rolloutCache.has(threadId)) {
      const cached = this._rolloutCache.get(threadId);
      if (cached && fs.existsSync(cached)) return cached;
      this._rolloutCache.delete(threadId);
    }
    const root = this._sessionDir();
    if (!fs.existsSync(root)) return null;
    const stack = [root];
    while (stack.length) {
      const dir = stack.pop();
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) stack.push(full);
        else if (e.name.includes(threadId) && e.name.endsWith('.jsonl')) {
          this._rolloutCache.set(threadId, full);
          return full;
        }
      }
    }
    return null;
  }

  /**
   * Counts "rounds" of a thread from its rollout file: assistant messages +
   * tool calls (the same metric used by the external driver and quality stats).
   */
  countRounds(threadId) {
    if (this._countRoundsOverride) return this._countRoundsOverride(threadId);
    const empty = { found: false, assistant: 0, calls: 0, total: 0, completed: 0, failed: 0, lastErr: '' };
    const f = this._findRollout(threadId);
    if (!f) return empty;
    let text;
    try { text = fs.readFileSync(f, 'utf8'); } catch { return empty; }
    let assistant = 0; let calls = 0; let completed = 0; let failed = 0; let lastErr = '';
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      if (o.type === 'response_item') {
        const p = o.payload || {};
        if (p.type === 'function_call' || p.type === 'custom_tool_call') calls += 1;
        else if (p.type === 'message' && p.role === 'assistant') assistant += 1;
      } else if (o.type === 'event_msg' && o.payload) {
        if (o.payload.type === 'task_complete') {
          completed += 1;
          if (o.payload.error && o.payload.error.message) lastErr = String(o.payload.error.message).slice(0, 240);
        } else if (o.payload.type === 'task_failed') failed += 1;
      }
    }
    return { found: true, assistant, calls, total: assistant + calls, completed, failed, lastErr };
  }

  _extractError(ev, rounds) {
    const e = ev?.data?.error;
    const raw = e ? (typeof e === 'string' ? e : (e.message || JSON.stringify(e))) : (rounds?.lastErr || '');
    return String(raw || '').slice(0, 400);
  }

  /* ------------------------------------------------------------------ */
  /* control                                                             */
  /* ------------------------------------------------------------------ */

  attach() {
    // Start the background loop once per process; it idles while state.running is false.
    if (this._loopAlive) return;
    if (!this._acquireLock()) return;
    // Persist the startup normalization (interrupted active tasks -> needsResume) right
    // away, before any non-driver process can read/write a stale copy of the state file.
    this._save();
    this._loopAlive = true;
    this._lastSeq = this.client?.seq || 0;
    this._loopPromise = this._loop().catch((err) => {
      this._log(`loop fatal: ${err?.message || err}`);
      this._loopAlive = false;
    });
  }

  /**
   * Only one MCP server process may drive a given state file (many clients can
   * spawn their own stdio server). The lock file stores the owner PID.
   */
  _acquireLock() {
    const lockFile = `${this.stateFile}.lock`;
    this._lockChecked = true;
    try { fs.mkdirSync(path.dirname(lockFile), { recursive: true }); } catch {
      // If locking fails for filesystem reasons, run without a lock rather than not at all.
      return true;
    }
    for (;;) {
      try {
        const fd = fs.openSync(lockFile, 'wx');
        try {
          fs.writeSync(fd, JSON.stringify({ pid: process.pid, token: this._lockToken, startedAt: nowIso() }));
        }
        finally { fs.closeSync(fd); }
        this._lockFile = lockFile;
        this._lockHeldBy = null;
        return true;
      } catch (error) {
        if (error?.code !== 'EEXIST') {
          // If locking fails for another filesystem reason, run without a lock rather than not at all.
          return true;
        }
        let info = null;
        try { info = JSON.parse(fs.readFileSync(lockFile, 'utf8')); } catch {}
        const ownedByThisInstance = info?.pid === process.pid && info?.token === this._lockToken;
        if (info?.pid && !ownedByThisInstance) {
          try {
            process.kill(info.pid, 0);
            this._lockHeldBy = info.pid;
            return false;
          } catch {
            // The recorded owner is gone. Remove the stale lock and retry the exclusive create.
          }
        }
        try { fs.unlinkSync(lockFile); } catch (unlinkError) {
          if (unlinkError?.code !== 'ENOENT') return false;
        }
      }
    }
  }

  _releaseLock() {
    if (!this._lockFile) return;
    try {
      const info = JSON.parse(fs.readFileSync(this._lockFile, 'utf8'));
      if (info?.token && info.token !== this._lockToken) return;
    } catch {}
    try { fs.unlinkSync(this._lockFile); } catch {}
    this._lockFile = null;
  }

  async stop() {
    this._loopAlive = false;
    if (this._saveTimer) { clearTimeout(this._saveTimer); this._saveTimer = null; }
    if (this._lockFile) {
      this._save();
      this._releaseLock();
    }
  }

  start() {
    return this._mutate(() => {
      this.state.running = true;
      this._log('orchestrator started');
      this._save();
      this.attach();
      return this.getStatus();
    });
  }

  pause() {
    return this._mutate(() => {
      this.state.running = false;
      this._log('orchestrator paused');
      this._save();
      return this.getStatus();
    });
  }

  /* ------------------------------------------------------------------ */
  /* task management (used by codex_orch_* tools)                        */
  /* ------------------------------------------------------------------ */

  _nextTaskId() {
    let n = Number(this.state.nextTaskId);
    const ids = this.state.tasks.map((t) => Number(String(t.id || '').replace(/^t-/, '')) || 0);
    if (!Number.isFinite(n) || n <= Math.max(0, ...ids)) n = Math.max(0, ...ids) + 1;
    this.state.nextTaskId = n + 1;
    return n;
  }

  addTasks(list, { allowBlocked = false } = {}) {
    return this._mutate(() => this._addTasks(list, { allowBlocked }));
  }

  _addTasks(list, { allowBlocked = false } = {}) {
    if (!Array.isArray(list) || list.length === 0) throw new Error('tasks must be a non-empty array');
    this._reloadConfig();
    const cfg = this._guardConfig();
    const added = [];
    for (const raw of list) {
      if (!raw || typeof raw !== 'object') throw new Error('each task must be an object');
      const prompt = typeof raw.prompt === 'string' ? raw.prompt : '';
      if (!prompt.trim()) throw new Error(`task "${raw.title || '?'}" is missing a prompt`);
      const model = String(raw.model || cfg.defaultModel || '').trim();
      const pol = evaluateModelPolicy(model, cfg);
      if (!pol.allowed && !allowBlocked) throw new Error(`task "${raw.title || '?'}" model denied: ${pol.reason}`);
      const id = `t-${this._nextTaskId()}`;
      const cwd = path.resolve(raw.cwd || cfg.workspaceRoot);
      const ownedPaths = normalizeOwnedPaths(raw.ownedPaths || []);
      const task = {
        id,
        title: String(raw.title || prompt.split('\n')[0].slice(0, 60)).trim(),
        prompt,
        model,
        originalModel: model,
        provider: this.providerOf(model),
        effort: raw.effort ? String(raw.effort) : '',
        cwd,
        name: raw.name ? String(raw.name) : '',
        group: raw.group ? String(raw.group) : '',
        ownedPaths,
        parentTaskId: raw.parentTaskId ? String(raw.parentTaskId) : null,
        policyGroup: resolvePolicyGroup(this.providerOf(model), this.config).name,
        status: 'pending',
        threadId: null,
        turnActive: false,
        needsResume: false,
        followups: 0,
        zeroRoundRetries: 0,
        spawnFailures: 0,
        attempts: 0,
        rounds: null,
        qualifying: false,
        note: '',
        lastError: null,
        lastErrorInfo: null,
        createdAt: nowIso(),
        updatedAt: nowIso(),
        startedAt: null,
        finishedAt: null,
        usage: { apiCalls: 0, assistantRounds: 0, inputTokens: 0 },
        result: null,
        prUrls: [],
        handoff: null,
        handoffPending: false,
        handoffTurn: false,
        requestedModel: null,
      };
      this.state.tasks.push(task);
      added.push(task);
    }
    const scopeTasks = this.state.tasks.filter((task) => !TERMINAL.has(task.status));
    const warnings = findOwnedPathConflicts(scopeTasks);
    if (warnings.length && this.config.orchestrator.rejectScopeConflicts) {
      this.state.tasks = this.state.tasks.filter((task) => !added.includes(task));
      throw new Error(`ownedPaths conflicts detected: ${JSON.stringify(warnings)}`);
    }
    this._log(`added ${added.length} task(s): ${added.map((t) => `${t.id} ${t.title}`).join('; ').slice(0, 300)}`);
    this._save();
    const result = added.map((t) => ({
      id: t.id, title: t.title, provider: t.provider, model: t.model, cwd: t.cwd,
      group: t.group, ownedPaths: t.ownedPaths, policyGroup: t.policyGroup,
    }));
    result.warnings = warnings;
    return result;
  }

  updateTask(args = {}) {
    return this._mutate(() => this._updateTask(args));
  }

  _updateTask(args = {}) {
    const id = args.id;
    const action = String(args.action || 'update');
    const task = this._findTask(id);
    if (!task) throw new Error(`Unknown task id: ${id}`);
    if (action === 'update') {
      if (task.status === 'active') throw new Error(`Task ${id} is active; cancel/interrupt it before editing`);
      if (args.title !== undefined) task.title = String(args.title);
      if (args.prompt !== undefined) task.prompt = String(args.prompt);
      if (args.model !== undefined) {
        const cfg = this._guardConfig();
        const pol = evaluateModelPolicy(String(args.model), cfg);
        if (!pol.allowed) throw new Error(`Model denied: ${pol.reason}`);
        task.model = String(args.model);
        task.provider = this.providerOf(task.model);
        // Explicit model override: forget any previous auto-routing spillover anchor.
        task.requestedModel = null;
      }
      if (args.effort !== undefined) task.effort = String(args.effort);
      if (args.cwd !== undefined) task.cwd = path.resolve(String(args.cwd));
      if (args.group !== undefined) task.group = String(args.group || '');
      if (args.ownedPaths !== undefined) task.ownedPaths = normalizeOwnedPaths(args.ownedPaths);
      if (args.note !== undefined) task.note = String(args.note);
      if (args.group !== undefined || args.ownedPaths !== undefined) {
        task.policyGroup = resolvePolicyGroup(task.provider, this.config).name;
      }
      task.updatedAt = nowIso();
      this._log(`updated task ${id} (${task.title})`);
    } else if (action === 'retry') {
      if (task.status === 'active') throw new Error(`Task ${id} is already active`);
      // Re-queue with the originally requested model so auto-routing can pick a free provider again.
      if (task.requestedModel) {
        task.model = task.requestedModel;
        task.provider = this.providerOf(task.model);
        task.requestedModel = null;
      }
      task.status = 'pending';
      task.threadId = null;
      task.turnActive = false;
      task.needsResume = false;
      task.followups = 0;
      task.zeroRoundRetries = 0;
      task.spawnFailures = 0;
      task.rounds = null;
      task.qualifying = false;
      task.lastError = null;
      task.lastErrorInfo = null;
      task.finishedAt = null;
      task.handoff = null;
      task.handoffPending = false;
      task.handoffTurn = false;
      task.result = null;
      task.prUrls = [];
      task.usage = { apiCalls: 0, assistantRounds: 0, inputTokens: 0 };
      if (args.prompt !== undefined) task.prompt = String(args.prompt);
      if (args.model !== undefined) { task.model = String(args.model); task.provider = this.providerOf(task.model); }
      if (args.cwd !== undefined) task.cwd = path.resolve(String(args.cwd));
      task.updatedAt = nowIso();
      this._log(`retried task ${id} (${task.title}) -> pending`);
    } else if (action === 'cancel') {
      task.status = 'cancelled';
      task.turnActive = false;
      task.needsResume = false;
      task.finishedAt = nowIso();
      task.updatedAt = nowIso();
      const tid = task.threadId;
      this._log(`cancelled task ${id} (${task.title})${tid ? ` thread=${tid}` : ''}`);
      this._save();
      if (tid && args.interrupt !== false) {
        return this._interruptThread(tid, task).then(() => ({ ok: true, id, status: task.status }));
      }
    } else if (action === 'remove') {
      if (task.status === 'active') throw new Error(`Task ${id} is active; cancel it first`);
      this.state.tasks = this.state.tasks.filter((t) => t.id !== id);
      this._log(`removed task ${id}`);
    } else if (action === 'interrupt') {
      if (!task.threadId) throw new Error(`Task ${id} has no thread to interrupt`);
      this._save();
      return this._interruptThread(task.threadId, task).then(() => ({ ok: true, id, threadId: task.threadId }));
    } else if (action === 'move') {
      // move a pending task to the front/back of the queue
      if (task.status !== 'pending') throw new Error(`Only pending tasks can be moved (task ${id} is ${task.status})`);
      this.state.tasks = this.state.tasks.filter((t) => t.id !== id);
      if (args.position === 'first') {
        // front of the queue = lowest index among pending tasks in the task array
        this.state.tasks.splice(0, 0, task);
      } else {
        this.state.tasks.push(task);
      }
      this._log(`moved task ${id} to ${args.position === 'first' ? 'front' : 'back'}`);
    } else {
      throw new Error(`Unknown action: ${action}`);
    }
    this._save();
    return { ok: true, id, status: task.status };
  }

  async _interruptThread(threadId, task) {
    try {
      await this.callTool('codex_interrupt_turn', { threadId });
      if (task) task.note = 'interrupted by request';
    } catch (err) {
      if (task) task.note = `interrupt failed: ${err.message}`;
    }
  }

  updateSettings(patch = {}) {
    return this._mutate(() => this._updateSettings(patch));
  }

  _updateSettings(patch = {}) {
    const intIn = (v, min, max) => Math.min(max, Math.max(min, Math.trunc(Number(v))));
    const map = (value, name) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${name} must be an object`);
      return value;
    };
    updateConfig((config) => {
      const orchestrator = config.orchestrator || (config.orchestrator = {});
      const guards = config.guards || (config.guards = {});
      for (const key of ['minRounds', 'maxFollowups', 'maxZeroRoundRetries', 'spawnGapMs']) {
        if (patch[key] !== undefined) {
          const bounds = {
            minRounds: [1, 100], maxFollowups: [0, 50], maxZeroRoundRetries: [1, 50], spawnGapMs: [0, 600000],
          }[key];
          orchestrator[key] = intIn(patch[key], bounds[0], bounds[1]);
        }
      }
      for (const key of ['taskPromptHeader', 'sandbox', 'approvalPolicy', 'followupPrompt', 'resumePrompt']) {
        if (patch[key] !== undefined) orchestrator[key] = String(patch[key] || '');
      }
      if (patch.targets !== undefined) orchestrator.targets = map(patch.targets, 'targets');
      if (patch.limits !== undefined) guards.modelConcurrencyLimits = map(patch.limits, 'limits');
      if (patch.pools !== undefined) guards.modelPools = map(patch.pools, 'pools');
      if (patch.policyGroups !== undefined) config.policyGroups = map(patch.policyGroups, 'policyGroups');
      if (patch.providerPolicyGroups !== undefined) orchestrator.providerPolicyGroups = map(patch.providerPolicyGroups, 'providerPolicyGroups');
      if (patch.defaultPolicyGroup !== undefined) orchestrator.defaultPolicyGroup = String(patch.defaultPolicyGroup || 'default');
      if (patch.rejectScopeConflicts !== undefined) orchestrator.rejectScopeConflicts = Boolean(patch.rejectScopeConflicts);
      return config;
    }, { workspaceRoot: this.workspaceRoot });
    this._reloadConfig();
    this._log(`settings updated: ${Object.keys(patch).join(', ')}`);
    this._save();
    return this.getStatus({ includeTasks: false, logLines: 0 });
  }

  reset({ confirm = false, which = 'all' } = {}) {
    return this._mutate(() => this._reset({ confirm, which }));
  }

  _reset({ confirm = false, which = 'all' } = {}) {
    if (!confirm) throw new Error('reset requires confirm=true');
    if (which === 'history' || which === 'all') { this.state.history = []; }
    if (which === 'log') { this.state.log = []; }
    if (which === 'tasks' || which === 'all') {
      const hasActive = this._activeTasks().length > 0;
      if (hasActive) throw new Error('cannot clear tasks while tasks are active; pause and cancel them first');
      this.state.tasks = [];
      this.state.nextTaskId = 1;
    }
    if (which === 'stats' || which === 'all') { this.state.stats = {}; }
    this._log(`reset: ${which}`);
    this._save();
    return this.getStatus({ includeTasks: false, logLines: 0 });
  }

  /* ------------------------------------------------------------------ */
  /* status                                                              */
  /* ------------------------------------------------------------------ */

  _taskView(task, { includePrompt = false } = {}) {
    return {
      id: task.id, title: task.title, group: task.group || undefined, policyGroup: task.policyGroup || undefined,
      ownedPaths: task.ownedPaths || [], parentTaskId: task.parentTaskId || undefined,
      provider: task.provider, model: task.model, cwd: task.cwd, status: task.status,
      threadId: task.threadId, rounds: task.rounds ? task.rounds.total : null, followups: task.followups,
      qualifying: task.qualifying, note: task.note || undefined, lastError: task.lastError || undefined,
      lastErrorInfo: task.lastErrorInfo || undefined,
      usage: task.usage || undefined, handoff: task.handoff || undefined,
      prUrls: task.prUrls || [], result: task.result ? {
        status: task.result.status, finalMessagePreview: task.result.finalMessagePreview,
        summaryLines: task.result.summaryLines, summary: formatResultSummary(task.result),
      } : undefined,
      createdAt: task.createdAt, updatedAt: task.updatedAt, finishedAt: task.finishedAt || undefined,
      ...(includePrompt ? { prompt: task.prompt } : {}),
    };
  }

  _filterTasks({ status, provider, group, ids, search } = {}) {
    let list = this.state.tasks;
    if (status) list = list.filter((t) => t.status === status);
    if (provider) list = list.filter((t) => t.provider === provider);
    if (group) list = list.filter((t) => t.group === group || t.policyGroup === group);
    if (ids) {
      const wanted = new Set((Array.isArray(ids) ? ids : String(ids).split(',')).map((id) => String(id).trim()).filter(Boolean));
      list = list.filter((t) => wanted.has(t.id));
    }
    if (search) {
      const query = String(search).toLowerCase();
      list = list.filter((t) => [t.id, t.title, t.prompt, t.group, t.policyGroup, ...(t.prUrls || [])]
        .filter(Boolean).join('\n').toLowerCase().includes(query));
    }
    return list;
  }

  getStatus({ includeTasks = true, logLines = 20, historyLines = 12, taskLimit = 200, status, group, ids, search } = {}) {
    this._refreshForRead();
    const cfg = this._guardConfig();
    const providers = new Set([...Object.keys(cfg.modelConcurrencyLimits || {}), ...this.state.tasks.map((t) => t.provider), ...Object.keys(this.state.settings.limits || {}), ...Object.keys(this.state.stats)]);
    const perProvider = {};
    for (const p of providers) {
      const active = this._activeTasks(p).length;
      const pending = this._pendingTasks().filter((t) => t.provider === p).length;
      const st = this.state.stats[p] || { qualifying: 0, done: 0, failed: 0, attempts: 0 };
      const cap = this.providerCap(p);
      perProvider[p] = {
        cap,
        active,
        free: Math.max(0, cap - active),
        pending,
        target: this._targetFor(p) || null,
        targetReached: this._targetReached(p),
        qualifying: st.qualifying,
        done: st.done,
        failed: st.failed,
        attempts: st.attempts,
        cooldownMsRemaining: Math.max(0, (this._cooldown[p] || 0) - Date.now()),
      };
    }
    const counts = { pending: 0, active: 0, qualified: 0, skipped: 0, failed: 0, cancelled: 0, handed_off: 0 };
    for (const t of this.state.tasks) counts[t.status] = (counts[t.status] || 0) + 1;
    const activeTasks = this._activeTasks().map((t) => ({
      id: t.id, title: t.title, provider: t.provider, model: t.model, cwd: t.cwd, threadId: t.threadId,
      turnActive: Boolean(t.turnActive), needsResume: Boolean(t.needsResume), followups: t.followups,
      group: t.group || undefined, ownedPaths: t.ownedPaths || [], parentTaskId: t.parentTaskId || undefined,
      policyGroup: t.policyGroup || undefined, rounds: t.rounds ? t.rounds.total : null,
      usage: t.usage || undefined, handoff: t.handoff || undefined, prUrls: t.prUrls || [],
      result: t.result ? { summary: formatResultSummary(t.result), finalMessagePreview: t.result.finalMessagePreview } : undefined,
      lastErrorInfo: t.lastErrorInfo || undefined, zeroRoundRetries: t.zeroRoundRetries, note: t.note || undefined,
    }));
    const out = {
      running: Boolean(this.state.running),
      loopActive: Boolean(this._loopAlive),
      lockHeldBy: this._lockHeldBy || null,
      stateFile: this.stateFile,
      settings: this.state.settings,
      guards: { maxConcurrency: cfg.maxConcurrency, modelConcurrencyLimits: cfg.modelConcurrencyLimits, blockedModelPatterns: cfg.blockedModelPatterns },
      pools: this._pools(),
      policyGroups: this.config.policyGroups,
      providerPolicyGroups: this.config.orchestrator.providerPolicyGroups,
      defaultPolicyGroup: this.config.orchestrator.defaultPolicyGroup,
      providers: perProvider,
      counts,
      activeTasks,
      pendingPreview: this._pendingTasks().slice(0, 10).map((t) => ({ id: t.id, title: t.title, model: t.model, provider: t.provider, cwd: t.cwd })),
      recentHistory: this.state.history.slice(-historyLines),
      log: this.state.log.slice(-logLines).map((l) => `${l.ts} ${l.msg}`),
    };
    if (includeTasks) {
      const filtered = this._filterTasks({ status, group, ids, search });
      out.tasks = filtered.slice(0, taskLimit).map((t) => this._taskView(t));
      if (filtered.length > taskLimit) out.tasksTruncated = filtered.length - taskLimit;
    }
    return out;
  }

  listTasks({ status, provider, group, ids, search, limit = 50, offset = 0, includePrompt = false } = {}) {
    this._refreshForRead();
    const list = this._filterTasks({ status, provider, group, ids, search });
    const total = list.length;
    const page = list.slice(offset, offset + limit).map((t) => this._taskView(t, { includePrompt }));
    return { total, offset, limit, tasks: page };
  }

  /* ------------------------------------------------------------------ */
  /* orchestration loop                                                  */
  /* ------------------------------------------------------------------ */

  async _loop() {
    while (this._loopAlive) {
      try {
        await this._serialize(() => this.tick());
        if (!this._loopAlive) break;
        const timeoutMs = this._nextWakeMs();
        const res = await this.client.waitForEvents({ sinceSeq: this._lastSeq, waitForTurnComplete: true, timeoutMs });
        this._lastSeq = res.latestSeq;
        if (res.events && res.events.length) {
          for (const e of res.events) {
            if (e.type === 'turn/completed') await this._serialize(() => this.onTurnCompleted(e));
            else if (e.type === 'server/exit') await this._serialize(() => this.onServerExit(e));
          }
        }
      } catch (err) {
        if (this._loopAlive) {
          this._log(`loop error: ${err?.message || err}`);
          await sleep(2000);
        }
      }
    }
  }

  /**
   * How long the event wait can block before the scheduler has work to do
   * again (gap/cooldown expiry). Returns 15000 when idle, small otherwise.
   */
  _nextWakeMs() {
    if (!this.state.running) return 15000;
    const now = Date.now();
    const gap = Math.max(0, this.config.orchestrator.spawnGapMs ?? 3500);
    const gapLeft = Math.max(0, this._lastActionAt + gap - now);
    let soonest = Infinity;
    const consider = (provider, delayExtra = 0) => {
      const cd = Math.max(0, (this._cooldown[provider] || 0) - now);
      soonest = Math.min(soonest, Math.max(gapLeft, cd) + delayExtra);
    };
    for (const task of this._activeTasks()) {
      if (task.needsResume && !task.turnActive && task.threadId) consider(task.provider);
    }
    for (const task of this._pendingTasks()) {
      if (this._activeTasks().length >= this._guardConfig().maxConcurrency) break;
      const route = this._routeFor(task, now);
      if (!route) continue;
      consider(route.provider);
    }
    if (!Number.isFinite(soonest)) return 15000;
    return Math.max(250, Math.min(15000, soonest));
  }

  _serialize(fn) {
    const run = this._chain.then(fn, fn);
    this._chain = run.catch(() => {});
    return run;
  }

  onServerExit() {
    this._syncFromDiskIfChanged();
    for (const t of this._activeTasks()) {
      if (t.turnActive || t.needsResume) {
        t.turnActive = false;
        t.needsResume = true;
      }
    }
    this._log('app-server exited; active tasks marked for resume');
    this._save();
  }

  _followupPrompt(task) {
    const custom = this.config.orchestrator.followupPrompt;
    if (custom && custom.trim()) return custom.replaceAll('{{title}}', task.title);
    return DEFAULT_FOLLOWUP_PROMPT(task.title);
  }

  _resumePrompt(task) {
    if (task.handoffPending) return formatHandoffPrompt(this._policyFor(task).group, task);
    const custom = this.config.orchestrator.resumePrompt;
    if (custom && custom.trim()) return custom.replaceAll('{{title}}', task.title);
    return DEFAULT_RESUME_PROMPT(task.title);
  }

  _composePrompt(task) {
    const header = this.config.orchestrator.taskPromptHeader || '';
    return header ? `${header}\n\n${task.prompt}` : task.prompt;
  }

  _hasHandoffFile(task) {
    return Boolean(task?.cwd && fs.existsSync(path.join(task.cwd, 'HANDOFF.md')));
  }

  _updateUsage(task, rounds) {
    let parsed = task.threadId ? parseRolloutFile(this._findRollout(task.threadId)) : { found: false };
    if (!parsed.found) {
      parsed = {
        assistant: rounds?.assistant || 0,
        toolCalls: rounds?.calls || 0,
        apiCalls: rounds?.calls || 0,
        lastInputTokens: 0,
      };
    }
    const estimatedInputTokens = Math.max(
      Number(task.usage?.inputTokens) || 0,
      Math.ceil(String(task.prompt || '').length / 4),
    );
    const usage = computeEffectiveUsage(parsed, {
      previousInputTokens: task.usage?.inputTokens || 0,
      estimatedInputTokens,
    });
    task.usage = {
      apiCalls: usage.apiCalls,
      assistantRounds: usage.assistantRounds,
      inputTokens: usage.inputTokens,
      toolCalls: usage.toolCalls,
      totalRounds: usage.total,
      lastInputTokens: parsed.lastInputTokens || 0,
    };
    return evaluateUsage(task.usage, this._policyFor(task).group);
  }

  _recordResult(task, ev, status, errorText) {
    const extracted = extractResult({
      finalMessage: ev?.data?.finalMessage || '',
      status,
      lastError: errorText || '',
      repoUrl: task.repoUrl,
    });
    task.result = mergeTaskResult(task.result, extracted);
    task.prUrls = task.result.prUrls || [];
  }

  _finishAsFailed(task, message, category = 'error') {
    task.status = 'failed';
    task.qualifying = false;
    task.turnActive = false;
    task.needsResume = false;
    task.finishedAt = nowIso();
    task.updatedAt = nowIso();
    task.note = message;
    this._stats(task.provider).failed += 1;
    this._stats(task.provider).done += 1;
    this._log(`failed ${task.id} '${task.title}' category=${category}: ${String(message).slice(0, 240)}`);
  }

  _handoffTask(task, reason, details = {}) {
    if (task.status === 'handed_off') return this.state.tasks.find((candidate) => candidate.parentTaskId === task.id) || null;
    const resolved = this._policyFor(task);
    const successorModel = task.requestedModel || task.originalModel || task.model;
    const successorProvider = this.providerOf(successorModel);
    const successor = {
      id: `t-${this._nextTaskId()}`,
      title: task.title,
      prompt: `${formatSuccessorPrompt(resolved.group, task)}\n${this._hasHandoffFile(task)
        ? ''
        : '如果 HANDOFF.md 不存在，请根据 git status、git diff、已有提交和 PR 链接重建进度后继续。'}`.trim(),
      model: successorModel,
      originalModel: successorModel,
      provider: successorProvider,
      effort: task.effort,
      cwd: task.cwd,
      name: task.name ? `${task.name}-successor` : '',
      group: task.group || '',
      ownedPaths: [...(task.ownedPaths || [])],
      parentTaskId: task.id,
      pool: task.pool || null,
      policyGroup: task.policyGroup || resolvePolicyGroup(successorProvider, this.config).name,
      status: 'pending',
      threadId: null,
      turnActive: false,
      needsResume: false,
      followups: 0,
      zeroRoundRetries: 0,
      spawnFailures: 0,
      attempts: 0,
      rounds: null,
      qualifying: false,
      note: `successor of ${task.id}`,
      lastError: null,
      lastErrorInfo: null,
      createdAt: nowIso(),
      updatedAt: nowIso(),
      startedAt: null,
      finishedAt: null,
      usage: { apiCalls: 0, assistantRounds: 0, inputTokens: 0 },
      result: null,
      prUrls: [...(task.prUrls || [])],
      handoff: null,
      handoffPending: false,
      handoffTurn: false,
      requestedModel: null,
    };
    task.status = 'handed_off';
    task.qualifying = false;
    task.turnActive = false;
    task.needsResume = false;
    task.handoffPending = false;
    task.handoffTurn = false;
    task.handoff = {
      reason,
      at: nowIso(),
      successorTaskId: successor.id,
      policyGroup: resolved.name,
      ...details,
    };
    task.finishedAt = nowIso();
    task.updatedAt = nowIso();
    task.note = `handed off to ${successor.id}: ${reason}`;
    this._stats(task.provider).done += 1;
    this.state.tasks.push(successor);
    this._log(`handoff ${task.id} '${task.title}' -> ${successor.id}: ${reason}`);
    this._save();
    return successor;
  }

  _applyErrorDecision(task, error, phase, rounds = null) {
    const resolved = this._policyFor(task);
    const provider = task.provider;
    const streak = (this._providerErrorStreak[provider] || 0) + 1;
    this._providerErrorStreak[provider] = streak;
    const decision = classifyError(error, resolved.group, {
      providerErrorStreak: streak,
      retryAfterMs: null,
    });
    const message = decision.input || String(error?.message || error || 'unknown error');
    task.lastError = message.slice(0, 400);
    task.lastErrorInfo = {
      category: decision.category,
      action: decision.action,
      matchedRule: decision.matchedRule || null,
      cooldownMs: decision.cooldownMs || decision.backoffMs || 0,
    };
    this._log(`${phase} error ${task.id} category=${decision.category} action=${decision.action}: ${message.slice(0, 220)}`);

    // An ignored turn error is treated as a completed turn by the normal
    // qualification/follow-up path. Spawn and resume errors still need the
    // existing scheduler state so the next tick can make progress.
    if (decision.action === 'ignore' && phase === 'turn') {
      task.turnActive = false;
      task.status = 'active';
      task.needsResume = false;
      task.note = `${decision.category}: ignored`;
      return decision;
    }

    if (decision.action === 'fail') {
      this._finishAsFailed(task, message, decision.category);
      return decision;
    }
    if (decision.action === 'skip') {
      task.status = 'skipped';
      task.turnActive = false;
      task.needsResume = false;
      task.finishedAt = nowIso();
      task.note = `${decision.category}: ${message.slice(0, 200)}`;
      this._stats(provider).failed += 1;
      this._stats(provider).done += 1;
      return decision;
    }
    if (decision.action === 'cancel') {
      task.status = 'cancelled';
      task.turnActive = false;
      task.needsResume = false;
      task.finishedAt = nowIso();
      task.note = `${decision.category}: ${message.slice(0, 200)}`;
      return decision;
    }
    if (decision.action === 'handoff' || (decision.action === 'handoff_or_fail' && resolved.group.autoHandoff && this._hasHandoffFile(task))) {
      this._handoffTask(task, decision.category, { errorPolicy: task.lastErrorInfo });
      return decision;
    }
    if (decision.action === 'handoff_or_fail') {
      this._finishAsFailed(task, `${decision.category}: ${message.slice(0, 240)}`, decision.category);
      return decision;
    }
    if (decision.action === 'pause_provider') {
      this._cooldown[provider] = Math.max(this._cooldown[provider] || 0, decision.cooldownUntil || (Date.now() + decision.cooldownMs));
    } else if (decision.shouldRetry) {
      this._cooldown[provider] = Math.max(this._cooldown[provider] || 0, Date.now() + decision.backoffMs);
    }
    const totalRounds = rounds?.total || task.rounds?.total || 0;
    if (decision.action === 'retry_new_thread' || totalRounds === 0) {
      task.status = 'pending';
      task.threadId = null;
      task.needsResume = false;
      task.followups = 0;
      task.rounds = null;
    } else {
      task.status = 'active';
      task.needsResume = true;
    }
    task.turnActive = false;
    task.note = `${decision.category}: ${decision.action}, cooldown ${Math.ceil((decision.cooldownMs || decision.backoffMs || 0) / 1000)}s`;
    return decision;
  }

  /**
   * One scheduling pass: resume waiting tasks, then fill free provider slots
   * from the pending queue. Safe to call directly (tests) or from the loop.
   */
  async tick() {
    // Pick up mutations made by other MCP server processes (tool calls) since our last save.
    this._syncFromDiskIfChanged();
    const cfg = this._guardConfig();
    const now = Date.now();
    let changed = false;

    // 1) resume active tasks whose thread was interrupted (same threadId)
    for (const task of this._activeTasks()) {
      if (!task.needsResume || task.turnActive) continue;
      if (!this.state.running) continue;
      const provider = task.provider;
      if ((this._cooldown[provider] || 0) > now) continue;
      if (now - this._lastActionAt < (this.config.orchestrator.spawnGapMs ?? 3500)) break;
      if (!task.threadId) { task.status = 'pending'; task.needsResume = false; changed = true; continue; }
      const prompt = task.followups > 0 ? this._followupPrompt(task) : this._resumePrompt(task);
      const handoffTurn = Boolean(task.handoffPending);
      this._lastActionAt = Date.now();
      try {
        await this.callTool('codex_send_turn', { threadId: task.threadId, prompt, wait: false, force: true });
        task.turnActive = true;
        task.needsResume = false;
        task.handoffTurn = handoffTurn;
        task.handoffPending = false;
        task.updatedAt = nowIso();
        task.note = '';
        this._log(`resume ${task.id} '${task.title}' -> ${task.threadId} followups=${task.followups}`);
        changed = true;
        break;
      } catch (err) {
        this._applyErrorDecision(task, err, 'resume', task.rounds);
        changed = true;
        break;
      }
    }

    // 2) fill free slots from the pending queue (auto-routing: a task whose own provider
    // is full spills over to another model of the same routing pool that has a free slot)
    for (const task of this._pendingTasks()) {
      if (!this.state.running) break;
      if (Date.now() - this._lastActionAt < (this.config.orchestrator.spawnGapMs ?? 3500)) break;
      if (this._activeTasks().length >= cfg.maxConcurrency) break;
      const route = this._routeFor(task, Date.now());
      if (!route) continue;
      const provider = route.provider;
      const chosenModel = route.model;
      const cap = this.providerCap(provider);
      const activeForProvider = this._activeTasks(provider).length;
      const previousModel = task.model;
      if (chosenModel !== task.model) {
        // Remember what was originally requested so retry can re-route from scratch.
        if (!task.requestedModel) task.requestedModel = previousModel;
        task.model = chosenModel;
        task.provider = provider;
        task.updatedAt = nowIso();
        this._log(`route ${task.id} '${task.title}' ${previousModel} -> ${chosenModel} (${provider} pool=${route.pool || '-'} free=${cap - activeForProvider})`);
      }
      task.originalModel ||= task.requestedModel || previousModel;
      task.policyGroup = resolvePolicyGroup(provider, this.config).name;
      task.pool = route.pool || task.pool || null;

      const slug = task.title.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'task';
      const name = task.name || `orch-${task.id}-${slug}`;
      this._lastActionAt = Date.now();
      try {
        const res = await this.callTool('codex_spawn_thread', {
          name,
          prompt: this._composePrompt(task),
          model: chosenModel,
          ...(task.effort ? { effort: task.effort } : {}),
          cwd: task.cwd,
          ...(this.config.orchestrator.sandbox ? { sandbox: this.config.orchestrator.sandbox } : {}),
          ...(this.config.orchestrator.approvalPolicy ? { approvalPolicy: this.config.orchestrator.approvalPolicy } : {}),
          wait: false,
        });
        const threadId = res?.threadId;
        if (!threadId) throw new Error('codex_spawn_thread returned no threadId');
        task.threadId = threadId;
        task.status = 'active';
        task.turnActive = true;
        task.needsResume = false;
        task.handoffTurn = false;
        task.followups = 0;
        task.attempts = (task.attempts || 0) + 1;
        task.startedAt = task.startedAt || nowIso();
        task.updatedAt = nowIso();
        task.note = '';
        this._stats(provider).attempts += 1;
        this._log(`spawn ${task.id} '${task.title}' model=${chosenModel} -> ${threadId} (${activeForProvider + 1}/${cap})${route.rerouted ? ` [auto-routed from ${previousModel}]` : ''}`);
        changed = true;
      } catch (err) {
        // Spawn did not happen: undo the reroute so the next pass re-evaluates free slots.
        if (task.requestedModel) {
          task.model = task.requestedModel;
          task.provider = this.providerOf(task.model);
          task.requestedModel = null;
        }
        task.spawnFailures = (task.spawnFailures || 0) + 1;
        task.updatedAt = nowIso();
        this._applyErrorDecision(task, err, 'spawn', null);
        if (task.status === 'pending' && task.spawnFailures >= this.config.orchestrator.maxZeroRoundRetries) {
          this._finishAsFailed(task, `spawn failed ${task.spawnFailures} times`, 'spawn_retry_limit');
        }
        changed = true;
        break;
      }
    }

    if (changed) this._save();
  }

  async onTurnCompleted(ev) {
    this._syncFromDiskIfChanged();
    this._reloadConfig();
    const threadId = ev?.threadId;
    const task = this._findActiveByThread(threadId);
    if (!task || !task.turnActive) return;
    // Give the rollout file a moment to flush before counting rounds.
    await sleep(500);
    const rounds = this.countRounds(threadId);
    const status = ev?.data?.status || 'unknown';
    const err = this._extractError(ev, rounds);
    const provider = task.provider;
    const settings = this.config.orchestrator;
    task.turnActive = false;
    task.rounds = { total: rounds.total, assistant: rounds.assistant, calls: rounds.calls };
    task.lastError = status === 'completed' ? null : (err || status);
    task.updatedAt = nowIso();
    this._recordResult(task, ev, status, err);
    const usageDecision = this._updateUsage(task, rounds);
    const handoffHeader = parseHandoffHeader(ev?.data?.headers || ev?.data?.error || ev?.data || ev);

    if (status === 'completed') {
      this._providerErrorStreak[provider] = 0;
      if (task.handoffTurn) {
        this._handoffTask(task, 'handoff_turn_completed', { usage: task.usage });
        return;
      }
      if (handoffHeader === 'rotate_required' || usageDecision.status === 'rotate_required') {
        if (this._policyFor(task).group.autoHandoff) {
          this._handoffTask(task, handoffHeader === 'rotate_required' ? 'provider_rotate_required' : 'policy_limit_reached', {
            usage: task.usage, policyStatus: usageDecision.status,
          });
        } else {
          this._finishAsFailed(task, `rotation required but policy group ${task.policyGroup} disables autoHandoff`, 'auto_handoff_disabled');
          this._save();
        }
        return;
      }
      if ((handoffHeader === 'warn' && this._policyFor(task).group.autoHandoff)
        || (usageDecision.status === 'warn' && usageDecision.shouldHandoff)) {
        task.handoffPending = true;
        task.needsResume = true;
        task.note = `handoff prompt queued (${handoffHeader === 'warn' ? 'provider warning' : usageDecision.warnings.join(', ')})`;
        task.handoff = {
          ...(task.handoff || {}),
          status: 'queued',
          reason: handoffHeader === 'warn' ? 'provider_warn' : 'policy_warn',
          metrics: usageDecision.warnings,
          usage: task.usage,
          at: nowIso(),
        };
        this._log(`handoff prompt queued ${task.id} '${task.title}' reason=${task.handoff.reason}`);
        this._save();
        return;
      }
      if (rounds.total >= settings.minRounds) {
        this._qualify(task, rounds, 'completed');
        return;
      }
      // Completed but not enough rounds yet: must reach qualification in this same session.
      if (task.followups < settings.maxFollowups) {
        task.followups += 1;
        task.needsResume = true;
        task.note = `completed with ${rounds.total} rounds (<${settings.minRounds}); follow-up #${task.followups} queued`;
        this._log(`followup ${task.id} '${task.title}' rounds=${rounds.total} (<${settings.minRounds}) -> #${task.followups}`);
      } else {
        task.status = 'failed';
        task.finishedAt = nowIso();
        task.note = `did not reach ${settings.minRounds} rounds after ${settings.maxFollowups} follow-ups (rounds=${rounds.total})`;
        this._stats(provider).failed += 1;
        this._stats(provider).done += 1;
        this.state.history.push({ id: task.id, title: task.title, threadId, provider, status: 'failed_short', rounds: rounds.total, at: nowIso() });
        this._log(`failed ${task.id} '${task.title}': ${task.note}`);
      }
      this._save();
      return;
    }

    if (usageDecision.status === 'rotate_required') {
      if (this._policyFor(task).group.autoHandoff) {
        this._handoffTask(task, 'policy_limit_reached', {
          usage: task.usage, policyStatus: usageDecision.status,
        });
      } else {
        this._finishAsFailed(task, `rotation required but policy group ${task.policyGroup} disables autoHandoff`, 'auto_handoff_disabled');
        this._save();
      }
      return;
    }
    if (handoffHeader === 'warn' && this._policyFor(task).group.autoHandoff) {
      task.handoffPending = true;
      task.needsResume = true;
      task.note = 'provider warning received, handoff prompt queued';
      this._save();
      return;
    }
    task.zeroRoundRetries = rounds.total > 0 ? task.zeroRoundRetries : (task.zeroRoundRetries || 0) + 1;
    const decision = this._applyErrorDecision(task, {
      message: err || status,
      code: ev?.data?.error?.code,
      headers: ev?.data?.headers || ev?.data?.error?.headers,
      status: ev?.data?.statusCode || ev?.data?.error?.status,
      retryAfter: ev?.data?.retryAfter ?? ev?.data?.error?.retryAfter,
    }, 'turn', rounds);
    if (decision.action === 'ignore') {
      task.lastError = null;
      if (rounds.total >= settings.minRounds) {
        this._qualify(task, rounds, 'completed_ignored_error');
        return;
      }
      if (task.followups < settings.maxFollowups) {
        task.followups += 1;
        task.needsResume = true;
        task.note = `ignored error after ${rounds.total} rounds (<${settings.minRounds}); follow-up #${task.followups} queued`;
        this._save();
        return;
      }
      this._finishAsFailed(task, `did not reach ${settings.minRounds} rounds after ${settings.maxFollowups} follow-ups (rounds=${rounds.total})`, 'failed_short');
      this._save();
      return;
    }
    if (task.status === 'pending' && rounds.total === 0 && task.zeroRoundRetries >= settings.maxZeroRoundRetries) {
      task.status = 'skipped';
      task.finishedAt = nowIso();
      task.note = `skipped after ${task.zeroRoundRetries} zero-round failures`;
      this._stats(provider).done += 1;
    }
    this._save();
  }

  _qualify(task, rounds, how) {
    const provider = task.provider;
    task.status = 'qualified';
    task.qualifying = true;
    task.needsResume = false;
    task.finishedAt = nowIso();
    task.updatedAt = nowIso();
    task.note = '';
    const st = this._stats(provider);
    st.qualifying += 1;
    st.done += 1;
    this._providerErrorStreak = this._providerErrorStreak || {};
    this._providerErrorStreak[provider] = 0;
    this.state.history.push({ id: task.id, title: task.title, threadId: task.threadId, provider, status: how, rounds: rounds.total, at: nowIso() });
    if (this.state.history.length > 500) this.state.history.splice(0, this.state.history.length - 500);
    this._log(`qualified ${task.id} '${task.title}' rounds=${rounds.total} (a=${rounds.assistant} c=${rounds.calls}) thread=${task.threadId} | ${provider} qualifying=${st.qualifying}${this._targetFor(provider) ? `/${this._targetFor(provider)}` : ''}`);
    this._save();
  }

  /* ------------------------------------------------------------------ */
  /* tool definitions                                                    */
  /* ------------------------------------------------------------------ */

  getToolDefs() {
    const def = (name, description, properties = {}, required = [], handler) => ({
      name,
      description,
      inputSchema: { type: 'object', properties, required, additionalProperties: false },
      handler,
    });
    return [
      def(
        'codex_orch_status',
         'Show async orchestration state, policy groups, configured error rules, per-provider caps/targets, usage, handoff metadata, results, PR URLs, and task filters. Orchestrator runs inside the MCP server and auto-fills slots from the task queue.',
        {
          includeTasks: { type: 'boolean', description: 'Include the task list (default true).' },
          logLines: { type: 'number', description: 'How many recent log lines to return (default 20).' },
          historyLines: { type: 'number', description: 'How many history entries to return (default 12).' },
          taskLimit: { type: 'number', description: 'Max tasks listed (default 200).' },
           status: { type: 'string' },
           group: { type: 'string' },
           ids: { type: 'array', items: { type: 'string' } },
           search: { type: 'string' },
        },
        [],
        async (args) => this.getStatus({
          includeTasks: args.includeTasks !== false,
          logLines: args.logLines ?? 20,
          historyLines: args.historyLines ?? 12,
          taskLimit: args.taskLimit ?? 200,
           status: args.status, group: args.group, ids: args.ids, search: args.search,
        })
      ),
      def(
        'codex_orch_add_tasks',
         'Append tasks to the async orchestrator queue. Each task supports title, prompt, model, effort, cwd, name, optional group, and ownedPaths. Owned-path overlaps return warnings or are rejected when rejectScopeConflicts is enabled. A started session is carried to >= minRounds in the same thread for normal work. Policy groups can trigger automatic HANDOFF.md successor tasks.',
        {
          tasks: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                title: { type: 'string' },
                prompt: { type: 'string' },
                model: { type: 'string' },
                effort: { type: 'string' },
                cwd: { type: 'string' },
                name: { type: 'string' },
                 group: { type: 'string' },
                 ownedPaths: { type: 'array', items: { type: 'string' } },
              },
              required: ['title', 'prompt'],
              additionalProperties: false,
            },
          },
          start: { type: 'boolean', description: 'If true, also start the orchestrator loop (same as codex_orch_start).' },
        },
        ['tasks'],
        async (args) => {
          const added = this.addTasks(args.tasks);
          const started = args.start ? this.start() : null;
           return { added, warnings: added.warnings || [], running: Boolean(this.state.running), ...(started ? { status: { providers: started.providers, counts: started.counts } } : {}) };
        }
      ),
      def(
        'codex_orch_list_tasks',
         'List orchestrator tasks with usage, policy group, owned paths, parentTaskId, handoff metadata, result summary, PR URLs, and filters by status/provider/group/ids/search.',
        {
           status: { type: 'string', enum: ['pending', 'active', 'qualified', 'skipped', 'failed', 'cancelled', 'handed_off'] },
          provider: { type: 'string', description: 'Provider prefix, e.g. provider-a/' },
           group: { type: 'string' },
           ids: { type: 'array', items: { type: 'string' } },
           search: { type: 'string' },
          limit: { type: 'number' },
          offset: { type: 'number' },
          includePrompt: { type: 'boolean' },
        },
        [],
        async (args) => this.listTasks(args)
      ),
      def(
        'codex_orch_start',
        'Start (or resume) the async orchestrator loop: automatically spawns pending tasks into free provider slots and resumes interrupted threads.',
        {},
        [],
        async () => this.start()
      ),
      def(
        'codex_orch_pause',
        'Pause the async orchestrator: no new spawns or resume turns are issued. Running turns finish and their results are still recorded.',
        {},
        [],
        async () => this.pause()
      ),
      def(
        'codex_orch_update_task',
         'Inspect or modify a queued or finished task. Update supports title, prompt, model, effort, cwd, group, ownedPaths, and note for non-active tasks. Handoff tasks are terminal and never qualify.',
        {
          id: { type: 'string' },
          action: { type: 'string', enum: ['update', 'retry', 'cancel', 'remove', 'interrupt', 'move'] },
          title: { type: 'string' },
          prompt: { type: 'string' },
          model: { type: 'string' },
          effort: { type: 'string' },
          cwd: { type: 'string' },
          note: { type: 'string' },
          group: { type: 'string' },
          ownedPaths: { type: 'array', items: { type: 'string' } },
          position: { type: 'string', enum: ['first', 'back'] },
          interrupt: { type: 'boolean', description: 'For action=cancel: also interrupt the active thread (default true).' },
        },
        ['id', 'action'],
        async (args) => this.updateTask(args)
      ),
      def(
        'codex_orch_update_settings',
         'Change workspace config atomically. Supports orchestrator limits, pools, policyGroups, providerPolicyGroups with prefix or wildcard matching, defaultPolicyGroup, custom errorPolicy rules, and rejectScopeConflicts. config.json is canonical and guards read it immediately across processes.',
        {
          minRounds: { type: 'number' },
          maxFollowups: { type: 'number' },
          maxZeroRoundRetries: { type: 'number' },
          spawnGapMs: { type: 'number' },
          taskPromptHeader: { type: 'string' },
          sandbox: { type: 'string' },
          approvalPolicy: { type: 'string' },
          followupPrompt: { type: 'string' },
          resumePrompt: { type: 'string' },
          targets: { type: 'object' },
          limits: { type: 'object' },
          pools: { type: 'object' },
          policyGroups: { type: 'object' },
          providerPolicyGroups: { type: 'object' },
          defaultPolicyGroup: { type: 'string' },
          rejectScopeConflicts: { type: 'boolean' },
        },
        [],
        async (args) => this.updateSettings(args)
      ),
      def(
        'codex_orch_reset',
        'Clear orchestrator state parts (which: tasks|history|log|stats|all). Requires confirm=true. Active tasks must be cancelled first for tasks/all.',
        {
          which: { type: 'string', enum: ['tasks', 'history', 'log', 'stats', 'all'] },
          confirm: { type: 'boolean' },
        },
        ['confirm'],
        async (args) => this.reset(args)
      ),
    ];
  }
}

export function resolveStateFile() {
  return resolvePaths().stateFile;
}
