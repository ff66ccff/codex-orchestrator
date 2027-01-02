import assert from 'node:assert/strict';
import test from 'node:test';
import {
  VALID_ACTIONS, DEFAULT_ERROR_POLICY, normalizeErrorPolicy, classifyError,
} from '../src/policy/error-policy.mjs';

const now = Date.parse('2026-07-01T15:50:00Z'); // 23:50 in Beijing
const minute = 60_000;

test('default rules classify real messages in priority order', () => {
  const cases = [
    ['该会话已被安全策略屏蔽，未通过模型安全审核', 'safety_blocked', 'fail'],
    [new Error('Session has been blocked by the safety policy'), 'safety_blocked', 'fail'],
    ['session blocked by safety policy', 'safety_blocked', 'fail'],
    ['未通过模型安全审核，API 调用暂停到 02:33', 'safety_cooldown', 'pause_provider'],
    ['HTTP 400 请求已拦截\nX-Pirten-Handoff-Status: rotate_required', 'handoff_required', 'handoff'],
    ['rotate_required', 'handoff_required', 'handoff'],
    ['请求已拦截/未转发', 'session_fatal', 'handoff_or_fail'],
    ['该会话已达 100 轮上限', 'session_fatal', 'handoff_or_fail'],
    [{ error: 'invalid_vault_reference', status: 429 }, 'session_fatal', 'handoff_or_fail'],
    [{ error: { code: 'invalid_vault_reference' } }, 'session_fatal', 'handoff_or_fail'],
    ['Invalid vault reference', 'session_fatal', 'handoff_or_fail'],
    ['429 Too Many Requests: Model concurrency cap', 'rate_limit', 'retry', 30_000],
    ['rate limit exceeded', 'rate_limit', 'retry', 30_000],
    ['Model concurrency cap reached', 'concurrency_cap', 'retry', 8_000],
    ['thread externally active', 'externally_active', 'retry', 15_000],
    ['thread is likely active', 'externally_active', 'retry', 15_000],
    ['unexpected status 503 Service Unavailable', 'transient', 'retry', 10_000],
    [{ status: 502 }, 'transient', 'retry', 10_000],
    [{ error: { message: 'read ECONNRESET' } }, 'transient', 'retry', 10_000],
    ['ETIMEDOUT', 'transient', 'retry', 10_000],
    ['socket hang up', 'transient', 'retry', 10_000],
    ['request timeout', 'transient', 'retry', 10_000],
    ['server exited with code 1', 'transient', 'retry', 10_000],
    [{ status: 403, message: 'Forbidden' }, 'unknown', 'retry', 10_000],
    ['request 14290', 'unknown', 'retry', 10_000],
  ];
  for (const [error, category, action, backoffMs = 0] of cases) {
    const result = classifyError(error, undefined, { now });
    assert.equal(result.category, category, result.input);
    assert.equal(result.action, action, result.input);
    assert.equal(result.matchedRule.category, category);
    assert.equal(result.backoffMs, backoffMs);
    if (action !== 'pause_provider') {
      assert.equal(result.cooldownMs, 0);
      assert.equal(result.cooldownUntil, null);
    }
  }
});

test('explicit safety blocked codes fail without relying on a retryable 403', () => {
  const result = classifyError({ status: 403, code: 'safety_blocked' });
  assert.equal(result.category, 'safety_blocked');
  assert.equal(result.action, 'fail');
});

test('only relevant header values participate in matching', () => {
  for (const headers of [
    { 'X-Pirten-Handoff-Status': 'rotate_required' },
    new Headers({ 'x-pirten-handoff-status': 'rotate_required' }),
  ]) {
    const result = classifyError({ headers, message: 'retry', status: 429 });
    assert.equal(result.action, 'handoff');
    assert.match(result.input, /X-Pirten-Handoff-Status: rotate_required/);
  }
  assert.equal(classifyError({ headers: { unrelated: 'rotate_required' } }).input, '');
});

test('Beijing clock crosses midnight and takes priority over retry hints', () => {
  const result = classifyError('未通过模型安全审核，API 调用暂停到 02:33 北京时间', {}, {
    now, retryAfterMs: 1_000,
  });
  assert.equal(result.cooldownMs, 163 * minute);
  assert.equal(result.cooldownUntil, Date.parse('2026-07-01T18:33:00Z'));
  assert.equal(result.shouldRetry, true);
  assert.equal(result.outcome, 'pause_provider');
  assert.equal(result.backoffMs, 0);
  const later = classifyError('API 调用暂停到 2:33', null, { now: result.cooldownUntil + minute });
  assert.equal(later.cooldownMs, (24 * 60 - 1) * minute);
});

