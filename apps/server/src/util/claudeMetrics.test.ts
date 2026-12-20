import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { ClaudeMetricsReader, MAX_CLAUDE_TTFT_MS } from './claudeMetrics.js';

const dir = mkdtempSync(join(tmpdir(), 'claude-metrics-'));
after(() => rmSync(dir, { recursive: true, force: true }));

const T0 = Date.now() - 60 * 60 * 1000;
let counter = 0;
function freshPath(): string {
  counter += 1;
  return join(dir, `session-${counter}.jsonl`);
}

const iso = (ms: number): string => new Date(T0 + ms).toISOString();

function user(uuid: string, parentUuid: string | null, ms: number, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'user',
    uuid,
    parentUuid,
    timestamp: iso(ms),
    message: { role: 'user', content: 'hello' },
    ...extra
  });
}

function system(uuid: string, parentUuid: string | null, ms: number): string {
  return JSON.stringify({ type: 'system', subtype: 'turn_duration', uuid, parentUuid, timestamp: iso(ms) });
}

interface AssistantOptions {
  uuid: string;
  parentUuid?: string | null;
  ms: number;
  messageId?: string;
  requestId?: string;
  outputTokens?: number;
  stopReason?: string | null;
  model?: string;
  padding?: number;
  extra?: Record<string, unknown>;
}

function assistant(options: AssistantOptions): string {
  const message: Record<string, unknown> = {
    role: 'assistant',
    model: options.model ?? 'claude-test',
    content: [{ type: 'text', text: 'x'.repeat(options.padding ?? 1) }],
    stop_reason: options.stopReason ?? null
  };
  if (options.messageId !== undefined) message.id = options.messageId;
  if (options.outputTokens !== undefined) message.usage = { output_tokens: options.outputTokens };
  const record: Record<string, unknown> = {
    type: 'assistant',
    uuid: options.uuid,
    timestamp: iso(options.ms),
    message,
    ...options.extra
  };
  if (options.parentUuid !== undefined) record.parentUuid = options.parentUuid;
  if (options.requestId !== undefined) record.requestId = options.requestId;
  return JSON.stringify(record);
}

function write(path: string, lines: string[]): void {
  writeFileSync(path, `${lines.join('\n')}\n`);
}

function append(path: string, lines: string[]): void {
  appendFileSync(path, `${lines.join('\n')}\n`);
}

function read(reader: ClaudeMetricsReader, path: string) {
  return reader.read(path, Date.now());
}

function oneResponse(prefix = 'a'): string[] {
  return [
    user(`${prefix}u1`, null, 0),
    assistant({ uuid: `${prefix}a1`, parentUuid: `${prefix}u1`, ms: 4000, messageId: `${prefix}M1`, outputTokens: 120 }),
    assistant({ uuid: `${prefix}a2`, parentUuid: `${prefix}a1`, ms: 9000, messageId: `${prefix}M1`, outputTokens: 120 }),
    system(`${prefix}s1`, `${prefix}a2`, 9500)
  ];
}

test('a thinking and a text record of one message make one response', () => {
  const p = freshPath();
  write(p, oneResponse());
  assert.deepEqual(read(new ClaudeMetricsReader(), p), { responses: 1, ttftMs: 4000, outTokensPerSec: 13.3, approximate: true });
});

test('growing, identical and last-only output_tokens all give the final count', () => {
  for (const tokens of [[10, 60, 120], [120, 120, 120], [1, 1, 120]]) {
    const p = freshPath();
    write(p, [
      user('u1', null, 0),
      assistant({ uuid: 'a1', parentUuid: 'u1', ms: 1000, messageId: 'M1', outputTokens: tokens[0] }),
      assistant({ uuid: 'a2', parentUuid: 'a1', ms: 2000, messageId: 'M1', outputTokens: tokens[1] }),
      assistant({ uuid: 'a3', parentUuid: 'a2', ms: 3000, messageId: 'M1', outputTokens: tokens[2] }),
      system('s1', 'a3', 3500)
    ]);
    // 120 tokens over 3000 ms from the user record.
    assert.deepEqual(read(new ClaudeMetricsReader(), p), { responses: 1, ttftMs: 1000, outTokensPerSec: 40, approximate: true }, tokens.join(','));
  }
});

