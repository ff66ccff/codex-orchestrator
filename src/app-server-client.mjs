import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { getGuardConfig } from './guards.mjs';

function findCodexExecutable() {
  if (process.env.CODEX_BIN && fs.existsSync(process.env.CODEX_BIN)) {
    return { command: process.env.CODEX_BIN, baseArgs: [] };
  }

  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    const npmExe = path.join(
      appData,
      'npm',
      'node_modules',
      '@openai',
      'codex',
      'node_modules',
      '@openai',
      'codex-win32-x64',
      'vendor',
      'x86_64-pc-windows-msvc',
      'bin',
      'codex.exe'
    );
    if (fs.existsSync(npmExe)) return { command: npmExe, baseArgs: [] };

    const npmJs = path.join(appData, 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    if (fs.existsSync(npmJs)) return { command: process.execPath, baseArgs: [npmJs] };

    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const desktopBinDir = path.join(localAppData, 'OpenAI', 'Codex', 'bin');
    if (fs.existsSync(desktopBinDir)) {
      const entries = fs.readdirSync(desktopBinDir, { withFileTypes: true }).filter((d) => d.isDirectory());
      for (const entry of entries) {
        const candidate = path.join(desktopBinDir, entry.name, 'codex.exe');
        if (fs.existsSync(candidate)) return { command: candidate, baseArgs: [] };
      }
    }
    return { command: 'codex.cmd', baseArgs: [] };
  }

  return { command: 'codex', baseArgs: [] };
}

function truncate(str, max) {
  if (typeof str !== 'string') return str;
  if (str.length <= max) return str;
  return str.slice(0, max) + `\n... [truncated ${str.length - max} chars]`;
}

function killProcessTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 5000,
      });
    } catch {
      try { process.kill(pid, 'SIGKILL'); } catch {}
    }
  } else {
    try { process.kill(pid, 'SIGTERM'); } catch {}
  }
}

export class CodexAppServerClient {
  constructor() {
    this.child = null;
    this.rl = null;
    this.startPromise = null;
    this.startedAt = null;
    this.serverInfo = null;
    this.codexResolved = null;
    this.nextId = 1;
    this.pending = new Map();
    this.stderrLines = [];
    this.events = [];
    this.seq = 0;
    this.waiters = new Set();
    this.threads = new Map();
  }

  isRunning() {
    return Boolean(this.child && this.child.exitCode === null && !this.child.killed);
  }

  getStatus() {
    const managed = [...this.threads.values()];
    const activeTurns = this.getActiveTurns();
    return {
      running: this.isRunning(),
      pid: this.child?.pid ?? null,
      codexExecutable: this.codexResolved?.command ?? null,
      startedAt: this.startedAt,
      serverInfo: this.serverInfo,
      latestSeq: this.seq,
      bufferedEvents: this.events.length,
      managedThreadCount: managed.length,
      activeTurnCount: activeTurns.length,
      activeTurns,
      stderrTail: this.stderrLines.slice(-20),
    };
  }

  getManagedThreadIds() {
    return new Set(this.threads.keys());
  }

  getActiveTurns() {
    const out = [];
    for (const t of this.threads.values()) {
      if (t.activeTurnId) {
        out.push({
          threadId: t.id,
          name: t.name,
          model: t.model,
          turnId: t.activeTurnId,
          status: t.status,
          updatedAt: t.updatedAt,
        });
      }
    }
    return out;
  }

  getManagedThread(threadId) {
    return this.threads.get(threadId) || null;
  }

  listManagedThreads() {
    return [...this.threads.values()].sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  }

