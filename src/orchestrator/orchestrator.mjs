import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getGuardConfig, evaluateModelPolicy } from '../guards.mjs';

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

const TERMINAL = new Set(['qualified', 'skipped', 'failed', 'cancelled']);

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
  };
}

export class Orchestrator {
  constructor({ client, callTool, stateFile, countRounds } = {}) {
    this.client = client;
    this.callTool = callTool;
    this.stateFile = stateFile || resolveStateFile();
    this._countRoundsOverride = countRounds || null;
    this._rolloutCache = new Map();
    this._lastSeq = 0;
    this._lastActionAt = 0;
    this._cooldown = {};
    this._loopAlive = false;
    this._loopPromise = null;
    this._saveTimer = null;
    this._chain = Promise.resolve();
    this.state = this._loadState();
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
      settings: defaultSettings(),
      tasks: [],
      stats: {},
      history: [],
      log: [],
      nextTaskId: 1,
    };
    const state = { ...base, ...(loaded || {}) };
    state.settings = { ...defaultSettings(), ...(state.settings || {}) };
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
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2));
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
      disk.settings = { ...defaultSettings(), ...(disk.settings || {}) };
      if (!Array.isArray(disk.tasks)) disk.tasks = [];
      if (!disk.stats || typeof disk.stats !== 'object') disk.stats = {};
      if (!Array.isArray(disk.history)) disk.history = [];
      if (!Array.isArray(disk.log)) disk.log = [];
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
    const cfg = getGuardConfig();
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
    const cfg = getGuardConfig();
    const override = this.state.settings.limits?.[provider];
    if (override !== undefined && override !== null && Number.isFinite(Number(override))) return Math.max(0, Math.trunc(Number(override)));
    const lower = String(provider).toLowerCase();
    for (const [prefix, cap] of Object.entries(cfg.modelConcurrencyLimits || {})) {
      if (String(prefix).toLowerCase() === lower) return Math.max(0, Number(cap) || 0);
    }
    return Math.max(1, Number(cfg.maxConcurrency) || 1);
  }

  _pools() {
    // Runtime settings.pools (set via updateSettings) fully replaces the env pools; an
    // empty object disables routing pools. Absent/undefined falls back to CODEX_MCP_MODEL_POOLS.
    const src = this.state.settings.pools !== undefined ? this.state.settings.pools : (getGuardConfig().modelPools || {});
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
    const cfg = getGuardConfig();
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
    const raw = this.state.settings.targets?.[provider];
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
    try {
      if (fs.existsSync(lockFile)) {
        let info = null;
        try { info = JSON.parse(fs.readFileSync(lockFile, 'utf8')); } catch {}
        if (info && info.pid && info.pid !== process.pid) {
          let alive = false;
          try { process.kill(info.pid, 0); alive = true; } catch {}
          if (alive) {
            this._lockHeldBy = info.pid;
            return false;
          }
        }
      }
      fs.mkdirSync(path.dirname(lockFile), { recursive: true });
      fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, startedAt: nowIso() }));
      this._lockFile = lockFile;
      this._lockHeldBy = null;
      return true;
    } catch {
      // If locking fails for filesystem reasons, run without a lock rather than not at all.
      return true;
    }
  }

  _releaseLock() {
    if (!this._lockFile) return;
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
    const cfg = getGuardConfig();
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
      const task = {
        id,
        title: String(raw.title || prompt.split('\n')[0].slice(0, 60)).trim(),
        prompt,
        model,
        provider: this.providerOf(model),
        effort: raw.effort ? String(raw.effort) : '',
        cwd,
        name: raw.name ? String(raw.name) : '',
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
        createdAt: nowIso(),
        updatedAt: nowIso(),
        startedAt: null,
        finishedAt: null,
      };
      this.state.tasks.push(task);
      added.push(task);
    }
    this._log(`added ${added.length} task(s): ${added.map((t) => `${t.id} ${t.title}`).join('; ').slice(0, 300)}`);
    this._save();
    return added.map((t) => ({ id: t.id, title: t.title, provider: t.provider, model: t.model, cwd: t.cwd }));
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
        const cfg = getGuardConfig();
        const pol = evaluateModelPolicy(String(args.model), cfg);
        if (!pol.allowed) throw new Error(`Model denied: ${pol.reason}`);
        task.model = String(args.model);
        task.provider = this.providerOf(task.model);
        // Explicit model override: forget any previous auto-routing spillover anchor.
        task.requestedModel = null;
      }
      if (args.effort !== undefined) task.effort = String(args.effort);
      if (args.cwd !== undefined) task.cwd = path.resolve(String(args.cwd));
      if (args.note !== undefined) task.note = String(args.note);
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
      task.finishedAt = null;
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
    const s = this.state.settings;
    const intIn = (v, min, max) => Math.min(max, Math.max(min, Math.trunc(Number(v))));
    if (patch.minRounds !== undefined) s.minRounds = intIn(patch.minRounds, 1, 100);
    if (patch.maxFollowups !== undefined) s.maxFollowups = intIn(patch.maxFollowups, 0, 50);
    if (patch.maxZeroRoundRetries !== undefined) s.maxZeroRoundRetries = intIn(patch.maxZeroRoundRetries, 1, 50);
    if (patch.spawnGapMs !== undefined) s.spawnGapMs = intIn(patch.spawnGapMs, 0, 600000);
    if (patch.taskPromptHeader !== undefined) s.taskPromptHeader = String(patch.taskPromptHeader || '');
    if (patch.sandbox !== undefined) s.sandbox = String(patch.sandbox || '');
    if (patch.approvalPolicy !== undefined) s.approvalPolicy = String(patch.approvalPolicy || '');
    if (patch.followupPrompt !== undefined) s.followupPrompt = String(patch.followupPrompt || '');
    if (patch.resumePrompt !== undefined) s.resumePrompt = String(patch.resumePrompt || '');
    // targets/limits replace the whole map (predictable for callers: pass {} to clear).
    if (patch.targets !== undefined) {
      if (!patch.targets || typeof patch.targets !== 'object' || Array.isArray(patch.targets)) throw new Error('targets must be an object: { "<provider prefix>": <max qualifying sessions> }');
      const out = {};
      for (const [k, v] of Object.entries(patch.targets)) {
        const n = Math.trunc(Number(v));
        if (!Number.isFinite(n) || n < 0) throw new Error(`invalid target for ${k}`);
        if (n > 0) out[k] = n;
      }
      s.targets = out;
    }
    if (patch.limits !== undefined) {
      if (!patch.limits || typeof patch.limits !== 'object' || Array.isArray(patch.limits)) throw new Error('limits must be an object: { "<provider prefix>": <concurrency cap> }');
      const out = {};
      for (const [k, v] of Object.entries(patch.limits)) {
        if (v === null || v === undefined || v === '') continue;
        const n = Math.trunc(Number(v));
        if (!Number.isFinite(n) || n < 0) throw new Error(`invalid limit for ${k}`);
        out[k] = n;
      }
      s.limits = out;
    }
    if (patch.pools !== undefined) {
      if (!patch.pools || typeof patch.pools !== 'object' || Array.isArray(patch.pools)) throw new Error('pools must be an object: { "<pool name>": ["modelA", "modelB"] }');
      const out = {};
      for (const [k, v] of Object.entries(patch.pools)) {
        if (v === null || v === undefined) continue;
        const list = (Array.isArray(v) ? v : String(v).split(/[|,]/)).map((m) => String(m).trim()).filter(Boolean);
        if (list.length) out[k] = [...new Set(list)];
      }
      s.pools = out;
    }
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

  getStatus({ includeTasks = true, logLines = 20, historyLines = 12, taskLimit = 200 } = {}) {
    this._refreshForRead();
    const cfg = getGuardConfig();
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
    const counts = { pending: 0, active: 0, qualified: 0, skipped: 0, failed: 0, cancelled: 0 };
    for (const t of this.state.tasks) counts[t.status] = (counts[t.status] || 0) + 1;
    const activeTasks = this._activeTasks().map((t) => ({
      id: t.id, title: t.title, provider: t.provider, model: t.model, cwd: t.cwd, threadId: t.threadId,
      turnActive: Boolean(t.turnActive), needsResume: Boolean(t.needsResume), followups: t.followups,
      rounds: t.rounds ? t.rounds.total : null, zeroRoundRetries: t.zeroRoundRetries, note: t.note || undefined,
    }));
    const out = {
      running: Boolean(this.state.running),
      loopActive: Boolean(this._loopAlive),
      lockHeldBy: this._lockHeldBy || null,
      stateFile: this.stateFile,
      settings: this.state.settings,
      guards: { maxConcurrency: cfg.maxConcurrency, modelConcurrencyLimits: cfg.modelConcurrencyLimits, blockedModelPatterns: cfg.blockedModelPatterns },
      pools: this._pools(),
      providers: perProvider,
      counts,
      activeTasks,
      pendingPreview: this._pendingTasks().slice(0, 10).map((t) => ({ id: t.id, title: t.title, model: t.model, provider: t.provider, cwd: t.cwd })),
      recentHistory: this.state.history.slice(-historyLines),
      log: this.state.log.slice(-logLines).map((l) => `${l.ts} ${l.msg}`),
    };
    if (includeTasks) {
      out.tasks = this.state.tasks.slice(0, taskLimit).map((t) => ({
        id: t.id, title: t.title, provider: t.provider, model: t.model, cwd: t.cwd, status: t.status,
        threadId: t.threadId, rounds: t.rounds ? t.rounds.total : null, followups: t.followups,
        qualifying: t.qualifying, note: t.note || undefined, lastError: t.lastError || undefined,
        finishedAt: t.finishedAt || undefined,
      }));
      if (this.state.tasks.length > taskLimit) out.tasksTruncated = this.state.tasks.length - taskLimit;
    }
    return out;
  }

  listTasks({ status, provider, limit = 50, offset = 0, includePrompt = false } = {}) {
    this._refreshForRead();
    let list = this.state.tasks;
    if (status) list = list.filter((t) => t.status === status);
    if (provider) list = list.filter((t) => t.provider === provider);
    const total = list.length;
    const page = list.slice(offset, offset + limit).map((t) => ({
      id: t.id, title: t.title, provider: t.provider, model: t.model, cwd: t.cwd, status: t.status,
      threadId: t.threadId, rounds: t.rounds ? t.rounds.total : null, followups: t.followups,
      qualifying: t.qualifying, note: t.note || undefined, lastError: t.lastError || undefined,
      createdAt: t.createdAt, updatedAt: t.updatedAt, finishedAt: t.finishedAt || undefined,
      ...(includePrompt ? { prompt: t.prompt } : {}),
    }));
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
    const gap = Math.max(0, this.state.settings.spawnGapMs ?? 3500);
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
      if (this._activeTasks().length >= getGuardConfig().maxConcurrency) break;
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
    const custom = this.state.settings.followupPrompt;
    if (custom && custom.trim()) return custom.replaceAll('{{title}}', task.title);
    return DEFAULT_FOLLOWUP_PROMPT(task.title);
  }

  _resumePrompt(task) {
    const custom = this.state.settings.resumePrompt;
    if (custom && custom.trim()) return custom.replaceAll('{{title}}', task.title);
    return DEFAULT_RESUME_PROMPT(task.title);
  }

  _composePrompt(task) {
    const header = this.state.settings.taskPromptHeader || '';
    return header ? `${header}\n\n${task.prompt}` : task.prompt;
  }

  /**
   * One scheduling pass: resume waiting tasks, then fill free provider slots
   * from the pending queue. Safe to call directly (tests) or from the loop.
   */
  async tick() {
    // Pick up mutations made by other MCP server processes (tool calls) since our last save.
    this._syncFromDiskIfChanged();
    const cfg = getGuardConfig();
    const now = Date.now();
    let changed = false;

    // 1) resume active tasks whose thread was interrupted (same threadId)
    for (const task of this._activeTasks()) {
      if (!task.needsResume || task.turnActive) continue;
      if (!this.state.running) continue;
      const provider = task.provider;
      if ((this._cooldown[provider] || 0) > now) continue;
      if (now - this._lastActionAt < (this.state.settings.spawnGapMs ?? 3500)) break;
      if (!task.threadId) { task.status = 'pending'; task.needsResume = false; changed = true; continue; }
      const prompt = task.followups > 0 ? this._followupPrompt(task) : this._resumePrompt(task);
      this._lastActionAt = Date.now();
      try {
        await this.callTool('codex_send_turn', { threadId: task.threadId, prompt, wait: false, force: true });
        task.turnActive = true;
        task.needsResume = false;
        task.updatedAt = nowIso();
        task.note = '';
        this._log(`resume ${task.id} '${task.title}' -> ${task.threadId} followups=${task.followups}`);
        changed = true;
        break;
      } catch (err) {
        const msg = String(err?.message || err);
        if (/invalid_vault_reference|invalid vault/i.test(msg)) {
          this._log(`dead thread ${task.id} '${task.title}' thread=${task.threadId}: history invalid on key -> new thread`);
          task.threadId = null;
          task.turnActive = false;
          task.needsResume = false;
          task.followups = 0;
          task.status = 'pending';
          task.note = 'history invalid after key change; will spawn a fresh thread';
        } else if (/concurrency cap/i.test(msg)) {
          this._cooldown[provider] = Date.now() + 8000;
        } else if (/externally active|likely active/i.test(msg)) {
          this._cooldown[provider] = Date.now() + 15000;
        } else {
          this._cooldown[provider] = Date.now() + 10000;
          task.note = `resume failed: ${msg.slice(0, 160)}`;
          this._log(`resume failed ${task.id}: ${msg.slice(0, 200)}`);
        }
        changed = true;
        break;
      }
    }

    // 2) fill free slots from the pending queue (auto-routing: a task whose own provider
    // is full spills over to another model of the same routing pool that has a free slot)
    for (const task of this._pendingTasks()) {
      if (!this.state.running) break;
      if (Date.now() - this._lastActionAt < (this.state.settings.spawnGapMs ?? 3500)) break;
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
          ...(this.state.settings.sandbox ? { sandbox: this.state.settings.sandbox } : {}),
          ...(this.state.settings.approvalPolicy ? { approvalPolicy: this.state.settings.approvalPolicy } : {}),
          wait: false,
        });
        const threadId = res?.threadId;
        if (!threadId) throw new Error('codex_spawn_thread returned no threadId');
        task.threadId = threadId;
        task.status = 'active';
        task.turnActive = true;
        task.needsResume = false;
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
        const msg = String(err?.message || err).slice(0, 300);
        task.lastError = msg;
        task.spawnFailures = (task.spawnFailures || 0) + 1;
        task.updatedAt = nowIso();
        this._log(`spawn failed ${task.id} '${task.title}': ${msg}`);
        if (/concurrency cap/i.test(msg)) {
          this._cooldown[provider] = Date.now() + 8000;
        } else if (/model denied|blocked by/i.test(msg)) {
          task.status = 'failed';
          task.finishedAt = nowIso();
          task.note = msg;
          this._stats(provider).failed += 1;
        } else {
          this._cooldown[provider] = Date.now() + 15000;
          if (task.spawnFailures >= 3) {
            task.status = 'failed';
            task.finishedAt = nowIso();
            task.note = `spawn failed 3 times: ${msg}`;
            this._stats(provider).failed += 1;
          }
        }
        changed = true;
        break;
      }
    }

    if (changed) this._save();
  }

  async onTurnCompleted(ev) {
    this._syncFromDiskIfChanged();
    const threadId = ev?.threadId;
    const task = this._findActiveByThread(threadId);
    if (!task || !task.turnActive) return;
    // Give the rollout file a moment to flush before counting rounds.
    await sleep(500);
    const rounds = this.countRounds(threadId);
    const status = ev?.data?.status || 'unknown';
    const err = this._extractError(ev, rounds);
    const provider = task.provider;
    const settings = this.state.settings;
    task.turnActive = false;
    task.rounds = { total: rounds.total, assistant: rounds.assistant, calls: rounds.calls };
    task.lastError = status === 'completed' ? null : (err || status);
    task.updatedAt = nowIso();
    this._providerErrorStreak = this._providerErrorStreak || {};

    if (status === 'completed') {
      this._providerErrorStreak[provider] = 0;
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

    // failed / interrupted
    if (/invalid_vault_reference|invalid vault|历史消息引用无效/i.test(err)) {
      this._log(`dead thread ${task.id} '${task.title}' thread=${threadId}: history invalid on key -> new thread`);
      task.threadId = null;
      task.needsResume = false;
      task.followups = 0;
      task.status = 'pending';
      task.note = 'history invalid after key change; will spawn a fresh thread';
      this._save();
      return;
    }

    const is429 = /429|Too Many Requests|rate limit/i.test(err) || /429|Too Many Requests/i.test(rounds.lastErr || '');
    if (rounds.total > 0) {
      // Session got going: it MUST be continued in the same thread until it qualifies.
      task.needsResume = true;
      let delay = 10000;
      if (is429) {
        this._providerErrorStreak[provider] = (this._providerErrorStreak[provider] || 0) + 1;
        delay = Math.min(30000 * this._providerErrorStreak[provider], 300000);
      }
      this._cooldown[provider] = Date.now() + delay;
      task.note = `turn ${status}; will resume same thread in ${Math.round(delay / 1000)}s`;
      this._log(`continue ${task.id} '${task.title}' status=${status} rounds=${rounds.total} err='${err.slice(0, 100)}' -> resume in ${Math.round(delay / 1000)}s`);
    } else {
      // Never got going (0 rounds): replace with a fresh thread, bounded.
      task.zeroRoundRetries = (task.zeroRoundRetries || 0) + 1;
      let delay = 10000;
      if (is429) {
        this._providerErrorStreak[provider] = (this._providerErrorStreak[provider] || 0) + 1;
        delay = Math.min(45000 * this._providerErrorStreak[provider], 300000);
      }
      this._cooldown[provider] = Date.now() + delay;
      this._stats(provider).failed += 1;
      if (task.zeroRoundRetries >= settings.maxZeroRoundRetries) {
        task.status = 'skipped';
        task.finishedAt = nowIso();
        task.threadId = null;
        task.note = `skipped after ${task.zeroRoundRetries} zero-round failures (last: ${status}: ${err.slice(0, 120)})`;
        this._log(`giveup ${task.id} '${task.title}': ${task.note}`);
      } else {
        task.status = 'pending';
        task.threadId = null;
        task.note = `0-round failure (${status}); retry ${task.zeroRoundRetries}/${settings.maxZeroRoundRetries} in ${Math.round(delay / 1000)}s`;
        this._log(`retry ${task.id} '${task.title}' status=${status} rounds=0 err='${err.slice(0, 100)}' attempt=${task.zeroRoundRetries} cooldown=${Math.round(delay / 1000)}s`);
      }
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
        'Show async orchestration state: running flag, per-provider caps/targets/qualifying stats, active tasks (threadId, rounds, followups), pending preview, recent history and log. Orchestrator runs inside the MCP server and auto-fills slots from the task queue.',
        {
          includeTasks: { type: 'boolean', description: 'Include the task list (default true).' },
          logLines: { type: 'number', description: 'How many recent log lines to return (default 20).' },
          historyLines: { type: 'number', description: 'How many history entries to return (default 12).' },
          taskLimit: { type: 'number', description: 'Max tasks listed (default 200).' },
        },
        [],
        async (args) => this.getStatus({
          includeTasks: args.includeTasks !== false,
          logLines: args.logLines ?? 20,
          historyLines: args.historyLines ?? 12,
          taskLimit: args.taskLimit ?? 200,
        })
      ),
      def(
        'codex_orch_add_tasks',
        'Append tasks to the async orchestrator queue. Each task: {title, prompt, model?, effort?, cwd?, name?}. model can be a concrete model id, "pool:<name>" (auto-route to whichever provider of that routing pool has a free concurrency slot) or "auto" (any pool). Tasks pinned to a pool member spill over to the other free pool members when their own provider is full; routing is decided at spawn time only. Tasks run one turn at a time per slot; a started session is always carried to >= minRounds in the same thread before the next task in that provider pool starts.',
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
          return { added, running: Boolean(this.state.running), ...(started ? { status: { providers: started.providers, counts: started.counts } } : {}) };
        }
      ),
      def(
        'codex_orch_list_tasks',
        'List orchestrator tasks with status, threadId, rounds, followups and notes. Filter by status/provider and paginate.',
        {
          status: { type: 'string', enum: ['pending', 'active', 'qualified', 'skipped', 'failed', 'cancelled'] },
          provider: { type: 'string', description: 'Provider prefix, e.g. provider-a/' },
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
        'Inspect/modify a queued or finished orchestrator task: action=update (edit title/prompt/model/effort/cwd/note for non-active tasks), retry (requeue skipped/failed/cancelled/qualified as pending), cancel (mark cancelled and interrupt its thread), remove (delete non-active task), interrupt (interrupt the active turn), move (position first|back for pending tasks).',
        {
          id: { type: 'string' },
          action: { type: 'string', enum: ['update', 'retry', 'cancel', 'remove', 'interrupt', 'move'] },
          title: { type: 'string' },
          prompt: { type: 'string' },
          model: { type: 'string' },
          effort: { type: 'string' },
          cwd: { type: 'string' },
          note: { type: 'string' },
          position: { type: 'string', enum: ['first', 'back'] },
          interrupt: { type: 'boolean', description: 'For action=cancel: also interrupt the active thread (default true).' },
        },
        ['id', 'action'],
        async (args) => this.updateTask(args)
      ),
      def(
        'codex_orch_update_settings',
        'Change orchestrator rules at runtime: minRounds, maxFollowups, maxZeroRoundRetries, spawnGapMs, taskPromptHeader, sandbox, approvalPolicy, followupPrompt/resumePrompt (supports {{title}}), targets ({provider: max qualifying sessions; 0 clears}), limits ({provider: concurrency cap override; null clears}), pools ({pool name: [model ids]} auto-routing pools; replaces the whole map, {} clears).',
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
  if (process.env.CODEX_MCP_ORCH_STATE && process.env.CODEX_MCP_ORCH_STATE.trim()) {
    return path.resolve(process.env.CODEX_MCP_ORCH_STATE.trim());
  }
  const cfg = getGuardConfig();
  return path.join(cfg.workspaceRoot, '.codex-orchestrator', 'state.json');
}
