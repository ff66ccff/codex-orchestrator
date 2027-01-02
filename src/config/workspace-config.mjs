import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  buildGuardsFromEnv,
  cloneConfigValue,
  createDefaultConfig,
  isPlainObject,
  normalizeConfig,
} from './schema.mjs';

const configCache = new Map();
const DEFAULT_LOCK_TIMEOUT_MS = 5000;
const STALE_LOCK_TIMEOUT_MS = 10000;

function envValue(env, name) {
  const value = env?.[name];
  return value === undefined || value === null ? '' : String(value).trim();
}

function setLoadError(config, message) {
  Object.defineProperty(config, '_loadError', {
    configurable: true,
    enumerable: false,
    value: String(message),
    writable: false,
  });
  return config;
}

function cloneForReturn(config, loadError = config?._loadError) {
  const copy = cloneConfigValue(config) || {};
  if (loadError) setLoadError(copy, loadError);
  return copy;
}

function fileStat(filename) {
  try {
    return fs.statSync(filename);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

function sleepSync(milliseconds) {
  if (milliseconds <= 0) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
  } catch {
    const end = Date.now() + milliseconds;
    while (Date.now() < end) {}
  }
}

function acquireLock(lockFile, timeoutMs = DEFAULT_LOCK_TIMEOUT_MS) {
  const startedAt = Date.now();
  for (;;) {
    try {
      const descriptor = fs.openSync(lockFile, 'wx');
      try {
        fs.writeSync(descriptor, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
      } catch {}
      return descriptor;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      try {
        const lockStat = fs.statSync(lockFile);
        if (Date.now() - lockStat.mtimeMs > STALE_LOCK_TIMEOUT_MS) {
          fs.unlinkSync(lockFile);
          continue;
        }
      } catch (statError) {
        if (statError?.code === 'ENOENT') continue;
      }
      if (Date.now() - startedAt >= timeoutMs) {
        throw new Error(`Timed out acquiring configuration lock: ${lockFile}`);
      }
      sleepSync(Math.min(25, Math.max(1, timeoutMs - (Date.now() - startedAt))));
    }
  }
}

function withLock(paths, callback, lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS) {
  fs.mkdirSync(path.dirname(paths.lockFile), { recursive: true });
  const descriptor = acquireLock(paths.lockFile, lockTimeoutMs);
  try {
    return callback();
  } finally {
    try { fs.closeSync(descriptor); } catch {}
    try { fs.unlinkSync(paths.lockFile); } catch {}
  }
}

function writeConfigLocked(config, paths) {
  const normalized = normalizeConfig(config);
  fs.mkdirSync(path.dirname(paths.configFile), { recursive: true });
  const temporaryFile = `${paths.configFile}.tmp-${process.pid}-${randomUUID()}`;
  try {
    fs.writeFileSync(temporaryFile, `${JSON.stringify(normalized, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(temporaryFile, paths.configFile);
  } finally {
    try { fs.unlinkSync(temporaryFile); } catch {}
  }
  const stat = fileStat(paths.configFile);
  configCache.set(paths.configFile, {
    mtimeMs: stat?.mtimeMs ?? null,
    ctimeMs: stat?.ctimeMs ?? null,
    size: stat?.size ?? null,
    config: normalized,
    loadError: null,
  });
  return normalized;
}

function readConfigFile(filename) {
  const raw = fs.readFileSync(filename, 'utf8');
  const parsed = JSON.parse(raw);
  if (!isPlainObject(parsed)) throw new Error('configuration JSON must contain an object');
  return normalizeConfig(parsed);
}

function readLegacySettings(filename) {
  try {
    if (!fileStat(filename)) return null;
    const parsed = JSON.parse(fs.readFileSync(filename, 'utf8'));
    return isPlainObject(parsed?.settings) ? parsed.settings : null;
  } catch {
    return null;
  }
}

function migrateLegacyState(config, stateFile) {
  const settings = readLegacySettings(stateFile);
  if (!settings) return normalizeConfig(config);
  const migrated = cloneConfigValue(config);
  const orchestratorKeys = [
    'minRounds',
    'maxFollowups',
    'maxZeroRoundRetries',
    'spawnGapMs',
    'taskPromptHeader',
    'sandbox',
    'approvalPolicy',
    'followupPrompt',
    'resumePrompt',
    'targets',
  ];
  for (const key of orchestratorKeys) {
    if (settings[key] !== undefined) migrated.orchestrator[key] = cloneConfigValue(settings[key]);
  }
  if (isPlainObject(settings.limits)) {
    migrated.guards.modelConcurrencyLimits = {
      ...migrated.guards.modelConcurrencyLimits,
      ...settings.limits,
    };
  }
  if (settings.pools !== undefined) migrated.guards.modelPools = cloneConfigValue(settings.pools);
  return normalizeConfig(migrated);
}

function buildConfigWithLegacy(env, paths) {
  return migrateLegacyState(buildConfigFromEnv(env), paths.stateFile);
}

function readExistingConfig(paths, env, { allowFallback = false } = {}) {
  if (!fileStat(paths.configFile)) return { exists: false, config: buildConfigWithLegacy(env, paths), loadError: null };
  try {
    return { exists: true, config: readConfigFile(paths.configFile), loadError: null };
  } catch (error) {
    if (!allowFallback) throw error;
    const loadError = error?.message || String(error);
    return { exists: true, config: buildConfigFromEnv(env), loadError };
  }
}

/** Resolve the workspace root from an environment object without mutating it. */
export function resolveWorkspaceRoot(env = process.env) {
  return path.resolve(envValue(env, 'CODEX_MCP_WORKSPACE_ROOT') || process.cwd());
}

/** Resolve all workspace-scoped configuration and legacy state paths. */
export function resolvePaths({ env = process.env, workspaceRoot } = {}) {
  const root = workspaceRoot === undefined || workspaceRoot === null || String(workspaceRoot).trim() === ''
    ? resolveWorkspaceRoot(env)
    : path.resolve(String(workspaceRoot));
  const configuredFile = envValue(env, 'CODEX_MCP_CONFIG');
  const configFile = configuredFile
    ? path.resolve(configuredFile)
    : path.join(root, '.codex-orchestrator', 'config.json');
  const configuredState = envValue(env, 'CODEX_MCP_ORCH_STATE');
  const stateFile = configuredState
    ? path.resolve(configuredState)
    : path.join(path.dirname(configFile), 'state.json');
  return {
    workspaceRoot: root,
    configFile,
    stateFile,
    lockFile: `${configFile}.flock`,
  };
}

/** Build a schema version 2 configuration from the current environment. */
export function buildConfigFromEnv(env = process.env) {
  const config = createDefaultConfig();
  config.guards = buildGuardsFromEnv(env);
  return normalizeConfig(config);
}

/** Load a workspace configuration, using the file mtime for cache invalidation. */
export function loadConfig({ env = process.env, workspaceRoot, reload = false } = {}) {
  const paths = resolvePaths({ env, workspaceRoot });
  const stat = fileStat(paths.configFile);
  if (!stat) return buildConfigFromEnv(env);
  const cached = configCache.get(paths.configFile);
  if (!reload && cached
    && cached.mtimeMs === stat.mtimeMs
    && cached.ctimeMs === stat.ctimeMs
    && cached.size === stat.size) {
    return cloneForReturn(cached.config, cached.loadError);
  }
  try {
    const config = readConfigFile(paths.configFile);
    configCache.set(paths.configFile, {
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      size: stat.size,
      config,
      loadError: null,
    });
    return cloneForReturn(config);
  } catch (error) {
    const loadError = error?.message || String(error);
    const fallback = buildConfigFromEnv(env);
    configCache.set(paths.configFile, {
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      size: stat.size,
      config: fallback,
      loadError,
    });
    return cloneForReturn(fallback, loadError);
  }
}

/** Ensure a workspace configuration exists, migrating a legacy state file once. */
export function ensureConfig({ env = process.env, workspaceRoot, migrateLegacy = true } = {}) {
  const paths = resolvePaths({ env, workspaceRoot });
  if (fileStat(paths.configFile)) return loadConfig({ env, workspaceRoot, reload: true });
  return withLock(paths, () => {
    if (fileStat(paths.configFile)) return loadConfig({ env, workspaceRoot, reload: true });
    const config = migrateLegacy
      ? buildConfigWithLegacy(env, paths)
      : buildConfigFromEnv(env);
    return cloneForReturn(writeConfigLocked(config, paths));
  });
}

/** Save a normalized configuration through a temporary file and atomic rename. */
export function saveConfig(config, { env = process.env, workspaceRoot, lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS } = {}) {
  const paths = resolvePaths({ env, workspaceRoot });
  return withLock(paths, () => cloneForReturn(writeConfigLocked(config, paths)), lockTimeoutMs);
}

/** Apply a synchronous mutation while holding the workspace configuration lock. */
export function updateConfig(mutator, { env = process.env, workspaceRoot, lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS } = {}) {
  if (typeof mutator !== 'function') throw new TypeError('updateConfig requires a mutator function');
  const paths = resolvePaths({ env, workspaceRoot });
  return withLock(paths, () => {
    const current = readExistingConfig(paths, env, { allowFallback: false });
    const draft = cloneConfigValue(current.config);
    const result = mutator(draft);
    if (result && typeof result.then === 'function') throw new TypeError('updateConfig mutators must be synchronous');
    const candidate = result === undefined ? draft : result;
    if (!isPlainObject(candidate)) throw new TypeError('updateConfig mutator must return or mutate a configuration object');
    return cloneForReturn(writeConfigLocked(candidate, paths));
  }, lockTimeoutMs);
}
