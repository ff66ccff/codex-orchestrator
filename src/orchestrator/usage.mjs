import { readFileSync } from 'node:fs';

function count(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return 0;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), Number.MAX_SAFE_INTEGER) : 0;
}

function emptyUsage() {
  return {
    found: false, assistant: 0, toolCalls: 0, total: 0,
    completed: 0, failed: 0, lastErr: '', apiCalls: 0,
    lastInputTokens: 0, maxInputTokens: 0, threadInputTokens: 0,
    lastModel: null, lastTimestamp: null, tokenEvents: 0,
  };
}

/**
 * Parse a Codex rollout, skipping broken lines. tokenEvents counts samples
 * from the selected source only. lastTimestamp belongs to its last sample.
 */
export function parseRolloutText(text) {
  const result = emptyUsage();
  if (typeof text !== 'string') return result;

  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    const payload = record?.payload;
    if (typeof record?.type !== 'string' || !payload || typeof payload !== 'object' || Array.isArray(payload)) continue;
    result.found = true;

    if (record.type === 'response_item') {
      if (payload.type === 'message' && payload.role === 'assistant') result.assistant++;
      if (payload.type === 'function_call' || payload.type === 'custom_tool_call') result.toolCalls++;
    } else if (record.type === 'token_usage_record') {
      result.apiCalls++;
      // The first authoritative record supersedes any earlier token_count samples.
      if (result.apiCalls === 1) result.maxInputTokens = 0;
      result.tokenEvents = result.apiCalls;
      result.lastInputTokens = count(payload.usage?.input_tokens);
      result.maxInputTokens = Math.max(result.maxInputTokens, result.lastInputTokens);
      result.threadInputTokens = count(payload.thread_token_usage?.input_tokens);
      result.lastModel = payload.model ?? record.model ?? null;
      result.lastTimestamp = record.timestamp ?? payload.timestamp ?? null;
    } else if (record.type === 'event_msg') {
      if (payload.type === 'task_complete') {
        result.completed++;
        const message = payload.error?.message;
        if (message && typeof message === 'string') result.lastErr = message.slice(0, 240);
      } else if (payload.type === 'task_failed') {
        result.failed++;
      } else if (payload.type === 'token_count' && !result.apiCalls) {
        const input = payload.info?.last_token_usage?.input_tokens;
        if (input == null) continue;
        result.tokenEvents++;
        result.lastInputTokens = count(input);
        result.maxInputTokens = Math.max(result.maxInputTokens, result.lastInputTokens);
        result.lastTimestamp = record.timestamp ?? payload.timestamp ?? null;
      }
    }
  }
  result.total = result.assistant + result.toolCalls;
  result.apiCalls ||= result.assistant;
  return result;
}

/** Read a local JSONL file synchronously. A missing or unreadable file has no usage. */
export function parseRolloutFile(filePath) {
  let text;
  try { text = readFileSync(filePath, 'utf8'); } catch { return emptyUsage(); }
  return parseRolloutText(text);
}

/**
 * Keep API calls separate from rounds. For older inputs lacking apiCalls, use
 * assistant + toolCalls. Explicit zero is preserved. raw is the original input.
 */
export function computeEffectiveUsage(parsed = {}, opts = {}) {
  const assistantRounds = count(parsed.assistant);
  const toolCalls = count(parsed.toolCalls);
  const total = count(assistantRounds + toolCalls);
  const apiCalls = count(parsed.apiCalls ?? total);
  const inputTokens = Math.max(
    count(parsed.lastInputTokens), count(opts.previousInputTokens), count(opts.estimatedInputTokens),
  );
  return { calls: apiCalls, assistantRounds, inputTokens, apiCalls, toolCalls, total, raw: parsed };
}

const handoffHeader = 'x-pirten-handoff-status';

/** Read raw header lines, a header map, Fetch Headers or a response with headers. */
export function parseHandoffHeader(input) {
  let status = null;
  for (const headers of [input, input?.headers]) {
    let values;
    if (typeof headers === 'string') {
      values = Array.from(headers.matchAll(/^[ \t]*x-pirten-handoff-status[ \t]*:([^\r\n]*)/gim), m => m[1]);
    } else if (typeof headers?.get === 'function') {
      values = [headers.get(handoffHeader)];
    } else {
      values = Object.entries(headers ?? {})
        .filter(([key]) => key.toLowerCase() === handoffHeader)
        .map(([, value]) => value);
    }
    for (const value of values.join(',').toLowerCase().split(',')) {
      if (value.trim() === 'rotate_required') return 'rotate_required';
      if (value.trim() === 'warn') status = 'warn';
    }
  }
  return status;
}
