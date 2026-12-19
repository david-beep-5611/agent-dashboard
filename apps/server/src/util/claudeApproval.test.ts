import { test } from 'node:test';
import assert from 'node:assert/strict';
import { approvalKey, subagentOf } from './claudeApproval.js';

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