test('fixed offsets include UTC, negative and fractional-hour zones', () => {
  for (const [timezoneOffsetMinutes, clock, minutes] of [
    [0, '16:00', 10], [-420, '9:12', 22], [330, '21:30', 10], [0, '15:50', 24 * 60],
  ]) {
    const rules = [{ match: 'until', action: 'pause_provider', timezoneOffsetMinutes,
      cooldownRegex: '/until (\\d{1,2}:\\d{2})/i' }];
    const result = classifyError('Until ' + clock, rules, { now });
    assert.equal(result.cooldownMs, minutes * minute);
    assert.equal(result.cooldownUntil, now + minutes * minute);
  }
});

test('missing or invalid wall times fall back to the configured cooldown', () => {
  for (const text of [
    '未通过模型安全审核', 'API 调用暂停到 24:01', 'API 调用暂停到 12:60', 'API 调用暂停到 02:333',
  ]) {
    const result = classifyError(text, null, { now });
    assert.equal(result.cooldownMs, 600_000);
    assert.equal(result.cooldownUntil, now + 600_000);
  }
  const rules = [{ match: 'wait', action: 'pause_provider', fallbackCooldownMs: 12_345 }];
  assert.equal(classifyError('wait', rules, { now }).cooldownMs, 12_345);
});

test('log timestamps and request IDs are not cooldown deadlines', () => {
  const prefix = '2026-07-01T15:49:57Z 未通过模型安全审核';
  assert.equal(classifyError(prefix, null, { now }).cooldownMs, 600_000);
  assert.equal(classifyError('未通过模型安全审核，request id 1234567890', null, { now }).cooldownMs, 600_000);
  const error = prefix + '，API 调用暂停到 2026-07-01T15:55:00Z';
  assert.equal(classifyError(error, null, { now }).cooldownMs, 5 * minute);
});

test('absolute cooldowns accept ISO, local time, epoch seconds and milliseconds', () => {
  const until = now + 90_000;
  for (const time of [
    '2026-07-01T15:51:30Z', '2026-07-01T23:51:30+08:00', '2026-07-01T23:51:30',
    String(until / 1_000), String(until),
  ]) {
    const result = classifyError('未通过模型安全审核，API 调用暂停到 ' + time, null, { now });
    assert.equal(result.cooldownMs, 90_000, time);
    assert.equal(result.cooldownUntil, until);
  }
  const rules = [{ action: 'pause_provider', match: 'until', cooldownRegex: /until (\S+)/ }];
  const result = classifyError('until ' + until, rules, { now });
  assert.equal(result.cooldownUntil, until);
});

test('Retry-After seconds, HTTP-date and explicit milliseconds override capped backoff', () => {
  for (const error of [
    { status: 429, headers: { 'Retry-After': '7' } },
    { status: 429, headers: { retryAfter: 7 } },
    { status: 429, headers: new Headers({ 'retry-after': new Date(now + 7_000).toUTCString() }) },
    { error: 'Too Many Requests', retryAfter: 7 },
    { status: 429, retryAfter: new Date(now + 7_000).toISOString() },
    { status: 429, retryAfter: (now + 7_000) / 1_000 },
    'HTTP 429\nRetry-After: 7',
  ]) {
    const decision = classifyError(error, undefined, { now, providerErrorStreak: 50 });
    assert.equal(decision.category, 'rate_limit');
    assert.equal(decision.backoffMs, 7_000);
    assert.equal(classifyError(error, [], { now, retryAfterMs: 0 }).backoffMs, 0);
    assert.equal(classifyError(error, null, { now, retryAfterMs: 400_000 }).backoffMs, 400_000);
  }
  const error = { status: 429, headers: { 'Retry-After': 'invalid' } };
  assert.equal(classifyError(error, null, { now }).backoffMs, 30_000);
  const rules = [{ match: '429', respectRetryAfter: false, backoffMs: 42 }];
  assert.equal(classifyError({ status: 429, retryAfter: 7 }, rules, { now }).backoffMs, 42);
});

test('provider pauses accept Retry-After when no clock is available', () => {
  const error = { message: '未通过模型安全审核', headers: { retryAfter: 7 } };
  assert.equal(classifyError(error, null, { now }).cooldownUntil, now + 7_000);
  assert.equal(classifyError(error, null, { now, retryAfterMs: 15 }).cooldownMs, 15);
  const rules = [{ match: 'wait', action: 'pause_provider', respectRetryAfter: true }];
  assert.equal(classifyError('wait\nRetry-After: 12', rules, { now }).cooldownMs, 12_000);
});

