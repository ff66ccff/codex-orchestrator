import path from 'node:path';

/**
 * Convert a user-owned path list to stable, forward-slash relative paths.
 * @param {string[]} list
 * @returns {string[]}
 */
export function normalizeOwnedPaths(list = []) {
  if (!Array.isArray(list)) {
    throw new TypeError('ownedPaths must be an array');
  }

  const normalized = [];
  const seen = new Set();
  for (const value of list) {
    if (typeof value !== 'string') {
      throw new TypeError('ownedPaths entries must be strings');
    }
    const candidate = value.replaceAll('\\', '/');
    if (path.isAbsolute(value) || path.win32.isAbsolute(candidate) || candidate.startsWith('//')) {
      throw new Error(`absolute owned path is not allowed: ${value}`);
    }
    const segments = candidate.split('/');
    if (segments.some((segment) => segment === '..')) {
      throw new Error(`parent traversal is not allowed in owned path: ${value}`);
    }
    let normalizedPath = path.posix.normalize(candidate);
    if (normalizedPath === '.') {
      normalizedPath = '';
    }
    normalizedPath = normalizedPath.replace(/^\/+|\/+$/g, '');
    if (!normalizedPath && candidate !== '.' && candidate !== './' && candidate !== '') {
      throw new Error(`invalid owned path: ${value}`);
    }
    if (!seen.has(normalizedPath)) {
      seen.add(normalizedPath);
      normalized.push(normalizedPath);
    }
  }
  return normalized;
}

function normalizeRelativePath(value) {
  const normalized = normalizeOwnedPaths([value]);
  return normalized[0] ?? '';
}

function hasGlob(pattern) {
  return pattern.includes('*');
}

function globToRegExp(pattern) {
  let source = '^';
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index];
    if (character === '*') {
      if (pattern[index + 1] === '*') {
        if (pattern[index + 2] === '/') {
          source += '(?:.*/)?';
          index += 2;
        } else {
          source += '.*';
          index += 1;
        }
      } else {
        source += '[^/]*';
      }
    } else {
      source += /[\\^$.*+?()[\]{}|]/.test(character) ? `\\${character}` : character;
    }
  }
  return new RegExp(`${source}$`);
}

function matcherForPattern(pattern) {
  if (!hasGlob(pattern)) {
    return (relativePath) => relativePath === pattern || relativePath.startsWith(`${pattern}/`) || pattern === '';
  }
  const expression = globToRegExp(pattern);
  return (relativePath) => expression.test(relativePath);
}

/**
 * Create a predicate for exact paths, directory prefixes, and simple * / ** globs.
 * @param {string[]} patterns
 * @returns {(relativePath: string) => boolean}
 */
export function createMatcher(patterns = []) {
  const normalizedPatterns = normalizeOwnedPaths(patterns);
  const matchers = normalizedPatterns.map(matcherForPattern);
  return (relativePath) => {
    const normalizedPath = normalizeRelativePath(relativePath);
    return matchers.some((matcher) => matcher(normalizedPath));
  };
}

/**
 * Return whether a relative path is covered by an owned path pattern.
 * @param {string} relPath
 * @param {string[]} patterns
 * @returns {boolean}
 */
export function pathMatchesOwned(relPath, patterns = []) {
  return createMatcher(patterns)(relPath);
}

function segmentOverlap(first, second) {
  if (first === second) {
    return true;
  }
  const firstHasStar = first.includes('*');
  const secondHasStar = second.includes('*');
  if (!firstHasStar && !secondHasStar) {
    return false;
  }
  if (!firstHasStar) {
    return globToRegExp(second).test(first);
  }
  if (!secondHasStar) {
    return globToRegExp(first).test(second);
  }

  const firstParts = first.split('*');
  const secondParts = second.split('*');
  const firstPrefix = firstParts[0];
  const secondPrefix = secondParts[0];
  const firstSuffix = firstParts.at(-1);
  const secondSuffix = secondParts.at(-1);
  if (firstPrefix && secondPrefix && !firstPrefix.startsWith(secondPrefix) && !secondPrefix.startsWith(firstPrefix)) {
    return false;
  }
  if (firstSuffix && secondSuffix && !firstSuffix.endsWith(secondSuffix) && !secondSuffix.endsWith(firstSuffix)) {
    return false;
  }
  return true;
}

