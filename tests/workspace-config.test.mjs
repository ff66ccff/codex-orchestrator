import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { test, afterEach } from 'node:test';
import {
  buildConfigFromEnv,
  ensureConfig,
  loadConfig,
  resolvePaths,
  resolveWorkspaceRoot,
  saveConfig,
  updateConfig,
} from '../src/config/workspace-config.mjs';
import { resolvePolicyGroup } from '../src/policy/policy-groups.mjs';

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temporaryRoots = [];

function makeWorkspace(name = 'workspace-') {
  const root = fs.mkdtempSync(path.join('E:\\DevCache', name));
  temporaryRoots.push(root);
  return root;
}

function writeJson(filename, value) {
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  fs.writeFileSync(filename, JSON.stringify(value, null, 2));
}

afterEach(() => {
  while (temporaryRoots.length) {
    const root = temporaryRoots.pop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('resolves workspace-scoped config and state paths independently', () => {
  const first = makeWorkspace();
  const second = makeWorkspace();
  const firstPaths = resolvePaths({ env: {}, workspaceRoot: first });
  const secondPaths = resolvePaths({ env: {}, workspaceRoot: second });

  assert.equal(resolveWorkspaceRoot({ CODEX_MCP_WORKSPACE_ROOT: first }), path.resolve(first));
  assert.equal(firstPaths.workspaceRoot, path.resolve(first));
  assert.equal(firstPaths.configFile, path.join(first, '.codex-orchestrator', 'config.json'));
  assert.equal(firstPaths.stateFile, path.join(first, '.codex-orchestrator', 'state.json'));
  assert.notEqual(firstPaths.configFile, secondPaths.configFile);
  assert.notEqual(firstPaths.stateFile, secondPaths.stateFile);

  const env = {
    CODEX_MCP_CONFIG: path.join(first, 'custom', 'config.json'),
    CODEX_MCP_ORCH_STATE: path.join(first, 'legacy', 'state.json'),
  };
  const overridden = resolvePaths({ env, workspaceRoot: second });
  assert.equal(overridden.configFile, path.join(first, 'custom', 'config.json'));
  assert.equal(overridden.stateFile, path.join(first, 'legacy', 'state.json'));
});

test('builds a normalized configuration from JSON, key-value, bool, list, and numeric env rules', () => {
  const config = buildConfigFromEnv({
    CODEX_MCP_DEFAULT_MODEL: 'provider/model',
    CODEX_MCP_DEFAULT_SANDBOX: 'workspace-write',
    CODEX_MCP_DEFAULT_APPROVAL_POLICY: 'on-request',
    CODEX_MCP_ALLOW_PROVIDER_MODEL_FALLBACK: 'yes',
    CODEX_MCP_EXPERIMENTAL_API: '0',
    CODEX_MCP_MAX_CONCURRENCY: '0',
    CODEX_MCP_MODEL_CONCURRENCY_LIMITS: 'provider/*=3,other/=4',
    CODEX_MCP_BLOCKED_MODEL_PATTERNS: 'foo, /bar/i',
    CODEX_MCP_MODEL_POOLS: 'main=provider/model|other/model;fast=provider/fast',
    CODEX_MCP_PROTECTED_PATHS: 'one,two',
    CODEX_MCP_CWD_BUCKETS: '{"repo":"E:/Projects","scratch":"E:/Scratch"}',
    CODEX_MCP_INIT_TIMEOUT_MS: '12',
    CODEX_MCP_DEFAULT_EVENT_WAIT_MS: 'oops',
    CODEX_MCP_MAX_EVENTS: '9',
  });

  assert.equal(config.version, 2);
  assert.deepEqual(config.guards, {
    defaultModel: 'provider/model',
    defaultSandbox: 'workspace-write',
    defaultApprovalPolicy: 'on-request',
    allowProviderModelFallback: true,
    experimentalApi: false,
    maxConcurrency: 1,
    modelConcurrencyLimits: { 'provider/': 3, 'other/': 4 },
    blockedModelPatterns: ['foo', '/bar/i'],
    modelPools: { main: ['provider/model', 'other/model'], fast: ['provider/fast'] },
    providerNotes: '',
    protectedPaths: ['one', 'two'],
    warnWorkspaceRootWrite: true,
    allowDangerousSandbox: true,
    externalActiveWindowMinutes: 10,
    defaultWindowMinutes: 15,
    modelCatalogPath: '',
    cwdBuckets: { repo: 'E:/Projects', scratch: 'E:/Scratch' },
    initTimeoutMs: 1000,
    rpcTimeoutMs: 60000,
    defaultTurnWaitMs: 90000,
    maxTurnWaitMs: 300000,
    defaultEventWaitMs: 30000,
    maxEventWaitMs: 120000,
    defaultExecTimeoutMs: 30000,
    maxEvents: 10,
    maxStderrLines: 80,
    maxTextStore: 32768,
    maxTextEvent: 4000,
  });
});

test('ensure writes env configuration once and later load reads the workspace file', () => {
  const workspaceRoot = makeWorkspace();
  const env = {
    CODEX_MCP_WORKSPACE_ROOT: workspaceRoot,
    CODEX_MCP_DEFAULT_MODEL: 'provider/model',
    CODEX_MCP_MAX_CONCURRENCY: '7',
  };
  const first = ensureConfig({ env, workspaceRoot });
  const paths = resolvePaths({ env, workspaceRoot });
  assert.equal(first.guards.defaultModel, 'provider/model');
  assert.equal(first.guards.maxConcurrency, 7);
  assert.ok(fs.existsSync(paths.configFile));

  const loaded = loadConfig({ env: { ...env, CODEX_MCP_DEFAULT_MODEL: 'different/model' }, workspaceRoot });
  assert.equal(loaded.guards.defaultModel, 'provider/model');
  assert.equal(loaded.guards.maxConcurrency, 7);
});

test('migrates legacy state settings into orchestrator and guards without losing env limits', () => {
  const workspaceRoot = makeWorkspace();
  const paths = resolvePaths({ env: {}, workspaceRoot });
  writeJson(paths.stateFile, {
    version: 1,
    settings: {
      minRounds: 22,
      maxFollowups: 4,
      maxZeroRoundRetries: 2,
      spawnGapMs: 900,
      taskPromptHeader: 'header',
      sandbox: 'workspace-write',
      approvalPolicy: 'on-request',
      followupPrompt: 'follow {{title}}',
      resumePrompt: 'resume {{title}}',
      targets: { 'provider/': 5 },
      limits: { 'legacy/*': 2, 'provider/': 4 },
      pools: { shared: ['provider/a', 'provider/b'] },
    },
  });
  const config = ensureConfig({
    env: {
      CODEX_MCP_MODEL_CONCURRENCY_LIMITS: 'env/*=1',
    },
    workspaceRoot,
  });

  assert.equal(config.orchestrator.minRounds, 22);
  assert.equal(config.orchestrator.maxFollowups, 4);
  assert.equal(config.orchestrator.maxZeroRoundRetries, 2);
  assert.equal(config.orchestrator.spawnGapMs, 900);
  assert.equal(config.orchestrator.taskPromptHeader, 'header');
  assert.equal(config.orchestrator.sandbox, 'workspace-write');
  assert.equal(config.orchestrator.approvalPolicy, 'on-request');
  assert.equal(config.orchestrator.followupPrompt, 'follow {{title}}');
  assert.equal(config.orchestrator.resumePrompt, 'resume {{title}}');
  assert.deepEqual(config.orchestrator.targets, { 'provider/': 5 });
  assert.deepEqual(config.guards.modelConcurrencyLimits, { 'env/': 1, 'legacy/': 2, 'provider/': 4 });
  assert.deepEqual(config.guards.modelPools, { shared: ['provider/a', 'provider/b'] });
});

test('preserves custom policy groups and provider policy groups through normalization and persistence', () => {
  const workspaceRoot = makeWorkspace();
  const config = saveConfig({
    version: 2,
    guards: { customGuardValue: { enabled: true } },
    orchestrator: { defaultPolicyGroup: 'strict', providerPolicyGroups: { 'provider/': 'strict' } },
    policyGroups: {
      strict: {
        description: 'Strict policy',
        limits: { maxCalls: 9, maxAssistantRounds: 8, maxInputTokens: 7000 },
        warnRatio: 0.5,
        autoHandoff: false,
        errorPolicy: ['retry'],
        customPolicyValue: 42,
      },
    },
    topLevelCustom: { keep: true },
  }, { workspaceRoot });
  const loaded = loadConfig({ workspaceRoot });

  assert.equal(config.policyGroups.strict.customPolicyValue, 42);
  assert.deepEqual(loaded.policyGroups.strict.customPolicyValue, 42);
  assert.deepEqual(loaded.orchestrator.providerPolicyGroups, { 'provider/': 'strict' });
  assert.deepEqual(loaded.guards.customGuardValue, { enabled: true });
  assert.deepEqual(loaded.topLevelCustom, { keep: true });
});

test('supports top-level policy group aliases in the single workspace config', () => {
  const workspaceRoot = makeWorkspace();
  saveConfig({
    defaultPolicyGroup: 'strict',
    providerPolicyGroups: { 'provider/': 'strict' },
    policyGroups: { strict: { limits: { maxCalls: 3 } } },
  }, { workspaceRoot });
  const loaded = loadConfig({ workspaceRoot });
  assert.equal(loaded.orchestrator.defaultPolicyGroup, 'strict');
  assert.deepEqual(loaded.orchestrator.providerPolicyGroups, { 'provider/': 'strict' });
  assert.equal(loaded.policyGroups.strict.limits.maxCalls, 3);
  assert.equal(resolvePolicyGroup('provider/model', loaded).name, 'strict');
});

test('returns an env fallback for malformed JSON and leaves the user file untouched', () => {
  const workspaceRoot = makeWorkspace();
  const paths = resolvePaths({ workspaceRoot });
  fs.mkdirSync(path.dirname(paths.configFile), { recursive: true });
  const malformed = '{"version":2, "guards":';
  fs.writeFileSync(paths.configFile, malformed);

  const loaded = loadConfig({
    workspaceRoot,
    env: { CODEX_MCP_DEFAULT_MODEL: 'fallback/model' },
  });
  assert.equal(loaded.guards.defaultModel, 'fallback/model');
  assert.equal(typeof loaded._loadError, 'string');
  assert.equal(Object.prototype.propertyIsEnumerable.call(loaded, '_loadError'), false);
  assert.equal(fs.readFileSync(paths.configFile, 'utf8'), malformed);
});

test('updateConfig writes atomically and serializes concurrent process updates', async () => {
  const workspaceRoot = makeWorkspace();
  saveConfig({ topLevelCounter: 0 }, { workspaceRoot });
  const moduleUrl = pathToFileURL(path.join(repositoryRoot, 'src/config/workspace-config.mjs')).href;
  const script = `import { updateConfig } from ${JSON.stringify(moduleUrl)}; for (let i = 0; i < 12; i += 1) updateConfig((config) => { config.topLevelCounter = (config.topLevelCounter || 0) + 1; return config; }, { workspaceRoot: process.env.TEST_WORKSPACE_ROOT });`;
  const children = Array.from({ length: 3 }, () => spawn(process.execPath, ['--input-type=module', '--eval', script], {
    cwd: repositoryRoot,
    env: { ...process.env, TEST_WORKSPACE_ROOT: workspaceRoot },
    stdio: ['ignore', 'pipe', 'pipe'],
  }));
  const results = await Promise.all(children.map(async (child) => {
    const [code] = await once(child, 'close');
    const stderr = child.stderr?.read()?.toString() || '';
    return { code, stderr };
  }));
  assert.deepEqual(results.map((result) => result.code), [0, 0, 0]);
  assert.equal(results.map((result) => result.stderr).join(''), '');
  assert.equal(loadConfig({ workspaceRoot }).topLevelCounter, 36);
});
