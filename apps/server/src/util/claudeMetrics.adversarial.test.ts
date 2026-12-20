import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { ClaudeMetricsReader } from './claudeMetrics.js';

const dir = mkdtempSync(join(tmpdir(), 'claude-metrics-adv-'));
after(() => rmSync(dir, { recursive: true, force: true }));

const T0 = Date.now() - 60 * 60 * 1000;
let counter = 0;
function freshPath(): string {
  counter += 1;
  return join(dir, `session-${counter}.jsonl`);
}

const iso = (ms: number): string => new Date(T0 + ms).toISOString();

function userLine(uuid: string, parentUuid: string | null, ms: number): string {
  return JSON.stringify({ type: 'user', uuid, parentUuid, timestamp: iso(ms), message: { role: 'user', content: 'hello' } });
}

function assistantLine(uuid: string, parentUuid: string, ms: number, messageId: string, outputTokens?: number): string {
  const message: Record<string, unknown> = { id: messageId, role: 'assistant', model: 'claude-test', content: [] };
  if (outputTokens !== undefined) message.usage = { output_tokens: outputTokens };
  return JSON.stringify({ type: 'assistant', uuid, parentUuid, timestamp: iso(ms), message });
}

function systemLine(uuid: string, parentUuid: string | null, ms: number): string {
  return JSON.stringify({ type: 'system', uuid, parentUuid, timestamp: iso(ms) });
}

function write(path: string, lines: string[]): void {
  writeFileSync(path, `${lines.join('\n')}\n`);
}

function read(reader: ClaudeMetricsReader, path: string) {
  return reader.read(path, Date.now());
}

// Small deterministic PRNG (mulberry32).
function prng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('F1: a later record with an earlier timestamp does not inflate the speed', () => {
  const p = freshPath();
  write(p, [
    userLine('u', null, 0),
    assistantLine('a1', 'u', 5000, 'M', 1000),
    assistantLine('a2', 'a1', 1, 'M', 1000), // out of order: earlier than the first record
    systemLine('s', 'a2', 6000)
  ]);
  const metrics = read(new ClaudeMetricsReader(), p);
  assert.equal(metrics?.ttftMs, 5000);
  assert.ok(metrics?.outTokensPerSec !== undefined);
  // 1000 tokens cannot have been generated faster than within the TTFT window.
  assert.ok(metrics.outTokensPerSec <= (1000 / 5000) * 1000, `outTokensPerSec=${metrics.outTokensPerSec}`);
});

test('F4: a transcript older than 12 h is not read and leaves no state', () => {
  const p = freshPath();
  write(p, [userLine('u', null, 0), assistantLine('a', 'u', 1000, 'M', 50), systemLine('s', 'a', 2000)]);
  const old = new Date(Date.now() - 13 * 60 * 60 * 1000);
  utimesSync(p, old, old);
  const reader = new ClaudeMetricsReader();
  assert.equal(read(reader, p), undefined);
  assert.equal((reader as unknown as { states: Map<string, unknown> }).states.size, 0);

  // Once the file is recent again it is counted from offset 0.
  const recent = new Date();
  utimesSync(p, recent, recent);
  assert.deepEqual(read(reader, p), { responses: 1, ttftMs: 1000, outTokensPerSec: 50, approximate: true });
});

test('F4: a missing file drops its state', () => {
  const p = freshPath();
  write(p, [userLine('u', null, 0), assistantLine('a', 'u', 1000, 'M', 50), systemLine('s', 'a', 2000)]);
  const reader = new ClaudeMetricsReader();
  assert.ok(read(reader, p));
  rmSync(p);
  assert.equal(read(reader, p), undefined);
  assert.equal((reader as unknown as { states: Map<string, unknown> }).states.size, 0);
});

function genTranscript(seed: number): string[] {
  const r = prng(seed);
  const lines: string[] = [];
  const uuids: string[] = [];
  let ms = 0;
  let messageCounter = 0;
  const count = 5 + Math.floor(r() * 40);
  for (let i = 0; i < count; i++) {
    ms += Math.floor(r() * 5000) - (r() < 0.05 ? 3000 : 0);
    const kind = r();
    const uuid = r() < 0.05 && uuids.length > 0 ? uuids[0] : `u${seed}-${i}`;
    const parent = uuids.length > 0 && r() < 0.9 ? uuids[Math.floor(r() * uuids.length)] : r() < 0.5 ? null : 'missing';
    uuids.push(uuid);
    if (kind < 0.35) {
      lines.push(JSON.stringify({ type: 'user', uuid, parentUuid: parent, timestamp: iso(ms), message: { content: 'x' } }));
    } else if (kind < 0.95) {
      const blocks = 1 + Math.floor(r() * 3);
      const id = r() < 0.1 && messageCounter > 0 ? `m${Math.floor(r() * messageCounter)}` : `m${messageCounter++}`;
      for (let b = 0; b < blocks; b++) {
        const tokens = r() < 0.1 ? undefined : r() < 0.05 ? -5 : Math.floor(r() * 500);
        const record: Record<string, unknown> = {
          type: 'assistant',
          uuid: b > 0 ? `${uuid}-${b}` : uuid,
          parentUuid: b > 0 ? uuid : parent,
          timestamp: iso(ms + b * 100),
          message: { id, model: r() < 0.05 ? '<synthetic>' : 'c', usage: tokens === undefined ? undefined : { output_tokens: tokens } }
        };
        if (r() < 0.05) record.isSidechain = true;
        lines.push(JSON.stringify(record));
      }
    } else if (kind < 0.97) {
      lines.push('{bad json');
    } else if (kind < 0.98) {
      lines.push('[1,2]');
    } else {
      lines.push(JSON.stringify({ type: 'system', uuid, parentUuid: parent, timestamp: r() < 0.5 ? 'garbage' : iso(ms) }));
    }
  }
  lines.push(JSON.stringify({ type: 'system', uuid: 'end', parentUuid: null, timestamp: iso(ms + 10) }));
  return lines;
}

