import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ApprovalRequest } from '@agent-monitor/shared';
import { planTerminalAnswers } from './terminalAnswers.js';

const AGENT = 'agent-1';

function row(id: string, overrides: Partial<ApprovalRequest> & { command?: string } = {}): ApprovalRequest {
  const { command, ...rest } = overrides;
  return {
    id,
    agentId: AGENT,
    provider: 'claude',
    toolName: 'Bash',
    summary: `Bash ${command ?? id}`,
    status: 'pending',
    payload: { tool_name: 'Bash', tool_input: { command: command ?? id } },
    createdAt: '2026-01-01T00:00:00.000Z',
    ...rest
  };
}

function plan(input: {
  hookEvent: string;
  subagentId?: string;
  toolName?: string;
  toolInput?: unknown;
  pending?: ApprovalRequest[];
  expired?: ApprovalRequest[];
  rejected?: string[];
}) {
  const rejected = new Set(input.rejected ?? []);
  return planTerminalAnswers({
    hookEvent: input.hookEvent,
    subagentId: input.subagentId,
    toolName: input.toolName,
    toolInput: input.toolInput,
    pending: input.pending ?? [],
    expired: input.expired ?? [],
    isUserRejected: (approval) => rejected.has(approval.id)
  });
}

test('a sibling PreToolUse resolves nothing', () => {
  const result = plan({
    hookEvent: 'PreToolUse',
    toolName: 'Bash',
    toolInput: { command: 'a' },
    pending: [row('a')],
    expired: [row('b', { status: 'expired' })]
  });
  assert.deepEqual(result, []);
});

test('Notification and unknown events resolve nothing by rules 2 and 3', () => {
  for (const hookEvent of ['Notification', 'PermissionRequest', 'StopFailure', '']) {
    assert.deepEqual(plan({ hookEvent, pending: [row('a')] }), [], hookEvent);
  }
});

test('rule 1: a user-rejected pending or expired row is rejected for every event', () => {
  const result = plan({
    hookEvent: 'Notification',
    pending: [row('a'), row('b')],
    expired: [row('c', { status: 'expired' }), row('d', { status: 'expired' })],
    rejected: ['b', 'c']
  });
  assert.deepEqual(result, [
    { id: 'b', status: 'rejected' },
    { id: 'c', status: 'rejected' }
  ]);
});

test('rule 2: a matching PostToolUse approves the first matching pending row only', () => {
  const result = plan({
    hookEvent: 'PostToolUse',
    toolName: 'Bash',
    toolInput: { command: 'same' },
    pending: [
      row('p2', { command: 'same', createdAt: '2026-01-01T00:00:02.000Z' }),
      row('p1', { command: 'same', createdAt: '2026-01-01T00:00:01.000Z' }),
      row('other', { command: 'other' })
    ]
  });
  assert.deepEqual(result, [{ id: 'p1', status: 'approved' }]);
});

test('rule 2: PostToolUseFailure matches too, and tool_input key order does not matter', () => {
  const result = plan({
    hookEvent: 'PostToolUseFailure',
    toolName: 'Edit',
    toolInput: { b: 2, a: 1 },
    pending: [row('e', { toolName: 'Edit', payload: { tool_name: 'Edit', tool_input: { a: 1, b: 2 } } })]
  });
  assert.deepEqual(result, [{ id: 'e', status: 'approved' }]);
});

test('rule 2: a different input or tool name matches nothing', () => {
  assert.deepEqual(plan({
    hookEvent: 'PostToolUse', toolName: 'Bash', toolInput: { command: 'x' }, pending: [row('a', { command: 'y' })]
  }), []);
  assert.deepEqual(plan({
    hookEvent: 'PostToolUse', toolName: 'Read', toolInput: { command: 'a' }, pending: [row('a')]
  }), []);
  assert.deepEqual(plan({ hookEvent: 'PostToolUse', pending: [row('a')] }), []);
});

test('rule 2: matches only the same subagent key', () => {
  const mainRow = row('main', { command: 'same' });
  const subRow = row('sub', { command: 'same', subagentId: 'ag-1', subagentType: 'builder' });
  const otherSub = row('other-sub', { command: 'same', subagentId: 'ag-2' });

  assert.deepEqual(plan({
    hookEvent: 'PostToolUse', toolName: 'Bash', toolInput: { command: 'same' }, subagentId: 'ag-1',
    pending: [mainRow, otherSub, subRow]
  }), [{ id: 'sub', status: 'approved' }]);
  assert.deepEqual(plan({
    hookEvent: 'PostToolUse', toolName: 'Bash', toolInput: { command: 'same' },
    pending: [subRow, otherSub, mainRow]
  }), [{ id: 'main', status: 'approved' }]);
  assert.deepEqual(plan({
    hookEvent: 'PostToolUse', toolName: 'Bash', toolInput: { command: 'same' }, subagentId: 'ag-9',
    pending: [mainRow, subRow, otherSub]
  }), []);
});

