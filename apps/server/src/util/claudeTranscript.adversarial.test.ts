import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { isUserRejectedCall } from './claudeTranscript.js';

const dir = mkdtempSync(join(tmpdir(), 'claude-transcript-adv-'));
after(() => rmSync(dir, { recursive: true, force: true }));

const REJECT = "The user doesn't want to proceed with this tool use. The tool use was rejected.";
let counter = 0;
function freshPath(): string {
  counter += 1;
  return join(dir, `adv-${counter}.jsonl`);
}

function toolUse(id: string, name: string, input: unknown, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] }, ...extra });
}

function toolResult(id: string, content: unknown, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] }, ...extra });
}

function call(path: string, over: Partial<{ toolInput: unknown; after: string }> = {}): boolean {
  return isUserRejectedCall(path, { sessionId: 's', toolName: 'Bash', toolInput: { command: 'rm x' }, ...over });
}

// F1: a transcript that grows between events must not be parsed again from the start.
test('F1: an appended row of a ~20 MB transcript is found without a full re-parse', () => {
  const p = freshPath();
  const filler = 'x'.repeat(2000);
  const lines: string[] = [];
  for (let i = 0; i < 10_000; i += 1) {
    lines.push(JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: filler }, { type: 'tool_use', id: `f${i}`, name: 'Read', input: { n: i } }] } }));
  }
  writeFileSync(p, `${lines.join('\n')}\n`);

  const startFull = process.hrtime.bigint();
  assert.equal(call(p), false);
  const full = Number(process.hrtime.bigint() - startFull) / 1e6;

  appendFileSync(p, `${toolUse('new1', 'Bash', { command: 'rm x' })}\n${toolResult('new1', REJECT)}\n`);
  const startNext = process.hrtime.bigint();
  assert.equal(call(p), true, 'the appended rejection must be seen');
  const next = Number(process.hrtime.bigint() - startNext) / 1e6;

  assert.ok(next < full / 3, `incremental parse took ${next.toFixed(1)} ms, full parse ${full.toFixed(1)} ms`);
});

test('F1: a partial last line is parsed on the next call once the line completes', () => {
  const p = freshPath();
  writeFileSync(p, `${toolUse('t1', 'Bash', { command: 'rm x' })}\n`);
  assert.equal(call(p), false);

  const result = toolResult('t1', REJECT);
  appendFileSync(p, result.slice(0, 40));
  assert.equal(call(p), false, 'a half-written line is not parsed');

  appendFileSync(p, `${result.slice(40)}\n`);
  assert.equal(call(p), true, 'the completed line is parsed');
});

test('F1: a shrunk file is parsed again from the start', () => {
  const p = freshPath();
  writeFileSync(p, `${toolUse('t1', 'Bash', { command: 'rm x' })}\n${toolResult('t1', REJECT)}\n`);
  assert.equal(call(p), true);

  writeFileSync(p, `${toolUse('t9', 'Bash', { command: 'rm x' })}\n`);
  assert.equal(call(p), false, 'the rewritten, smaller file has no rejection');

});

test('F1: a rewrite of the same size with a new mtime is parsed again from the start', () => {
  const p = freshPath();
  const rejected = `${toolUse('t1', 'Bash', { command: 'rm x' })}\n${toolResult('t1', REJECT)}\n`;
  writeFileSync(p, rejected);
  utimesSync(p, new Date(1_700_000_000_000), new Date(1_700_000_000_000));
  assert.equal(call(p), true);

  writeFileSync(p, rejected.replace('rm x', 'rm y'));
  utimesSync(p, new Date(1_700_000_005_000), new Date(1_700_000_005_000));
  assert.equal(call(p), false, 'the call in the rewritten file is a different one');
});

// F4: special files must not block the event loop.
test('F4: /dev/zero returns false at once', () => {
  const start = Date.now();
  assert.equal(call('/dev/zero'), false);
  assert.ok(Date.now() - start < 1000);
});

test('F4: a FIFO returns false at once', (t) => {
  const fifo = join(dir, 'fifo.jsonl');
  try {
    execFileSync('mkfifo', [fifo]);
  } catch {
    t.skip('mkfifo is not available');
    return;
  }
  const start = Date.now();
  assert.equal(call(fifo), false);
  assert.ok(Date.now() - start < 1000);
});

// F3: only a rejection written after the request counts.
test('F3: a rejected identical call older than `after` does not count', () => {
  const p = freshPath();
  const old = new Date(Date.now() - 60_000).toISOString();
  writeFileSync(p, `${toolUse('t1', 'Bash', { command: 'rm x' }, { timestamp: old })}\n${toolResult('t1', REJECT, { timestamp: old })}\n`);
  const after = new Date().toISOString();
  assert.equal(call(p, { after }), false);
  assert.equal(call(p), true, 'without `after` the rejection still counts');
});

test('F3: a rejection at or after `after` counts, with 2 s of clock slack', () => {
  const p = freshPath();
  const base = Date.now();
  const at = new Date(base).toISOString();
  writeFileSync(p, `${toolUse('t1', 'Bash', { command: 'rm x' })}\n${toolResult('t1', REJECT, { timestamp: at })}\n`);
  assert.equal(call(p, { after: at }), true);
  assert.equal(call(p, { after: new Date(base + 1500).toISOString() }), true, 'within the 2 s slack');
  assert.equal(call(p, { after: new Date(base + 2500).toISOString() }), false, 'beyond the slack');
});

test('F3: a result without a parsable timestamp counts', () => {
  const p = freshPath();
  writeFileSync(p, `${toolUse('t1', 'Bash', { command: 'rm x' })}\n${toolResult('t1', REJECT)}\n`);
  assert.equal(call(p, { after: new Date().toISOString() }), true);

  const q = freshPath();
  writeFileSync(q, `${toolUse('t1', 'Bash', { command: 'rm x' })}\n${toolResult('t1', REJECT, { timestamp: 'not a date' })}\n`);
  assert.equal(call(q, { after: new Date().toISOString() }), true);
});
