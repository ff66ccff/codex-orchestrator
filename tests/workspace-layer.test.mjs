import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';

import {
  applyWorkspaceChanges,
  createLayerWorkspace,
  deletePath,
  diffWorkspace,
  disposeLayerWorkspace,
  materializePath,
  mkdirp,
  readFile,
  verifyLayerWorkspace,
  writeFile,
} from '../src/workspace/layer-workspace.mjs';
import {
  assertPathsWithinScope,
  createMatcher,
  findOwnedPathConflicts,
  normalizeOwnedPaths,
  pathMatchesOwned,
  pathsOverlap,
} from '../src/workspace/scope.mjs';

const temporaryRoots = [];
const hasGit = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

afterEach(() => {
  while (temporaryRoots.length > 0) {
    rmSync(temporaryRoots.pop(), { recursive: true, force: true });
  }
});

function makeTempRoot() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'layer-workspace-test-'));
  temporaryRoots.push(root);
  return root;
}

function makeBase(root) {
  const baseDir = path.join(root, 'base');
  mkdirSync(path.join(baseDir, 'src', 'nested'), { recursive: true });
  mkdirSync(path.join(baseDir, 'empty-dir'), { recursive: true });
  writeFileSync(path.join(baseDir, 'README.md'), 'base readme\n');
  writeFileSync(path.join(baseDir, 'src', 'shared.txt'), 'shared base\n');
  writeFileSync(path.join(baseDir, 'src', 'owned.txt'), 'owned base\n');
  writeFileSync(path.join(baseDir, 'src', 'deleted.txt'), 'delete me\n');
  writeFileSync(path.join(baseDir, 'src', 'nested', 'deep.txt'), 'deep base\n');
  return baseDir;
}

