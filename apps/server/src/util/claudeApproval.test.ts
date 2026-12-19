import assert from 'node:assert/strict';
import test from 'node:test';
import { sameToolCall } from './claudeApproval.js';

test('sameToolCall ignores object key order, also nested', () => {
  assert.equal(
    sameToolCall(
      { toolName: 'Bash', toolInput: { command: 'ls', opts: { a: 1, b: [1, { x: 1, y: 2 }] } } },
      { toolName: 'Bash', toolInput: { opts: { b: [1, { y: 2, x: 1 }], a: 1 }, command: 'ls' } }
    ),
    true
  );
});

test('sameToolCall tells apart a different tool name', () => {
  assert.equal(
    sameToolCall({ toolName: 'Bash', toolInput: { a: 1 } }, { toolName: 'Edit', toolInput: { a: 1 } }),
    false
  );
});

test('sameToolCall tells apart a different nested value', () => {
  assert.equal(
    sameToolCall(
      { toolName: 'Bash', toolInput: { a: { b: 1 } } },
      { toolName: 'Bash', toolInput: { a: { b: 2 } } }
    ),
    false
  );
});

test('sameToolCall keeps array order significant', () => {
  assert.equal(
    sameToolCall({ toolName: 'Bash', toolInput: { a: [1, 2] } }, { toolName: 'Bash', toolInput: { a: [2, 1] } }),
    false
  );
});

test('sameToolCall is false when toolName is missing or empty', () => {
  assert.equal(sameToolCall({ toolInput: { a: 1 } }, { toolInput: { a: 1 } }), false);
  assert.equal(sameToolCall({ toolName: '', toolInput: 1 }, { toolName: '', toolInput: 1 }), false);
  assert.equal(sameToolCall({ toolName: 'Bash', toolInput: 1 }, { toolInput: 1 }), false);
});

test('sameToolCall treats missing toolInput on both sides as equal', () => {
  assert.equal(sameToolCall({ toolName: 'Bash' }, { toolName: 'Bash' }), true);
});

test('sameToolCall does not throw on cyclic input', () => {
  const a: Record<string, unknown> = { x: 1 };
  a.self = a;
  const b: Record<string, unknown> = { x: 1 };
  b.self = b;
  assert.equal(sameToolCall({ toolName: 'Bash', toolInput: a }, { toolName: 'Bash', toolInput: b }), false);
});
