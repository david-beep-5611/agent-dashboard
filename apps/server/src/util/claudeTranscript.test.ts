import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { isUserRejectedCall } from './claudeTranscript.js';

const dir = mkdtempSync(join(tmpdir(), 'claude-transcript-'));
after(() => rmSync(dir, { recursive: true, force: true }));

const REJECT = "The user doesn't want to proceed with this tool use. The tool use was rejected.";
let counter = 0;
function freshPath(): string {
  counter += 1;
  return join(dir, `session-${counter}.jsonl`);
}

function toolUse(id: string, name: string, input: unknown, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
    ...extra
  });
}

function toolResult(id: string, content: unknown, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] },
    ...extra
  });
}

function write(path: string, lines: string[]): void {
  writeFileSync(path, `${lines.join('\n')}\n`);
}

function call(path: string, over: Partial<{ subagentId: string; toolName: string; toolInput: unknown }> = {}): boolean {
  return isUserRejectedCall(path, { sessionId: 's', toolName: 'Bash', toolInput: { command: 'rm x' }, ...over });
}

test('a rejected main-session call is true', () => {
  const p = freshPath();
  write(p, [toolUse('t1', 'Bash', { command: 'rm x' }), toolResult('t1', REJECT, { is_error: true })]);
  assert.equal(call(p), true);
});

test('an approved call is false', () => {
  const p = freshPath();
  write(p, [toolUse('t1', 'Bash', { command: 'rm x' }), toolResult('t1', 'done')]);
  assert.equal(call(p), false);
});

test('a call without a result yet is false', () => {
  const p = freshPath();
  write(p, [toolUse('t1', 'Bash', { command: 'rm x' })]);
  assert.equal(call(p), false);
});

test('other input or another tool name is false', () => {
  const p = freshPath();
  write(p, [toolUse('t1', 'Bash', { command: 'rm x' }), toolResult('t1', REJECT)]);
  assert.equal(call(p, { toolInput: { command: 'rm y' } }), false);
  assert.equal(call(p, { toolName: 'Edit' }), false);
  assert.equal(call(p), true);
});

test('input key order does not matter', () => {
  const p = freshPath();
  write(p, [toolUse('t1', 'Edit', { a: 1, b: { c: 2, d: 3 } }), toolResult('t1', REJECT)]);
  assert.equal(call(p, { toolName: 'Edit', toolInput: { b: { d: 3, c: 2 }, a: 1 } }), true);
});

test('a rejection with trailing feedback text is true', () => {
  const p = freshPath();
  write(p, [toolUse('t1', 'Bash', { command: 'rm x' }), toolResult('t1', `${REJECT}\nUser said: use trash instead`)]);
  assert.equal(call(p), true);
});

test('a content array of text items is read', () => {
  const p = freshPath();
  write(p, [
    toolUse('t1', 'Bash', { command: 'rm x' }),
    toolResult('t1', [{ type: 'text', text: "The user doesn't want to proceed" }, { type: 'text', text: ' with this tool use.' }])
  ]);
  assert.equal(call(p), true);
});

test('a result that merely mentions the prefix later is not a rejection', () => {
  const p = freshPath();
  write(p, [toolUse('t1', 'Bash', { command: 'rm x' }), toolResult('t1', `output: ${REJECT}`)]);
  assert.equal(call(p), false);
});

test('a subagent call reads only the subagent file', () => {
  const main = freshPath();
  const sub = join(main.replace(/\.jsonl$/, ''), 'subagents', 'agent-x.jsonl');
  mkdirSync(join(main.replace(/\.jsonl$/, ''), 'subagents'), { recursive: true });
  write(main, [toolUse('t1', 'Bash', { command: 'rm x' }), toolResult('t1', 'ok')]);
  write(sub, [
    toolUse('t2', 'Bash', { command: 'rm x' }, { isSidechain: true, agentId: 'x' }),
    toolResult('t2', REJECT, { isSidechain: true, agentId: 'x' })
  ]);
  assert.equal(call(main, { subagentId: 'x' }), true);
  assert.equal(call(main), false, 'a rejection in the subagent file does not count for a main call');
});

test('a rejection only in the main file does not count for a subagent call', () => {
  const main = freshPath();
  mkdirSync(join(main.replace(/\.jsonl$/, ''), 'subagents'), { recursive: true });
  write(main, [toolUse('t1', 'Bash', { command: 'rm x' }), toolResult('t1', REJECT)]);
  write(join(main.replace(/\.jsonl$/, ''), 'subagents', 'agent-x.jsonl'), [
    toolUse('t2', 'Bash', { command: 'rm x' }, { isSidechain: true })
  ]);
  assert.equal(call(main, { subagentId: 'x' }), false);
  assert.equal(call(main, { subagentId: 'missing' }), false);
});

