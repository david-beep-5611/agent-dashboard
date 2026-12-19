import test from 'node:test';
import assert from 'node:assert/strict';
import type { ApprovalRequest } from '@agent-monitor/shared';
import { resolveApproval, resolveApprovalIfPending } from './api';

const row: ApprovalRequest = {
  id: 'a1',
  agentId: 'claude-1',
  provider: 'claude',
  toolName: 'Bash',
  summary: 'run',
  status: 'approved',
  payload: {},
  createdAt: new Date().toISOString()
};

async function withFetch<T>(
  respond: (url: string, init?: RequestInit) => Response,
  run: (calls: Array<{ url: string; init?: RequestInit }>) => Promise<T>
): Promise<T> {
  const original = globalThis.fetch;
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return respond(String(input), init);
  }) as typeof fetch;
  try {
    return await run(calls);
  } finally {
    globalThis.fetch = original;
  }
}

test('resolveApprovalIfPending returns the row on 200 and posts to the approval URL', async () => {
  await withFetch(() => Response.json(row), async (calls) => {
    assert.deepEqual(await resolveApprovalIfPending('a1', 'approve'), row);
    assert.match(calls[0].url, /\/api\/approvals\/a1\/approve$/);
    assert.equal(calls[0].init?.method, 'POST');
  });
});

test('resolveApprovalIfPending returns undefined on 404', async () => {
  await withFetch(() => Response.json({ error: 'approval not found' }, { status: 404 }), async () => {
    assert.equal(await resolveApprovalIfPending('a1', 'reject'), undefined);
  });
});

test('resolveApprovalIfPending throws on 500', async () => {
  await withFetch(() => new Response('boom', { status: 500 }), async () => {
    await assert.rejects(resolveApprovalIfPending('a1', 'approve'), /Approval update failed: 500/);
  });
});

test('resolveApproval still throws on 404', async () => {
  await withFetch(() => Response.json({ error: 'approval not found' }, { status: 404 }), async () => {
    await assert.rejects(resolveApproval('a1', 'approve'), /Approval update failed: 404/);
  });
});
