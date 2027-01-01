/** Per-session budgets, independent of provider concurrency limits. */
export const DEFAULT_LIMITS = Object.freeze({
  maxCalls: 100,
  maxAssistantRounds: 100,
  maxInputTokens: 250_000,
});
export const DEFAULT_WARN_RATIO = 0.85;

export const DEFAULT_HANDOFF_PROMPT = `任务「{{title}}」，原任务 ID {{taskId}}，策略组 {{policyGroup}}。
请将当前最小改动收尾到可编译状态，运行相关测试，并在工作区根目录写入 HANDOFF.md，依次包含以下五节：
1. 当前总目标与验收标准
2. 已完成改动清单
3. 已运行验证与真实结果
4. 未完成事项与下一步第一条指令
5. 关键约束与已排雷结论
在回复中说明进度已保存，给出可直接复制的新会话开场白，写明下一步任务和验收标准，然后停止。`;

export const DEFAULT_SUCCESSOR_PROMPT = `继续任务「{{title}}」，原任务 ID {{taskId}}，策略组 {{policyGroup}}。
请先完整阅读工作区根目录的 HANDOFF.md 和其中提到的关键文件，再从「未完成事项与下一步第一条指令」继续，不要重复已完成的改动。按验收标准验证结果。`;

const METRICS = [
  ['calls', 'maxCalls'],
  ['assistantRounds', 'maxAssistantRounds'],
  ['inputTokens', 'maxInputTokens'],
];

function finiteNumber(value, fallback) {
  if (typeof value === 'string' && value.trim()) value = Number(value);
  return Number.isFinite(value) ? value : fallback;
}

function readLimits(limits, allowDisabled = false) {
  const result = { ...DEFAULT_LIMITS };
  for (const [, key] of METRICS) {
    const value = finiteNumber(limits?.[key], DEFAULT_LIMITS[key]);
    if (allowDisabled || value > 0) result[key] = value;
  }
  return result;
}

function readWarnRatio(value) {
  const ratio = finiteNumber(value, DEFAULT_WARN_RATIO);
  return ratio > 0 && ratio <= 1 ? ratio : DEFAULT_WARN_RATIO;
}

function promptOrDefault(value, fallback) {
  return typeof value === 'string' && value.trim() ? value : fallback;
}

/** Configured limits must be positive. Leave error rules untouched for the error handler. */
export function normalizePolicyGroup(name, group = {}) {
  if (typeof name !== 'string' || !name.trim()) {
    throw new TypeError('Policy group name must be a non-empty string');
  }
  return {
    name: name.trim(),
    description: typeof group?.description === 'string' ? group.description : '',
    limits: readLimits(group?.limits),
    warnRatio: readWarnRatio(group?.warnRatio),
    autoHandoff: group?.autoHandoff !== false,
    handoffPrompt: promptOrDefault(group?.handoffPrompt, DEFAULT_HANDOFF_PROMPT),
    successorPrompt: promptOrDefault(group?.successorPrompt, DEFAULT_SUCCESSOR_PROMPT),
    errorPolicy: Array.isArray(group?.errorPolicy) ? group.errorPolicy : undefined,
  };
}

/** Normalize a name-to-policy map, including any custom settings for default. */
export function normalizePolicyGroups(groups = {}) {
  if (!groups || typeof groups !== 'object' || Array.isArray(groups)) {
    throw new TypeError('Policy groups must be an object keyed by group name');
  }
  const result = Object.fromEntries(Object.entries(groups).map(([name, settings]) => {
    const group = normalizePolicyGroup(name, settings);
    return [group.name, group];
  }));
  result.default ??= normalizePolicyGroup('default');
  return result;
}

function normalizeProvider(value) {
  return String(value ?? '').trim().toLowerCase().replace(/\/+$/, '');
}

