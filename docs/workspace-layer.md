# Layered workspaces

The workspace module provides a small LayerFS-style workspace for tasks that need an isolated checkout without creating a Git worktree.

## How it works

`createLayerWorkspace` scans the base directory and creates the directory structure in a separate workspace. It tries `COPYFILE_FICLONE_FORCE` first. When reflinks are unavailable, files listed by `ownedPaths` are copied as independent files. Other files use hardlinks when the file system supports them. A cross-volume or permission failure falls back to a regular copy and records that mode in the manifest.

The result contains a manifest file outside the managed code tree. The manifest records the base and workspace paths, the initial SHA-256 metadata for every file, ownership, the chosen storage mode, directories, Git metadata mode, and statistics. The manifest is the input accepted by the other APIs. A metadata file path works as well.

Writing through `writeFile` calls `materializePath` for a hardlink reference first. Materialization copies the current file to a temporary sibling and replaces the workspace entry. The base link is left intact. New files are ordinary workspace files and appear as `added` in `diffWorkspace`.

## Git metadata

With `git: true`, a normal `.git` directory is handled separately from the source tree. Small metadata files, refs, logs, and info files are copied into the workspace. The workspace receives a new `objects/info/alternates` file that points to the absolute base object directory. New workspace commits therefore write their refs and new objects in the workspace while reading existing objects from the base repository.

The base `.git` object store is not copied in the normal path. A `.git` pointer file, such as one found in an existing Git worktree, is copied as a pointer and reported in the manifest. A metadata setup failure uses a full-copy fallback and records a warning.

## API example

```js
import {
  applyWorkspaceChanges,
  createLayerWorkspace,
  diffWorkspace,
  disposeLayerWorkspace,
  writeFile,
} from './src/workspace/layer-workspace.mjs';

const layer = createLayerWorkspace({
  baseDir: '/repo/base',
  workspaceDir: '/repo/task-workspace',
  ownedPaths: ['src/task', 'tests/task.test.mjs'],
  git: true,
});

writeFile(layer, 'src/task/index.mjs', 'export const answer = 42;\n');
const changes = diffWorkspace(layer);
applyWorkspaceChanges(layer, '/repo/target');
disposeLayerWorkspace(layer);
```

The file APIs accept a descriptor returned by `createLayerWorkspace` or the manifest path directly.

## Scope helpers

`normalizeOwnedPaths` accepts relative paths, normalizes separators, removes duplicates, and rejects absolute paths and parent traversal. `createMatcher` and `pathMatchesOwned` support exact paths, directory prefixes, `*` segment globs, and `**` recursive globs. `findOwnedPathConflicts` compares task scopes and returns pairs containing task IDs and the overlapping pattern pairs. `assertPathsWithinScope` returns normalized paths outside the supplied scope.

Owned paths describe the files a task may change. An unowned hardlink is a safety boundary. Direct writes to it can change the base file because both names reference the same inode. Use `writeFile` or call `materializePath` before editing. `diffWorkspace` and `verifyLayerWorkspace` report `baseCorruptionRisk` when a reference and its base no longer match the creation snapshot.

## Windows and hardlink limits

This implementation does not require FUSE, overlayfs, or a kernel union mount. It works with ordinary Node file APIs on Windows. Hardlinks require a file system and volume that permit them. Cross-volume workspaces use regular copies and the manifest records `copy-fallback`. Reflinks depend on the platform and file system. The API never assumes that a hardlink or reflink is available.

Keep the workspace and base in separate directories. The module rejects paths that contain the other directory, protects the workspace `.git` metadata from convenience API writes, and checks resolved paths before applying or disposing changes.

## Comparing space with `git worktree`

Both approaches can share Git objects. A linked layer can also share unchanged working-tree files by hardlink, while `ownedPaths` and materialized files consume independent file entries. Reflinks can share blocks with copy-on-write when the file system implements them. A Git worktree has its own checkout entries and uses Git's shared object store. The actual byte usage depends on file-system block allocation, reflink support, hardlink support, ignored files, and the number of changed files.

The test suite checks inode identity for hardlink references and independent identity for owned files when the platform exposes those values. It reports manifest counts for referenced, materialized, reflink, and copy-fallback files. Those checks provide a local behavior measurement and do not claim a universal byte-saving percentage.