test('a user record with a tool_result starts the next response and averages are token-weighted', () => {
  const p = freshPath();
  write(p, [
    user('u1', null, 0),
    assistant({ uuid: 'a1', parentUuid: 'u1', ms: 2000, messageId: 'M1', outputTokens: 50 }),
    user('u2', 'a1', 3000, { message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } }),
    assistant({ uuid: 'a2', parentUuid: 'u2', ms: 4000, messageId: 'M2', outputTokens: 100 }),
    assistant({ uuid: 'a3', parentUuid: 'a2', ms: 13000, messageId: 'M2', outputTokens: 100 }),
    system('s1', 'a3', 14000)
  ]);
  // Response 1: ttft 2000, gen 2000, 50 tokens. Response 2: ttft 1000, gen 10000, 100 tokens.
  // Mean ttft 1500. Speed (50 + 100) / (2000 + 10000) ms = 12.5 tok/s (a mean of rates would be 17.5).
  assert.deepEqual(read(new ClaudeMetricsReader(), p), { responses: 2, ttftMs: 1500, outTokensPerSec: 12.5, approximate: true });
});

test('sidechain, synthetic and api-error records alone give undefined', () => {
  const p = freshPath();
  write(p, [
    user('u1', null, 0),
    assistant({ uuid: 'a1', parentUuid: 'u1', ms: 1000, messageId: 'S1', outputTokens: 10, extra: { isSidechain: true } }),
    assistant({ uuid: 'a2', parentUuid: 'u1', ms: 2000, messageId: 'S2', outputTokens: 10, model: '<synthetic>' }),
    assistant({ uuid: 'a3', parentUuid: 'u1', ms: 3000, messageId: 'S3', outputTokens: 10, extra: { isApiErrorMessage: true } }),
    system('s1', 'u1', 4000)
  ]);
  assert.equal(read(new ClaudeMetricsReader(), p), undefined);
});

test('sidechain, synthetic and api-error records do not change a response or split its group', () => {
  const p = freshPath();
  write(p, [
    user('u1', null, 0),
    assistant({ uuid: 'a1', parentUuid: 'u1', ms: 4000, messageId: 'M1', outputTokens: 120 }),
    assistant({ uuid: 'x1', parentUuid: 'a1', ms: 5000, messageId: 'S2', outputTokens: 999, model: '<synthetic>' }),
    assistant({ uuid: 'x2', parentUuid: 'a1', ms: 6000, messageId: 'S3', outputTokens: 999, extra: { isSidechain: true } }),
    user('x3', 'a1', 6500, { isSidechain: true }),
    assistant({ uuid: 'a2', parentUuid: 'a1', ms: 9000, messageId: 'M1', outputTokens: 120 }),
    assistant({ uuid: 'x4', parentUuid: 'a2', ms: 9500, messageId: 'S4', outputTokens: 999, extra: { isApiErrorMessage: true } }),
    system('s1', 'a2', 10000)
  ]);
  assert.deepEqual(read(new ClaudeMetricsReader(), p), { responses: 1, ttftMs: 4000, outTokensPerSec: 13.3, approximate: true });
});

test('a group whose first record has no found parent gives no sample', () => {
  const p = freshPath();
  write(p, [
    user('u1', null, 0),
    assistant({ uuid: 'a1', ms: 4000, messageId: 'M1', outputTokens: 500 }),
    system('s1', 'a1', 5000),
    assistant({ uuid: 'a2', parentUuid: 'unknown', ms: 6000, messageId: 'M2', outputTokens: 500 }),
    system('s2', 'a2', 7000),
    user('u2', 's2', 10000),
    assistant({ uuid: 'a3', parentUuid: 'u2', ms: 11000, messageId: 'M3', outputTokens: 20 }),
    system('s3', 'a3', 12000)
  ]);
  // Only M3: ttft 1000, gen 1000, 20 tokens.
  assert.deepEqual(read(new ClaudeMetricsReader(), p), { responses: 1, ttftMs: 1000, outTokensPerSec: 20, approximate: true });
});

test('a file with only a parentless group gives undefined', () => {
  const p = freshPath();
  write(p, [
    assistant({ uuid: 'a1', ms: 4000, messageId: 'M1', outputTokens: 500 }),
    system('s1', 'a1', 5000)
  ]);
  assert.equal(read(new ClaudeMetricsReader(), p), undefined);
});

test('the open trailing group is not counted until a closing record follows', () => {
  const p = freshPath();
  const reader = new ClaudeMetricsReader();
  write(p, oneResponse('a').slice(0, 3));
  assert.equal(read(reader, p), undefined);
  append(p, [system('s1', 'aa2', 9500)]);
  assert.deepEqual(read(reader, p), { responses: 1, ttftMs: 4000, outTokensPerSec: 13.3, approximate: true });

  // A second response is left out while it is open.
  append(p, [
    user('bu1', 's1', 20000),
    assistant({ uuid: 'ba1', parentUuid: 'bu1', ms: 21000, messageId: 'BM1', outputTokens: 10 })
  ]);
  assert.deepEqual(read(reader, p), { responses: 1, ttftMs: 4000, outTokensPerSec: 13.3, approximate: true });
  // A different message id also closes the open group.
  append(p, [assistant({ uuid: 'ba2', parentUuid: 'ba1', ms: 22000, messageId: 'BM2', outputTokens: 10 })]);
  assert.equal(read(reader, p)?.responses, 2);
});

