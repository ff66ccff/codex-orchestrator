import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_HANDOFF_PROMPT,
  DEFAULT_LIMITS,
  DEFAULT_SUCCESSOR_PROMPT,
  DEFAULT_WARN_RATIO,
  evaluateUsage,
  formatHandoffPrompt,
  formatSuccessorPrompt,
  normalizePolicyGroup,
  normalizePolicyGroups,
  renderPrompt,
  resolvePolicyGroup,
} from '../src/policy/policy-groups.mjs';

test('defaults cover every metric and do not share mutable limits', () => {
  assert.deepEqual(DEFAULT_LIMITS, {
    maxCalls: 100, maxAssistantRounds: 100, maxInputTokens: 250_000,
  });
  assert.equal(DEFAULT_WARN_RATIO, 0.85);
  const groups = normalizePolicyGroups();
  assert.deepEqual(groups, {
    default: {
      name: 'default',
      description: '',
      limits: DEFAULT_LIMITS,
      warnRatio: DEFAULT_WARN_RATIO,
      autoHandoff: true,
      handoffPrompt: DEFAULT_HANDOFF_PROMPT,
      successorPrompt: DEFAULT_SUCCESSOR_PROMPT,
      errorPolicy: undefined,
    },
  });
  groups.default.limits.maxCalls = 1;
  assert.equal(normalizePolicyGroup('other').limits.maxCalls, 100);
});

test('custom groups override individual fields, including the default group', () => {
  const errorPolicy = [{ match: 'capacity', action: 'pause', delayMs: 50 }];
  const groups = normalizePolicyGroups({
    default: { limits: { maxCalls: 50 } },
    small: {
      description: 'Short jobs',
      limits: { maxAssistantRounds: 10 },
      warnRatio: 1,
      autoHandoff: false,
      handoffPrompt: 'Save {{title}}',
      successorPrompt: 'Resume {{taskId}}',
      errorPolicy,
    },
  });
  assert.deepEqual(groups.default.limits, { ...DEFAULT_LIMITS, maxCalls: 50 });
  assert.deepEqual(groups.small, {
    name: 'small',
    description: 'Short jobs',
    limits: { ...DEFAULT_LIMITS, maxAssistantRounds: 10 },
    warnRatio: 1,
    autoHandoff: false,
    handoffPrompt: 'Save {{title}}',
    successorPrompt: 'Resume {{taskId}}',
    errorPolicy,
  });
});

test('invalid settings fall back independently without discarding valid limits', () => {
  for (const warnRatio of [0, -1, 1.1, NaN, Infinity, 'invalid']) {
    const group = normalizePolicyGroup('custom', {
      description: 2,
      limits: { maxCalls: NaN, maxAssistantRounds: 20, maxInputTokens: Infinity },
      warnRatio,
      autoHandoff: 'false',
      handoffPrompt: '   ',
      successorPrompt: 42,
      errorPolicy: {},
    });
    assert.deepEqual(group, normalizePolicyGroup('custom', { limits: { maxAssistantRounds: 20 } }));
  }
});

test('configured limits must be positive and invalid group names and maps are rejected', () => {
  const group = normalizePolicyGroup('configured', {
    limits: { maxCalls: 0, maxAssistantRounds: -1, maxInputTokens: 500 },
  });
  assert.deepEqual(group.limits, { ...DEFAULT_LIMITS, maxInputTokens: 500 });
  assert.throws(() => normalizePolicyGroup('  '), /name must be a non-empty string/);
  assert.throws(() => normalizePolicyGroups([]), /object keyed by group name/);
});

test('provider matching respects path boundaries, wildcards and longest prefixes', () => {
  const errorPolicy = [{ match: 'busy', action: 'wait' }];
  const config = {
    orchestrator: {
      policyGroups: {
        specific: { limits: { maxCalls: 25 }, errorPolicy },
        family: {}, general: {}, catchAll: {}, fallback: {},
      },
      defaultPolicyGroup: 'fallback',
      providerPolicyGroups: {
        'alpha/model*': 'family',
        'alpha/model/': 'specific',
        'alpha/': 'general',
        'alpha-*': 'family',
        '*': 'catchAll',
      },
    },
  };
  for (const [provider, name] of [
    ['ALPHA///', 'general'],
    ['alpha/other', 'general'],
    ['alphabet', 'catchAll'],
    ['alpha-2/model', 'family'],
    ['alpha/model-v2', 'family'],
    ['alpha/model', 'specific'],
    ['alpha/model/variant/', 'specific'],
    ['other', 'catchAll'],
  ]) {
    const match = resolvePolicyGroup(provider, config);
    assert.equal(match.name, name, provider);
    assert.equal(match.group.name, name);
    assert.equal(match.warning, undefined);
  }
  const { group } = resolvePolicyGroup('alpha/model/', config);
  assert.equal(group.limits.maxCalls, 25);
  assert.deepEqual(group.errorPolicy, errorPolicy);
});

