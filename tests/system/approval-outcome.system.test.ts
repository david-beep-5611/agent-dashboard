import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { ApprovalRequest } from '@agent-monitor/shared';
import { startServer, snapshot, openWs, waitFor, type RunningServer, type WsClient } from './harness.js';

// Each case holds a Claude PermissionRequest, resolves it, and reads the outcome from
// the WebSocket `approval` frame (status and resolvedBy are not in any snapshot field).
let server: RunningServer;
let ws: WsClient;

before(async () => {
  server = await startServer({ AGENT_MONITOR_CLAUDE_APPROVAL_TIMEOUT_MS: '0' });
  ws = await openWs(server.baseUrl);
});

after(async () => {
  ws?.close();
  if (server) await server.stop();
});

function holdHook(sessionId: string, signal: AbortSignal): Promise<Response> {
  return fetch(`${server.baseUrl}/api/hooks/claude`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      session_id: sessionId,
      cwd: '/tmp/p',
      hook_event_name: 'PermissionRequest',
      tool_name: 'Bash',
      tool_input: { command: 'ls' }
    }),
    signal
  });
}

async function pendingApproval(sessionId: string): Promise<ApprovalRequest | undefined> {
  const snap = await snapshot(server.baseUrl);
  const agent = snap.agents.find((a) => a.providerInstanceId === sessionId);
  return agent ? snap.approvals.find((p) => p.agentId === agent.id && p.status === 'pending') : undefined;
}

async function resolvedFrame(id: string): Promise<ApprovalRequest> {
  const message = await ws.next((m) => m.type === 'approval' && m.payload.id === id && m.payload.status !== 'pending');
  assert.equal(message.type, 'approval');
  return message.payload as ApprovalRequest;
}

async function hold(): Promise<{ approval: ApprovalRequest; held: Promise<Response>; ac: AbortController }> {
  const sessionId = randomUUID();
  const ac = new AbortController();
  const held = holdHook(sessionId, ac.signal);
  held.catch(() => undefined);
  const approval = await waitFor(() => pendingApproval(sessionId));
  return { approval, held, ac };
}

test('a dashboard approve gives approved / dashboard in the frame and the response, and the hook gets allow', { timeout: 30000 }, async () => {
  const { approval, held, ac } = await hold();
  try {
    const res = await fetch(`${server.baseUrl}/api/approvals/${approval.id}/approve`, { method: 'POST' });
    assert.equal(res.status, 200);
    const responseBody = await res.json() as ApprovalRequest;
    const frame = await resolvedFrame(approval.id);
    assert.equal(frame.status, 'approved');
    assert.equal(frame.resolvedBy, 'dashboard');
    assert.equal(responseBody.status, frame.status);
    assert.equal(responseBody.resolvedBy, frame.resolvedBy);
    const hookBody = await (await held).json() as { hookSpecificOutput: { decision: { behavior: string } } };
    assert.equal(hookBody.hookSpecificOutput.decision.behavior, 'allow');
  } finally {
    ac.abort();
  }
});

test('approve with ?by=auto-approve gives approved / auto-approve and the hook gets allow', { timeout: 30000 }, async () => {
  const { approval, held, ac } = await hold();
  try {
    const res = await fetch(`${server.baseUrl}/api/approvals/${approval.id}/approve?by=auto-approve`, { method: 'POST' });
    assert.equal(res.status, 200);
    const responseBody = await res.json() as ApprovalRequest;
    const frame = await resolvedFrame(approval.id);
    assert.equal(frame.status, 'approved');
    assert.equal(frame.resolvedBy, 'auto-approve');
    assert.equal(responseBody.resolvedBy, 'auto-approve');
    const hookBody = await (await held).json() as { hookSpecificOutput: { decision: { behavior: string } } };
    assert.equal(hookBody.hookSpecificOutput.decision.behavior, 'allow');
  } finally {
    ac.abort();
  }
});

test('an unknown ?by value is recorded as dashboard', { timeout: 30000 }, async () => {
  const { approval, held, ac } = await hold();
  try {
    const res = await fetch(`${server.baseUrl}/api/approvals/${approval.id}/approve?by=somebody`, { method: 'POST' });
    assert.equal((await res.json() as ApprovalRequest).resolvedBy, 'dashboard');
    assert.equal((await resolvedFrame(approval.id)).resolvedBy, 'dashboard');
    await held;
  } finally {
    ac.abort();
  }
});

test('a dashboard reject gives rejected / dashboard and the hook gets deny without interrupt', { timeout: 30000 }, async () => {
  const { approval, held, ac } = await hold();
  try {
    const res = await fetch(`${server.baseUrl}/api/approvals/${approval.id}/reject`, { method: 'POST' });
    assert.equal(res.status, 200);
    const responseBody = await res.json() as ApprovalRequest;
    const frame = await resolvedFrame(approval.id);
    assert.equal(frame.status, 'rejected');
    assert.equal(frame.resolvedBy, 'dashboard');
    assert.equal(responseBody.status, 'rejected');
    assert.equal(responseBody.resolvedBy, 'dashboard');
    const hookBody = await (await held).json() as { hookSpecificOutput: { decision: Record<string, unknown> } };
    assert.equal(hookBody.hookSpecificOutput.decision.behavior, 'deny');
    assert.equal('interrupt' in hookBody.hookSpecificOutput.decision, false);
  } finally {
    ac.abort();
  }
});

test('an aborted hold gives expired and no resolvedBy key', { timeout: 30000 }, async () => {
  const { approval, ac } = await hold();
  ac.abort();
  const frame = await resolvedFrame(approval.id);
  assert.equal(frame.status, 'expired');
  assert.equal('resolvedBy' in frame, false);
});
