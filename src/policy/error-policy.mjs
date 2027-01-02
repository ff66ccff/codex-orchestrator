/** Decisions only. The caller owns scheduling, provider state and handoff. */
export const VALID_ACTIONS = Object.freeze([
  'retry', 'retry_new_thread', 'fail', 'skip', 'cancel', 'pause_provider',
  'handoff', 'handoff_or_fail', 'ignore',
]);

export const DEFAULT_ERROR_POLICY = Object.freeze([
  {
    category: 'safety_blocked', action: 'fail',
    match: 'safety[_ -]?blocked|该会话已被安全策略屏蔽|session (?:has been )?blocked by (?:the )?safety policy',
  },
  {
    category: 'safety_cooldown', action: 'pause_provider',
    match: '未通过模型安全审核|API\\s*调用暂停到',
    cooldownRegex: '暂停到\\s*(\\d{1,2}):(\\d{2})',
    timezoneOffsetMinutes: 480, fallbackCooldownMs: 600_000,
  },
  {
    category: 'handoff_required', action: 'handoff',
    match: 'X-Pirten-Handoff-Status:\\s*rotate_required|rotate_required',
  },
  {
    category: 'session_fatal', action: 'handoff_or_fail',
    match: '请求已拦截|未转发|invalid_vault_reference|invalid vault|会话已达\\s*\\d+\\s*轮上限',
  },
  {
    category: 'rate_limit', action: 'retry',
    match: '\\b429\\b|Too Many Requests|rate limit',
    backoffMs: 30_000, maxBackoffMs: 300_000, respectRetryAfter: true,
  },
  {
    category: 'concurrency_cap', action: 'retry', match: 'concurrency cap',
    backoffMs: 8_000, maxBackoffMs: 60_000,
  },
  {
    category: 'externally_active', action: 'retry', match: 'externally active|likely active',
    backoffMs: 15_000, maxBackoffMs: 60_000,
  },
  {
    category: 'transient', action: 'retry',
    match: '(?:status|HTTP)\\s+5\\d\\d\\b|ECONN|ETIMEDOUT|socket hang up|timeout|server exited',
    backoffMs: 10_000, maxBackoffMs: 120_000,
  },
  {
    category: 'unknown', action: 'retry', match: '.*',
    backoffMs: 10_000, maxBackoffMs: 60_000,
  },
].map(rule => Object.freeze({ name: rule.category, ...rule })));

const fallback = DEFAULT_ERROR_POLICY.at(-1);
const minute = 60_000;
const day = 24 * 60 * minute;

function patternText(value) {
  if (value instanceof RegExp) return value.toString();
  return typeof value === 'string' ? value : '';
}

function compile(pattern) {
  if (!pattern.trim()) throw new Error('Missing pattern');
  const end = pattern.lastIndexOf('/');
  if (pattern.startsWith('/') && end > 0) {
    return new RegExp(pattern.slice(1, end), pattern.slice(end + 1));
  }
  return new RegExp(pattern, 'i');
}

function nonNegative(value, fallbackValue) {
  return Number.isFinite(value) && value >= 0 ? value : fallbackValue;
}

// Keep the public rule serializable and give each evaluation fresh RegExp state.
function prepareRule(raw) {
  const source = typeof raw === 'string' || raw instanceof RegExp ? { match: raw } : raw ?? {};
  const { action = 'retry', category = source.name ?? 'unknown' } = source;
  const rule = {
    name: source.name ?? category, category, action,
    match: patternText(source.match),
  };
  if (source.note != null) rule.note = source.note;
  if (source.respectRetryAfter != null) rule.respectRetryAfter = source.respectRetryAfter === true;
  if (action === 'retry' || action === 'retry_new_thread') {
    rule.backoffMs = nonNegative(source.backoffMs, fallback.backoffMs);
    rule.maxBackoffMs = nonNegative(source.maxBackoffMs, fallback.maxBackoffMs);
  }
  if (action === 'pause_provider') {
    rule.timezoneOffsetMinutes = Number.isFinite(source.timezoneOffsetMinutes)
      ? source.timezoneOffsetMinutes : 480;
    rule.fallbackCooldownMs = nonNegative(source.fallbackCooldownMs, 600_000);
  }
  if (source.cooldownRegex != null) rule.cooldownRegex = patternText(source.cooldownRegex);

  if (!VALID_ACTIONS.includes(action)) return { rule: { ...rule, error: 'Invalid action' } };
  try {
    const match = compile(rule.match);
    const cooldown = rule.cooldownRegex == null ? null : compile(rule.cooldownRegex);
    return { rule, match, cooldown };
  } catch {
    return { rule: { ...rule, error: 'Invalid match or cooldownRegex' } };
  }
}

