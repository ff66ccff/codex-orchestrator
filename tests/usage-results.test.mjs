import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  computeEffectiveUsage, parseHandoffHeader, parseRolloutFile, parseRolloutText,
} from '../src/orchestrator/usage.mjs';
import {
  extractPrUrls, extractResult, formatResultSummary, mergeTaskResult,
} from '../src/orchestrator/results.mjs';

const row = (type, payload, timestamp) => JSON.stringify({ type, payload, timestamp });
const response = (type, role) => row('response_item', { type, role });
const event = (type, fields) => row('event_msg', { type, ...fields });
const usage = (input, thread, model, timestamp) => row('token_usage_record', {
  usage: { input_tokens: input },
  thread_token_usage: { input_tokens: thread },
  model,
}, timestamp);
const tokenCount = input => event('token_count', {
  info: { last_token_usage: { input_tokens: input } },
});

test('counts assistant messages and both tool types, skipping malformed lines', () => {
  const parsed = parseRolloutText([
    response('message', 'user'), response('message', 'assistant'),
    response('function_call'), '{broken', '', 'null', response('function_call_output'),
    response('custom_tool_call'), response('custom_tool_call_output'),
    response('message', 'assistant'), response('reasoning'),
    event('task_complete', { error: { message: 'x'.repeat(250) } }),
    event('task_complete'), event('task_failed', { error: { message: 'ignored' } }),
  ].join('\r\n'));
  assert.equal(parsed.found, true);
  assert.equal(parsed.assistant, 2);
  assert.equal(parsed.toolCalls, 2);
  assert.equal(parsed.total, 4);
  assert.equal(parsed.apiCalls, 2);
  assert.equal(parsed.tokenEvents, 0);
  assert.equal(parsed.completed, 2);
  assert.equal(parsed.failed, 1);
  assert.equal(parsed.lastErr, 'x'.repeat(240));
});

test('usage records take precedence over token_count in either order', () => {
  const parsed = parseRolloutText([
    tokenCount(4000), response('message', 'assistant'),
    usage(310, 310, 'first', '2026-01-01T00:00:00Z'), '{truncated',
    usage(90, 400, 'second', '2026-01-01T00:01:00Z'), tokenCount(9000),
  ].join('\n'));
  assert.equal(parsed.apiCalls, 2);
  assert.equal(parsed.tokenEvents, 2);
  assert.equal(parsed.lastInputTokens, 90);
  assert.equal(parsed.maxInputTokens, 310);
  assert.equal(parsed.threadInputTokens, 400);
  assert.equal(parsed.lastModel, 'second');
  assert.equal(parsed.lastTimestamp, '2026-01-01T00:01:00Z');
});

test('token_count supplies input usage while API calls fall back to assistant messages', () => {
  const parsed = parseRolloutText([
    response('message', 'assistant'), tokenCount(75), tokenCount(41),
    event('token_count', { info: null }), response('function_call'),
  ].join('\n'));
  assert.equal(parsed.apiCalls, 1);
  assert.equal(parsed.tokenEvents, 2);
  assert.equal(parsed.lastInputTokens, 41);
  assert.equal(parsed.maxInputTokens, 75);
  assert.equal(parsed.toolCalls, 1);
});

test('malformed fields do not abort the rest of a rollout', () => {
  const invalid = { toString: null };
  const parsed = parseRolloutText([
    usage(invalid, -10), event('task_complete', { error: { message: invalid } }),
    response('message', 'assistant'), usage(17, 17),
  ].join('\n'));
  assert.equal(parsed.assistant, 1);
  assert.equal(parsed.maxInputTokens, 17);
  assert.equal(parsed.lastErr, '');
});