// Keep one final slash so "alpha/*" accepts both a provider and its model paths.
// Prefer a plain path prefix over a wildcard with the same literal length.
function matchProvider(provider, mappings, fallback) {
  const path = normalizeProvider(provider) + '/';
  let selected = fallback;
  let bestLength = -1;
  let bestWildcard = false;
  for (const [key, name] of Object.entries(mappings ?? {})) {
    const pattern = normalizeProvider(key);
    if (!pattern) continue;
    const wildcard = pattern.endsWith('*');
    const prefix = wildcard ? pattern.slice(0, -1) : pattern;
    if (!path.startsWith(wildcard ? prefix : prefix + '/')) continue;
    if (prefix.length > bestLength || (prefix.length === bestLength && bestWildcard && !wildcard)) {
      selected = name;
      bestLength = prefix.length;
      bestWildcard = wildcard;
    }
  }
  return selected;
}

/** Prefer orchestrator settings, with top-level fields supported for compatibility. */
export function resolvePolicyGroup(provider, config = {}) {
  const settings = config.orchestrator ?? {};
  const groups = normalizePolicyGroups(settings.policyGroups ?? config.policyGroups);
  const target = matchProvider(
    provider,
    settings.providerPolicyGroups ?? config.providerPolicyGroups,
    settings.defaultPolicyGroup ?? config.defaultPolicyGroup ?? 'default',
  );
  const name = typeof target === 'string' ? target.trim() : '';
  if (Object.hasOwn(groups, name)) return { name, group: groups[name] };
  return {
    name: 'default',
    group: groups.default,
    warning: `Unknown policy group "${name}", using "default".`,
  };
}

/**
 * Evaluate a snapshot without modifying counters. Non-positive raw limits disable
 * individual metrics. Warnings and exceeded contain disjoint sets of metric names.
 * Only a warning allows automatic handoff. At a hard limit, rotate immediately.
 */
export function evaluateUsage(usage = {}, policyGroup = {}) {
  const limits = readLimits(policyGroup?.limits, true);
  const warnRatio = readWarnRatio(policyGroup?.warnRatio);
  const counts = {};
  const ratios = {};
  const warnings = [];
  const exceeded = [];
  for (const [metric, key] of METRICS) {
    const value = Math.max(0, finiteNumber(usage?.[metric], 0));
    const limit = limits[key];
    counts[metric] = value;
    ratios[metric] = limit > 0 ? value / limit : 0;
    if (limit <= 0) continue;
    if (value >= limit) exceeded.push(metric);
    else if (ratios[metric] >= warnRatio) warnings.push(metric);
  }
  const status = exceeded.length ? 'rotate_required' : warnings.length ? 'warn' : 'ok';
  return {
    status, warnRatio, limits, usage: counts, ratios, warnings, exceeded,
    shouldHandoff: status === 'warn' && policyGroup?.autoHandoff !== false,
    shouldRotate: status === 'rotate_required',
  };
}

/** Replace own variables once, treating replacement text literally and leaving unknowns intact. */
export function renderPrompt(template, vars = {}) {
  return String(template ?? '').replace(/\{\{\s*(\w+)\s*\}\}/g, (placeholder, key) =>
    Object.hasOwn(vars, key) ? String(vars[key] ?? '') : placeholder);
}

function formatTaskPrompt(template, group, { title = '', taskId = '' } = {}) {
  return renderPrompt(template, { title, taskId, policyGroup: group?.name ?? 'default' });
}

/** Render the instructions for the session that is handing off. */
export function formatHandoffPrompt(policyGroup, task) {
  const template = promptOrDefault(policyGroup?.handoffPrompt, DEFAULT_HANDOFF_PROMPT);
  return formatTaskPrompt(template, policyGroup, task);
}

/** Render the instructions for the session that will resume the task. */
export function formatSuccessorPrompt(policyGroup, task) {
  const template = promptOrDefault(policyGroup?.successorPrompt, DEFAULT_SUCCESSOR_PROMPT);
  return formatTaskPrompt(template, policyGroup, task);
}