test('a message id that was already counted is ignored when it appears again later', () => {
  const p = freshPath();
  const reader = new ClaudeMetricsReader();
  write(p, oneResponse());
  const before = read(reader, p);
  assert.deepEqual(before, { responses: 1, ttftMs: 4000, outTokensPerSec: 13.3, approximate: true });
  append(p, [
    user('u2', 'as1', 20000),
    assistant({ uuid: 'late', parentUuid: 'u2', ms: 20100, messageId: 'aM1', outputTokens: 120 }),
    system('s2', 'late', 20200)
  ]);
  assert.deepEqual(read(reader, p), before);
});

test('a response whose first record is more than MAX_CLAUDE_TTFT_MS after its parent gives no sample', () => {
  assert.equal(MAX_CLAUDE_TTFT_MS, 10 * 60 * 1000);
  const p = freshPath();
  write(p, [
    user('u1', null, 0),
    assistant({ uuid: 'a1', parentUuid: 'u1', ms: 11 * 60 * 1000, messageId: 'M1', outputTokens: 120 }),
    system('s1', 'a1', 11 * 60 * 1000 + 100)
  ]);
  assert.equal(read(new ClaudeMetricsReader(), p), undefined);
});

test('a response at exactly MAX_CLAUDE_TTFT_MS still counts and a negative gap gives no sample', () => {
  const p = freshPath();
  write(p, [
    user('u1', null, 0),
    assistant({ uuid: 'a1', parentUuid: 'u1', ms: MAX_CLAUDE_TTFT_MS, messageId: 'M1', outputTokens: 120 }),
    system('s1', 'a1', MAX_CLAUDE_TTFT_MS + 100)
  ]);
  assert.equal(read(new ClaudeMetricsReader(), p)?.ttftMs, MAX_CLAUDE_TTFT_MS);

  const q = freshPath();
  write(q, [
    user('u1', null, 10000),
    assistant({ uuid: 'a1', parentUuid: 'u1', ms: 5000, messageId: 'M1', outputTokens: 120 }),
    system('s1', 'a1', 11000)
  ]);
  assert.equal(read(new ClaudeMetricsReader(), q), undefined);
});

function fourResponses(padding: number): string[] {
  const lines: string[] = [];
  let prev: string | null = null;
  let t = 0;
  for (let i = 1; i <= 4; i += 1) {
    lines.push(user(`u${i}`, prev, t));
    lines.push(assistant({ uuid: `a${i}x`, parentUuid: `u${i}`, ms: t + 500 * i, messageId: `M${i}`, outputTokens: 10 * i, padding }));
    lines.push(assistant({ uuid: `a${i}y`, parentUuid: `a${i}x`, ms: t + 2000 * i, messageId: `M${i}`, outputTokens: 40 * i, padding }));
    lines.push(system(`s${i}`, `a${i}y`, t + 2000 * i + 100));
    prev = `s${i}`;
    t += 10000;
  }
  return lines;
}

test('incremental reads (including a split line) equal a full read', () => {
  const text = `${fourResponses(30_000).join('\n')}\n`;
  const full = freshPath();
  writeFileSync(full, text);
  const expected = read(new ClaudeMetricsReader(), full);
  assert.equal(expected?.responses, 4);

  const chunked = freshPath();
  const reader = new ClaudeMetricsReader();
  const bytes = Buffer.from(text);
  const cuts = [0, 1000, 45_000, 70_001, 100_000, 140_000, bytes.length];
  writeFileSync(chunked, '');
  for (let i = 1; i < cuts.length; i += 1) {
    appendFileSync(chunked, bytes.subarray(cuts[i - 1], cuts[i]));
    read(reader, chunked);
  }
  assert.deepEqual(read(reader, chunked), expected);
});

test('a reader limited to tiny reads catches up and equals a full read', () => {
  const full = freshPath();
  write(full, fourResponses(30_000));
  const expected = read(new ClaudeMetricsReader(), full);
  assert.equal(expected?.responses, 4);

  const slow = new ClaudeMetricsReader({ maxBytesPerRead: 1 });
  let result;
  let calls = 0;
  while (result === undefined && calls < 200) {
    result = read(slow, full);
    calls += 1;
  }
  assert.ok(calls > 1, 'should need several calls');
  assert.deepEqual(result, expected);
});

test('a file older than 12 h and a missing file give undefined', () => {
  const p = freshPath();
  write(p, oneResponse());
  const old = new Date(Date.now() - 13 * 60 * 60 * 1000);
  utimesSync(p, old, old);
  assert.equal(read(new ClaudeMetricsReader(), p), undefined);
  assert.equal(read(new ClaudeMetricsReader(), join(dir, 'missing.jsonl')), undefined);
});