test('missing, empty and unreadable rollout data are safe, valid files match text', t => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-results-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'rollout.jsonl');
  const empty = parseRolloutText('');
  assert.equal(empty.found, false);
  assert.equal(empty.total, 0);
  assert.equal(empty.apiCalls, 0);
  assert.deepEqual(parseRolloutFile(file), empty);
  for (const text of ['', ' \r\n', '{broken\nnull\n[]\n{}\n42']) {
    writeFileSync(file, text);
    assert.deepEqual(parseRolloutFile(file), empty);
  }
  const text = usage(5, 8, 'model');
  writeFileSync(file, text);
  assert.deepEqual(parseRolloutFile(file), parseRolloutText(text));
});

test('effective usage uses the largest input estimate and separates calls from rounds', () => {
  const parsed = parseRolloutText([
    response('message', 'assistant'), response('function_call'), response('custom_tool_call'),
    usage(90, 500), usage(30, 530),
  ].join('\n'));
  assert.deepEqual(computeEffectiveUsage(parsed, { previousInputTokens: 40, estimatedInputTokens: 35 }), {
    calls: 2, assistantRounds: 1, inputTokens: 40, apiCalls: 2, toolCalls: 2, total: 3, raw: parsed,
  });
  assert.equal(computeEffectiveUsage(parsed, { estimatedInputTokens: 55 }).inputTokens, 55);
  assert.equal(computeEffectiveUsage(parsed).inputTokens, 30);
});

test('effective usage normalizes counts, preserving explicit zero API calls', () => {
  const parsed = { assistant: 2.8, toolCalls: 3.2, lastInputTokens: -1 };
  const effective = computeEffectiveUsage(parsed, { previousInputTokens: NaN, estimatedInputTokens: 8.9 });
  assert.equal(effective.calls, 5);
  assert.equal(effective.total, 5);
  assert.equal(effective.assistantRounds, 2);
  assert.equal(effective.inputTokens, 8);
  assert.equal(computeEffectiveUsage({ ...parsed, apiCalls: 0 }).calls, 0);
  assert.equal(computeEffectiveUsage({ assistant: -1, toolCalls: Infinity }).total, 0);
});

test('handoff headers support raw text, objects and Headers with rotation taking priority', () => {
  const name = 'X-Pirten-Handoff-Status';
  assert.equal(parseHandoffHeader('HTTP/1.1 200 OK\r\nx-pirten-handoff-status: WARN\r\n'), 'warn');
  assert.equal(parseHandoffHeader('  X-Pirten-Handoff-Status: warn  '), 'warn');
  assert.equal(parseHandoffHeader({ [name]: ' WARN ' }), 'warn');
  assert.equal(parseHandoffHeader({ headers: { [name.toUpperCase()]: 'ROTATE_REQUIRED' } }), 'rotate_required');
  assert.equal(parseHandoffHeader(new Headers([[name, 'rotate_required'], [name, 'warn']])), 'rotate_required');
  assert.equal(parseHandoffHeader(`${name}: warn\n${name}: rotate_required`), 'rotate_required');
  assert.equal(parseHandoffHeader('Other: warn'), null);
  assert.equal(parseHandoffHeader({ [name]: 'warning' }), null);
  assert.equal(parseHandoffHeader(null), null);
});

const repo = 'https://github.com/Example/demo-lib';
const first = `${repo}/pull/12`;
const second = 'https://github.com/other/repo.js/pull/34';
const now = '2026-01-02T03:04:05.000Z';

test('extracts ordered, unique PRs from Markdown, bare links and punctuation', () => {
  const text = `[first](${first}), 另一个（${second}）。\n${first}. <${second}> ${first}#discussion`;
  assert.deepEqual(extractPrUrls(text), [first, second]);
  assert.deepEqual(extractPrUrls(`|${first}| “${second}”`), [first, second]);
  assert.deepEqual(extractPrUrls(`${first.toLowerCase()}?q=1 ${second}/ ${first}`, {
    defaultRepo: `${repo}.git`,
  }), [first, second]);
});

