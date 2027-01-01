import { createHash, randomUUID } from 'node:crypto';
import {
  constants as fsConstants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync as fsReadFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  linkSync,
} from 'node:fs';
import path from 'node:path';

import { createMatcher, normalizeOwnedPaths } from './scope.mjs';

const MANIFEST_VERSION = 1;
const RESERVED_WORKSPACE_PATHS = new Set(['.git']);

function toPosixPath(value) {
  return value.replaceAll(path.sep, '/').replaceAll('\\', '/');
}

function isPathWithin(parent, candidate, allowSame = false) {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate));
  return (allowSame && relative === '') || (relative !== '' && !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function safeRelativePath(relPath) {
  if (typeof relPath !== 'string' || relPath.includes('*')) {
    throw new Error(`invalid workspace path: ${relPath}`);
  }
  const candidate = relPath.replaceAll('\\', '/');
  if (candidate.startsWith('/') || /^[A-Za-z]:\//.test(candidate)) {
    throw new Error(`absolute workspace path is not allowed: ${relPath}`);
  }
  const parts = candidate.split('/');
  if (parts.some((part) => part === '..')) {
    throw new Error(`parent traversal is not allowed: ${relPath}`);
  }
  const normalized = path.posix.normalize(candidate).replace(/^\/+|\/+$/g, '');
  if (!normalized || normalized === '.') {
    throw new Error(`workspace path must name an entry: ${relPath}`);
  }
  return normalized;
}

function safeResolve(rootDir, relPath) {
  const normalized = safeRelativePath(relPath);
  const resolved = path.resolve(rootDir, ...normalized.split('/'));
  if (!isPathWithin(rootDir, resolved)) {
    throw new Error(`workspace path escapes root: ${relPath}`);
  }
  return { normalized, resolved };
}

function pathsOverlap(first, second) {
  return isPathWithin(first, second, true) || isPathWithin(second, first, true);
}

function assertMetadataOutsideWorkspace(metadataFile, workspaceDir, baseDir) {
  if (pathsOverlap(workspaceDir, metadataFile)) {
    throw new Error('metadataDir must be outside workspaceDir');
  }
  if (baseDir && pathsOverlap(baseDir, metadataFile)) {
    throw new Error('metadataDir must be outside baseDir');
  }
}

function assertSeparateDirectory(targetDir, baseDir, workspaceDir) {
  if (pathsOverlap(targetDir, baseDir) || pathsOverlap(targetDir, workspaceDir)) {
    throw new Error('targetDir must be separate from baseDir and workspaceDir');
  }
}

function sha256File(filePath) {
  const hash = createHash('sha256');
  hash.update(fsReadFileSync(filePath));
  return hash.digest('hex');
}

function snapshotFile(filePath) {
  const fileStat = statSync(filePath);
  return {
    size: fileStat.size,
    mtimeMs: fileStat.mtimeMs,
    sha256: sha256File(filePath),
    dev: fileStat.dev,
    ino: fileStat.ino,
  };
}

function sameSnapshot(first, second) {
  return Boolean(first && second && first.sha256 === second.sha256 && first.size === second.size);
}

function isReferenceMode(mode) {
  return mode === 'reference' || mode === 'copy-fallback';
}

function walkFiles(rootDir, { skipGit = false } = {}) {
  const files = [];
  const directories = [];
  const visit = (currentDir, relativeDir) => {
    const entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (skipGit && relativeDir === '' && entry.name === '.git') {
        continue;
      }
      const relativePath = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      const absolutePath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        directories.push(relativePath);
        visit(absolutePath, relativePath);
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        const targetStat = statSync(absolutePath);
        if (targetStat.isFile()) {
          files.push({ relativePath: toPosixPath(relativePath), absolutePath });
        }
      }
    }
  };
  visit(rootDir, '');
  return { files, directories };
}

function ensureDirectories(workspaceDir, directories) {
  for (const relativeDir of directories) {
    mkdirSync(path.join(workspaceDir, ...relativeDir.split('/')), { recursive: true });
  }
}

