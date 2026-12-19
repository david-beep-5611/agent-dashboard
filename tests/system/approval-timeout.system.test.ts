import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { ApprovalRequest } from '@agent-monitor/shared';
import { startServer, snapshot, waitFor, type RunningServer } from './harness.js';

// The per-provider approval timeouts come from the environment (.env on a real host).
// AGENT_MONITOR_APPROVAL_TIMEOUT_MS is kept short on purpose: it now applies only to
// Grok, so a Claude request outliving it proves the Claude key is the one in use.
const servers: RunningServer[] = [];

after(async () => {
  await Promise.all(servers.map((server) => server.stop()));
});

async function boot(env: Record<string, string>): Promise<string> {
  const server = await startServer(env);
  servers.push(server);
  return server.baseUrl;
}

function holdHook(baseUrl: string, provider: 'claude' | 'grok', sessionId: string, signal: AbortSignal): Promise<Response> {
  const body = provider === 'claude'
    ? { session_id: sessionId, cwd: '/tmp/p', hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'ls' } }
    : { session_id: sessionId, cwd: '/tmp/p', hook_event_name: 'pre_tool_use', tool_name: 'run_terminal_command', tool_input: { command: 'ls' } };
  return fetch(`${baseUrl}/api/hooks/${provider}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal
  });
}

async function pendingApproval(baseUrl: string, sessionId: string): Promise<ApprovalRequest | undefined> {
  const snap = await snapshot(baseUrl);
  const agent = snap.agents.find((a) => a.providerInstanceId === sessionId);
  return agent ? snap.approvals.find((p) => p.agentId === agent.id && p.status === 'pending') : undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('Claude timeout 0 holds the hook until the dashboard answers', { timeout: 30000 }, async () => {
  const baseUrl = await boot({ AGENT_MONITOR_CLAUDE_APPROVAL_TIMEOUT_MS: '0', AGENT_MONITOR_APPROVAL_TIMEOUT_MS: '300' });
  const sessionId = randomUUID();
  const ac = new AbortController();
  let answered = false;
  const held = holdHook(baseUrl, 'claude', sessionId, ac.signal).then((res) => { answered = true; return res; });
  try {
    const approval = await waitFor(() => pendingApproval(baseUrl, sessionId));
    await sleep(2000);
    assert.equal(answered, false, 'hook must still be held after the Grok timeout passed');
    assert.equal((await pendingApproval(baseUrl, sessionId))?.id, approval.id);

    const approveRes = await fetch(`${baseUrl}/api/approvals/${approval.id}/approve`, { method: 'POST' });
    assert.equal(approveRes.status, 200);
    const res = await held;
    const body = await res.json() as { hookSpecificOutput: { decision: { behavior: string } } };
    assert.equal(body.hookSpecificOutput.decision.behavior, 'allow');
  } finally {
    ac.abort();
    await held.catch(() => undefined);
  }
});

test('Claude timeout 0 is the default when the key is not set', { timeout: 30000 }, async () => {
  const baseUrl = await boot({ AGENT_MONITOR_APPROVAL_TIMEOUT_MS: '300' });
  const sessionId = randomUUID();
  const ac = new AbortController();
  let answered = false;
  const held = holdHook(baseUrl, 'claude', sessionId, ac.signal).then((res) => { answered = true; return res; });
  try {
    const approval = await waitFor(() => pendingApproval(baseUrl, sessionId));
    await sleep(1500);
    assert.equal(answered, false, 'hook must still be held');
    await fetch(`${baseUrl}/api/approvals/${approval.id}/reject`, { method: 'POST' });
    const body = await (await held).json() as { hookSpecificOutput: { decision: { behavior: string; message?: string } } };
    assert.equal(body.hookSpecificOutput.decision.behavior, 'deny');
    assert.equal(body.hookSpecificOutput.decision.message, 'Rejected in Agent Monitor');
  } finally {
    ac.abort();
    await held.catch(() => undefined);
  }
});

test('a positive Claude timeout still denies with the timeout message', { timeout: 30000 }, async () => {
  const baseUrl = await boot({ AGENT_MONITOR_CLAUDE_APPROVAL_TIMEOUT_MS: '300' });
  const res = await holdHook(baseUrl, 'claude', randomUUID(), AbortSignal.timeout(10_000));
  const body = await res.json() as { hookSpecificOutput: { decision: { behavior: string; message?: string } } };
  assert.equal(body.hookSpecificOutput.decision.behavior, 'deny');
  assert.equal(body.hookSpecificOutput.decision.message, 'Approval timed out in Agent Monitor');
});

test('Grok still uses AGENT_MONITOR_APPROVAL_TIMEOUT_MS', { timeout: 30000 }, async () => {
  const baseUrl = await boot({ AGENT_MONITOR_CLAUDE_APPROVAL_TIMEOUT_MS: '0', AGENT_MONITOR_APPROVAL_TIMEOUT_MS: '300' });
  const res = await holdHook(baseUrl, 'grok', randomUUID(), AbortSignal.timeout(10_000));
  const body = await res.json() as { decision: string; reason?: string };
  assert.equal(body.decision, 'deny');
  assert.equal(body.reason, 'Approval timed out in Agent Monitor');
});
