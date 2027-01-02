const VALID_SANDBOXES = new Set(['read-only', 'workspace-write', 'danger-full-access']);
const VALID_APPROVAL_POLICIES = new Set(['never', 'on-request', 'untrusted']);

export const DEFAULT_GUARDS = Object.freeze({
  defaultModel: '',
  defaultSandbox: 'danger-full-access',
  defaultApprovalPolicy: 'never',
  allowProviderModelFallback: false,
  experimentalApi: true,
  maxConcurrency: 16,
  modelConcurrencyLimits: {},
  blockedModelPatterns: [],
  modelPools: {},
  providerNotes: '',
  protectedPaths: [],
  warnWorkspaceRootWrite: true,
  allowDangerousSandbox: true,
  externalActiveWindowMinutes: 10,
  defaultWindowMinutes: 15,
  modelCatalogPath: '',
  cwdBuckets: {},
  initTimeoutMs: 20000,
  rpcTimeoutMs: 60000,
  defaultTurnWaitMs: 90000,
  maxTurnWaitMs: 300000,
  defaultEventWaitMs: 30000,
  maxEventWaitMs: 120000,
  defaultExecTimeoutMs: 30000,
  maxEvents: 500,
  maxStderrLines: 80,
  maxTextStore: 32768,
  maxTextEvent: 4000,
});

export const DEFAULT_ORCHESTRATOR = Object.freeze({
  minRounds: 15,
  maxFollowups: 12,
  maxZeroRoundRetries: 6,
  spawnGapMs: 3500,
  taskPromptHeader: '',
  sandbox: '',
  approvalPolicy: '',
  targets: {},
  followupPrompt: '',
  resumePrompt: '',
  defaultPolicyGroup: 'default',
  providerPolicyGroups: {},
  rejectScopeConflicts: false,
});

export const DEFAULT_POLICY_GROUP = Object.freeze({
  description: '',
  limits: Object.freeze({ maxCalls: 100, maxAssistantRounds: 100, maxInputTokens: 250000 }),
  warnRatio: 0.85,
  autoHandoff: true,
  handoffPrompt: '',
  successorPrompt: '',
  // Undefined means use the built-in error policy. An explicit [] disables rules.
  errorPolicy: undefined,
});

/** Return true for JSON object values, excluding arrays and null. */
export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Clone JSON-compatible configuration data without sharing mutable branches. */
export function cloneConfigValue(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

function finiteNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  if (typeof value !== 'string' || value.trim() === '') return NaN;
  const number = Number(value);
  return Number.isFinite(number) ? number : NaN;
}

function clampInteger(value, fallback, min, max = Number.MAX_SAFE_INTEGER) {
  const number = finiteNumber(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(number)));
}

function normalizeBoolean(value, fallback) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number' && (value === 0 || value === 1)) return value === 1;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
    if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  }
  return fallback;
}

function normalizeString(value, fallback = '') {
  return value === undefined || value === null ? fallback : String(value).trim();
}

function normalizeList(value) {
  const values = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [];
  return values.map((item) => String(item).trim()).filter(Boolean);
}

function normalizeStringMap(value) {
  if (!isPlainObject(value)) return {};
  const output = {};
  for (const [rawKey, rawValue] of Object.entries(value)) {
    const key = String(rawKey).trim();
    const val = String(rawValue ?? '').trim();
    if (key && val) output[key] = val;
  }
  return output;
}

function normalizeNumericMap(value, { stripTrailingWildcard = false, min = 0 } = {}) {
  if (!isPlainObject(value)) return {};
  const output = {};
  for (const [rawKey, rawValue] of Object.entries(value)) {
    let key = String(rawKey).trim();
    if (stripTrailingWildcard) key = key.replace(/\*+$/, '');
    const number = finiteNumber(rawValue);
    if (!key || !Number.isFinite(number)) continue;
    output[key] = Math.max(min, Math.trunc(number));
  }
  return output;
}

function normalizePools(value) {
  if (!isPlainObject(value)) return {};
  const output = {};
  for (const [rawName, rawModels] of Object.entries(value)) {
    const name = String(rawName).trim();
    const models = (Array.isArray(rawModels) ? rawModels : String(rawModels ?? '').split(/[|,]/))
      .map((model) => String(model).trim())
      .filter(Boolean);
    if (name && models.length) output[name] = [...new Set(models)];
  }
  return output;
}