function createFileRecord(file, owned, mode) {
  return {
    owned,
    mode,
    base: snapshotFile(file.absolutePath),
  };
}

function buildStats(files, directories) {
  const entries = Object.entries(files);
  const referencedFiles = entries.filter(([, record]) => record.mode === 'reference' || record.mode === 'copy-fallback').map(([relPath]) => relPath);
  const materializedFiles = entries.filter(([, record]) => record.mode === 'materialized').map(([relPath]) => relPath);
  const reflinkFiles = entries.filter(([, record]) => record.mode === 'reflink').map(([relPath]) => relPath);
  const copiedFallbackFiles = entries.filter(([, record]) => record.mode === 'copy-fallback').map(([relPath]) => relPath);
  return {
    totalFiles: entries.length,
    directories: directories.length,
    referenced: referencedFiles.length,
    materialized: materializedFiles.length,
    reflink: reflinkFiles.length,
    copiedFallback: copiedFallbackFiles.length,
    referencedFiles,
    materializedFiles,
    reflinkFiles,
    copiedFallbackFiles,
  };
}

function cloneWithReflinks(workspaceDir, files, ownedMatcher) {
  const records = {};
  try {
    for (const file of files) {
      const destination = path.join(workspaceDir, ...file.relativePath.split('/'));
      mkdirSync(path.dirname(destination), { recursive: true });
      copyFileSync(file.absolutePath, destination, fsConstants.COPYFILE_FICLONE_FORCE);
      records[file.relativePath] = createFileRecord(file, ownedMatcher(file.relativePath), 'reflink');
    }
    return records;
  } catch (error) {
    rmSync(workspaceDir, { recursive: true, force: true });
    throw error;
  }
}

function cloneWithLayeredReferences(workspaceDir, files, ownedMatcher) {
  const records = {};
  for (const file of files) {
    const destination = path.join(workspaceDir, ...file.relativePath.split('/'));
    mkdirSync(path.dirname(destination), { recursive: true });
    const owned = ownedMatcher(file.relativePath);
    if (owned) {
      copyFileSync(file.absolutePath, destination);
      records[file.relativePath] = createFileRecord(file, true, 'materialized');
      continue;
    }
    try {
      linkSync(file.absolutePath, destination);
      records[file.relativePath] = createFileRecord(file, false, 'reference');
    } catch {
      copyFileSync(file.absolutePath, destination);
      records[file.relativePath] = createFileRecord(file, false, 'copy-fallback');
    }
  }
  return records;
}

function copyRegularTree(sourceDir, destinationDir) {
  if (!existsSync(sourceDir)) {
    return;
  }
  for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
    const source = path.join(sourceDir, entry.name);
    const destination = path.join(destinationDir, entry.name);
    if (entry.isDirectory()) {
      mkdirSync(destination, { recursive: true });
      copyRegularTree(source, destination);
    } else if (entry.isFile()) {
      mkdirSync(path.dirname(destination), { recursive: true });
      copyFileSync(source, destination);
    }
  }
}