  ensureThreadEntry(threadId, patch = {}) {
    let entry = this.threads.get(threadId);
    if (!entry) {
      entry = {
        id: threadId,
        name: null,
        model: null,
        modelProvider: null,
        reasoningEffort: null,
        cwd: null,
        sandbox: null,
        approvalPolicy: null,
        ephemeral: false,
        status: 'unknown',
        activeTurnId: null,
        lastTurnId: null,
        lastTurnStatus: null,
        lastAgentMessage: null,
        lastError: null,
        tokenUsage: null,
        itemCount: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        recentItems: [],
      };
      this.threads.set(threadId, entry);
    }
    Object.assign(entry, Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)));
    entry.updatedAt = new Date().toISOString();
    return entry;
  }

  pushEvent(type, threadId, data) {
    const { maxEvents } = getGuardConfig();
    this.seq += 1;
    const evt = {
      seq: this.seq,
      ts: new Date().toISOString(),
      type,
      threadId: threadId || null,
      data,
    };
    this.events.push(evt);
    if (this.events.length > maxEvents) {
      this.events.splice(0, this.events.length - maxEvents);
    }
    for (const waiter of [...this.waiters]) {
      waiter.check();
    }
    return evt;
  }

  async ensureStarted() {
    if (this.isRunning() && this.serverInfo) return;
    if (this.startPromise) return this.startPromise;

    this.startPromise = this._start().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  async _start() {
    const cfg = getGuardConfig();
    const resolved = findCodexExecutable();
    this.codexResolved = resolved;
    const args = [...resolved.baseArgs, 'app-server', '--listen', 'stdio://'];

    const workspaceCwd =
      cfg.workspaceRoot && fs.existsSync(cfg.workspaceRoot) ? cfg.workspaceRoot : process.cwd();
    const child = spawn(resolved.command, args, {
      cwd: workspaceCwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env },
    });
    this.child = child;
    this.startedAt = new Date().toISOString();
    this.stderrLines = [];

    child.stderr.on('data', (chunk) => {
      const lines = chunk.toString('utf8').split(/\r?\n/).filter(Boolean);
      for (const line of lines) {
        this.stderrLines.push(line.slice(0, 600));
        if (this.stderrLines.length > cfg.maxStderrLines) {
          this.stderrLines.splice(0, this.stderrLines.length - cfg.maxStderrLines);
        }
      }
    });

    const rl = readline.createInterface({ input: child.stdout });
    this.rl = rl;
    rl.on('line', (line) => this._handleLine(line));

    child.on('exit', (code, signal) => {
      const err = new Error(`codex app-server exited (code=${code}, signal=${signal})`);
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer);
        reject(err);
      }
      this.pending.clear();
      this.serverInfo = null;
      this.child = null;
      this.rl = null;
      for (const t of this.threads.values()) {
        if (t.activeTurnId) {
          t.lastTurnStatus = 'serverExited';
          t.activeTurnId = null;
          t.status = 'disconnected';
        }
      }
      this.pushEvent('server/exit', null, { code, signal });
    });

    child.on('error', (err) => {
      this.pushEvent('server/error', null, { message: err.message });
    });

    const initResult = await this._rawRequest('initialize', {
      clientInfo: { name: 'codex-orchestrator-mcp', version: '1.0.0' },
      capabilities: { experimentalApi: cfg.experimentalApi },
    }, cfg.initTimeoutMs);
    this.serverInfo = initResult;
    this._notify('initialized', {});
    this.pushEvent('server/started', null, { pid: child.pid, codexHome: initResult?.codexHome || null });
  }

  _notify(method, params) {
    if (!this.isRunning()) throw new Error('codex app-server is not running');
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  _sendResponse(id, result) {
    if (!this.isRunning()) return;
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
  }

  _sendError(id, code, message) {
    if (!this.isRunning()) return;
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n');
  }

  _rawRequest(method, params, timeoutMs) {
    if (!this.isRunning()) {
      return Promise.reject(new Error('codex app-server is not running'));
    }
    const effectiveTimeout = timeoutMs ?? getGuardConfig().rpcTimeoutMs;
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`app-server RPC timeout after ${effectiveTimeout}ms: ${method}`));
      }, effectiveTimeout);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  async request(method, params = {}, timeoutMs) {
    await this.ensureStarted();
    return this._rawRequest(method, params, timeoutMs ?? getGuardConfig().rpcTimeoutMs);
  }

  _handleLine(line) {
    if (!line || !line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      this.stderrLines.push(`[non-json stdout] ${line.slice(0, 300)}`);
      return;
    }

    // Response to our request
    if (msg.id !== undefined && !msg.method) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        const detail = msg.error.data ? ` (${JSON.stringify(msg.error.data).slice(0, 300)})` : '';
        entry.reject(new Error(`RPC ${msg.error.code}: ${msg.error.message}${detail}`));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    // Server -> client request (prevent deadlocks)
    if (msg.id !== undefined && msg.method) {
      this._handleServerRequest(msg.id, msg.method, msg.params);
      return;
    }

    // Notification
    if (msg.method) {
      this._handleNotification(msg.method, msg.params || {});
    }
  }

  _handleServerRequest(id, method, params) {
    this.pushEvent('server/request', params?.threadId || null, { method, params: truncate(JSON.stringify(params || {}), 600) });
    if (
      method === 'item/commandExecution/requestApproval' ||
      method === 'item/fileChange/requestApproval' ||
      method === 'applyPatchApproval' ||
      method === 'execCommandApproval'
    ) {
      this._sendResponse(id, { decision: 'decline' });
      return;
    }
    if (method === 'item/permissions/requestApproval') {
      this._sendResponse(id, { permissions: {}, scope: 'turn' });
      return;
    }
    if (method === 'mcpServer/elicitation/request') {
      this._sendResponse(id, { action: 'decline' });
      return;
    }
    this._sendError(id, -32601, `Non-interactive MCP orchestrator cannot handle server request: ${method}`);
  }

  _handleNotification(method, params) {
    const cfg = getGuardConfig();
    const threadId = params.threadId || params.thread?.id || null;

    if (
      method === 'item/agentMessage/delta' ||
      method === 'item/reasoning/textDelta' ||
      method === 'item/reasoning/summaryTextDelta' ||
      method === 'item/commandExecution/outputDelta' ||
      method === 'item/fileChange/outputDelta'
    ) {
      // High-frequency streaming deltas are intentionally not buffered in the ring buffer to keep wait_events clean.
      return;
    }

    if (method === 'thread/started' && params.thread) {
      const t = params.thread;
      this.ensureThreadEntry(t.id, {
        name: t.name || undefined,
        model: t.model || undefined,
        modelProvider: t.modelProvider || undefined,
        reasoningEffort: t.reasoningEffort || undefined,
        cwd: t.cwd || undefined,
        ephemeral: Boolean(t.ephemeral),
        status: t.status?.type || 'idle',
      });
      this.pushEvent(method, t.id, { model: t.model, cwd: t.cwd, ephemeral: t.ephemeral });
      return;
    }

    if (method === 'thread/status/changed' && threadId) {
      const status = params.status?.type || 'unknown';
      this.ensureThreadEntry(threadId, { status });
      this.pushEvent(method, threadId, { status, activeFlags: params.status?.activeFlags || [] });
      return;
    }

    if (method === 'thread/name/updated' && threadId) {
      this.ensureThreadEntry(threadId, { name: params.threadName ?? params.name ?? null });
      this.pushEvent(method, threadId, { name: params.threadName ?? params.name ?? null });
      return;
    }

    if (method === 'thread/tokenUsage/updated' && threadId) {
      this.ensureThreadEntry(threadId, { tokenUsage: params.tokenUsage || params });
      return;
    }

    if (method === 'turn/started' && threadId) {
      const turnId = params.turn?.id || null;
      this.ensureThreadEntry(threadId, {
        activeTurnId: turnId,
        lastTurnId: turnId,
        lastTurnStatus: 'inProgress',
        status: 'active',
        lastError: null,
      });
      this.pushEvent(method, threadId, { turnId, status: params.turn?.status || 'inProgress' });
      return;
    }

    if (method === 'item/completed' && threadId && params.item) {
      const item = params.item;
      const entry = this.ensureThreadEntry(threadId);
      entry.itemCount += 1;
      const summary = { type: item.type, id: item.id };
      if (item.type === 'agentMessage') {
        const text = typeof item.text === 'string' ? item.text : '';
        entry.lastAgentMessage = truncate(text, cfg.maxTextStore);
        summary.phase = item.phase || null;
        summary.text = truncate(text, cfg.maxTextEvent);
      } else if (item.type === 'commandExecution') {
        summary.command = truncate(String(item.command || ''), 300);
        summary.exitCode = item.exitCode ?? null;
        summary.status = item.status || null;
      } else if (item.type === 'fileChange') {
        summary.status = item.status || null;
        summary.changes = Array.isArray(item.changes) ? item.changes.map((c) => c.path).slice(0, 10) : [];
      }
      entry.recentItems.push(summary);
      if (entry.recentItems.length > 30) entry.recentItems.splice(0, entry.recentItems.length - 30);
      this.pushEvent(method, threadId, summary);
      return;
    }

    if (method === 'turn/completed' && threadId) {
      const turn = params.turn || {};
      const items = Array.isArray(turn.items) ? turn.items : [];
      const lastMsgItem = [...items].reverse().find((it) => it && it.type === 'agentMessage');
      const entry = this.ensureThreadEntry(threadId, {
        activeTurnId: null,
        lastTurnId: turn.id || undefined,
        lastTurnStatus: turn.status || 'completed',
        status: 'idle',
        lastError: turn.error || null,
        ...(lastMsgItem ? { lastAgentMessage: truncate(String(lastMsgItem.text || ''), cfg.maxTextStore) } : {}),
      });
      this.pushEvent(method, threadId, {
        turnId: turn.id || null,
        status: turn.status || 'completed',
        durationMs: turn.durationMs ?? null,
        error: turn.error || null,
        finalMessage: entry.lastAgentMessage ? truncate(entry.lastAgentMessage, cfg.maxTextEvent) : null,
      });
      return;
    }

    if (method === 'error') {
      if (threadId) this.ensureThreadEntry(threadId, { lastError: params.error || params });
      this.pushEvent(method, threadId, {
        message: params.error?.message || params.message || JSON.stringify(params).slice(0, 500),
        willRetry: params.willRetry ?? false,
      });
      return;
    }

    if (
      method === 'thread/archived' ||
      method === 'thread/unarchived' ||
      method === 'thread/deleted' ||
      method === 'thread/compacted' ||
      method === 'thread/closed' ||
      method === 'thread/queue/changed' ||
      method === 'thread/goal/updated' ||
      method === 'thread/goal/cleared'
    ) {
      if (method === 'thread/deleted' && threadId) {
        this.threads.delete(threadId);
      }
      this.pushEvent(method, threadId, params);
    }
  }

  waitForEvents({ sinceSeq = 0, threadIds = null, eventTypes = null, waitForTurnComplete = false, timeoutMs } = {}) {
    const cfg = getGuardConfig();
    const idSet = Array.isArray(threadIds) && threadIds.length ? new Set(threadIds) : null;
    const typeSet = waitForTurnComplete
      ? new Set(['turn/completed', 'error', 'server/exit'])
      : Array.isArray(eventTypes) && eventTypes.length
        ? new Set(eventTypes)
        : null;

    const match = () => this.events.filter((e) => {
      if (e.seq <= sinceSeq) return false;
      if (idSet && e.threadId && !idSet.has(e.threadId) && e.type !== 'server/exit') return false;
      if (idSet && !e.threadId && e.type !== 'server/exit') return false;
      if (typeSet && !typeSet.has(e.type)) return false;
      return true;
    });

    const immediate = match();
    if (immediate.length > 0) {
      return Promise.resolve({
        latestSeq: this.seq,
        timedOut: false,
        events: immediate.slice(0, 50),
        activeTurns: this.getActiveTurns(),
      });
    }

    const boundedTimeout = Math.min(cfg.maxEventWaitMs, Math.max(500, Number(timeoutMs ?? cfg.defaultEventWaitMs)));
    return new Promise((resolve) => {
      const finish = (timedOut) => {
        clearTimeout(timer);
        this.waiters.delete(waiter);
        resolve({
          latestSeq: this.seq,
          timedOut,
          events: match().slice(0, 50),
          activeTurns: this.getActiveTurns(),
        });
      };
      const waiter = {
        check: () => {
          if (match().length > 0) finish(false);
        },
      };
      const timer = setTimeout(() => finish(true), boundedTimeout);
      this.waiters.add(waiter);
    });
  }

  async waitForTurn(threadId, turnId, timeoutMs) {
    const cfg = getGuardConfig();
    const boundedTimeout = Math.min(cfg.maxTurnWaitMs, Math.max(1000, Number(timeoutMs ?? cfg.defaultTurnWaitMs)));
    const deadline = Date.now() + boundedTimeout;
    const baseline = this.events.findLast(
      (e) => e.type === 'turn/completed' && e.threadId === threadId && (!turnId || e.data?.turnId === turnId)
    );
    if (baseline) {
      const entry = this.getManagedThread(threadId);
      return {
        completed: true,
        timedOut: false,
        status: baseline.data?.status || 'completed',
        durationMs: baseline.data?.durationMs ?? null,
        error: baseline.data?.error || null,
        finalMessage: entry?.lastAgentMessage ?? baseline.data?.finalMessage ?? null,
        tokenUsage: entry?.tokenUsage || null,
      };
    }

    while (Date.now() < deadline) {
      const remaining = Math.max(500, deadline - Date.now());
      const res = await this.waitForEvents({
        sinceSeq: this.events.findLast(
          (e) => e.type === 'turn/started' && e.threadId === threadId && (!turnId || e.data?.turnId === turnId)
        )?.seq || 0,
        threadIds: [threadId],
        eventTypes: ['turn/completed', 'server/exit'],
        timeoutMs: Math.min(remaining, cfg.defaultEventWaitMs),
      });
      const hit = res.events.find(
        (e) => (e.type === 'turn/completed' && (!turnId || e.data?.turnId === turnId)) || e.type === 'server/exit'
      );
      if (hit) {
        const entry = this.getManagedThread(threadId);
        return {
          completed: hit.type === 'turn/completed',
          timedOut: false,
          status: hit.type === 'server/exit' ? 'serverExited' : (hit.data?.status || 'completed'),
          durationMs: hit.data?.durationMs ?? null,
          error: hit.data?.error || null,
          finalMessage: entry?.lastAgentMessage ?? hit.data?.finalMessage ?? null,
          tokenUsage: entry?.tokenUsage || null,
        };
      }
    }

    const entry = this.getManagedThread(threadId);
    return {
      completed: false,
      timedOut: true,
      status: entry?.status || 'inProgress',
      activeTurnId: entry?.activeTurnId || turnId || null,
      latestSeq: this.seq,
    };
  }

  close() {
    const child = this.child;
    if (!child) return;
    const pid = child.pid;
    try { child.stdin.end(); } catch {}
    try { this.rl?.close(); } catch {}
    killProcessTree(pid);
    this.child = null;
    this.rl = null;
    this.serverInfo = null;
  }

  async restart() {
    this.close();
    this.threads.clear();
    await this.ensureStarted();
    return this.getStatus();
  }
}