function ruleList(rules) {
  if (rules == null) return DEFAULT_ERROR_POLICY;
  return Array.isArray(rules) ? rules : [rules];
}

/**
 * Plain patterns ignore case. RegExp values and /pattern/flags keep their flags.
 * Invalid entries retain an error for diagnostics and never participate in matching.
 * Nullish policies copy the defaults. An empty list disables all configured rules.
 */
export function normalizeErrorPolicy(rules) {
  return ruleList(rules).map(raw => prepareRule(raw).rule);
}

function matchPolicy(input, groupOrRules) {
  const rules = Array.isArray(groupOrRules) ? groupOrRules : groupOrRules?.errorPolicy;
  for (const raw of ruleList(rules)) {
    const { rule, match, cooldown } = prepareRule(raw);
    const hit = match?.exec(input);
    if (hit) return { matchedRule: rule, hit, cooldown };
  }
  return { matchedRule: null };
}

function header(headers, name) {
  if (typeof headers?.get === 'function') return headers.get(name);
  const key = Object.keys(headers ?? {}).find(key => key.toLowerCase() === name);
  return key == null ? undefined : headers[key];
}

function readError(error) {
  if (!error || typeof error !== 'object') return { input: String(error ?? '') };
  const nested = error.error;
  const headers = error.headers ?? nested?.headers;
  const status = error.status ?? nested?.status;
  const handoff = header(headers, 'x-pirten-handoff-status');
  const input = [
    error.message, error.code, typeof nested === 'object' ? nested?.message : nested, nested?.code,
    status == null ? null : 'status ' + status,
    handoff == null ? null : 'X-Pirten-Handoff-Status: ' + handoff,
  ].filter(Boolean).join('\n');
  const retryAfter = error.retryAfter ?? nested?.retryAfter ?? headers?.retryAfter
    ?? header(headers, 'retry-after');
  return { input, retryAfter };
}

// Convert a wall time in a fixed UTC offset to the next occurrence, independent
// of the host time zone. Support both (HH):(MM) and (HH:MM) captures.
function nextClockTime(capture, now, offset) {
  const value = capture[2] == null ? capture[1] ?? capture[0] : capture[1] + ':' + capture[2];
  const clock = /^(\d{1,2}):(\d{2})$/.exec(value);
  if (!clock || +clock[1] > 23 || +clock[2] > 59) return null;
  // Reject a partial match of a malformed time such as 02:333.
  if (/\d/.test(capture.input[capture.index + capture[0].length])) return null;
  const at = (+clock[1] * 60 + +clock[2]) * minute;
  const localNow = now + offset * minute;
  const delta = at - (localNow - Math.floor(localNow / day) * day);
  return delta > 0 ? delta : delta + day;
}

// Epoch seconds/milliseconds or an ISO timestamp. Zone-less times use the rule's offset.
function absoluteDelay(text, now, offset) {
  const iso = /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)?/i.exec(text);
  if (iso) {
    const value = iso[0];
    const at = /(?:Z|[+-]\d\d:?\d\d)$/i.test(value)
      ? Date.parse(value) : Date.parse(value + 'Z') - offset * minute;
    return Number.isFinite(at) ? Math.max(0, at - now) : null;
  }
  const epoch = /^(?:\d{10}|\d{13})\b/.exec(text)?.[0];
  return epoch ? Math.max(0, Number(epoch) * (epoch.length === 10 ? 1_000 : 1) - now) : null;
}

