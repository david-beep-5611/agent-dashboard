import assert from 'node:assert/strict';
import test from 'node:test';
import { approvalKey, sameToolCall, subagentOf } from './claudeApproval.js';

test('subagentOf returns the id and type from agent_id and agent_type', () => {
  assert.deepEqual(subagentOf({ agent_id: 'sub-1', agent_type: 'Explore' }), { id: 'sub-1', type: 'Explore' });
});

test('subagentOf omits the type when agent_type is missing, empty or not a string', () => {
  assert.deepEqual(subagentOf({ agent_id: 'sub-1' }), { id: 'sub-1' });
  assert.deepEqual(subagentOf({ agent_id: 'sub-1', agent_type: '' }), { id: 'sub-1' });
  assert.deepEqual(subagentOf({ agent_id: 'sub-1', agent_type: 42 }), { id: 'sub-1' });
  assert.equal('type' in subagentOf({ agent_id: 'sub-1' })!, false);
});

test('subagentOf returns undefined for a missing, empty, whitespace or non-string agent_id', () => {
  assert.equal(subagentOf({}), undefined);
  assert.equal(subagentOf({ agent_id: '' }), undefined);
  assert.equal(subagentOf({ agent_id: '   ' }), undefined);
  assert.equal(subagentOf({ agent_id: 7 }), undefined);
  assert.equal(subagentOf({ agent_id: null }), undefined);
  assert.equal(subagentOf({ agent_id: { x: 1 } }), undefined);
});

test('subagentOf returns undefined for a non-object payload', () => {
  assert.equal(subagentOf(undefined), undefined);
  assert.equal(subagentOf(null), undefined);
  assert.equal(subagentOf('agent_id'), undefined);
  assert.equal(subagentOf(['agent_id']), undefined);
});

test('approvalKey separates the main session from a subagent and two subagents', () => {
  assert.equal(approvalKey({ agentId: 'a1' }), 'a1:');
  assert.equal(approvalKey({ agentId: 'a1', subagentId: 's1' }), 'a1:s1');
  assert.notEqual(approvalKey({ agentId: 'a1' }), approvalKey({ agentId: 'a1', subagentId: 's1' }));
  assert.notEqual(approvalKey({ agentId: 'a1', subagentId: 's1' }), approvalKey({ agentId: 'a1', subagentId: 's2' }));
});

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

test('subagentOf trims the agent_type', () => {
  assert.deepEqual(subagentOf({ agent_id: ' sub-1 ', agent_type: '  Explore  ' }), { id: 'sub-1', type: 'Explore' });
  assert.deepEqual(subagentOf({ agent_id: 'sub-1', agent_type: '   ' }), { id: 'sub-1' });
});

test('sameToolCall tells an array from an object with the same indices as keys', () => {
  assert.equal(sameToolCall({ toolName: 'Bash', toolInput: [1, 2] }, { toolName: 'Bash', toolInput: { 0: 1, 1: 2 } }), false);
  assert.equal(sameToolCall({ toolName: 'Bash', toolInput: { 0: 1, 1: 2 } }, { toolName: 'Bash', toolInput: [1, 2] }), false);
  assert.equal(sameToolCall({ toolName: 'Bash', toolInput: [1, 2] }, { toolName: 'Bash', toolInput: [1, 2] }), true);
});

test('sameToolCall tells a missing input from a null input', () => {
  assert.equal(sameToolCall({ toolName: 'Bash', toolInput: undefined }, { toolName: 'Bash', toolInput: null }), false);
  assert.equal(sameToolCall({ toolName: 'Bash', toolInput: null }, { toolName: 'Bash', toolInput: undefined }), false);
  assert.equal(sameToolCall({ toolName: 'Bash', toolInput: null }, { toolName: 'Bash', toolInput: null }), true);
});