test('ignores other GitHub paths, lookalike links and bare numbers', () => {
  const text = [
    `${repo}/issues/2`, `${repo}/commit/abc123`, `${repo}/commits/3`, `${first}/commits`,
    `${first}abc`, `${first}.diff`, 'https://github.com.example.org/a/b/pull/4',
    'https://github.com/a/../pull/2', 'https://github.com/a/./pull/2',
    'http://github.com/a/b/pull/3', 'PR #123', 'pull/77',
  ].join(' ');
  assert.deepEqual(extractPrUrls(text, { defaultRepo: 'Example/demo-lib' }), []);
  assert.deepEqual(extractPrUrls(null), []);
});

test('extracts links and handoff mentions beyond the bounded preview and summary', () => {
  const finalMessage = [
    '  Shipped  ', '', ' ', 'x'.repeat(999), 'y'.repeat(500), 'See HANDOFF.md', first,
  ].join('\r\n');
  const result = extractResult({ finalMessage, status: 'completed', repoUrl: repo, now });
  assert.equal(result.status, 'completed');
  assert.equal(result.finalMessage, finalMessage);
  assert.equal(result.finalMessagePreview, finalMessage.slice(0, 1000));
  assert.equal(result.summaryLines[0], 'Shipped');
  assert.equal(result.summaryLines.length, 3);
  assert.equal(result.summaryLines.join('\n').length, 1200);
  assert.deepEqual(result.prUrls, [first]);
  assert.equal(result.hasHandoffMention, true);
  assert.equal(result.finishedAt, now);
});

test('caps summaries at ten nonempty lines and handles missing messages', () => {
  const lines = Array.from({ length: 15 }, (_, i) => `line ${i}`);
  const result = extractResult({ finalMessage: lines.join('\n\n'), now: () => new Date(now) });
  assert.deepEqual(result.summaryLines, lines.slice(0, 10));
  assert.equal(result.finishedAt, now);
  assert.equal(result.hasHandoffMention, false);
  assert.deepEqual(extractResult().summaryLines, []);
  const failed = extractResult({ status: 'failed', lastError: '需要交接', now });
  assert.deepEqual(failed.summaryLines, ['需要交接']);
  assert.equal(failed.hasHandoffMention, true);
});

test('merging keeps historical PRs across retries without mutating previous results', () => {
  const prev = Object.freeze({ prUrls: Object.freeze([first]), finishedAt: 'earlier', id: 7 });
  const next = mergeTaskResult(prev, { finalMessage: `${second} ${first}`, status: 'completed', now });
  assert.equal(next.id, 7);
  assert.equal(next.finishedAt, now);
  assert.equal(next.lastOutcome.status, 'completed');
  assert.deepEqual(next.lastOutcome.prUrls, [second, first]);
  assert.deepEqual(next.prUrls, [first, second]);
  const failed = extractResult({ status: 'failed', lastError: 'retry failed', now: new Date(0) });
  const retried = mergeTaskResult(next, failed);
  assert.deepEqual(retried.prUrls, [first, second]);
  assert.deepEqual(retried.lastOutcome, failed);
  assert.equal(retried.finishedAt, failed.finishedAt);
  assert.equal(next.lastOutcome.status, 'completed');
});

test('merging an earlier extracted result refreshes its displayed fields', () => {
  const previous = extractResult({ status: 'completed', finalMessage: first });
  const next = mergeTaskResult(previous, { status: 'failed', lastError: 'retry failed', now });
  assert.equal(next.status, 'failed');
  assert.equal(next.finalMessagePreview, '');
  assert.deepEqual(next.summaryLines, ['retry failed']);
  assert.deepEqual(next.prUrls, [first]);
});

test('summary text includes status, a short description and PR links', () => {
  const result = extractResult({ status: 'completed', finalMessage: `Shipped\n${'x'.repeat(1500)}\n${first}`, now });
  const summary = formatResultSummary(result);
  assert.ok(summary.includes('completed'));
  assert.ok(summary.includes('Shipped'));
  assert.ok(summary.includes(first));
  assert.ok(summary.length < 500);
  assert.equal(typeof formatResultSummary(), 'string');
});