function normalizePolicyLimits(value) {
  const source = isPlainObject(value) ? value : {};
  return {
    ...(cloneConfigValue(source) || {}),
    maxCalls: clampInteger(source.maxCalls, DEFAULT_POLICY_GROUP.limits.maxCalls, 0),
    maxAssistantRounds: clampInteger(source.maxAssistantRounds, DEFAULT_POLICY_GROUP.limits.maxAssistantRounds, 0),
    maxInputTokens: clampInteger(source.maxInputTokens, DEFAULT_POLICY_GROUP.limits.maxInputTokens, 0),
  };
}

function normalizePolicyGroup(value) {
  const source = isPlainObject(value) ? value : {};
  const warnRatio = finiteNumber(source.warnRatio);
  return {
    ...cloneConfigValue(DEFAULT_POLICY_GROUP),
    ...cloneConfigValue(source),
    description: normalizeString(source.description, DEFAULT_POLICY_GROUP.description),
    limits: normalizePolicyLimits(source.limits),
    warnRatio: Math.min(1, Math.max(0, Number.isFinite(warnRatio) ? warnRatio : DEFAULT_POLICY_GROUP.warnRatio)),
    autoHandoff: normalizeBoolean(source.autoHandoff, DEFAULT_POLICY_GROUP.autoHandoff),
    handoffPrompt: normalizeString(source.handoffPrompt, DEFAULT_POLICY_GROUP.handoffPrompt),
    successorPrompt: normalizeString(source.successorPrompt, DEFAULT_POLICY_GROUP.successorPrompt),
    errorPolicy: Array.isArray(source.errorPolicy) ? cloneConfigValue(source.errorPolicy) : cloneConfigValue(DEFAULT_POLICY_GROUP.errorPolicy),
  };
}

/** Create a fresh schema version 2 configuration with independent nested objects. */
export function createDefaultConfig() {
  return {
    version: 2,
    guards: cloneConfigValue(DEFAULT_GUARDS),
    orchestrator: cloneConfigValue(DEFAULT_ORCHESTRATOR),
    policyGroups: { default: cloneConfigValue(DEFAULT_POLICY_GROUP) },
  };
}

