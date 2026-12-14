import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AgentStatus, ApprovalRequest, DashboardSnapshot, WsMessage } from '@agent-monitor/shared';
import { startServer, postHook, snapshot, openWs, waitFor, type RunningServer } from './harness.js';

let server: RunningServer;
let baseUrl: string;

before(async () => {
  server = await startServer();
  baseUrl = server.baseUrl;
});

after(async () => {
  await server.stop();
});

// --- Claude hook body builders -------------------------------------------------

function claudeBody(sessionId: string, event: Record<string, unknown>, cwd?: string): Record<string, unknown> {
  return {
    session_id: sessionId,
    cwd: cwd ?? `/tmp/project-${sessionId.slice(0, 8)}`,
    transcript_path: `/tmp/transcript-${sessionId}.jsonl`,
    ...event
  };
}

function userPrompt(sessionId: string, prompt: string, cwd?: string): Record<string, unknown> {
  return claudeBody(sessionId, { hook_event_name: 'UserPromptSubmit', prompt }, cwd);
}

function preToolUse(sessionId: string, toolName: string, toolInput: Record<string, unknown>): Record<string, unknown> {
  return claudeBody(sessionId, { hook_event_name: 'PreToolUse', tool_name: toolName, tool_input: toolInput });
}

function permissionRequest(sessionId: string, toolName: string, toolInput: Record<string, unknown>): Record<string, unknown> {
  return claudeBody(sessionId, { hook_event_name: 'PermissionRequest', tool_name: toolName, tool_input: toolInput });
}

function stop(sessionId: string): Record<string, unknown> {
  return claudeBody(sessionId, { hook_event_name: 'Stop' });
}

function notification(sessionId: string, notificationType: string, message: string): Record<string, unknown> {
  return claudeBody(sessionId, { hook_event_name: 'Notification', notification_type: notificationType, message });
}

// --- helpers -------------------------------------------------------------------

function findAgent(snap: DashboardSnapshot, sessionId: string): AgentStatus | undefined {
  return snap.agents.find((agent) => agent.providerInstanceId === sessionId);
}

function findApproval(snap: DashboardSnapshot, agentId: string): ApprovalRequest | undefined {
  return snap.approvals.find((approval) => approval.agentId === agentId);
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// node:http lets us forge a Host header, which fetch forbids.
function rawGet(port: number, path: string, headers: Record<string, string>): Promise<{ status: number }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method: 'GET', headers }, (res) => {
      res.resume();
      resolve({ status: res.statusCode ?? 0 });
    });
    req.on('error', reject);
    req.end();
  });
}

type SnapshotMessage = Extract<WsMessage, { type: 'snapshot' }>;

// --- tests ---------------------------------------------------------------------

test('Claude hook lifecycle: prompt starts the agent, PreToolUse sets the tool, Stop finishes', { timeout: 20000 }, async () => {
  const sessionId = randomUUID();
  const prompt = 'write a hello world server';

  const started = await postHook(baseUrl, userPrompt(sessionId, prompt));
  assert.equal(started.status, 200);

  const running = await waitFor(async () => {
    const snap = await snapshot(baseUrl);
    return snap.agents.find((agent) => agent.providerInstanceId === sessionId && agent.status === 'running');
  });
  assert.equal(running.task, prompt);

  const tool = await postHook(baseUrl, preToolUse(sessionId, 'Bash', { command: 'echo hi' }));
  assert.equal(tool.status, 200);

  const withTool = await waitFor(async () => {
    const snap = await snapshot(baseUrl);
    return snap.agents.find((agent) => agent.providerInstanceId === sessionId && agent.currentTool === 'Bash');
  });
  assert.equal(withTool.status, 'running');
  assert.equal(withTool.currentTool, 'Bash');

  const stopped = await postHook(baseUrl, stop(sessionId));
  assert.equal(stopped.status, 200);

  const finished = await waitFor(async () => {
    const snap = await snapshot(baseUrl, 'recent=1');
    return snap.agents.find((agent) => agent.providerInstanceId === sessionId && agent.status === 'finished');
  });
  assert.equal(finished.status, 'finished');
});

test('startup discovery poll leaves hook-only agents running', { timeout: 20000 }, async () => {
  const sessionId = randomUUID();
  await postHook(baseUrl, userPrompt(sessionId, 'hook-only agent'));

  // The only discovery poll ran at startup, before this hook was posted, so no
  // later poll can mark this process-less hook agent idle.
  await new Promise((resolve) => setTimeout(resolve, 1500));

  const snap = await snapshot(baseUrl);
  const agent = findAgent(snap, sessionId);
  assert.ok(agent, 'hook agent should still be listed');
  assert.equal(agent.status, 'running');
});