function copyGitMetadata(baseDir, workspaceDir, enabled) {
  const sourceGit = path.join(baseDir, '.git');
  if (!enabled || !existsSync(sourceGit)) {
    return { enabled: false, mode: 'absent' };
  }

  const sourceStat = lstatSync(sourceGit);
  const destinationGit = path.join(workspaceDir, '.git');
  if (!sourceStat.isDirectory()) {
    mkdirSync(workspaceDir, { recursive: true });
    copyFileSync(sourceGit, destinationGit);
    return {
      enabled: true,
      mode: 'pointer-copy',
      warning: '.git is a file, so its pointer was copied without independent metadata',
    };
  }

  try {
    mkdirSync(destinationGit, { recursive: true });
    const smallFiles = [
      'HEAD',
      'config',
      'config.worktree',
      'description',
      'index',
      'packed-refs',
      'FETCH_HEAD',
      'ORIG_HEAD',
      'COMMIT_EDITMSG',
      'shallow',
      'commondir',
    ];
    for (const relativePath of smallFiles) {
      const source = path.join(sourceGit, relativePath);
      if (existsSync(source) && lstatSync(source).isFile()) {
        copyFileSync(source, path.join(destinationGit, relativePath));
      }
    }
    copyRegularTree(path.join(sourceGit, 'refs'), path.join(destinationGit, 'refs'));
    copyRegularTree(path.join(sourceGit, 'logs'), path.join(destinationGit, 'logs'));
    copyRegularTree(path.join(sourceGit, 'info'), path.join(destinationGit, 'info'));
    mkdirSync(path.join(destinationGit, 'objects', 'info'), { recursive: true });
    const alternateObjects = toPosixPath(path.resolve(sourceGit, 'objects'));
    writeFileSync(path.join(destinationGit, 'objects', 'info', 'alternates'), `${alternateObjects}\n`);
    return {
      enabled: true,
      mode: 'independent-alternates',
      alternateObjects,
    };
  } catch (error) {
    rmSync(destinationGit, { recursive: true, force: true });
    copyRegularTree(sourceGit, destinationGit);
    return {
      enabled: true,
      mode: 'full-copy-fallback',
      warning: `independent git metadata setup failed: ${error.message}`,
    };
  }
}

function defaultMetadataFile(workspaceDir) {
  const hash = createHash('sha256').update(path.resolve(workspaceDir)).digest('hex').slice(0, 16);
  const metadataDir = path.join(path.dirname(workspaceDir), '.codex-orchestrator', 'layers');
  return {
    metadataDir,
    metadataFile: path.join(metadataDir, `${path.basename(workspaceDir)}-${hash}.json`),
  };
}