test('only provider streak scales retry and the configured maximum caps it', () => {
  for (const [streak, backoff] of [[-1, 8_000], [0, 8_000], [3, 24_000], [10, 60_000]]) {
    const decision = classifyError('concurrency cap', {}, { providerErrorStreak: streak, attempt: 90 });
    assert.equal(decision.backoffMs, backoff);
  }
  const custom = [{ match: 'wait', action: 'retry_new_thread', backoffMs: 50, maxBackoffMs: 120 }];
  assert.equal(classifyError('wait', custom, { providerErrorStreak: 3 }).backoffMs, 120);
  assert.equal(classifyError('wait', [{ match: 'wait', backoffMs: 0 }]).backoffMs, 0);
});

test('missing policies copy defaults without sharing mutable rule objects', () => {
  for (const rules of [undefined, null]) {
    const normalized = normalizeErrorPolicy(rules);
    assert.deepEqual(normalized, DEFAULT_ERROR_POLICY);
    assert.notEqual(normalized, DEFAULT_ERROR_POLICY);
    normalized[0].action = 'ignore';
    assert.equal(DEFAULT_ERROR_POLICY[0].action, 'fail');
  }
  for (const group of [undefined, {}, { errorPolicy: null }]) {
    assert.equal(classifyError('429', group).category, 'rate_limit');
  }
});

test('group policy replaces defaults, preserves order and returns metadata', () => {
  const rules = [
    { name: 'first', match: '429', category: 'busy', action: 'skip', note: 'queue full' },
    { name: 'second', match: '429', action: 'cancel' },
  ];
  const result = classifyError('429', { errorPolicy: rules });
  assert.equal(result.matchedRule.name, 'first');
  assert.equal(result.category, 'busy');
  assert.equal(result.action, 'skip');
  assert.equal(result.note, 'queue full');
  assert.equal(classifyError('429', rules.toReversed()).action, 'cancel');
  assert.equal(classifyError('rotate_required', rules).category, 'unknown');
});

test('empty lists and misses return the 10s unknown retry without a matched rule', () => {
  assert.deepEqual(normalizeErrorPolicy([]), []);
  for (const policy of [[], { errorPolicy: [] }, ['other']]) {
    const result = classifyError('429', policy);
    assert.equal(result.matchedRule, null);
    assert.equal(result.category, 'unknown');
    assert.equal(result.action, 'retry');
    assert.equal(result.backoffMs, 10_000);
    assert.equal(result.shouldRetry, true);
  }
});

test('shorthands preserve explicit flags without reusing a global lastIndex', () => {
  assert.equal(normalizeErrorPolicy('busy')[0].action, 'retry');
  assert.equal(classifyError('BUSY', ['busy']).matchedRule.match, 'busy');
  assert.equal(classifyError('BUSY', ['/busy/']).matchedRule, null);
  const pattern = /busy/gi;
  pattern.lastIndex = 3;
  for (const match of [pattern, '/busy/ig']) {
    const rules = normalizeErrorPolicy({ match, action: 'cancel' });
    assert.equal(classifyError('BUSY', rules).action, 'cancel');
    assert.equal(classifyError('BUSY', rules).action, 'cancel');
  }
  assert.equal(pattern.lastIndex, 3);
});

test('bad matches, cooldown expressions and actions retain diagnostics and are skipped', () => {
  const invalid = ['[', '/ok/zz', { action: 'skip' }, { match: 'ok', action: 'invalid' },
    { match: 'ok', action: 'pause_provider', cooldownRegex: '(' },
    { match: 'ok', action: 'pause_provider', cooldownRegex: { toString: null } }];
  const normalized = normalizeErrorPolicy(invalid);
  assert.equal(normalized.length, invalid.length);
  for (const rule of normalized) assert.ok(rule.error);
  for (const rules of [invalid, normalized]) {
    assert.equal(classifyError('ok', rules).matchedRule, null);
    assert.equal(classifyError('ok', [...rules, { match: 'ok', action: 'fail' }]).shouldFail, true);
  }
});

test('each action sets only the appropriate decision flags', () => {
  const actions = {
    retry: ['shouldRetry'], retry_new_thread: ['shouldRetry', 'newThread'],
    fail: ['shouldFail'], skip: ['skip'], cancel: ['cancel'], pause_provider: ['shouldRetry'],
    handoff: ['shouldHandoff'], handoff_or_fail: ['shouldHandoff', 'fallbackFail'], ignore: [],
  };
  assert.deepEqual(VALID_ACTIONS, Object.keys(actions));
  for (const [action, expected] of Object.entries(actions)) {
    const result = classifyError('example', [{ match: 'example', action }], { now });
    for (const flag of ['shouldRetry', 'shouldHandoff', 'shouldFail']) {
      assert.equal(result[flag], expected.includes(flag), action);
    }
    const flags = Object.keys(result).filter(key => result[key] === true);
    assert.deepEqual(flags.sort(), expected.sort(), action);
  }
});