test('recent option: only ?recent=1 lists a finished Claude session', { timeout: 20000 }, async () => {
  const sessionId = randomUUID();
  await postHook(baseUrl, userPrompt(sessionId, 'build the thing'));
  await postHook(baseUrl, stop(sessionId));

  await waitFor(async () => {
    const snap = await snapshot(baseUrl, 'recent=1');
    return snap.agents.find((agent) => agent.providerInstanceId === sessionId && agent.status === 'finished');
  });

  assert.equal(findAgent(await snapshot(baseUrl), sessionId), undefined);

  const recent = await snapshot(baseUrl, 'recent=1');
  const finished = findAgent(recent, sessionId);
  assert.ok(finished, 'agent should be listed with ?recent=1');
  assert.equal(finished?.status, 'finished');

  for (const query of ['recent=0', 'recent=true', 'recent=']) {
    const snap = await snapshot(baseUrl, query);
    assert.equal(findAgent(snap, sessionId), undefined, `expected the agent to be absent for ?${query}`);
  }
});

test('WebSocket: first frame is a snapshot, a prompt emits an agent frame, snapshots never hold a finished agent', { timeout: 20000 }, async () => {
  const ws = await openWs(baseUrl);
  try {
    const first = await ws.next(() => true);
    assert.equal(first.type, 'snapshot');

    const sessionId = randomUUID();
    await postHook(baseUrl, userPrompt(sessionId, 'websocket prompt'));

    const agentFrame = await ws.next(
      (m) => m.type === 'agent' && m.payload.providerInstanceId === sessionId
    );
    assert.equal(agentFrame.type, 'agent');
    assert.equal(agentFrame.payload.status, 'running');

    await postHook(baseUrl, stop(sessionId));

    const finishedFrame = await ws.next(
      (m) => m.type === 'agent' && m.payload.providerInstanceId === sessionId && m.payload.status === 'finished'
    );
    assert.equal(finishedFrame.payload.status, 'finished');

    const snapshots: SnapshotMessage[] = ws.messages.filter(
      (m): m is SnapshotMessage => m.type === 'snapshot'
    );
    assert.ok(snapshots.length > 0, 'expected at least one snapshot frame');
    for (const frame of snapshots) {
      assert.ok(
        !frame.payload.agents.some((agent) => agent.status === 'finished'),
        'a WebSocket snapshot must never contain a finished agent'
      );
      assert.equal(findAgent(frame.payload, sessionId), undefined);
    }
  } finally {
    ws.close();
  }
});

test('approve resolves a held PermissionRequest with allow', { timeout: 20000 }, async () => {
  const sessionId = randomUUID();
  const ws = await openWs(baseUrl);
  try {
    const ac = new AbortController();
    const held = fetch(`${baseUrl}/api/hooks/claude`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(permissionRequest(sessionId, 'Bash', { command: 'ls' })),
      signal: ac.signal
    });

    try {
      const { agent, approval } = await waitFor(async () => {
        const snap = await snapshot(baseUrl);
        const a = snap.agents.find(
          (x) => x.providerInstanceId === sessionId && x.status === 'waiting_approval'
        );
        const p = a ? snap.approvals.find((x) => x.agentId === a.id && x.status === 'pending') : undefined;
        return a && p ? { agent: a, approval: p } : undefined;
      });

      assert.equal(agent.currentTool, 'Bash');
      assert.equal(approval.toolName, 'Bash');
      assert.equal(approval.summary, 'Bash ls');

      const approveRes = await fetch(`${baseUrl}/api/approvals/${approval.id}/approve`, { method: 'POST' });
      assert.equal(approveRes.status, 200);
      const approved = await approveRes.json() as ApprovalRequest;
      assert.equal(approved.id, approval.id);
      assert.equal(approved.status, 'approved');

      const wsApproved = await ws.next(
        (m) => m.type === 'approval' && m.payload.id === approval.id && m.payload.status === 'approved'
      );
      assert.equal(wsApproved.payload.status, 'approved');

      const res = await held;
      assert.equal(res.status, 200);
      const body = await res.json() as { hookSpecificOutput: { decision: { behavior: string } } };
      assert.equal(body.hookSpecificOutput.decision.behavior, 'allow');
    } finally {
      ac.abort();
    }
  } finally {
    ws.close();
  }
});