function patternSegments(pattern) {
  const segments = pattern ? pattern.split('/') : [];
  return hasGlob(pattern) ? segments : [...segments, '**'];
}

function segmentPatternsOverlap(first, second, memo, firstIndex, secondIndex) {
  const key = `${firstIndex}:${secondIndex}`;
  if (memo.has(key)) {
    return memo.get(key);
  }
  const firstDone = firstIndex >= first.length;
  const secondDone = secondIndex >= second.length;
  if (firstDone || secondDone) {
    const result = firstDone
      ? second.slice(secondIndex).every((segment) => segment === '**')
      : first.slice(firstIndex).every((segment) => segment === '**');
    memo.set(key, result);
    return result;
  }
  const firstSegment = first[firstIndex];
  const secondSegment = second[secondIndex];
  let result;
  if (firstSegment === '**' && secondSegment === '**') {
    result = segmentPatternsOverlap(first, second, memo, firstIndex + 1, secondIndex)
      || segmentPatternsOverlap(first, second, memo, firstIndex, secondIndex + 1);
  } else if (firstSegment === '**') {
    result = segmentPatternsOverlap(first, second, memo, firstIndex + 1, secondIndex)
      || segmentPatternsOverlap(first, second, memo, firstIndex, secondIndex + 1);
  } else if (secondSegment === '**') {
    result = segmentPatternsOverlap(first, second, memo, firstIndex, secondIndex + 1)
      || segmentPatternsOverlap(first, second, memo, firstIndex + 1, secondIndex);
  } else {
    result = segmentOverlap(firstSegment, secondSegment)
      && segmentPatternsOverlap(first, second, memo, firstIndex + 1, secondIndex + 1);
  }
  memo.set(key, result);
  return result;
}

/**
 * Determine whether two owned path patterns can refer to the same path.
 * @param {string} patternA
 * @param {string} patternB
 * @returns {boolean}
 */
export function pathsOverlap(patternA, patternB) {
  const normalizedA = normalizeRelativePath(patternA);
  const normalizedB = normalizeRelativePath(patternB);
  return segmentPatternsOverlap(patternSegments(normalizedA), patternSegments(normalizedB), new Map(), 0, 0);
}

/**
 * Find pairwise conflicts between task-owned path scopes.
 * @param {{id: string, title?: string, ownedPaths?: string[]}[]} tasks
 * @returns {{a: string, b: string, overlap: {a: string, b: string}[]}[]}
 */
export function findOwnedPathConflicts(tasks = []) {
  if (!Array.isArray(tasks)) {
    throw new TypeError('tasks must be an array');
  }
  const conflicts = [];
  for (let firstIndex = 0; firstIndex < tasks.length; firstIndex += 1) {
    const first = tasks[firstIndex];
    const firstPaths = normalizeOwnedPaths(first.ownedPaths ?? []);
    for (let secondIndex = firstIndex + 1; secondIndex < tasks.length; secondIndex += 1) {
      const second = tasks[secondIndex];
      const secondPaths = normalizeOwnedPaths(second.ownedPaths ?? []);
      const overlap = [];
      for (const firstPath of firstPaths) {
        for (const secondPath of secondPaths) {
          if (pathsOverlap(firstPath, secondPath)) {
            overlap.push({ a: firstPath, b: secondPath });
          }
        }
      }
      if (overlap.length > 0) {
        conflicts.push({ a: first.id, b: second.id, overlap });
      }
    }
  }
  return conflicts;
}

/**
 * Return paths which fall outside an owned scope.
 * @param {string[]} paths
 * @param {string[]} ownedPaths
 * @returns {string[]}
 */
export function assertPathsWithinScope(paths = [], ownedPaths = []) {
  const matcher = createMatcher(ownedPaths);
  return normalizeOwnedPaths(paths).filter((relativePath) => !matcher(relativePath));
}
