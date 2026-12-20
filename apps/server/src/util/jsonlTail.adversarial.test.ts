import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { readNewLines } from './jsonlTail.js';
import type { TailCursor } from './jsonlTail.js';

const dir = mkdtempSync(join(tmpdir(), 'jsonl-tail-adv-'));
after(() => rmSync(dir, { recursive: true, force: true }));

const MiB = 1024 * 1024;
const SOFT_LIMIT = 8 * MiB;
let counter = 0;
function freshPath(): string {
  counter += 1;
  return join(dir, `tail-${counter}.jsonl`);
}

// Calls readNewLines until the end of the file was reached and returns every line.
function drain(cursor: TailCursor, path: string): string[] {
  const lines: string[] = [];
  for (let call = 0; call < 100; call++) {
    const result = readNewLines(cursor, path, SOFT_LIMIT);
    assert.ok(result);
    lines.push(...result.lines);
    if (result.reachedEnd) return lines;
  }
  assert.fail('the end of the file was not reached');
}

test('F3: a 40 MiB line without a newline is read fast, dropped, and later lines are returned', () => {
  const path = freshPath();
  writeFileSync(path, Buffer.alloc(40 * MiB, 'x'));
  const cursor: TailCursor = { offset: 0 };
  const started = Date.now();
  assert.deepEqual(drain(cursor, path), []);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1000, `took ${elapsed} ms`);
  assert.equal(cursor.offset, statSync(path).size);
  assert.equal(cursor.skipping, true);

  // The newline of the dropped line arrives, then a normal line.
  appendFileSync(path, '\n{"ok":1}\n');
  assert.deepEqual(drain(cursor, path), ['{"ok":1}']);
  assert.equal(cursor.offset, statSync(path).size);
  assert.ok(!cursor.skipping);
});

test('a line under the cap without a newline is returned once its newline is written', () => {
  const path = freshPath();
  writeFileSync(path, Buffer.alloc(1 * MiB, 'y'));
  const cursor: TailCursor = { offset: 0 };
  assert.deepEqual(drain(cursor, path), []);
  assert.equal(cursor.offset, 0);
  assert.ok(!cursor.skipping);

  appendFileSync(path, '\n');
  const lines = drain(cursor, path);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].length, 1 * MiB);
});

test('a line over the cap is dropped and the next line is returned', () => {
  const path = freshPath();
  writeFileSync(path, Buffer.concat([Buffer.alloc(17 * MiB, 'x'), Buffer.from('\n{"next":true}\n')]));
  const cursor: TailCursor = { offset: 0 };
  assert.deepEqual(drain(cursor, path), ['{"next":true}']);
  assert.equal(cursor.offset, statSync(path).size);
  assert.ok(!cursor.skipping);
});

test('a line over the cap whose newline arrives in a later call is skipped through the cursor flag', () => {
  const path = freshPath();
  writeFileSync(path, Buffer.alloc(17 * MiB, 'x'));
  const cursor: TailCursor = { offset: 0 };
  assert.deepEqual(drain(cursor, path), []);
  assert.equal(cursor.skipping, true);
  assert.equal(cursor.offset, statSync(path).size);

  // More bytes of the same long line, then its newline and a normal line.
  appendFileSync(path, 'zzzz');
  assert.deepEqual(drain(cursor, path), []);
  assert.equal(cursor.skipping, true);

  appendFileSync(path, 'tail\n{"after":1}\n');
  assert.deepEqual(drain(cursor, path), ['{"after":1}']);
  assert.ok(!cursor.skipping);
  assert.equal(cursor.offset, statSync(path).size);
});

test('a small maxBytes over a large file of short lines stops after the first chunk', () => {
  const path = freshPath();
  const line = `${JSON.stringify({ pad: 'a'.repeat(60) })}\n`;
  writeFileSync(path, line.repeat(Math.ceil(MiB / line.length)));
  const cursor: TailCursor = { offset: 0 };
  const result = readNewLines(cursor, path, 1024);
  assert.ok(result);
  assert.equal(result.reachedEnd, false);
  assert.ok(cursor.offset <= 128 * 1024, `read ${cursor.offset} bytes`);
  assert.ok(result.lines.length > 0);
});