test('reject resolves a held PermissionRequest with deny', { timeout: 20000 }, async () => {
  const sessionId = randomUUID();
  const ws = await openWs(baseUrl);
  try {
    const ac = new AbortController();
    const held = fetch(`${baseUrl}/api/hooks/claude`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(permissionRequest(sessionId, 'Bash', { command: 'rm -rf /tmp/x' })),
      signal: ac.signal
    });

    try {
      const approval = await waitFor(async () => {
        const snap = await snapshot(baseUrl);
        const a = snap.agents.find((x) => x.providerInstanceId === sessionId);
        return a ? snap.approvals.find((x) => x.agentId === a.id && x.status === 'pending') : undefined;
      });

      const rejectRes = await fetch(`${baseUrl}/api/approvals/${approval.id}/reject`, { method: 'POST' });
      assert.equal(rejectRes.status, 200);
      const rejected = await rejectRes.json() as ApprovalRequest;
      assert.equal(rejected.id, approval.id);
      assert.equal(rejected.status, 'rejected');

      const wsRejected = await ws.next(
        (m) => m.type === 'approval' && m.payload.id === approval.id && m.payload.status === 'rejected'
      );
      assert.equal(wsRejected.payload.status, 'rejected');

      const res = await held;
      assert.equal(res.status, 200);
      const body = await res.json() as { hookSpecificOutput: { decision: { behavior: string } } };
      assert.equal(body.hookSpecificOutput.decision.behavior, 'deny');
    } finally {
      ac.abort();
    }
  } finally {
    ws.close();
  }
});

test('AskUserQuestion PermissionRequest becomes waiting_input without an approval', { timeout: 20000 }, async () => {
  const sessionId = randomUUID();
  const body = permissionRequest(sessionId, 'AskUserQuestion', {
    questions: [{ header: 'Pick one', options: ['a', 'b'] }]
  });

  // Must not block: the server answers immediately.
  const res = await withTimeout(postHook(baseUrl, body), 5000);
  assert.equal(res.status, 200);
  const parsed = await res.json() as { ok?: boolean };
  assert.equal(parsed.ok, true);

  const agent = await waitFor(async () => {
    const snap = await snapshot(baseUrl);
    return snap.agents.find((x) => x.providerInstanceId === sessionId && x.status === 'waiting_input');
  });
  assert.equal(agent.status, 'waiting_input');

  const snap = await snapshot(baseUrl);
  assert.equal(findApproval(snap, agent.id), undefined);
});

test('Notification agent_needs_input becomes waiting_input', { timeout: 20000 }, async () => {
  const sessionId = randomUUID();
  const res = await postHook(baseUrl, notification(sessionId, 'agent_needs_input', 'Please answer the question'));
  assert.equal(res.status, 200);

  const agent = await waitFor(async () => {
    const snap = await snapshot(baseUrl);
    return snap.agents.find((x) => x.providerInstanceId === sessionId && x.status === 'waiting_input');
  });
  assert.equal(agent.status, 'waiting_input');
  assert.equal(agent.waitingFor, 'Please answer the question');
});

test('errors and hostile input are refused without killing the server', { timeout: 20000 }, async () => {
  // Unknown approval id → 404.
  const missing = await fetch(`${baseUrl}/api/approvals/${randomUUID()}/approve`, { method: 'POST' });
  assert.equal(missing.status, 404);
  await missing.text();

  // A hook body that is not valid JSON, or valid JSON that is not an object,
  // is refused with 400 and never reaches the store.
  for (const raw of ['this is not json', '[]', 'null']) {
    const bad = await fetch(`${baseUrl}/api/hooks/claude`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: raw
    });
    assert.equal(bad.status, 400, `expected 400 for body ${JSON.stringify(raw)}`);
    assert.deepEqual(await bad.json(), { error: 'invalid JSON body' });
  }

  // The server still answers afterwards.
  const afterBad = await snapshot(baseUrl);
  assert.ok(Array.isArray(afterBad.agents));

  // DNS-rebinding guard: a foreign Host header is refused.
  const evil = await rawGet(server.port, '/api/snapshot', { Host: 'evil.example' });
  assert.notEqual(evil.status, 200);

  // HTML/script text round-trips as a plain string in JSON.
  const sessionId = randomUUID();
  const prompt = '<img src=x onerror=alert(1)>';
  await postHook(baseUrl, userPrompt(sessionId, prompt));
  const agent = await waitFor(async () => {
    const snap = await snapshot(baseUrl);
    return snap.agents.find((x) => x.providerInstanceId === sessionId);
  });
  assert.equal(agent.providerInstanceId, sessionId);
  assert.equal(agent.task, prompt);
});

test('20 concurrent sessions all appear with distinct ids and names', { timeout: 20000 }, async () => {
  const sessions = Array.from({ length: 20 }, () => randomUUID());
  await Promise.all(
    sessions.map((id, index) => postHook(baseUrl, userPrompt(id, `task ${index}`, `/tmp/agent-monitor-proj-${index}`)))
  );

  const found = await waitFor(async () => {
    const snap = await snapshot(baseUrl);
    const agents = snap.agents.filter((agent) => sessions.includes(agent.providerInstanceId));
    return agents.length === 20 ? agents : undefined;
  });

  assert.equal(found.length, 20);
  assert.equal(new Set(found.map((agent) => agent.id)).size, 20);
  assert.equal(new Set(found.map((agent) => agent.name)).size, 20);
});
