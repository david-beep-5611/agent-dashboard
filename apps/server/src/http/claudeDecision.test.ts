import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ApprovalRequest } from '@agent-monitor/shared';
import { claudeHookResponse } from './claudeDecision.js';

function approval(status: string, resolvedBy?: string): ApprovalRequest {
  return {
    id: 'a1',
    agentId: 'claude:s1',
    provider: 'claude',
    toolName: 'Bash',
    summary: 'echo hi',
    status,
    ...(resolvedBy ? { resolvedBy } : {}),
    createdAt: new Date().toISOString()
  } as unknown as ApprovalRequest;
}

const ALLOW = { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } };
const DENY = {
  hookSpecificOutput: {
    hookEventName: 'PermissionRequest',
    decision: { behavior: 'deny', message: 'Rejected in Agent Monitor' }
  }
};

for (const resolvedBy of ['dashboard', 'auto-approve']) {
  test(`approved by ${resolvedBy} gives allow`, () => {
    assert.deepEqual(claudeHookResponse(approval('approved', resolvedBy)), ALLOW);
  });
}

test('rejected by dashboard gives deny with the message and no interrupt key', () => {
  const response = claudeHookResponse(approval('rejected', 'dashboard')) as {
    hookSpecificOutput: { decision: Record<string, unknown> };
  };
  assert.deepEqual(response, DENY);
  assert.equal('interrupt' in response.hookSpecificOutput.decision, false);
});

const noDecision: Array<[string, string | undefined]> = [
  ['approved', 'terminal'],
  ['approved', undefined],
  ['rejected', 'terminal'],
  ['rejected', undefined],
  ['rejected', 'auto-approve'],
  ['expired', undefined],
  ['expired', 'dashboard'],
  ['answered_in_terminal', 'terminal'],
  ['answered_in_terminal', undefined],
  ['pending', undefined],
  ['something-else', undefined]
];
for (const [status, resolvedBy] of noDecision) {
  test(`${status} by ${resolvedBy ?? 'nobody'} gives no decision`, () => {
    const response = claudeHookResponse(approval(status, resolvedBy));
    assert.deepEqual(response, { ok: true });
    assert.equal('hookSpecificOutput' in response, false);
    assert.equal('decision' in response, false);
  });
}

test('undefined gives no decision', () => {
  const response = claudeHookResponse(undefined);
  assert.deepEqual(response, { ok: true });
  assert.equal('hookSpecificOutput' in response, false);
});