test('top-level mappings and definitions work with a configured default', () => {
  const config = {
    policyGroups: { main: {}, extra: {} },
    providerPolicyGroups: { 'alpha/*': 'extra' },
    orchestrator: { defaultPolicyGroup: 'main' },
  };
  assert.equal(resolvePolicyGroup('alpha/model', config).name, 'extra');
  assert.equal(resolvePolicyGroup('alpha/', config).name, 'extra');
  assert.equal(resolvePolicyGroup('alpha', config).name, 'extra');
  assert.equal(resolvePolicyGroup('alpha-2', config).name, 'main');
  assert.equal(resolvePolicyGroup('other').name, 'default');
});

test('a resolved budget governs handoff and rotation even with overlapping rules', () => {
  const config = {
    providerPolicyGroups: { alpha: 'default' },
    orchestrator: {
      policyGroups: { short: { limits: { maxCalls: 8 }, warnRatio: 0.75 } },
      providerPolicyGroups: { '*': 'default', alpha: 'short', 'alpha*': 'default' },
    },
  };
  const { group } = resolvePolicyGroup('alpha/model', config);
  assert.equal(evaluateUsage({ calls: 5 }, group).status, 'ok');
  const warn = evaluateUsage({ calls: '6' }, group);
  assert.equal(warn.status, 'warn');
  assert.equal(warn.shouldHandoff, true);
  assert.equal(warn.usage.calls, 6);
  const rotate = evaluateUsage({ calls: 8 }, group);
  assert.equal(rotate.status, 'rotate_required');
  assert.equal(rotate.shouldHandoff, false);
  assert.equal(rotate.shouldRotate, true);
});

test('a missing target falls back to the actual default with a warning', () => {
  const config = {
    orchestrator: {
      policyGroups: { default: { warnRatio: 0.6 }, other: {} },
      providerPolicyGroups: { alpha: 'missing', beta: 'constructor', '*': 'other' },
      defaultPolicyGroup: 'other',
    },
  };
  const result = resolvePolicyGroup('alpha', config);
  assert.equal(result.name, 'default');
  assert.equal(result.group.warnRatio, 0.6);
  assert.match(result.warning, /missing/);
  assert.equal(resolvePolicyGroup('beta', config).name, 'default');
  const unknown = resolvePolicyGroup('gamma', { orchestrator: { defaultPolicyGroup: 'absent' } });
  assert.equal(unknown.name, 'default');
  assert.match(unknown.warning, /absent/);
});

test('missing and invalid counts yield a complete zero usage report', () => {
  const zero = { calls: 0, assistantRounds: 0, inputTokens: 0 };
  const expected = {
    status: 'ok', warnRatio: 0.85, limits: DEFAULT_LIMITS,
    usage: zero, ratios: zero, warnings: [], exceeded: [],
    shouldHandoff: false, shouldRotate: false,
  };
  assert.deepEqual(evaluateUsage(), expected);
  assert.deepEqual(evaluateUsage({ calls: -1, assistantRounds: NaN, inputTokens: 'bad' }), expected);
});

for (const [metric, limit, warning] of [
  ['calls', 100, 85],
  ['assistantRounds', 100, 85],
  ['inputTokens', 250_000, 212_500],
]) {
  test(`${metric} thresholds are inclusive and ratios can exceed one`, () => {
    const check = value => evaluateUsage({ [metric]: value });
    assert.equal(check(warning - 1).status, 'ok');
    const warn = check(warning);
    assert.equal(warn.status, 'warn');
    assert.equal(warn.ratios[metric], 0.85);
    assert.deepEqual(warn.warnings, [metric]);
    assert.deepEqual(warn.exceeded, []);
    assert.equal(warn.shouldHandoff, true);
    assert.equal(warn.shouldRotate, false);
    assert.equal(check(limit - 1).status, 'warn');
    for (const value of [limit, limit + 1]) {
      const rotate = check(value);
      assert.equal(rotate.status, 'rotate_required');
      assert.equal(rotate.shouldRotate, true);
      assert.deepEqual(rotate.exceeded, [metric]);
      assert.equal(rotate.ratios[metric], value / limit);
    }
  });
}