test('rule 2: pending rows come before expired ones, then oldest first, ties by id', () => {
  const input = { hookEvent: 'PostToolUse', toolName: 'Bash', toolInput: { command: 'same' } };
  const oldExpired = row('x-old', { command: 'same', status: 'expired', createdAt: '2026-01-01T00:00:00.000Z' });
  const newPending = row('p-new', { command: 'same', createdAt: '2026-01-01T00:00:09.000Z' });
  assert.deepEqual(plan({ ...input, pending: [newPending], expired: [oldExpired] }), [{ id: 'p-new', status: 'approved' }]);

  const e1 = row('e-1', { command: 'same', status: 'expired', createdAt: '2026-01-01T00:00:05.000Z' });
  const e2 = row('e-2', { command: 'same', status: 'expired', createdAt: '2026-01-01T00:00:05.000Z' });
  const e0 = row('e-0', { command: 'same', status: 'expired', createdAt: '2026-01-01T00:00:06.000Z' });
  assert.deepEqual(plan({ ...input, expired: [e0, e2, e1] }), [{ id: 'e-1', status: 'approved' }]);
});

test('rule 2 skips a row that rule 1 already took and falls through to the next match', () => {
  const result = plan({
    hookEvent: 'PostToolUse',
    toolName: 'Bash',
    toolInput: { command: 'same' },
    pending: [
      row('p1', { command: 'same', createdAt: '2026-01-01T00:00:01.000Z' }),
      row('p2', { command: 'same', createdAt: '2026-01-01T00:00:02.000Z' })
    ],
    rejected: ['p1']
  });
  assert.deepEqual(result, [
    { id: 'p1', status: 'rejected' },
    { id: 'p2', status: 'approved' }
  ]);
});

test('rule 3: a main Stop or UserPromptSubmit closes only the main pending rows', () => {
  for (const hookEvent of ['Stop', 'UserPromptSubmit']) {
    const result = plan({
      hookEvent,
      pending: [row('main'), row('sub', { subagentId: 'ag-1' })]
    });
    assert.deepEqual(result, [{ id: 'main', status: 'answered_in_terminal' }], hookEvent);
  }
});

test('rule 3: SubagentStop and a Stop with agent_id close only that subagent', () => {
  for (const hookEvent of ['SubagentStop', 'Stop']) {
    const result = plan({
      hookEvent,
      subagentId: 'ag-1',
      pending: [row('main'), row('a', { subagentId: 'ag-1' }), row('b', { subagentId: 'ag-2' })]
    });
    assert.deepEqual(result, [{ id: 'a', status: 'answered_in_terminal' }], hookEvent);
  }
});

test('rule 3: SubagentStop without an agent_id closes nothing', () => {
  assert.deepEqual(plan({ hookEvent: 'SubagentStop', pending: [row('main'), row('a', { subagentId: 'ag-1' })] }), []);
});

test('rule 3: SessionEnd closes every pending row of every key', () => {
  const result = plan({
    hookEvent: 'SessionEnd',
    pending: [row('main'), row('a', { subagentId: 'ag-1' }), row('b', { subagentId: 'ag-2' })]
  });
  assert.deepEqual(result.map((item) => item.id).sort(), ['a', 'b', 'main']);
  assert.ok(result.every((item) => item.status === 'answered_in_terminal'));
});

test('rule 1 wins over rule 3 for the same row, and no id appears twice', () => {
  const result = plan({
    hookEvent: 'SessionEnd',
    pending: [row('a'), row('b')],
    expired: [row('c', { status: 'expired' })],
    rejected: ['a', 'c']
  });
  assert.deepEqual(result, [
    { id: 'a', status: 'rejected' },
    { id: 'c', status: 'rejected' },
    { id: 'b', status: 'answered_in_terminal' }
  ]);
  assert.equal(new Set(result.map((item) => item.id)).size, result.length);
});

test('an expired row is never closed by rule 3', () => {
  for (const hookEvent of ['Stop', 'UserPromptSubmit', 'SessionEnd']) {
    assert.deepEqual(plan({ hookEvent, expired: [row('e', { status: 'expired' })] }), [], hookEvent);
  }
  assert.deepEqual(plan({
    hookEvent: 'SubagentStop', subagentId: 'ag-1', expired: [row('e', { status: 'expired', subagentId: 'ag-1' })]
  }), []);
});

test('an approved match plus a rule 3 close in one event never repeat an id', () => {
  const result = plan({
    hookEvent: 'Stop',
    toolName: 'Bash',
    toolInput: { command: 'a' },
    pending: [row('a'), row('b')]
  });
  assert.deepEqual(result.map((item) => item.id).sort(), ['a', 'b']);
  assert.equal(new Set(result.map((item) => item.id)).size, 2);
});