/** Fill defaults, clamp supported values, and retain unknown JSON fields. */
export function normalizeConfig(input = {}) {
  const source = isPlainObject(input) ? input : {};
  const config = {
    ...cloneConfigValue(source),
    version: 2,
  };
  const guardSource = isPlainObject(source.guards) ? source.guards : {};
  const { workspaceRoot: ignoredWorkspaceRoot, ...guardExtras } = guardSource;
  const guards = {
    ...cloneConfigValue(DEFAULT_GUARDS),
    ...cloneConfigValue(guardExtras),
  };
  guards.defaultModel = normalizeString(guardSource.defaultModel);
  guards.defaultSandbox = VALID_SANDBOXES.has(guardSource.defaultSandbox) ? guardSource.defaultSandbox : DEFAULT_GUARDS.defaultSandbox;
  guards.defaultApprovalPolicy = VALID_APPROVAL_POLICIES.has(guardSource.defaultApprovalPolicy)
    ? guardSource.defaultApprovalPolicy
    : DEFAULT_GUARDS.defaultApprovalPolicy;
  guards.allowProviderModelFallback = normalizeBoolean(guardSource.allowProviderModelFallback, DEFAULT_GUARDS.allowProviderModelFallback);
  guards.experimentalApi = normalizeBoolean(guardSource.experimentalApi, DEFAULT_GUARDS.experimentalApi);
  guards.maxConcurrency = clampInteger(guardSource.maxConcurrency, DEFAULT_GUARDS.maxConcurrency, 1);
  guards.modelConcurrencyLimits = normalizeNumericMap(guardSource.modelConcurrencyLimits, { stripTrailingWildcard: true });
  guards.blockedModelPatterns = normalizeList(guardSource.blockedModelPatterns);
  guards.modelPools = normalizePools(guardSource.modelPools);
  guards.providerNotes = normalizeString(guardSource.providerNotes);
  guards.protectedPaths = normalizeList(guardSource.protectedPaths);
  guards.warnWorkspaceRootWrite = normalizeBoolean(guardSource.warnWorkspaceRootWrite, DEFAULT_GUARDS.warnWorkspaceRootWrite);
  guards.allowDangerousSandbox = normalizeBoolean(guardSource.allowDangerousSandbox, DEFAULT_GUARDS.allowDangerousSandbox);
  guards.externalActiveWindowMinutes = clampInteger(guardSource.externalActiveWindowMinutes, DEFAULT_GUARDS.externalActiveWindowMinutes, 1);
  guards.defaultWindowMinutes = clampInteger(guardSource.defaultWindowMinutes, DEFAULT_GUARDS.defaultWindowMinutes, 1);
  guards.modelCatalogPath = normalizeString(guardSource.modelCatalogPath);
  guards.cwdBuckets = normalizeStringMap(guardSource.cwdBuckets);
  guards.initTimeoutMs = clampInteger(guardSource.initTimeoutMs, DEFAULT_GUARDS.initTimeoutMs, 1000);
  guards.rpcTimeoutMs = clampInteger(guardSource.rpcTimeoutMs, DEFAULT_GUARDS.rpcTimeoutMs, 1000);
  guards.defaultTurnWaitMs = clampInteger(guardSource.defaultTurnWaitMs, DEFAULT_GUARDS.defaultTurnWaitMs, 1000);
  guards.maxTurnWaitMs = clampInteger(guardSource.maxTurnWaitMs, DEFAULT_GUARDS.maxTurnWaitMs, 1000);
  guards.defaultEventWaitMs = clampInteger(guardSource.defaultEventWaitMs, DEFAULT_GUARDS.defaultEventWaitMs, 500);
  guards.maxEventWaitMs = clampInteger(guardSource.maxEventWaitMs, DEFAULT_GUARDS.maxEventWaitMs, 500);
  guards.defaultExecTimeoutMs = clampInteger(guardSource.defaultExecTimeoutMs, DEFAULT_GUARDS.defaultExecTimeoutMs, 1000);
  guards.maxEvents = clampInteger(guardSource.maxEvents, DEFAULT_GUARDS.maxEvents, 10);
  guards.maxStderrLines = clampInteger(guardSource.maxStderrLines, DEFAULT_GUARDS.maxStderrLines, 10);
  guards.maxTextStore = clampInteger(guardSource.maxTextStore, DEFAULT_GUARDS.maxTextStore, 256);
  guards.maxTextEvent = clampInteger(guardSource.maxTextEvent, DEFAULT_GUARDS.maxTextEvent, 200);
  config.guards = guards;

  const orchestratorSource = isPlainObject(source.orchestrator) ? source.orchestrator : {};
  const orchestrator = {
    ...cloneConfigValue(DEFAULT_ORCHESTRATOR),
    ...cloneConfigValue(orchestratorSource),
  };
  orchestrator.minRounds = clampInteger(orchestratorSource.minRounds, DEFAULT_ORCHESTRATOR.minRounds, 1, 100);
  orchestrator.maxFollowups = clampInteger(orchestratorSource.maxFollowups, DEFAULT_ORCHESTRATOR.maxFollowups, 0, 50);
  orchestrator.maxZeroRoundRetries = clampInteger(orchestratorSource.maxZeroRoundRetries, DEFAULT_ORCHESTRATOR.maxZeroRoundRetries, 1, 50);
  orchestrator.spawnGapMs = clampInteger(orchestratorSource.spawnGapMs, DEFAULT_ORCHESTRATOR.spawnGapMs, 0, 600000);
  orchestrator.taskPromptHeader = normalizeString(orchestratorSource.taskPromptHeader);
  orchestrator.sandbox = VALID_SANDBOXES.has(orchestratorSource.sandbox) ? orchestratorSource.sandbox : '';
  orchestrator.approvalPolicy = VALID_APPROVAL_POLICIES.has(orchestratorSource.approvalPolicy) ? orchestratorSource.approvalPolicy : '';
  orchestrator.targets = normalizeNumericMap(orchestratorSource.targets);
  orchestrator.followupPrompt = normalizeString(orchestratorSource.followupPrompt);
  orchestrator.resumePrompt = normalizeString(orchestratorSource.resumePrompt);
  const topLevelDefaultPolicyGroup = source.defaultPolicyGroup;
  const topLevelProviderPolicyGroups = source.providerPolicyGroups;
  orchestrator.defaultPolicyGroup = normalizeString(
    Object.hasOwn(orchestratorSource, 'defaultPolicyGroup')
      ? orchestratorSource.defaultPolicyGroup
      : topLevelDefaultPolicyGroup,
    DEFAULT_ORCHESTRATOR.defaultPolicyGroup,
  ) || 'default';
  orchestrator.providerPolicyGroups = isPlainObject(orchestratorSource.providerPolicyGroups)
    ? cloneConfigValue(orchestratorSource.providerPolicyGroups)
    : isPlainObject(topLevelProviderPolicyGroups)
      ? cloneConfigValue(topLevelProviderPolicyGroups)
      : {};
  orchestrator.rejectScopeConflicts = normalizeBoolean(orchestratorSource.rejectScopeConflicts, DEFAULT_ORCHESTRATOR.rejectScopeConflicts);
  config.orchestrator = orchestrator;

  const policySource = isPlainObject(source.policyGroups)
    ? source.policyGroups
    : isPlainObject(orchestratorSource.policyGroups)
      ? orchestratorSource.policyGroups
      : {};
  const policyGroups = { default: normalizePolicyGroup(policySource.default) };
  for (const [name, value] of Object.entries(policySource)) {
    if (name === 'default') continue;
    if (String(name).trim()) policyGroups[name] = normalizePolicyGroup(value);
  }
  config.policyGroups = policyGroups;
  return config;
}

