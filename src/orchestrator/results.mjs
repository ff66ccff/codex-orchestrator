// Only accept a complete PR path. Leave punctuation and Markdown delimiters out.
const prLink = /(?<![\w/])https:\/\/github\.com\/([\w-]+\/[\w.-]+)\/pull\/([1-9]\d*)\/?(?=$|[\s?#,;:!'"\x60*|>\p{Pe}\p{Pf}，。；：！？、]|\.(?!\w))/giu;

function uniqueUrls(urls) {
  const seen = new Set();
  return urls.filter(url => {
    const key = url.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Return GitHub PR URLs in first-seen order. A default repository slug or URL
 * supplies canonical casing only. Never infer a PR from a bare issue number.
 */
export function extractPrUrls(text, { defaultRepo } = {}) {
  const preferred = String(defaultRepo ?? '').trim()
    .replace(/^https:\/\/github\.com\//i, '').replace(/\/$/, '').replace(/\.git$/i, '');
  const urls = [];
  for (const [, slug, number] of String(text ?? '').matchAll(prLink)) {
    if (slug.endsWith('/.') || slug.endsWith('/..')) continue;
    const repo = slug.toLowerCase() === preferred.toLowerCase() ? preferred : slug;
    urls.push(`https://github.com/${repo}/pull/${number}`);
  }
  return uniqueUrls(urls);
}

// Keep UTF-16 length within the limit without splitting a surrogate pair.
function clip(text, limit) {
  return text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '');
}

function summarize(text) {
  const lines = [];
  let remaining = 1200;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const part = clip(line, remaining);
    if (part) lines.push(part);
    remaining -= part.length + 1; // Include the newline between lines.
    if (part.length < line.length || lines.length === 10 || remaining <= 0) break;
  }
  return lines;
}

/** Extract one outcome. Use the error for reporting when there is no assistant message. */
export function extractResult({ finalMessage, status, lastError, repoUrl, now = Date.now } = {}) {
  const message = String(finalMessage ?? '');
  const text = message.trim() ? message : String(lastError?.message ?? lastError ?? '');
  const time = typeof now === 'function' ? now() : now;
  return {
    status: status ?? (lastError ? 'failed' : 'unknown'),
    finalMessage: message,
    finalMessagePreview: clip(message, 1000),
    prUrls: extractPrUrls(text, { defaultRepo: repoUrl }),
    summaryLines: summarize(text),
    hasHandoffMention: /\bhandoff\b|交接/i.test(text),
    finishedAt: typeof time === 'string' ? time : new Date(time).toISOString(),
  };
}

/** Merge raw inputs or an extracted outcome, retaining the task's earlier PRs. */
export function mergeTaskResult(prev, input) {
  const outcome = input?.finishedAt && Array.isArray(input.prUrls) ? input : extractResult(input);
  return {
    ...prev,
    ...outcome,
    prUrls: uniqueUrls([...(prev?.prUrls ?? []), ...outcome.prUrls]),
    lastOutcome: outcome,
  };
}

/** Format a single outcome or a merged task for a compact text listing. */
export function formatResultSummary(result = {}) {
  const outcome = result.lastOutcome ?? result;
  const title = clip(outcome.summaryLines?.[0] ?? '', 200);
  const urls = result.prUrls ?? [];
  const links = urls.slice(0, 3).filter(url => !title.includes(url));
  if (urls.length > 3) links.push(`+${urls.length - 3} more`);
  return [outcome.status ?? 'unknown', title, ...links].filter(Boolean).join(' | ');
}