function saveManifest(manifest, metadataFile) {
  mkdirSync(path.dirname(metadataFile), { recursive: true });
  const temporaryFile = `${metadataFile}.${randomUUID()}.tmp`;
  writeFileSync(temporaryFile, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  rmSync(metadataFile, { force: true });
  renameSync(temporaryFile, metadataFile);
}

function metadataFileFromInput(workspaceOrMetaFile) {
  if (typeof workspaceOrMetaFile === 'string') {
    return path.resolve(workspaceOrMetaFile);
  }
  if (workspaceOrMetaFile?.metadataFile) {
    return path.resolve(workspaceOrMetaFile.metadataFile);
  }
  if (workspaceOrMetaFile?.manifest?.metadataFile) {
    return path.resolve(workspaceOrMetaFile.manifest.metadataFile);
  }
  throw new TypeError('expected a metadata file path or workspace descriptor');
}

function loadManifest(workspaceOrMetaFile) {
  const metadataFile = metadataFileFromInput(workspaceOrMetaFile);
  const manifest = JSON.parse(fsReadFileSync(metadataFile, 'utf8'));
  if (manifest.version !== MANIFEST_VERSION) {
    throw new Error(`unsupported layer manifest version: ${manifest.version}`);
  }
  manifest.baseDir = path.resolve(manifest.baseDir);
  manifest.workspaceDir = path.resolve(manifest.workspaceDir);
  manifest.metadataFile = metadataFile;
  return { manifest, metadataFile };
}

function saveUpdatedManifest(manifest, metadataFile) {
  manifest.updatedAt = new Date().toISOString();
  manifest.stats = buildStats(manifest.files, manifest.directories);
  saveManifest(manifest, metadataFile);
}

function protectedWorkspacePath(relativePath) {
  return RESERVED_WORKSPACE_PATHS.has(relativePath) || relativePath.startsWith('.git/');
}

function materializeWithManifest(manifest, metadataFile, relativePath) {
  const { normalized, resolved } = safeResolve(manifest.workspaceDir, relativePath);
  if (protectedWorkspacePath(normalized)) {
    throw new Error(`reserved workspace path: ${normalized}`);
  }
  if (!existsSync(resolved)) {
    throw new Error(`workspace path does not exist: ${normalized}`);
  }
  if (statSync(resolved).isDirectory()) {
    throw new Error(`workspace path is a directory: ${normalized}`);
  }
  const record = manifest.files[normalized];
  if (!record || record.mode !== 'reference') {
    return { materialized: false, path: resolved };
  }
  const temporaryFile = `${resolved}.${randomUUID()}.materialize`;
  copyFileSync(resolved, temporaryFile);
  try {
    renameSync(temporaryFile, resolved);
  } catch (error) {
    if (!['EEXIST', 'EPERM', 'ENOTEMPTY'].includes(error.code)) {
      rmSync(temporaryFile, { force: true });
      throw error;
    }
    unlinkSync(resolved);
    renameSync(temporaryFile, resolved);
  }
  record.mode = 'materialized';
  record.materializedAt = new Date().toISOString();
  saveUpdatedManifest(manifest, metadataFile);
  return { materialized: true, path: resolved };
}

/**
 * Create a lightweight layered workspace.
 * @param {{baseDir: string, workspaceDir: string, ownedPaths?: string[], metadataDir?: string, git?: boolean}} options
 * @returns {{workspaceDir: string, metadataFile: string, manifest: object, stats: object}}
 */
export function createLayerWorkspace({ baseDir, workspaceDir, ownedPaths = [], metadataDir, git = true }) {
  const absoluteBaseDir = path.resolve(baseDir);
  const absoluteWorkspaceDir = path.resolve(workspaceDir);
  if (!existsSync(absoluteBaseDir) || !statSync(absoluteBaseDir).isDirectory()) {
    throw new Error(`baseDir must be an existing directory: ${absoluteBaseDir}`);
  }
  if (absoluteBaseDir === absoluteWorkspaceDir || isPathWithin(absoluteBaseDir, absoluteWorkspaceDir, true) || isPathWithin(absoluteWorkspaceDir, absoluteBaseDir, true)) {
    throw new Error('baseDir and workspaceDir must be separate directories');
  }
  if (existsSync(absoluteWorkspaceDir)) {
    if (!statSync(absoluteWorkspaceDir).isDirectory() || readdirSync(absoluteWorkspaceDir).length > 0) {
      throw new Error(`workspaceDir must be new or empty: ${absoluteWorkspaceDir}`);
    }
  } else {
    mkdirSync(absoluteWorkspaceDir, { recursive: true });
  }

  const normalizedOwnedPaths = normalizeOwnedPaths(ownedPaths);
  const ownedMatcher = createMatcher(normalizedOwnedPaths);
  const metadataDefaults = defaultMetadataFile(absoluteWorkspaceDir);
  const absoluteMetadataDir = path.resolve(metadataDir ?? metadataDefaults.metadataDir);
  const metadataFile = path.join(absoluteMetadataDir, path.basename(metadataDir ? `${path.basename(absoluteWorkspaceDir)}-${createHash('sha256').update(`${absoluteBaseDir}\0${absoluteWorkspaceDir}`).digest('hex').slice(0, 16)}` : path.basename(metadataDefaults.metadataFile)) + (metadataDir ? '.json' : ''));
  assertMetadataOutsideWorkspace(metadataFile, absoluteWorkspaceDir, absoluteBaseDir);

  const tree = walkFiles(absoluteBaseDir, { skipGit: true });
  ensureDirectories(absoluteWorkspaceDir, tree.directories);
  let files;
  let cloneMode = 'reflink';
  try {
    files = cloneWithReflinks(absoluteWorkspaceDir, tree.files, ownedMatcher);
  } catch {
    cloneMode = 'layered-reference';
    mkdirSync(absoluteWorkspaceDir, { recursive: true });
    ensureDirectories(absoluteWorkspaceDir, tree.directories);
    files = cloneWithLayeredReferences(absoluteWorkspaceDir, tree.files, ownedMatcher);
  }

  const gitInfo = copyGitMetadata(absoluteBaseDir, absoluteWorkspaceDir, git);
  const manifest = {
    version: MANIFEST_VERSION,
    baseDir: absoluteBaseDir,
    workspaceDir: absoluteWorkspaceDir,
    metadataFile,
    createdAt: new Date().toISOString(),
    mode: cloneMode,
    ownedPaths: normalizedOwnedPaths,
    git: gitInfo,
    directories: tree.directories,
    files,
    warnings: gitInfo.warning ? [gitInfo.warning] : [],
  };
  manifest.stats = buildStats(files, tree.directories);
  saveManifest(manifest, metadataFile);
  return {
    workspaceDir: absoluteWorkspaceDir,
    metadataFile,
    manifest,
    stats: manifest.stats,
  };
}

/**
 * Replace a hardlink reference with an independent file copy.
 * @param {string|object} workspaceOrMetaFile
 * @param {string} relPath
 * @returns {{materialized: boolean, path: string}}
 */
export function materializePath(workspaceOrMetaFile, relPath) {
  const { manifest, metadataFile } = loadManifest(workspaceOrMetaFile);
  return materializeWithManifest(manifest, metadataFile, relPath);
}

/**
 * Write a workspace file after materializing a hardlink reference when needed.
 * @param {string|object} workspaceOrMetaFile
 * @param {string} relPath
 * @param {string|NodeJS.ArrayBufferView} data
 * @param {object|string} [options]
 * @returns {string}
 */
export function writeFile(workspaceOrMetaFile, relPath, data, options) {
  const { manifest, metadataFile } = loadManifest(workspaceOrMetaFile);
  const { normalized, resolved } = safeResolve(manifest.workspaceDir, relPath);
  if (protectedWorkspacePath(normalized)) {
    throw new Error(`reserved workspace path: ${normalized}`);
  }
  if (existsSync(resolved) && statSync(resolved).isDirectory()) {
    throw new Error(`workspace path is a directory: ${normalized}`);
  }
  if (existsSync(resolved) && manifest.files[normalized]?.mode === 'reference') {
    materializeWithManifest(manifest, metadataFile, normalized);
  }
  mkdirSync(path.dirname(resolved), { recursive: true });
  writeFileSync(resolved, data, options);
  saveUpdatedManifest(manifest, metadataFile);
  return resolved;
}

/**
 * Read a workspace file.
 * @param {string|object} workspaceOrMetaFile
 * @param {string} relPath
 * @param {object|string} [options]
 * @returns {string|Buffer}
 */
export function readFile(workspaceOrMetaFile, relPath, options) {
  const { manifest } = loadManifest(workspaceOrMetaFile);
  const { normalized, resolved } = safeResolve(manifest.workspaceDir, relPath);
  if (protectedWorkspacePath(normalized)) {
    throw new Error(`reserved workspace path: ${normalized}`);
  }
  return fsReadFileSync(resolved, options);
}

/**
 * Delete a workspace file or directory without touching the base.
 * @param {string|object} workspaceOrMetaFile
 * @param {string} relPath
 * @returns {string}
 */
export function deletePath(workspaceOrMetaFile, relPath) {
  const { manifest, metadataFile } = loadManifest(workspaceOrMetaFile);
  const { normalized, resolved } = safeResolve(manifest.workspaceDir, relPath);
  if (protectedWorkspacePath(normalized)) {
    throw new Error(`reserved workspace path: ${normalized}`);
  }
  rmSync(resolved, { recursive: true, force: true });
  saveUpdatedManifest(manifest, metadataFile);
  return resolved;
}

/**
 * Create a workspace directory.
 * @param {string|object} workspaceOrMetaFile
 * @param {string} relPath
 * @returns {string}
 */
export function mkdirp(workspaceOrMetaFile, relPath) {
  const { manifest, metadataFile } = loadManifest(workspaceOrMetaFile);
  const { normalized, resolved } = safeResolve(manifest.workspaceDir, relPath);
  if (protectedWorkspacePath(normalized)) {
    throw new Error(`reserved workspace path: ${normalized}`);
  }
  mkdirSync(resolved, { recursive: true });
  saveUpdatedManifest(manifest, metadataFile);
  return resolved;
}

function currentWorkspaceFiles(manifest) {
  const result = new Map();
  for (const file of walkFiles(manifest.workspaceDir, { skipGit: true }).files) {
    result.set(file.relativePath, file.absolutePath);
  }
  return result;
}

/**
 * Compare the workspace against the current base tree.
 * @param {string|object} workspaceOrMetaFile
 * @returns {{added: string[], modified: string[], deleted: string[], unchangedCount: number, warnings: object[]}}
 */
export function diffWorkspace(workspaceOrMetaFile) {
  const { manifest, metadataFile } = loadManifest(workspaceOrMetaFile);
  const added = [];
  const modified = [];
  const deleted = [];
  const warnings = [];
  const workspaceFiles = currentWorkspaceFiles(manifest);

  for (const [relativePath, record] of Object.entries(manifest.files)) {
    const workspacePath = workspaceFiles.get(relativePath);
    const basePath = path.join(manifest.baseDir, ...relativePath.split('/'));
    const workspaceExists = Boolean(workspacePath && existsSync(workspacePath));
    const baseExists = existsSync(basePath);
    if (!workspaceExists) {
      deleted.push(relativePath);
      continue;
    }
    const workspaceSnapshot = snapshotFile(workspacePath);
    const baseSnapshot = baseExists ? snapshotFile(basePath) : null;
    const inodeDetached = baseSnapshot && (workspaceSnapshot.dev !== baseSnapshot.dev || workspaceSnapshot.ino !== baseSnapshot.ino);
    if (record.mode === 'reference' && (inodeDetached || !baseSnapshot || !sameSnapshot(baseSnapshot, record.base))) {
      warnings.push({ code: 'baseCorruptionRisk', path: relativePath, message: 'reference and base no longer match the creation snapshot' });
    }
    if (!baseSnapshot || !sameSnapshot(workspaceSnapshot, baseSnapshot) || !sameSnapshot(workspaceSnapshot, record.base)) {
      modified.push(relativePath);
    } else {
      manifest.files[relativePath].lastUnchangedAt = new Date().toISOString();
    }
    workspaceFiles.delete(relativePath);
  }

  for (const relativePath of workspaceFiles.keys()) {
    added.push(relativePath);
  }
  added.sort();
  modified.sort();
  deleted.sort();
  const report = {
    added,
    modified,
    deleted,
    unchangedCount: Object.keys(manifest.files).length - modified.length - deleted.length,
    warnings,
  };
  manifest.lastDiff = report;
  saveUpdatedManifest(manifest, metadataFile);
  return report;
}

/**
 * Apply workspace additions, modifications, and deletions to a target directory.
 * @param {string|object} workspaceOrMetaFile
 * @param {string} targetDir
 * @returns {{added: string[], modified: string[], deleted: string[]}}
 */
export function applyWorkspaceChanges(workspaceOrMetaFile, targetDir) {
  const { manifest } = loadManifest(workspaceOrMetaFile);
  const absoluteTargetDir = path.resolve(targetDir);
  assertSeparateDirectory(absoluteTargetDir, manifest.baseDir, manifest.workspaceDir);
  mkdirSync(absoluteTargetDir, { recursive: true });
  const diff = diffWorkspace(workspaceOrMetaFile);
  for (const relativePath of [...diff.added, ...diff.modified]) {
    const source = safeResolve(manifest.workspaceDir, relativePath).resolved;
    if (!existsSync(source)) {
      continue;
    }
    const destination = safeResolve(absoluteTargetDir, relativePath).resolved;
    mkdirSync(path.dirname(destination), { recursive: true });
    copyFileSync(source, destination);
  }
  for (const relativePath of diff.deleted) {
    const destination = safeResolve(absoluteTargetDir, relativePath).resolved;
    rmSync(destination, { recursive: true, force: true });
  }
  return diff;
}

/**
 * Remove a workspace and its manifest, never the base directory.
 * @param {string|object} workspaceOrMetaFile
 * @param {{removeDir?: boolean}} [options]
 */
export function disposeLayerWorkspace(workspaceOrMetaFile, { removeDir = true } = {}) {
  const { manifest, metadataFile } = loadManifest(workspaceOrMetaFile);
  const workspaceDir = path.resolve(manifest.workspaceDir);
  const baseDir = path.resolve(manifest.baseDir);
  if (pathsOverlap(workspaceDir, baseDir)
    || pathsOverlap(workspaceDir, metadataFile)
    || pathsOverlap(baseDir, metadataFile)
    || path.parse(workspaceDir).root === workspaceDir) {
    throw new Error('refusing to dispose an unsafe workspace path');
  }
  if (removeDir) {
    rmSync(workspaceDir, { recursive: true, force: true });
  }
  rmSync(metadataFile, { force: true });
}

/**
 * Validate manifest paths, references, and scope safety.
 * @param {string|object} workspaceOrMetaFile
 * @returns {{ok: boolean, errors: string[], warnings: object[], missing: string[], scopeViolations: string[], baseCorruptionRisk: object[]}}
 */
export function verifyLayerWorkspace(workspaceOrMetaFile) {
  const { manifest, metadataFile } = loadManifest(workspaceOrMetaFile);
  const errors = [];
  const warnings = [];
  const missing = [];
  const scopeViolations = [];
  const baseCorruptionRisk = [];
  const matcher = createMatcher(manifest.ownedPaths ?? []);
  if (isPathWithin(manifest.workspaceDir, metadataFile, true)) {
    errors.push('metadata file is inside workspaceDir');
  }
  if (!existsSync(manifest.baseDir) || !statSync(manifest.baseDir).isDirectory()) {
    errors.push(`base directory is missing: ${manifest.baseDir}`);
  }
  if (!existsSync(manifest.workspaceDir) || !statSync(manifest.workspaceDir).isDirectory()) {
    errors.push(`workspace directory is missing: ${manifest.workspaceDir}`);
  }

  for (const [relativePath, record] of Object.entries(manifest.files)) {
    try {
      safeRelativePath(relativePath);
    } catch (error) {
      errors.push(`${relativePath}: ${error.message}`);
      continue;
    }
    if (Boolean(record.owned) !== matcher(relativePath)) {
      errors.push(`${relativePath}: owned flag does not match ownedPaths`);
    }
    const workspacePath = safeResolve(manifest.workspaceDir, relativePath).resolved;
    const basePath = safeResolve(manifest.baseDir, relativePath).resolved;
    if (!existsSync(workspacePath)) {
      missing.push(relativePath);
      continue;
    }
    if (!existsSync(basePath)) {
      errors.push(`${relativePath}: base file is missing`);
      continue;
    }
    const workspaceSnapshot = snapshotFile(workspacePath);
    const baseSnapshot = snapshotFile(basePath);
    if (isReferenceMode(record.mode)) {
      const inodeDetached = workspaceSnapshot.dev !== baseSnapshot.dev || workspaceSnapshot.ino !== baseSnapshot.ino;
      if (inodeDetached || !sameSnapshot(baseSnapshot, record.base)) {
        const warning = { code: 'baseCorruptionRisk', path: relativePath, message: 'reference base content changed' };
        warnings.push(warning);
        baseCorruptionRisk.push(warning);
      }
      if (!sameSnapshot(workspaceSnapshot, record.base)) {
        if (!record.owned) {
          scopeViolations.push(relativePath);
        }
      }
      if (workspaceSnapshot.dev !== baseSnapshot.dev || workspaceSnapshot.ino !== baseSnapshot.ino) {
        warnings.push({ code: 'referenceDetached', path: relativePath, message: 'reference file is no longer the original hardlink' });
      }
    }
  }

  return {
    ok: errors.length === 0 && scopeViolations.length === 0 && baseCorruptionRisk.length === 0,
    errors,
    warnings,
    missing,
    scopeViolations,
    baseCorruptionRisk,
  };
}