function readEnv(env, name) {
  const value = env?.[name];
  return value === undefined || value === null ? '' : String(value).trim();
}

function parseIntegerEnv(env, name, fallback, { min = -Infinity, max = Infinity } = {}) {
  const raw = readEnv(env, name);
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function parseBooleanEnv(env, name, fallback = false) {
  const raw = readEnv(env, name).toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(raw)) return true;
  if (['0', 'false', 'no', 'off'].includes(raw)) return false;
  return fallback;
}

function parseListEnv(env, name) {
  const raw = readEnv(env, name);
  return raw ? raw.split(',').map((item) => item.trim()).filter(Boolean) : [];
}

function parseKeyValueMapEnv(env, name, { numeric = false, stripTrailingWildcard = false } = {}) {
  const raw = readEnv(env, name);
  if (!raw) return {};
  const output = {};
  const assign = (rawKey, rawValue) => {
    let key = String(rawKey ?? '').trim();
    if (stripTrailingWildcard) key = key.replace(/\*+$/, '');
    if (!key) return;
    if (numeric) {
      const value = Number(rawValue);
      if (Number.isFinite(value) && value >= 0) output[key] = Math.trunc(value);
      return;
    }
    const value = String(rawValue ?? '').trim();
    if (value) output[key] = value;
  };
  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw);
      if (isPlainObject(parsed)) for (const [key, value] of Object.entries(parsed)) assign(key, value);
    } catch {}
    return output;
  }
  for (const part of raw.split(',')) {
    const index = part.indexOf('=');
    if (index > 0) assign(part.slice(0, index), part.slice(index + 1));
  }
  return output;
}

function parseModelPoolsEnv(env, name = 'CODEX_MCP_MODEL_POOLS') {
  const raw = readEnv(env, name);
  if (!raw) return {};
  const output = {};
  const add = (rawName, rawModels) => {
    const name = String(rawName ?? '').trim();
    const models = (Array.isArray(rawModels) ? rawModels : String(rawModels ?? '').split(/[|,]/))
      .map((model) => String(model).trim())
      .filter(Boolean);
    if (name && models.length) output[name] = [...new Set(models)];
  };
  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw);
      if (isPlainObject(parsed)) for (const [name, models] of Object.entries(parsed)) add(name, models);
    } catch {}
    return output;
  }
  for (const group of raw.split(';')) {
    const index = group.indexOf('=');
    if (index > 0) add(group.slice(0, index), group.slice(index + 1));
  }
  return output;
}

