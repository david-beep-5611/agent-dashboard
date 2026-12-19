import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ApprovalRequest } from '@agent-monitor/shared';
import { claudeHookResponse } from './claudeDecision.js';

function approval(status: string): ApprovalRequest {
  return {
    id: 'a1',
    agentId: 'claude:s1',
    provider: 'claude',
    toolName: 'Bash',
    summary: 'echo hi',
    status,
    createdAt: new Date().toISOString()
  } as unknown as ApprovalRequest;
}

test('approved gives allow', () => {
  assert.deepEqual(claudeHookResponse(approval('approved')), {
    hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } }
  });
});

test('rejected gives deny with the message and no interrupt key', () => {
  const response = claudeHookResponse(approval('rejected')) as {
    hookSpecificOutput: { decision: Record<string, unknown> };
  };
  assert.deepEqual(response, {
    hookSpecificOutput: {
      hookEventName: 'PermissionRequest',
      decision: { behavior: 'deny', message: 'Rejected in Agent Monitor' }
    }
  });
  assert.equal('interrupt' in response.hookSpecificOutput.decision, false);
});

for (const status of ['expired', 'pending', 'something-else']) {
  test(`${status} gives no decision`, () => {
    const response = claudeHookResponse(approval(status));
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
