import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tempDir = await mkdtemp(path.join(os.tmpdir(), 'codex-orchestrator-server-'));
const stateFile = path.join(tempDir, 'state.json');
const child = spawn(process.execPath, [path.join(rootDir, 'server.mjs')], {
  cwd: rootDir,
  stdio: ['pipe', 'pipe', 'pipe'],
  windowsHide: true,
  env: {
    ...process.env,
    CODEX_HOME: tempDir,
    CODEX_MCP_WORKSPACE_ROOT: tempDir,
    CODEX_MCP_ORCH_STATE: stateFile,
    CODEX_MCP_ORCH_AUTOSTART: '0',
    CODEX_MCP_PROVIDER_NOTES: '',
    CODEX_MCP_MODEL_CONCURRENCY_LIMITS: '',
    CODEX_MCP_BLOCKED_MODEL_PATTERNS: '',
    CODEX_MCP_MODEL_POOLS: '',
  },
});

const lines = createInterface({ input: child.stdout });
const iterator = lines[Symbol.asyncIterator]();
const nextMessage = async () => {
  const next = await iterator.next();
  if (next.done) throw new Error('server closed stdout before returning JSON-RPC response');
  return JSON.parse(next.value);
};

try {
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })}\n`);
  const initialized = await nextMessage();
  assert.equal(initialized.id, 1);
  assert.equal(initialized.result.serverInfo.name, 'codex-orchestrator');

  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
  const listed = await nextMessage();
  assert.equal(listed.id, 2);
  const names = listed.result.tools.map((tool) => tool.name);
  assert.ok(names.includes('codex_orch_status'));
  assert.ok(names.includes('codex_server_status'));
  assert.ok(names.includes('codex_raw_rpc'));
} finally {
  lines.close();
  if (!child.killed && child.exitCode === null) child.kill();
  await new Promise((resolve) => {
    if (child.exitCode !== null) resolve();
    else child.once('exit', resolve);
  });
  await rm(tempDir, { recursive: true, force: true });
}