function providerDelay(hit, cooldown, now, offset) {
  const { input } = hit;
  const capture = cooldown?.exec(input);
  if (capture) {
    return nextClockTime(capture, now, offset)
      ?? absoluteDelay(capture[1] ?? capture[0], now, offset);
  }
  // Look beside the pause marker so log timestamps and request IDs cannot
  // override a real deadline or suppress the fallback cooldown.
  const afterMatch = input.slice(hit.index + hit[0].length);
  const deadline = /(?:暂停到|\buntil\b)\s*[:：]?\s*(.+)/i.exec(input)?.[1]
    ?? afterMatch.replace(/^[\s,，:：]+/, '');
  return absoluteDelay(deadline, now, offset);
}

function retryDelay(value, now) {
  if (value == null) return null;
  const text = String(value).trim();
  const absolute = absoluteDelay(text, now, 0);
  if (absolute != null) return absolute;
  if (/^\d+(?:\.\d+)?$/.test(text)) return nonNegative(Number(text) * 1_000, null);
  // HTTP-date, e.g. Wed, 21 Oct 2015 07:28:00 GMT.
  const at = /GMT$/i.test(text) ? Date.parse(text) : NaN;
  return Number.isFinite(at) ? Math.max(0, at - now) : null;
}

/**
 * First matching rule wins. A group without errorPolicy uses the built-ins.
 * An empty list or a miss yields unknown/retry (10s base) with matchedRule null.
 * All durations and absolute timestamps are milliseconds. Only the provider
 * streak scales backoff. The per-task attempt number is informational.
 * A provider pause sets cooldownMs and cooldownUntil instead of task backoff.
 * Explicit retryAfterMs overrides server hints. Set respectRetryAfter to false
 * to ignore structured hints or true to also read Retry-After from message text.
 */
export function classifyError(error, policyGroupOrRules, {
  now = Date.now(), attempt = 1, providerErrorStreak = 0, retryAfterMs,
} = {}) {
  const { input, retryAfter } = readError(error);
  const { matchedRule, hit, cooldown } = matchPolicy(input, policyGroupOrRules);
  const rule = matchedRule ?? fallback;
  const { category, action, note = '' } = rule;
  const decision = {
    input, matchedRule, category, action, cooldownMs: 0, cooldownUntil: null, backoffMs: 0,
    shouldRetry: ['retry', 'retry_new_thread', 'pause_provider'].includes(action),
    shouldHandoff: action === 'handoff' || action === 'handoff_or_fail',
    shouldFail: action === 'fail', note,
  };
  if (action === 'retry_new_thread') decision.newThread = true;
  if (action === 'skip') decision.skip = true;
  if (action === 'cancel') decision.cancel = true;
  if (action === 'handoff_or_fail') decision.fallbackFail = true;
  if (!decision.shouldRetry) return decision;

  const hint = retryAfter
    ?? (rule.respectRetryAfter ? /retry-after:\s*([^\r\n]+)/i.exec(input)?.[1] : null);
  const delay = nonNegative(retryAfterMs, null)
    ?? (rule.respectRetryAfter === false ? null : retryDelay(hint, now));
  if (action === 'pause_provider') {
    decision.outcome = 'pause_provider';
    decision.cooldownMs = providerDelay(hit, cooldown, now, rule.timezoneOffsetMinutes)
      ?? delay ?? rule.fallbackCooldownMs;
    decision.cooldownUntil = now + decision.cooldownMs;
  } else {
    const streak = Math.max(1, nonNegative(providerErrorStreak, 1));
    decision.backoffMs = delay ?? Math.min(rule.maxBackoffMs, rule.backoffMs * streak);
  }
  return decision;
}
