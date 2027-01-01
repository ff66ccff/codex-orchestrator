import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import {
  assertApprovalPolicyAllowed,
  assertSandboxAllowed,
  assertWritePathsSafe,
  evaluateModelPolicy,
  normalizeUserInput,
  parseBoolEnv,
  parseIntEnv,
  parseKeyValueMapEnv,
  parseListEnv,
  parseModelPoolsEnv,
  toSandboxPolicy,
} from '../src/guards.mjs';
import { Orchestrator } from '../src/orchestrator/orchestrator.mjs';
import { CodexAppServerClient } from '../src/app-server-client.mjs';
import { buildTools } from '../src/tools.mjs';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function withEnv(values, fn) {
  const previous = new Map();
  for (const [key, value] of Object.entries(values)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = String(value);
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('src modules load and lib paths remain compatible', async () => {
  const [srcClient, libClient, srcGuards, libGuards, srcOrchestrator, libOrchestrator, srcState, libState, srcTools, libTools] = await Promise.all([
    import('../src/app-server-client.mjs'),
    import('../lib/app-server-client.mjs'),
    import('../src/guards.mjs'),
    import('../lib/guards.mjs'),
    import('../src/orchestrator/orchestrator.mjs'),
    import('../lib/orchestrator.mjs'),
    import('../src/state-reader.mjs'),
    import('../lib/state-reader.mjs'),
    import('../src/tools.mjs'),
    import('../lib/tools.mjs'),
  ]);

  assert.equal(srcClient.CodexAppServerClient, libClient.CodexAppServerClient);
  assert.equal(srcGuards.getGuardConfig, libGuards.getGuardConfig);
  assert.equal(srcOrchestrator.Orchestrator, libOrchestrator.Orchestrator);
  assert.equal(srcState.getCodexHome, libState.getCodexHome);
  assert.equal(srcTools.buildTools, libTools.buildTools);

  const client = new CodexAppServerClient();
  try {
    const names = buildTools(client).map((tool) => tool.name);
    assert.ok(names.includes('codex_server_status'));
    assert.ok(names.includes('codex_command_exec'));
  } finally {
    client.close();
  }
});

test('guard parsers and pure policy helpers preserve their contracts', async () => {
  await withEnv({ TEST_INT: ' 17 ', TEST_BOOL: 'yes', TEST_LIST: 'a, b,,c', TEST_MAP: 'one=1,two=2', TEST_POOLS: 'fast=a/model|b/model;a=a/model' }, async () => {
    assert.equal(parseIntEnv('TEST_INT', 0, { min: 1, max: 20 }), 17);
    assert.equal(parseBoolEnv('TEST_BOOL', false), true);
    assert.deepEqual(parseListEnv('TEST_LIST'), ['a', 'b', 'c']);
    assert.deepEqual(parseKeyValueMapEnv('TEST_MAP'), { one: '1', two: '2' });
    assert.deepEqual(parseModelPoolsEnv('TEST_POOLS'), { fast: ['a/model', 'b/model'], a: ['a/model'] });
  });

  const cfg = {
    blockedModelPatterns: ['blocked'],
    modelConcurrencyLimits: { 'provider/': 2 },
    defaultSandbox: 'read-only',
    allowDangerousSandbox: false,
    defaultApprovalPolicy: 'never',
    protectedPaths: [],
    warnWorkspaceRootWrite: true,
    workspaceRoot: process.cwd(),
  };
  assert.equal(evaluateModelPolicy('blocked/model', cfg).allowed, false);
  assert.equal(evaluateModelPolicy('provider/model', cfg).concurrencyCap, 2);
  assert.equal(assertSandboxAllowed(undefined, cfg), 'read-only');
  assert.equal(assertApprovalPolicyAllowed(undefined, cfg), 'never');
  assert.deepEqual(toSandboxPolicy('workspace-write', { networkAccess: true, writableRoots: ['.'] }), {
    type: 'workspaceWrite',
    networkAccess: true,
    writableRoots: [path.resolve('.')],
  });
  assert.deepEqual(normalizeUserInput('hello', null), [{ type: 'text', text: 'hello' }]);
  assert.throws(() => normalizeUserInput('', []), /Provide either/);
  assert.deepEqual(assertWritePathsSafe('workspace-write', process.cwd(), [], cfg), [
    'cwd is workspace root under write mode; ensure edits stay within the intended scope.',
  ]);
});

test('orchestrator persists state and preserves live runtime flags on disk sync', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'codex-orchestrator-foundation-'));
  const stateFile = path.join(tempDir, 'nested', 'state.json');
  const options = {
    stateFile,
    client: {},
    callTool: async () => undefined,
  };
  try {
    await withEnv({ CODEX_MCP_WORKSPACE_ROOT: tempDir, CODEX_MCP_MODEL_CONCURRENCY_LIMITS: '', CODEX_MCP_DEFAULT_MODEL: '' }, async () => {
      const orchestrator = new Orchestrator(options);
      const added = orchestrator.addTasks([{ title: 'Persisted task', prompt: 'Check persistence', model: 'example/model', cwd: tempDir }]);
      assert.equal(added.length, 1);
      assert.match(added[0].id, /^t-\d+$/);
      const taskId = added[0].id;
      assert.equal(orchestrator.listTasks().tasks[0].status, 'pending');

      const disk = JSON.parse(await readFile(stateFile, 'utf8'));
      assert.equal(disk.version, 1);
      assert.equal(disk.tasks[0].title, 'Persisted task');
      assert.equal(disk.tasks[0].id, taskId);

      const reloaded = new Orchestrator(options);
      assert.equal(reloaded.listTasks().tasks[0].id, taskId);
      assert.equal(reloaded.listTasks().tasks[0].status, 'pending');

      orchestrator.state.tasks = [{
        id: 't-live',
        status: 'active',
        turnActive: true,
        needsResume: false,
        threadId: 'thread-live',
        followups: 2,
        rounds: { total: 4 },
        note: 'driver-owned',
      }];
      orchestrator._lockFile = path.join(tempDir, 'driver.lock');
      orchestrator._writeStateFile();

      const external = JSON.parse(await readFile(stateFile, 'utf8'));
      external.tasks[0] = {
        ...external.tasks[0],
        prompt: 'external edit',
        turnActive: false,
        needsResume: true,
        threadId: 'thread-external',
        followups: 0,
        rounds: null,
        note: 'external process',
      };
      await writeFile(stateFile, JSON.stringify(external, null, 2));
      await utimes(stateFile, new Date(), new Date(Date.now() + 5000));

      assert.equal(orchestrator._syncFromDiskIfChanged(), true);
      assert.equal(orchestrator.state.tasks[0].prompt, 'external edit');
      assert.equal(orchestrator.state.tasks[0].turnActive, true);
      assert.equal(orchestrator.state.tasks[0].needsResume, false);
      assert.equal(orchestrator.state.tasks[0].threadId, 'thread-live');
      assert.equal(orchestrator.state.tasks[0].followups, 2);
      assert.deepEqual(orchestrator.state.tasks[0].rounds, { total: 4 });
      assert.equal(orchestrator.state.tasks[0].note, 'driver-owned');

      orchestrator._lockFile = null;
      await orchestrator.stop();
      await reloaded.stop();
    });
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('only one orchestrator instance drives a shared state file', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'codex-orchestrator-lock-'));
  const stateFile = path.join(tempDir, 'state.json');
  const client = { seq: 0, waitForEvents: async () => ({ latestSeq: 0, events: [] }) };
  const options = { stateFile, client, callTool: async () => ({}) };
  const first = await withEnv({ CODEX_MCP_WORKSPACE_ROOT: tempDir }, async () => new Orchestrator(options));
  const second = await withEnv({ CODEX_MCP_WORKSPACE_ROOT: tempDir }, async () => new Orchestrator(options));
  try {
    first.attach();
    second.attach();
    assert.ok(first._lockFile);
    assert.equal(second._lockFile, undefined);

    second.addTasks([{ title: 'external', prompt: 'sync', model: 'provider/model', cwd: tempDir }]);
    assert.equal(first._syncFromDiskIfChanged(), true);
    assert.equal(first.listTasks().total, 1);
  } finally {
    await first.stop();
    await second.stop();
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('server handles initialize and tools/list over stdio without Codex', () => {
  const result = spawnSync(process.execPath, [path.join(rootDir, 'tests', 'server-smoke-helper.mjs')], {
    cwd: rootDir,
    stdio: 'inherit',
    windowsHide: true,
    env: {
      ...process.env,
      CODEX_MCP_PROVIDER_NOTES: '',
      CODEX_MCP_MODEL_CONCURRENCY_LIMITS: '',
      CODEX_MCP_BLOCKED_MODEL_PATTERNS: '',
      CODEX_MCP_MODEL_POOLS: '',
    },
  });
  assert.equal(result.status, 0);
});