test('malformed lines and lines that are not objects are skipped', () => {
  const p = freshPath();
  const lines = oneResponse();
  write(p, [lines[0], 'not json at all', lines[1], '[1,2,3]', '42', 'null', '"text"', '{"type":"assistant"', lines[2], '', lines[3]]);
  assert.deepEqual(read(new ClaudeMetricsReader(), p), { responses: 1, ttftMs: 4000, outTokensPerSec: 13.3, approximate: true });
});

test('a record without a valid timestamp is skipped and does not close the open group', () => {
  const p = freshPath();
  const lines = oneResponse();
  write(p, [
    lines[0],
    lines[1],
    JSON.stringify({ type: 'user', uuid: 'nots', parentUuid: 'aa1', message: { role: 'user', content: 'x' } }),
    JSON.stringify({ type: 'system', uuid: 'badts', timestamp: 'not a date' }),
    lines[2],
    lines[3]
  ]);
  assert.deepEqual(read(new ClaudeMetricsReader(), p), { responses: 1, ttftMs: 4000, outTokensPerSec: 13.3, approximate: true });
});

test('a record without message.id falls back to requestId, and without both is skipped', () => {
  const p = freshPath();
  write(p, [
    user('u1', null, 0),
    assistant({ uuid: 'a1', parentUuid: 'u1', ms: 4000, requestId: 'R1', outputTokens: 120 }),
    assistant({ uuid: 'a0', parentUuid: 'a1', ms: 6000, outputTokens: 999 }),
    assistant({ uuid: 'a2', parentUuid: 'a1', ms: 9000, requestId: 'R1', outputTokens: 120 }),
    system('s1', 'a2', 9500)
  ]);
  assert.deepEqual(read(new ClaudeMetricsReader(), p), { responses: 1, ttftMs: 4000, outTokensPerSec: 13.3, approximate: true });
});

test('a file that shrinks resets the state', () => {
  const p = freshPath();
  const reader = new ClaudeMetricsReader();
  write(p, fourResponses(2000));
  assert.equal(read(reader, p)?.responses, 4);
  write(p, [
    user('n1', null, 0),
    assistant({ uuid: 'n2', parentUuid: 'n1', ms: 100, messageId: 'N1', outputTokens: 5 }),
    system('n3', 'n2', 200)
  ]);
  assert.deepEqual(read(reader, p), { responses: 1, ttftMs: 100, outTokensPerSec: 50, approximate: true });
});

test('retain drops the state of paths not in the set', () => {
  const p = freshPath();
  const reader = new ClaudeMetricsReader();
  write(p, oneResponse());
  const first = read(reader, p);
  reader.retain(new Set());
  assert.deepEqual(read(reader, p), first);

  // Dropped state means the next read starts from offset 0: a rewritten, longer file is read whole.
  reader.retain(new Set());
  write(p, [
    user('n1', null, 0),
    assistant({ uuid: 'n2', parentUuid: 'n1', ms: 2000, messageId: 'N1', outputTokens: 40, padding: 3000 }),
    system('n3', 'n2', 2100)
  ]);
  assert.deepEqual(read(reader, p), { responses: 1, ttftMs: 2000, outTokensPerSec: 20, approximate: true });
});

test('retain keeps the state of paths in the set', () => {
  const p = freshPath();
  const reader = new ClaudeMetricsReader();
  write(p, oneResponse());
  const first = read(reader, p);
  reader.retain(new Set([p]));
  assert.deepEqual(read(reader, p), first);
  append(p, [
    user('u2', 'as1', 20000),
    assistant({ uuid: 'b1', parentUuid: 'u2', ms: 21000, messageId: 'M9', outputTokens: 10 }),
    system('s9', 'b1', 21100)
  ]);
  assert.equal(read(reader, p)?.responses, 2);
});

test('a transcript of 2,000 responses is read and every response counts', () => {
  const p = freshPath();
  const lines: string[] = [];
  let prev: string | null = null;
  let t = 0;
  for (let i = 0; i < 2000; i += 1) {
    lines.push(user(`u${i}`, prev, t));
    lines.push(assistant({ uuid: `a${i}`, parentUuid: `u${i}`, ms: t + 100, messageId: `M${i}`, outputTokens: 10 }));
    prev = `a${i}`;
    t += 200;
  }
  lines.push(system('end', prev, t));
  write(p, lines);
  // Each response: ttft 100 ms, gen 100 ms, 10 tokens, so 100 tok/s.
  assert.deepEqual(read(new ClaudeMetricsReader(), p), { responses: 2000, ttftMs: 100, outTokensPerSec: 100, approximate: true });
});
