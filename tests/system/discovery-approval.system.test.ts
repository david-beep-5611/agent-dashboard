import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { ApprovalRequest } from '@agent-monitor/shared';
import { startServer, snapshot, waitFor, type RunningServer } from './harness.js';

// Discovery is ON here, polling fast. The synthetic session is never listed by
// `claude agents` or the process scan, which is exactly what happens for a real
// session when the claude CLI is not on the server's PATH (desktop launcher):
// discovery cannot see it, yet its hook is held open waiting for a decision.
let server: RunningServer;
let baseUrl: string;

before(async () => {
  server = await startServer({ AGENT_MONITOR_DISCOVERY: '1', AGENT_MONITOR_POLL_MS: '200' });
  baseUrl = server.baseUrl;
});

after(async () => {
  await server.stop();
});

function holdPermissionRequest(sessionId: string, signal: AbortSignal): Promise<Response> {
  return fetch(`${baseUrl}/api/hooks/claude`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      session_id: sessionId,
      cwd: `/tmp/project-${sessionId.slice(0, 8)}`,
      hook_event_name: 'PermissionRequest',
      tool_name: 'Bash',
      tool_input: { command: 'ls' }
    }),
    signal
  });
}

async function pendingApproval(sessionId: string): Promise<ApprovalRequest | undefined> {
  const snap = await snapshot(baseUrl);
  const agent = snap.agents.find((a) => a.providerInstanceId === sessionId && a.status === 'waiting_approval');
  return agent ? snap.approvals.find((p) => p.agentId === agent.id && p.status === 'pending') : undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('a held PermissionRequest stays pending across discovery polls and is then approved', { timeout: 20000 }, async () => {
  const sessionId = randomUUID();
  const ac = new AbortController();
  let answered = false;
  const held = holdPermissionRequest(sessionId, ac.signal).then((res) => { answered = true; return res; });
  try {
    const approval = await waitFor(() => pendingApproval(sessionId));
    // ~15 polls at 200 ms; before the fix the first poll expired it (deny in <1 s).
    await sleep(3000);
    assert.equal(answered, false, 'hook must still be held');
    assert.equal((await pendingApproval(sessionId))?.id, approval.id, 'approval must still be pending');

    const approveRes = await fetch(`${baseUrl}/api/approvals/${approval.id}/approve`, { method: 'POST' });
    assert.equal(approveRes.status, 200);
    const body = await (await held).json() as { hookSpecificOutput: { decision: { behavior: string } } };
    assert.equal(body.hookSpecificOutput.decision.behavior, 'allow');
  } finally {
    ac.abort();
  }
});

test('when the held hook disconnects, its approval expires and the unseen session goes idle', { timeout: 20000 }, async () => {
  const sessionId = randomUUID();
  const ac = new AbortController();
  const held = holdPermissionRequest(sessionId, ac.signal).catch(() => undefined);
  const approval = await waitFor(() => pendingApproval(sessionId));
  ac.abort();
  await held;
  await waitFor(async () => {
    const snap = await snapshot(baseUrl);
    const stillPending = snap.approvals.some((p) => p.id === approval.id);
    const visible = snap.agents.some((a) => a.providerInstanceId === sessionId);
    return !stillPending && !visible ? true : undefined;
  });
});