test('hard limits take precedence while retaining other metrics in the warning range', () => {
  const report = evaluateUsage({ calls: 85, assistantRounds: 101, inputTokens: 250_000 });
  assert.equal(report.status, 'rotate_required');
  assert.deepEqual(report.warnings, ['calls']);
  assert.deepEqual(report.exceeded, ['assistantRounds', 'inputTokens']);
});

test('non-positive raw limits disable only those metrics', () => {
  const report = evaluateUsage(
    { calls: 150, assistantRounds: 101, inputTokens: 40 },
    { limits: { maxCalls: 0, maxAssistantRounds: -1, maxInputTokens: 50 }, warnRatio: 0.8 },
  );
  assert.deepEqual(report.ratios, { calls: 0, assistantRounds: 0, inputTokens: 0.8 });
  assert.deepEqual(report.warnings, ['inputTokens']);
  assert.deepEqual(report.exceeded, []);
  assert.equal(report.status, 'warn');
});

test('autoHandoff false suppresses the handoff action but preserves status and rotation', () => {
  const policy = normalizePolicyGroup('manual', { autoHandoff: false, warnRatio: 0.07 });
  const warn = evaluateUsage({ calls: 7 }, policy);
  assert.equal(warn.status, 'warn');
  assert.equal(warn.shouldHandoff, false);
  const rotate = evaluateUsage({ calls: 100 }, policy);
  assert.equal(rotate.status, 'rotate_required');
  assert.equal(rotate.shouldHandoff, false);
  assert.equal(rotate.shouldRotate, true);
});

test('a warning ratio of one goes straight from ok to rotate_required', () => {
  const policy = { warnRatio: 1, limits: { maxCalls: 3 } };
  assert.equal(evaluateUsage({ calls: 2 }, policy).status, 'ok');
  assert.equal(evaluateUsage({ calls: 3 }, policy).status, 'rotate_required');
});

test('prompt substitution is literal, single-pass and limited to own variables', () => {
  const vars = { title: '$& {{taskId}}', taskId: 0 };
  assert.equal(
    renderPrompt('{{title}} / {{ title }} / {{taskId}} / {{unknown}} / {{constructor}}', vars),
    '$& {{taskId}} / $& {{taskId}} / 0 / {{unknown}} / {{constructor}}',
  );
});

test('both formatters use the resolved policy and task context', () => {
  const config = {
    orchestrator: {
      policyGroups: {
        manual: {
          handoffPrompt: 'Save {{title}} ({{taskId}}) in {{policyGroup}}',
          successorPrompt: 'Resume {{taskId}} in {{policyGroup}} for {{title}}',
        },
      },
    },
    providerPolicyGroups: { alpha: 'manual' },
  };
  const { group } = resolvePolicyGroup('alpha/', config);
  const task = { title: 'Review', taskId: 17 };
  assert.equal(formatHandoffPrompt(group, task), 'Save Review (17) in manual');
  assert.equal(formatSuccessorPrompt(group, task), 'Resume 17 in manual for Review');
});

test('default prompts preserve task context and the five required handoff sections', () => {
  const task = { title: 'Build widget', taskId: 'job-17' };
  const group = normalizePolicyGroup('short');
  const handoff = formatHandoffPrompt(group, task);
  const successor = formatSuccessorPrompt(group, task);
  for (const prompt of [handoff, successor]) {
    for (const value of ['HANDOFF.md', 'Build widget', 'job-17', 'short']) {
      assert.ok(prompt.includes(value));
    }
    assert.doesNotMatch(prompt, /\{\{/);
  }
  for (const heading of [
    '当前总目标与验收标准', '已完成改动清单', '已运行验证与真实结果',
    '未完成事项与下一步第一条指令', '关键约束与已排雷结论',
  ]) {
    assert.ok(handoff.includes(heading));
  }
  assert.match(handoff, /可编译/);
  assert.match(handoff, /测试/);
  assert.match(handoff, /可直接复制/);
  assert.match(successor, /关键文件/);
  assert.match(successor, /不要重复/);
});