test('fuzz: incremental random byte splits equal a one-shot read', () => {
  for (let seed = 1; seed <= 60; seed++) {
    const bytes = Buffer.from(`${genTranscript(seed).join('\n')}\n`);
    const whole = freshPath();
    writeFileSync(whole, bytes);
    const expected = read(new ClaudeMetricsReader(), whole);

    const r = prng(seed * 7);
    const split = freshPath();
    writeFileSync(split, '');
    const reader = new ClaudeMetricsReader({ maxBytesPerRead: Math.floor(r() * 400) + 1 });
    let position = 0;
    let last = read(reader, split);
    while (position < bytes.length) {
      const step = 1 + Math.floor(r() * 300);
      appendFileSync(split, bytes.subarray(position, position + step));
      position += step;
      last = read(reader, split);
    }
    for (let attempt = 0; attempt < 400 && last === undefined; attempt++) last = read(reader, split);
    assert.deepEqual(last, expected, `seed ${seed}`);
    if (expected?.ttftMs !== undefined) assert.ok(Number.isFinite(expected.ttftMs) && expected.ttftMs >= 0, `seed ${seed}`);
    if (expected?.outTokensPerSec !== undefined) assert.ok(Number.isFinite(expected.outTokensPerSec) && expected.outTokensPerSec > 0, `seed ${seed}`);
  }
});

test('a TTFT of exactly 0 ms counts', () => {
  const p = freshPath();
  write(p, [userLine('u', null, 1000), assistantLine('a', 'u', 1000, 'M', 10), systemLine('s', 'a', 2000)]);
  assert.deepEqual(read(new ClaudeMetricsReader(), p), { responses: 1, ttftMs: 0, approximate: true });
});

test('a first record before its parent gives no sample even when its group has tokens', () => {
  const p = freshPath();
  write(p, [
    userLine('u', null, 5000),
    assistantLine('a1', 'u', 1000, 'M', 100), // negative gap
    assistantLine('a2', 'a1', 9000, 'M', 100),
    systemLine('s', 'a2', 9500)
  ]);
  assert.equal(read(new ClaudeMetricsReader(), p), undefined);
});

test('a group with zero output tokens and a normal group give the speed of the normal group only', () => {
  const p = freshPath();
  write(p, [
    userLine('u1', null, 0),
    assistantLine('a1', 'u1', 1000, 'M1', 0),
    systemLine('s1', 'a1', 2000),
    userLine('u2', 's1', 10000),
    assistantLine('a2', 'u2', 11000, 'M2', 100),
    assistantLine('a3', 'a2', 15000, 'M2', 100),
    systemLine('s2', 'a3', 15500)
  ]);
  // 100 tokens over 5 s; both responses have a 1 s TTFT.
  assert.deepEqual(read(new ClaudeMetricsReader(), p), { responses: 2, ttftMs: 1000, outTokensPerSec: 20, approximate: true });
});

test('after a file shrinks and gets new content the result equals a fresh reader, also on later reads', () => {
  const p = freshPath();
  write(p, [
    userLine('u1', null, 0),
    assistantLine('a1', 'u1', 1000, 'M1', 100),
    systemLine('s1', 'a1', 2000),
    userLine('u2', 's1', 10000),
    assistantLine('a2', 'u2', 12000, 'M2', 100),
    systemLine('s2', 'a2', 13000)
  ]);
  const reader = new ClaudeMetricsReader();
  assert.equal(read(reader, p)?.responses, 2);

  write(p, [userLine('u', null, 0), assistantLine('a', 'u', 7000, 'M', 70), systemLine('s', 'a', 8000)]);
  const fresh = read(new ClaudeMetricsReader(), p);
  assert.deepEqual(read(reader, p), fresh);
  assert.deepEqual(read(reader, p), fresh);

  appendFileSync(p, `${[userLine('u3', 's', 20000), assistantLine('a3', 'u3', 21000, 'M3', 10), systemLine('s3', 'a3', 22000)].join('\n')}\n`);
  assert.deepEqual(read(reader, p), read(new ClaudeMetricsReader(), p));
  assert.equal(read(reader, p)?.responses, 2);
});

test.todo('F2: a transcript rewritten to a longer file is not detected (the plan specifies only shrink)');
