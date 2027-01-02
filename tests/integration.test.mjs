import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { loadConfig, resolvePaths, updateConfig } from '../src/config/workspace-config.mjs';
import { getGuardConfig } from '../src/guards.mjs';
import { Orchestrator } from '../src/orchestrator/orchestrator.mjs';
import { buildTools } from '../src/tools.mjs';

function makeRoot(prefix = 'codex-orch-integration-') {
  return fs.mkdtempSync(path.join('E:\\DevCache', prefix));
}

function withEnv(values, fn) {
  const previous = new Map();
  for (const [key, value] of Object.entries(values)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = String(value);
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function makeHarness({ rounds = { total: 15, assistant: 15, calls: 0 }, configure } = {}) {
  const root = makeRoot();
  const stateFile = path.join(root, 'state.json');
  const calls = [];
  const client = { seq: 0, waitForEvents: async () => ({ latestSeq: 0, events: [] }) };
  const callTool = async (name, args) => {
    calls.push({ name, args });
    if (name === 'codex_spawn_thread') return { threadId: `thread-${calls.filter((call) => call.name === name).length}` };
    return { ok: true };
  };
  const orchestrator = withEnv({
    CODEX_MCP_WORKSPACE_ROOT: root,
    CODEX_MCP_ORCH_STATE: stateFile,
    CODEX_MCP_CONFIG: undefined,
  }, () => new Orchestrator({ client, callTool, stateFile, countRounds: () => rounds }));
  updateConfig((config) => {
    config.orchestrator.spawnGapMs = 0;
    if (configure) configure(config);
    return config;
  }, { workspaceRoot: root });
  orchestrator._reloadConfig();
  orchestrator.state.settings.spawnGapMs = 0;
  orchestrator.state.running = true;
  return { root, stateFile, calls, orchestrator };
}

function cleanup(harness) {
  harness.orchestrator.stop();
  fs.rmSync(harness.root, { recursive: true, force: true });
}

test('workspace config is the single source and state omits legacy settings', () => {
  const first = makeRoot('codex-config-first-');
  const second = makeRoot('codex-config-second-');
  try {
    const firstConfig = resolvePaths({ workspaceRoot: first }).configFile;
    const secondConfig = resolvePaths({ workspaceRoot: second }).configFile;
    assert.notEqual(firstConfig, secondConfig);
    updateConfig((config) => {
      config.guards.maxConcurrency = 3;
      config.orchestrator.minRounds = 17;
      return config;
    }, { workspaceRoot: first });
    assert.equal(loadConfig({ workspaceRoot: first }).guards.maxConcurrency, 3);
    assert.equal(loadConfig({ workspaceRoot: second, env: {} }).guards.maxConcurrency, 16);
    withEnv({ CODEX_MCP_WORKSPACE_ROOT: first, CODEX_MCP_CONFIG: undefined }, () => {
      assert.equal(getGuardConfig().maxConcurrency, 3);
    });
    const harness = makeHarness();
    try {
      harness.orchestrator.addTasks([{ title: 'persist', prompt: 'work', model: 'provider/model', cwd: harness.root }]);
      const persisted = JSON.parse(fs.readFileSync(harness.stateFile, 'utf8'));
      assert.equal(Object.hasOwn(persisted, 'settings'), false);
    } finally {
      cleanup(harness);
    }
  } finally {
    fs.rmSync(first, { recursive: true, force: true });
    fs.rmSync(second, { recursive: true, force: true });
  }
});

test('updateSettings writes policy groups and provider mappings to config.json', () => {
  const h = makeHarness();
  try {
    h.orchestrator.updateSettings({
      policyGroups: { default: { limits: { maxCalls: 9 } }, strict: { limits: { maxCalls: 3 }, warnRatio: 0.5 } },
      providerPolicyGroups: { 'provider/': 'strict', '*': 'default' },
      defaultPolicyGroup: 'default',
    });
    const config = loadConfig({ workspaceRoot: h.root, env: {} });
    assert.equal(config.policyGroups.strict.limits.maxCalls, 3);
    assert.deepEqual(config.orchestrator.providerPolicyGroups, { 'provider/': 'strict', '*': 'default' });
    assert.equal(h.orchestrator.getStatus({ includeTasks: false }).policyGroups.strict.limits.maxCalls, 3);
  } finally {
    cleanup(h);
  }
});

test('policy warning queues a handoff turn and creates a successor task', async () => {
  const h = makeHarness({
    rounds: { total: 1, assistant: 1, calls: 0 },
    configure: (config) => {
      config.orchestrator.spawnGapMs = 0;
      config.policyGroups.default.limits.maxAssistantRounds = 2;
      config.policyGroups.default.limits.maxCalls = 100;
      config.policyGroups.default.limits.maxInputTokens = 250000;
      config.policyGroups.default.warnRatio = 0.5;
    },
  });
  try {
    const [added] = h.orchestrator.addTasks([{
      title: 'handoff me', prompt: 'work', model: 'ccs-pirten/gpt-6.3-astra',
      group: 'review', ownedPaths: ['src/a'], cwd: h.root,
    }]);
    await h.orchestrator.tick();
    await h.orchestrator.onTurnCompleted({
      threadId: 'thread-1', data: { status: 'completed', finalMessage: 'partial progress' },
    });
    const first = h.orchestrator.state.tasks.find((task) => task.id === added.id);
    assert.equal(first.status, 'active');
    assert.equal(first.handoffPending, true);
    await h.orchestrator.tick();
    assert.ok(h.calls.some((call) => call.name === 'codex_send_turn' && call.args.prompt.includes('HANDOFF.md')));
    await h.orchestrator.onTurnCompleted({
      threadId: 'thread-1', data: { status: 'completed', finalMessage: 'saved HANDOFF.md' },
    });
    const successor = h.orchestrator.state.tasks.find((task) => task.parentTaskId === added.id);
    assert.equal(first.status, 'handed_off');
    assert.equal(first.qualifying, false);
    assert.ok(successor);
    assert.equal(successor.status, 'pending');
    assert.match(successor.prompt, /HANDOFF\.md/);
    assert.equal(successor.cwd, h.root);
    assert.deepEqual(successor.ownedPaths, ['src/a']);
    assert.equal(successor.group, 'review');
  } finally {
    cleanup(h);
  }
});

test('rotate_required creates a successor without resuming the old thread', async () => {
  const h = makeHarness();
  try {
    const [added] = h.orchestrator.addTasks([{ title: 'rotate', prompt: 'work', model: 'provider/model', cwd: h.root }]);
    await h.orchestrator.tick();
    await h.orchestrator.onTurnCompleted({
      threadId: 'thread-1',
      data: { status: 'failed', error: { message: 'rotate_required', status: 429 } },
    });
    const successor = h.orchestrator.state.tasks.find((task) => task.parentTaskId === added.id);
    assert.ok(successor);
    assert.equal(h.orchestrator.state.tasks.find((task) => task.id === added.id).status, 'handed_off');
    const sendsBefore = h.calls.filter((call) => call.name === 'codex_send_turn').length;
    await h.orchestrator.tick();
    assert.equal(h.calls.filter((call) => call.name === 'codex_send_turn').length, sendsBefore);
  } finally {
    cleanup(h);
  }
});

test('safety blocked 403 is terminal and never resumes', async () => {
  const h = makeHarness();
  try {
    const [added] = h.orchestrator.addTasks([{ title: 'blocked', prompt: 'work', model: 'provider/model', cwd: h.root }]);
    await h.orchestrator.tick();
    await h.orchestrator.onTurnCompleted({
      threadId: 'thread-1',
      data: { status: 'failed', error: { message: 'session blocked by safety policy', status: 403 } },
    });
    const task = h.orchestrator.state.tasks.find((item) => item.id === added.id);
    assert.equal(task.status, 'failed');
    assert.equal(task.lastErrorInfo.action, 'fail');
    const sendsBefore = h.calls.filter((call) => call.name === 'codex_send_turn').length;
    await h.orchestrator.tick();
    assert.equal(h.calls.filter((call) => call.name === 'codex_send_turn').length, sendsBefore);
  } finally {
    cleanup(h);
  }
});

test('safety cooldown pauses the provider and 429 uses backoff', async () => {
  const cooldownHarness = makeHarness({ rounds: { total: 0, assistant: 0, calls: 0 } });
  try {
    const [added] = cooldownHarness.orchestrator.addTasks([{ title: 'cooldown', prompt: 'work', model: 'provider/model', cwd: cooldownHarness.root }]);
    await cooldownHarness.orchestrator.tick();
    await cooldownHarness.orchestrator.onTurnCompleted({
      threadId: 'thread-1',
      data: { status: 'failed', error: { message: '未通过模型安全审核，API 调用暂停到 23:59' } },
    });
    const task = cooldownHarness.orchestrator.state.tasks.find((item) => item.id === added.id);
    assert.equal(task.status, 'pending');
    assert.ok(cooldownHarness.orchestrator._cooldown[task.provider] > Date.now());
  } finally {
    cleanup(cooldownHarness);
  }

  const retryHarness = makeHarness({ rounds: { total: 0, assistant: 0, calls: 0 } });
  try {
    const [added] = retryHarness.orchestrator.addTasks([{ title: '429', prompt: 'work', model: 'provider/model', cwd: retryHarness.root }]);
    await retryHarness.orchestrator.tick();
    await retryHarness.orchestrator.onTurnCompleted({
      threadId: 'thread-1', data: { status: 'failed', error: { message: '429 Too Many Requests', status: 429 } },
    });
    const task = retryHarness.orchestrator.state.tasks.find((item) => item.id === added.id);
    assert.equal(task.status, 'pending');
    assert.ok(retryHarness.orchestrator._cooldown[task.provider] >= Date.now() + 29_000);
  } finally {
    cleanup(retryHarness);
  }
});

test('custom ignore completes the turn path without an automatic retry', async () => {
  const h = makeHarness({
    configure: (config) => {
      config.policyGroups.default.errorPolicy = [{ match: 'ignored transport error', action: 'ignore' }];
    },
  });
  try {
    const [added] = h.orchestrator.addTasks([{ title: 'ignore', prompt: 'work', model: 'provider/model', cwd: h.root }]);
    await h.orchestrator.tick();
    await h.orchestrator.onTurnCompleted({
      threadId: 'thread-1',
      data: { status: 'failed', error: { message: 'ignored transport error' } },
    });
    const task = h.orchestrator.state.tasks.find((item) => item.id === added.id);
    assert.equal(task.status, 'qualified');
    assert.equal(task.lastErrorInfo.action, 'ignore');
    const sendsBefore = h.calls.filter((call) => call.name === 'codex_send_turn').length;
    await h.orchestrator.tick();
    assert.equal(h.calls.filter((call) => call.name === 'codex_send_turn').length, sendsBefore);
  } finally {
    cleanup(h);
  }
});

test('turn-completed error policy receives structured Retry-After', async () => {
  const h = makeHarness({ rounds: { total: 0, assistant: 0, calls: 0 } });
  try {
    const [added] = h.orchestrator.addTasks([{ title: 'retry-after', prompt: 'work', model: 'provider/model', cwd: h.root }]);
    await h.orchestrator.tick();
    await h.orchestrator.onTurnCompleted({
      threadId: 'thread-1',
      data: { status: 'failed', error: { message: '429 Too Many Requests', retryAfter: 7 } },
    });
    const task = h.orchestrator.state.tasks.find((item) => item.id === added.id);
    assert.equal(task.status, 'pending');
    assert.ok(h.orchestrator._cooldown[task.provider] >= Date.now() + 6_000);
    assert.ok(h.orchestrator._cooldown[task.provider] < Date.now() + 12_000);
  } finally {
    cleanup(h);
  }
});

test('custom error policy can override rotate_required on a failed turn', async () => {
  const h = makeHarness({
    configure: (config) => {
      config.policyGroups.default.errorPolicy = [{ match: 'rotate_required', action: 'fail' }];
    },
  });
  try {
    const [added] = h.orchestrator.addTasks([{ title: 'custom rotate', prompt: 'work', model: 'provider/model', cwd: h.root }]);
    await h.orchestrator.tick();
    await h.orchestrator.onTurnCompleted({
      threadId: 'thread-1',
      data: { status: 'failed', headers: { 'X-Pirten-Handoff-Status': 'rotate_required' }, error: { message: 'provider stopped' } },
    });
    const task = h.orchestrator.state.tasks.find((item) => item.id === added.id);
    assert.equal(task.status, 'failed');
    assert.equal(task.lastErrorInfo.action, 'fail');
    assert.equal(h.orchestrator.state.tasks.filter((item) => item.parentTaskId === added.id).length, 0);
  } finally {
    cleanup(h);
  }
});

test('normal short completion still queues the minRounds follow-up in the same thread', async () => {
  const h = makeHarness({ rounds: { total: 1, assistant: 1, calls: 0 } });
  try {
    const [added] = h.orchestrator.addTasks([{ title: 'follow-up', prompt: 'work', model: 'provider/model', cwd: h.root }]);
    await h.orchestrator.tick();
    await h.orchestrator.onTurnCompleted({ threadId: 'thread-1', data: { status: 'completed', finalMessage: 'short' } });
    const task = h.orchestrator.state.tasks.find((item) => item.id === added.id);
    assert.equal(task.status, 'active');
    assert.equal(task.followups, 1);
    assert.equal(task.needsResume, true);
    await h.orchestrator.tick();
    assert.equal(h.calls.at(-1).name, 'codex_send_turn');
    assert.equal(h.calls.at(-1).args.threadId, 'thread-1');
    assert.match(h.calls.at(-1).args.prompt, /SAME session/);
  } finally {
    cleanup(h);
  }
});

test('results, filters, and owned path conflicts are visible', async () => {
  const h = makeHarness();
  try {
    const [first] = h.orchestrator.addTasks([{ title: 'alpha PR', prompt: 'work', model: 'provider/model', cwd: h.root, group: 'alpha', ownedPaths: ['src/**'] }]);
    const second = h.orchestrator.addTasks([{ title: 'beta conflict', prompt: 'work', model: 'provider/model', cwd: h.root, group: 'beta', ownedPaths: ['src/file.mjs'] }]);
    assert.equal(second.warnings.length, 1);
    h.orchestrator.updateSettings({ rejectScopeConflicts: true });
    assert.throws(() => h.orchestrator.addTasks([{ title: 'reject', prompt: 'work', model: 'provider/model', cwd: h.root, ownedPaths: ['src/x'] }]), /ownedPaths conflicts/);
    await h.orchestrator.tick();
    await h.orchestrator.onTurnCompleted({
      threadId: 'thread-1',
      data: { status: 'completed', finalMessage: 'done https://github.com/ff66ccff/codex-orchestrator/pull/42' },
    });
    const listed = h.orchestrator.listTasks({ group: 'alpha', search: 'pull/42', ids: [first.id] });
    assert.equal(listed.total, 1);
    assert.deepEqual(listed.tasks[0].prUrls, ['https://github.com/ff66ccff/codex-orchestrator/pull/42']);
    assert.match(listed.tasks[0].result.summary, /pull\/42/);
    assert.equal(h.orchestrator.getStatus({ search: 'alpha', taskLimit: 10 }).tasks.length, 1);
  } finally {
    cleanup(h);
  }
});

test('workspace layer tools roundtrip a temp directory', async () => {
  const base = makeRoot('codex-layer-base-');
  const workspace = makeRoot('codex-layer-work-');
  fs.writeFileSync(path.join(base, 'tracked.txt'), 'base');
  const tools = buildTools({});
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  try {
    const created = await byName.get('codex_workspace_create').handler({
      baseDir: base, workspaceDir: workspace, ownedPaths: ['owned.txt'], git: false,
    });
    await byName.get('codex_workspace_write').handler({ workspace: created.metadataFile, path: 'tracked.txt', data: 'changed' });
    await byName.get('codex_workspace_write').handler({ workspace: created.metadataFile, path: 'owned.txt', data: 'new' });
    const diff = await byName.get('codex_workspace_diff').handler({ workspace: created.metadataFile });
    assert.ok(diff.modified.includes('tracked.txt'));
    assert.ok(diff.added.includes('owned.txt'));
    const target = makeRoot('codex-layer-target-');
    await byName.get('codex_workspace_apply').handler({ workspace: created.metadataFile, targetDir: target });
    assert.equal(fs.readFileSync(path.join(target, 'tracked.txt'), 'utf8'), 'changed');
    assert.deepEqual((await byName.get('codex_workspace_verify').handler({ workspace: created.metadataFile })).scopeViolations, []);
    await byName.get('codex_workspace_dispose').handler({ workspace: created.metadataFile });
    fs.rmSync(target, { recursive: true, force: true });
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});