test('a transcript path already inside subagents is used as is', () => {
  const main = freshPath();
  const subDir = join(main.replace(/\.jsonl$/, ''), 'subagents');
  mkdirSync(subDir, { recursive: true });
  const sub = join(subDir, 'agent-y.jsonl');
  write(sub, [toolUse('t1', 'Bash', { command: 'rm x' }), toolResult('t1', REJECT)]);
  assert.equal(call(sub, { subagentId: 'y' }), true);
});

test('sidechain rows are skipped when reading the main file for a main call', () => {
  const p = freshPath();
  write(p, [
    toolUse('t1', 'Bash', { command: 'rm x' }, { isSidechain: true }),
    toolResult('t1', REJECT, { isSidechain: true })
  ]);
  assert.equal(call(p), false);
});

test('the last matching call wins', () => {
  const rejectedThenPending = freshPath();
  write(rejectedThenPending, [
    toolUse('t1', 'Bash', { command: 'rm x' }),
    toolResult('t1', REJECT),
    toolUse('t2', 'Bash', { command: 'rm x' })
  ]);
  assert.equal(call(rejectedThenPending), false);

  const approvedThenRejected = freshPath();
  write(approvedThenRejected, [
    toolUse('t1', 'Bash', { command: 'rm x' }),
    toolResult('t1', 'ok'),
    toolUse('t2', 'Bash', { command: 'rm x' }),
    toolResult('t2', REJECT)
  ]);
  assert.equal(call(approvedThenRejected), true);
});

test('a missing file, a directory and garbage lines never throw', () => {
  assert.equal(call(join(dir, 'does-not-exist.jsonl')), false);
  assert.equal(call(dir), false);

  const p = freshPath();
  write(p, [
    'not json {{{',
    '42',
    'null',
    '"str"',
    '[1,2]',
    toolUse('t1', 'Bash', { command: 'rm x' }),
    '{"type":"user","message":',
    toolResult('t1', REJECT)
  ]);
  assert.equal(call(p), true);
});

test('a changed file is re-read', () => {
  const p = freshPath();
  write(p, [toolUse('t1', 'Bash', { command: 'first' })]);
  assert.equal(call(p, { toolInput: { command: 'first' } }), false);
  appendFileSync(p, `${toolResult('t1', REJECT)}\n${toolUse('t2', 'Bash', { command: 'second' })}\n${toolResult('t2', REJECT)}\n`);
  assert.equal(call(p, { toolInput: { command: 'second' } }), true);
  assert.equal(call(p, { toolInput: { command: 'first' } }), true);
});

test('an unchanged file (same size and mtime) is served from the cache', () => {
  const p = freshPath();
  const rejected = [toolUse('t1', 'Bash', { command: 'rm x' }), toolResult('t1', REJECT)];
  write(p, rejected);
  const mtime = new Date(1_700_000_000_000);
  utimesSync(p, mtime, mtime);
  const { size } = statSync(p);
  assert.equal(call(p), true);

  // Same size, same mtime, different content: only a cache hit still answers true.
  write(p, [toolUse('t1', 'Bash', { command: 'rm x' }), toolResult('t1', REJECT.replace('The user', 'THE USER'))]);
  utimesSync(p, mtime, mtime);
  assert.equal(statSync(p).size, size);
  assert.equal(call(p), true);

  // A different mtime invalidates the entry and the new content is seen.
  const later = new Date(mtime.getTime() + 5000);
  utimesSync(p, later, later);
  assert.equal(call(p), false);
});

test('the cache keeps at most 32 paths', () => {
  const first = freshPath();
  const rejected = [toolUse('t1', 'Bash', { command: 'rm x' }), toolResult('t1', REJECT)];
  write(first, rejected);
  const mtime = new Date(1_700_000_000_000);
  utimesSync(first, mtime, mtime);
  assert.equal(call(first), true);
  for (let i = 0; i < 40; i += 1) {
    const other = freshPath();
    write(other, rejected);
    call(other);
  }
  // The first entry was dropped: same size and mtime but new content is now re-read.
  write(first, [toolUse('t1', 'Bash', { command: 'rm x' }), toolResult('t1', REJECT.replace('The user', 'THE USER'))]);
  utimesSync(first, mtime, mtime);
  assert.equal(call(first), false);
});

test('a result that starts with only a shortened rejection sentence is not a rejection', () => {
  const p = freshPath();
  write(p, [toolUse('t1', 'Bash', { command: 'rm x' }), toolResult('t1', "The user doesn't want a refund for this.")]);
  assert.equal(call(p), false);
  const q = freshPath();
  write(q, [toolUse('t1', 'Bash', { command: 'rm x' }), toolResult('t1', "The user doesn't want to proceed with this tool use")]);
  assert.equal(call(q), true);
});