describe('layer workspace', () => {
  test('creates a layered workspace and applies copy-on-write changes', () => {
    const root = makeTempRoot();
    const baseDir = makeBase(root);
    const workspaceDir = path.join(root, 'workspace');

    const workspace = createLayerWorkspace({
      baseDir,
      workspaceDir,
      ownedPaths: ['src/owned.txt'],
      git: false,
    });

    assert.equal(workspace.workspaceDir, path.resolve(workspaceDir));
    assert.equal(existsSync(workspace.metadataFile), true);
    assert.equal(workspace.metadataFile.startsWith(`${workspace.workspaceDir}${path.sep}`), false);
    assert.match(workspace.metadataFile, /\.codex-orchestrator[\\/]layers/);
    assert.equal(workspace.stats.totalFiles, 5);
    assert.equal(existsSync(path.join(workspaceDir, 'empty-dir')), true);

    const baseOwned = statSync(path.join(baseDir, 'src', 'owned.txt'));
    const workspaceOwned = statSync(path.join(workspaceDir, 'src', 'owned.txt'));
    assert.notEqual(`${baseOwned.dev}:${baseOwned.ino}`, `${workspaceOwned.dev}:${workspaceOwned.ino}`);

    const sharedRecord = workspace.manifest.files['src/shared.txt'];
    assert.ok(sharedRecord);
    if (sharedRecord.mode === 'reference') {
      const baseShared = statSync(path.join(baseDir, 'src', 'shared.txt'));
      const workspaceShared = statSync(path.join(workspaceDir, 'src', 'shared.txt'));
      assert.equal(`${baseShared.dev}:${baseShared.ino}`, `${workspaceShared.dev}:${workspaceShared.ino}`);
    }

    writeFile(workspace, 'src/owned.txt', 'owned workspace\n');
    assert.equal(readFileSync(path.join(baseDir, 'src', 'owned.txt'), 'utf8'), 'owned base\n');

    const materialized = materializePath(workspace, 'src/shared.txt');
    if (sharedRecord.mode === 'reference') {
      assert.equal(materialized.materialized, true);
    } else {
      assert.equal(materialized.materialized, false);
    }
    writeFile(workspace, 'src/shared.txt', 'shared workspace\n');
    assert.equal(readFileSync(path.join(baseDir, 'src', 'shared.txt'), 'utf8'), 'shared base\n');

    writeFile(workspace, 'new.txt', 'new workspace\n');
    mkdirp(workspace, 'new-dir/child');
    writeFile(workspace, 'new-dir/child/file.txt', 'nested new\n');
    deletePath(workspace, 'src/deleted.txt');
    assert.equal(readFile(workspace, 'new.txt', 'utf8'), 'new workspace\n');

    const diff = diffWorkspace(workspace);
    assert.deepEqual(diff.added.sort(), ['new-dir/child/file.txt', 'new.txt']);
    assert.deepEqual(diff.modified.sort(), ['src/owned.txt', 'src/shared.txt']);
    assert.deepEqual(diff.deleted, ['src/deleted.txt']);
    assert.equal(diff.unchangedCount, 2);

    const targetDir = path.join(root, 'target');
    cpSync(baseDir, targetDir, { recursive: true });
    applyWorkspaceChanges(workspace, targetDir);
    assert.equal(readFileSync(path.join(targetDir, 'src', 'owned.txt'), 'utf8'), 'owned workspace\n');
    assert.equal(readFileSync(path.join(targetDir, 'src', 'shared.txt'), 'utf8'), 'shared workspace\n');
    assert.equal(readFileSync(path.join(targetDir, 'new-dir', 'child', 'file.txt'), 'utf8'), 'nested new\n');
    assert.equal(existsSync(path.join(targetDir, 'src', 'deleted.txt')), false);

    const verification = verifyLayerWorkspace(workspace);
    assert.equal(verification.ok, true);
    assert.deepEqual(verification.scopeViolations, []);

    disposeLayerWorkspace(workspace);
    assert.equal(existsSync(workspaceDir), false);
    assert.equal(existsSync(workspace.metadataFile), false);
    assert.equal(readFileSync(path.join(baseDir, 'src', 'owned.txt'), 'utf8'), 'owned base\n');
  });

  test('reports hardlink base corruption risk when an unowned reference is written directly', () => {
    const root = makeTempRoot();
    const baseDir = makeBase(root);
    const workspace = createLayerWorkspace({
      baseDir,
      workspaceDir: path.join(root, 'workspace'),
      ownedPaths: [],
      git: false,
    });
    const record = workspace.manifest.files['src/shared.txt'];

    if (record.mode === 'reference') {
      writeFileSync(path.join(workspace.workspaceDir, 'src', 'shared.txt'), 'unsafe direct write\n');
      const diff = diffWorkspace(workspace);
      assert.ok(diff.warnings.some((warning) => warning.code === 'baseCorruptionRisk'));
      assert.equal(readFileSync(path.join(baseDir, 'src', 'shared.txt'), 'utf8'), 'unsafe direct write\n');
      const verification = verifyLayerWorkspace(workspace);
      assert.equal(verification.ok, false);
      assert.deepEqual(verification.scopeViolations, ['src/shared.txt']);
      assert.equal(verification.baseCorruptionRisk.length, 1);
    }
  });

  test('keeps git metadata independent while reading base objects', { skip: !hasGit }, () => {
    const root = makeTempRoot();
    const baseDir = path.join(root, 'git-base');
    mkdirSync(baseDir, { recursive: true });
    execFileSync('git', ['init', '-q', baseDir]);
    execFileSync('git', ['-C', baseDir, 'config', 'user.name', 'Layer Test']);
    execFileSync('git', ['-C', baseDir, 'config', 'user.email', 'layer@example.invalid']);
    writeFileSync(path.join(baseDir, 'tracked.txt'), 'initial\n');
    execFileSync('git', ['-C', baseDir, 'add', 'tracked.txt']);
    execFileSync('git', ['-C', baseDir, 'commit', '-qm', 'initial']);
    const baseHead = execFileSync('git', ['-C', baseDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

    const workspace = createLayerWorkspace({
      baseDir,
      workspaceDir: path.join(root, 'git-workspace'),
      ownedPaths: ['tracked.txt'],
      git: true,
    });
    assert.equal(execFileSync('git', ['-C', workspace.workspaceDir, 'status', '--porcelain'], { encoding: 'utf8' }), '');
    assert.equal(execFileSync('git', ['-C', workspace.workspaceDir, 'log', '-1', '--format=%s'], { encoding: 'utf8' }).trim(), 'initial');

    writeFileSync(path.join(workspace.workspaceDir, 'tracked.txt'), 'workspace commit\n');
    execFileSync('git', ['-C', workspace.workspaceDir, 'add', 'tracked.txt']);
    execFileSync('git', ['-C', workspace.workspaceDir, 'commit', '-qm', 'workspace']);
    const workspaceHead = execFileSync('git', ['-C', workspace.workspaceDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    assert.notEqual(workspaceHead, baseHead);
    assert.equal(execFileSync('git', ['-C', baseDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), baseHead);
    assert.equal(readFileSync(path.join(baseDir, 'tracked.txt'), 'utf8'), 'initial\n');
  });

  test('refuses applying changes into the base or disposing a workspace inside the base', () => {
    const root = makeTempRoot();
    const baseDir = makeBase(root);
    const workspaceDir = path.join(root, 'workspace');
    const workspace = createLayerWorkspace({ baseDir, workspaceDir, git: false });
    writeFile(workspace, 'README.md', 'changed readme\n');

    assert.throws(() => applyWorkspaceChanges(workspace, baseDir), /targetDir must be separate/);
    assert.equal(readFileSync(path.join(baseDir, 'README.md'), 'utf8'), 'base readme\n');

    const manifest = JSON.parse(readFileSync(workspace.metadataFile, 'utf8'));
    manifest.workspaceDir = path.join(baseDir, 'nested');
    mkdirSync(manifest.workspaceDir, { recursive: true });
    writeFileSync(workspace.metadataFile, JSON.stringify(manifest));
    assert.throws(() => disposeLayerWorkspace(workspace.metadataFile), /unsafe workspace path/);
    assert.equal(existsSync(baseDir), true);
    assert.equal(existsSync(path.join(baseDir, 'README.md')), true);
  });
});

describe('owned path scope', () => {
  test('normalizes paths and rejects traversal', () => {
    assert.deepEqual(normalizeOwnedPaths(['src\\app.js', './src/app.js', 'src/']), ['src/app.js', 'src']);
    assert.throws(() => normalizeOwnedPaths(['../outside']), /parent traversal/);
    assert.throws(() => normalizeOwnedPaths([path.resolve('outside')]), /absolute/);
  });

  test('matches exact paths, directory prefixes, and simple globs', () => {
    const matcher = createMatcher(['src/app.js', 'lib', 'tests/**/*.test.mjs']);
    assert.equal(matcher('src/app.js'), true);
    assert.equal(matcher('lib/tool.mjs'), true);
    assert.equal(matcher('tests/unit/workspace.test.mjs'), true);
    assert.equal(matcher('tests/workspace.test.mjs'), true);
    assert.equal(matcher('src/other.js'), false);
    assert.equal(pathMatchesOwned('lib/nested/file.js', ['lib']), true);
  });

  test('detects overlapping task scopes and reports out-of-scope paths', () => {
    assert.equal(pathsOverlap('src', 'src/nested/file.js'), true);
    assert.equal(pathsOverlap('tests/*.js', 'tests/foo.js'), true);
    assert.equal(pathsOverlap('src', 'docs'), false);

    const conflicts = findOwnedPathConflicts([
      { id: 'one', title: 'one', ownedPaths: ['src'] },
      { id: 'two', title: 'two', ownedPaths: ['src/nested'] },
      { id: 'three', title: 'three', ownedPaths: ['docs'] },
    ]);
    assert.equal(conflicts.length, 1);
    assert.deepEqual(conflicts[0].a, 'one');
    assert.deepEqual(conflicts[0].b, 'two');
    assert.ok(conflicts[0].overlap.length > 0);
    assert.deepEqual(assertPathsWithinScope(['src/a.js', 'docs/readme.md'], ['src']), ['docs/readme.md']);
  });
});
