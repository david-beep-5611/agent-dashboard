import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { readNewLines } from './jsonlTail.js';
import type { TailCursor } from './jsonlTail.js';

const dir = mkdtempSync(join(tmpdir(), 'jsonl-tail-'));
after(() => rmSync(dir, { recursive: true, force: true }));

const BIG = 8 * 1024 * 1024;
let counter = 0;
function freshPath(): string {
  counter += 1;
  return join(dir, `file-${counter}.jsonl`);
}

test('reads all complete lines and reads appended data once', () => {
  const p = freshPath();
  const cursor: TailCursor = { offset: 0 };
  writeFileSync(p, 'a\nb\n');
  const first = readNewLines(cursor, p, BIG);
  assert.deepEqual(first?.lines, ['a', 'b']);
  assert.equal(first?.reachedEnd, true);
  assert.equal(first?.reset, false);
  assert.equal(cursor.offset, 4);
  const again = readNewLines(cursor, p, BIG);
  assert.deepEqual(again?.lines, []);
  assert.equal(again?.reachedEnd, true);
  appendFileSync(p, 'c\n');
  assert.deepEqual(readNewLines(cursor, p, BIG)?.lines, ['c']);
  assert.deepEqual(readNewLines(cursor, p, BIG)?.lines, []);
});

test('an incomplete last line is returned on the next call after it is completed', () => {
  const p = freshPath();
  const cursor: TailCursor = { offset: 0 };
  writeFileSync(p, 'one\ntw');
  assert.deepEqual(readNewLines(cursor, p, BIG)?.lines, ['one']);
  assert.equal(cursor.offset, 4);
  appendFileSync(p, 'o\nthree');
  assert.deepEqual(readNewLines(cursor, p, BIG)?.lines, ['two']);
  appendFileSync(p, '\n');
  assert.deepEqual(readNewLines(cursor, p, BIG)?.lines, ['three']);
});

test('a file that shrinks gives reset and is read from the start', () => {
  const p = freshPath();
  const cursor: TailCursor = { offset: 0 };
  writeFileSync(p, 'aaaa\nbbbb\ncccc\n');
  readNewLines(cursor, p, BIG);
  writeFileSync(p, 'x\n');
  const result = readNewLines(cursor, p, BIG);
  assert.equal(result?.reset, true);
  assert.deepEqual(result?.lines, ['x']);
  assert.equal(cursor.offset, 2);
});

test('a small maxBytes resumes over several calls and returns every line once in order', () => {
  const p = freshPath();
  const cursor: TailCursor = { offset: 0 };
  const expected = Array.from({ length: 200 }, (_, i) => `line-${i}-${'x'.repeat(2000)}`);
  writeFileSync(p, `${expected.join('\n')}\n`);
  const first = readNewLines(cursor, p, 1000);
  assert.equal(first?.reachedEnd, false);
  const got: string[] = [...(first?.lines ?? [])];
  let calls = 1;
  while (calls < 1000) {
    const next = readNewLines(cursor, p, 1000);
    got.push(...(next?.lines ?? []));
    calls += 1;
    if (next?.reachedEnd) break;
  }
  assert.deepEqual(got, expected);
});

test('a line longer than maxBytes is returned whole', () => {
  const p = freshPath();
  const cursor: TailCursor = { offset: 0 };
  const long = 'y'.repeat(300_000);
  writeFileSync(p, `${long}\nshort\n`);
  const collected: string[] = [];
  for (let i = 0; i < 50; i += 1) {
    const r = readNewLines(cursor, p, 100);
    collected.push(...(r?.lines ?? []));
    if (r?.reachedEnd) break;
  }
  assert.deepEqual(collected, [long, 'short']);
});

test('multi-byte characters on a chunk boundary are decoded correctly', () => {
  const p = freshPath();
  const cursor: TailCursor = { offset: 0 };
  // Place a 2-byte and a 4-byte character so they straddle the 64 KiB boundary.
  const chunk = 64 * 1024;
  const line1 = `${'a'.repeat(chunk - 1)}é${'b'.repeat(10)}`;
  const line2 = `${'c'.repeat(chunk - 2)}😀${'d'.repeat(10)}`;
  writeFileSync(p, `${line1}\n${line2}\n`);
  const result = readNewLines(cursor, p, BIG);
  assert.deepEqual(result?.lines, [line1, line2]);
  // Also when the multi-byte character itself sits exactly across the boundary.
  const p2 = freshPath();
  const c2: TailCursor = { offset: 0 };
  const line3 = `${'a'.repeat(chunk - 1)}😀${'b'.repeat(5)}`;
  writeFileSync(p2, `${line3}\n`);
  assert.deepEqual(readNewLines(c2, p2, BIG)?.lines, [line3]);
});

test('a missing path returns undefined and empty lines are dropped', () => {
  const cursor: TailCursor = { offset: 0 };
  assert.equal(readNewLines(cursor, join(dir, 'missing.jsonl'), BIG), undefined);
  const p = freshPath();
  writeFileSync(p, '\n\na\n\n\nb\n');
  assert.deepEqual(readNewLines(cursor, p, BIG)?.lines, ['a', 'b']);
  assert.equal(cursor.offset, 8);
});

test('mtimeMs is returned', () => {
  const p = freshPath();
  writeFileSync(p, 'a\n');
  const result = readNewLines({ offset: 0 }, p, BIG);
  assert.ok(result && Math.abs(result.mtimeMs - Date.now()) < 60_000);
});