/** Parse the existing CODEX_MCP_* guard environment variables. */
export function buildGuardsFromEnv(env = process.env) {
  return {
    defaultModel: readEnv(env, 'CODEX_MCP_DEFAULT_MODEL'),
    defaultSandbox: VALID_SANDBOXES.has(readEnv(env, 'CODEX_MCP_DEFAULT_SANDBOX'))
      ? readEnv(env, 'CODEX_MCP_DEFAULT_SANDBOX')
      : DEFAULT_GUARDS.defaultSandbox,
    defaultApprovalPolicy: VALID_APPROVAL_POLICIES.has(readEnv(env, 'CODEX_MCP_DEFAULT_APPROVAL_POLICY'))
      ? readEnv(env, 'CODEX_MCP_DEFAULT_APPROVAL_POLICY')
      : DEFAULT_GUARDS.defaultApprovalPolicy,
    allowProviderModelFallback: parseBooleanEnv(env, 'CODEX_MCP_ALLOW_PROVIDER_MODEL_FALLBACK', false),
    experimentalApi: parseBooleanEnv(env, 'CODEX_MCP_EXPERIMENTAL_API', true),
    maxConcurrency: parseIntegerEnv(env, 'CODEX_MCP_MAX_CONCURRENCY', 16, { min: 1 }),
    modelConcurrencyLimits: parseKeyValueMapEnv(env, 'CODEX_MCP_MODEL_CONCURRENCY_LIMITS', { numeric: true, stripTrailingWildcard: true }),
    blockedModelPatterns: parseListEnv(env, 'CODEX_MCP_BLOCKED_MODEL_PATTERNS'),
    modelPools: parseModelPoolsEnv(env),
    providerNotes: readEnv(env, 'CODEX_MCP_PROVIDER_NOTES'),
    protectedPaths: parseListEnv(env, 'CODEX_MCP_PROTECTED_PATHS'),
    warnWorkspaceRootWrite: parseBooleanEnv(env, 'CODEX_MCP_WARN_WORKSPACE_ROOT_WRITE', true),
    allowDangerousSandbox: parseBooleanEnv(env, 'CODEX_MCP_ALLOW_DANGEROUS_SANDBOX', true),
    externalActiveWindowMinutes: parseIntegerEnv(env, 'CODEX_MCP_EXTERNAL_ACTIVE_MINUTES', 10, { min: 1 }),
    defaultWindowMinutes: parseIntegerEnv(env, 'CODEX_MCP_DEFAULT_WINDOW_MINUTES', 15, { min: 1 }),
    modelCatalogPath: readEnv(env, 'CODEX_MCP_MODEL_CATALOG_PATH'),
    cwdBuckets: parseKeyValueMapEnv(env, 'CODEX_MCP_CWD_BUCKETS'),
    initTimeoutMs: parseIntegerEnv(env, 'CODEX_MCP_INIT_TIMEOUT_MS', 20000, { min: 1000 }),
    rpcTimeoutMs: parseIntegerEnv(env, 'CODEX_MCP_RPC_TIMEOUT_MS', 60000, { min: 1000 }),
    defaultTurnWaitMs: parseIntegerEnv(env, 'CODEX_MCP_DEFAULT_WAIT_MS', 90000, { min: 1000 }),
    maxTurnWaitMs: parseIntegerEnv(env, 'CODEX_MCP_MAX_WAIT_MS', 300000, { min: 1000 }),
    defaultEventWaitMs: parseIntegerEnv(env, 'CODEX_MCP_DEFAULT_EVENT_WAIT_MS', 30000, { min: 500 }),
    maxEventWaitMs: parseIntegerEnv(env, 'CODEX_MCP_MAX_EVENT_WAIT_MS', 120000, { min: 500 }),
    defaultExecTimeoutMs: parseIntegerEnv(env, 'CODEX_MCP_DEFAULT_EXEC_TIMEOUT_MS', 30000, { min: 1000 }),
    maxEvents: parseIntegerEnv(env, 'CODEX_MCP_MAX_EVENTS', 500, { min: 10 }),
    maxStderrLines: parseIntegerEnv(env, 'CODEX_MCP_MAX_STDERR_LINES', 80, { min: 10 }),
    maxTextStore: parseIntegerEnv(env, 'CODEX_MCP_MAX_TEXT_STORE', 32768, { min: 256 }),
    maxTextEvent: parseIntegerEnv(env, 'CODEX_MCP_MAX_TEXT_EVENT', 4000, { min: 200 }),
  };
}
