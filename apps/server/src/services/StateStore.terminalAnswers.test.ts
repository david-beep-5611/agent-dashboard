import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ApprovalRequest } from '@agent-monitor/shared';

// `Database.ts` reads AGENT_MONITOR_DATA_DIR through `serverConfig` at module load,
// so point it at a throwaway directory before importing anything that pulls it in.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-monitor-terminal-'));
process.env.AGENT_MONITOR_DATA_DIR = tmpDir;
const transcriptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-monitor-terminal-transcripts-'));

const { StateStore, eventFromHook } = await import('./StateStore.js');
const { AppDatabase } = await import('../db/Database.js');
const { claudeHookResponse } = await import('../http/claudeDecision.js');

const db = new AppDatabase();
const store = new StateStore(db);

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.rmSync(transcriptDir, { recursive: true, force: true });
});

const T = Date.now();
let tick = 0;
// Every event gets a strictly later timestamp, so the turn bound is deterministic.
function nextTs(): string {
  tick += 1;
  return new Date(T + tick * 1000).toISOString();
}

function send(sessionId: string, hookEvent: string, extra: Record<string, unknown> = {}) {
  const event = eventFromHook('claude', {
    hook_event_name: hookEvent,
    session_id: sessionId,
    cwd: '/tmp/terminal-project',
    ...extra
  });
  event.ts = nextTs();
  return store.applyEvent(event);
}

function permission(sessionId: string, command: string, extra: Record<string, unknown> = {}) {
  const result = send(sessionId, 'PermissionRequest', {
    tool_name: 'Bash',
    tool_input: { command },
    ...extra
  });
  assert.ok(result.approval, 'PermissionRequest must create an approval');
  return result.approval;
}

function postToolUse(sessionId: string, command: string, extra: Record<string, unknown> = {}) {
  return send(sessionId, 'PostToolUse', { tool_name: 'Bash', tool_input: { command }, ...extra });
}

function transcript(name: string, lines: unknown[]): string {
  const file = path.join(transcriptDir, `${name}.jsonl`);
  fs.writeFileSync(file, lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
  return file;
}

function rejectedCallTranscript(name: string, command: string): string {
  const toolUseId = `toolu_${randomUUID()}`;
  return transcript(name, [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: toolUseId, name: 'Bash', input: { command } }] } },
    {
      type: 'user',
      message: {
        content: [{
          type: 'tool_result',
          tool_use_id: toolUseId,
          content: "The user doesn't want to proceed with this tool use. The tool use was rejected.",
          is_error: true
        }]
      }
    }
  ]);
}

function stored(id: string): ApprovalRequest {
  const row = db.getApproval(id);
  assert.ok(row, `approval ${id} must exist`);
  return row;
}

test('a held waiter resolves with a terminal row when a matching PostToolUse arrives', async () => {
  const sessionId = randomUUID();
  const approval = permission(sessionId, 'echo held');
  const waiter = store.waitForApproval(approval.id, 0);

  const result = postToolUse(sessionId, 'echo held');

  const released = await waiter;
  assert.ok(released);
  assert.equal(released.id, approval.id);
  assert.equal(released.status, 'approved');
  assert.equal(released.resolvedBy, 'terminal');
  assert.deepEqual(claudeHookResponse(released), { ok: true });
  assert.deepEqual(result.resolved.map((row) => row.id), [approval.id]);
  assert.equal(stored(approval.id).resolvedBy, 'terminal');
  assert.equal(typeof stored(approval.id).resolvedAt, 'string');
});

test('applyEvent returns an empty resolved list when nothing is answered', () => {
  const sessionId = randomUUID();
  const result = postToolUse(sessionId, 'echo nothing');
  assert.deepEqual(result.resolved, []);
});

test('a Stop that closes the last pending row leaves the card finished', () => {
  const sessionId = randomUUID();
  const approval = permission(sessionId, 'echo stop');

  const result = send(sessionId, 'Stop');

  assert.equal(result.agent.status, 'finished');
  assert.equal(stored(approval.id).status, 'answered_in_terminal');
  assert.equal(stored(approval.id).resolvedBy, 'terminal');
  assert.deepEqual(result.resolved.map((row) => row.status), ['answered_in_terminal']);
});

test('a PostToolUse that closes the last row leaves the card running', () => {
  const sessionId = randomUUID();
  permission(sessionId, 'echo run');
  const result = postToolUse(sessionId, 'echo run');
  assert.equal(result.agent.status, 'running');
  assert.equal(db.listApprovals().some((row) => row.agentId === result.agent.id), false);
});

test('rows left pending keep the card waiting_approval', () => {
  const sessionId = randomUUID();
  permission(sessionId, 'echo one');
  const two = permission(sessionId, 'echo two');

  const result = postToolUse(sessionId, 'echo one');

  assert.equal(result.agent.status, 'waiting_approval');
  assert.equal(result.agent.approval?.id, two.id);
  assert.equal(stored(two.id).status, 'pending');
});

test('a transcript rejection on a later Notification rejects the row and releases the waiter', async () => {
  const sessionId = randomUUID();
  const file = rejectedCallTranscript(`reject-${sessionId}`, 'echo no');
  const approval = permission(sessionId, 'echo no', { transcript_path: file });
  const waiter = store.waitForApproval(approval.id, 0);

  const result = send(sessionId, 'Notification', { transcript_path: file, message: 'idle' });

  const released = await waiter;
  assert.equal(released?.status, 'rejected');
  assert.equal(released?.resolvedBy, 'terminal');
  assert.deepEqual(claudeHookResponse(released), { ok: true });
  assert.deepEqual(result.resolved.map((row) => row.id), [approval.id]);
  // Nothing is pending any more, so the card no longer says it needs approval.
  assert.notEqual(result.agent.status, 'waiting_approval');
});

test('a row whose own transcript has no rejection is left pending', () => {
  const sessionId = randomUUID();
  const approval = permission(sessionId, 'echo fine', { transcript_path: path.join(transcriptDir, 'does-not-exist.jsonl') });
  const result = send(sessionId, 'Notification', { message: 'idle' });
  assert.deepEqual(result.resolved, []);
  assert.equal(stored(approval.id).status, 'pending');
});

test('SubagentStop closes only that subagent and SessionEnd closes the rest', () => {
  const sessionId = randomUUID();
  const main = permission(sessionId, 'echo main');
  const a = permission(sessionId, 'echo a', { agent_id: 'ag-a', agent_type: 'builder' });
  const b = permission(sessionId, 'echo b', { agent_id: 'ag-b', agent_type: 'reviewer' });

  send(sessionId, 'SubagentStop', { agent_id: 'ag-a', agent_type: 'builder' });
  assert.equal(stored(a.id).status, 'answered_in_terminal');
  assert.equal(stored(main.id).status, 'pending');
  assert.equal(stored(b.id).status, 'pending');

  const end = send(sessionId, 'SessionEnd');
  assert.equal(stored(main.id).status, 'answered_in_terminal');
  assert.equal(stored(b.id).status, 'answered_in_terminal');
  assert.equal(end.resolved.length, 2);
  assert.notEqual(end.agent.status, 'waiting_approval');
});

test('an expired row of the current turn is upgraded by a matching PostToolUse', () => {
  const sessionId = randomUUID();
  send(sessionId, 'UserPromptSubmit', { prompt: 'go' });
  const approval = permission(sessionId, 'echo late');
  store.resolveApproval(approval.id, 'expired');
  assert.equal(stored(approval.id).status, 'expired');

  const result = postToolUse(sessionId, 'echo late');

  assert.deepEqual(result.resolved.map((row) => row.id), [approval.id]);
  assert.equal(stored(approval.id).status, 'approved');
  assert.equal(stored(approval.id).resolvedBy, 'terminal');
});

test('an expired row of the current turn is upgraded to rejected by a transcript rejection', () => {
  const sessionId = randomUUID();
  send(sessionId, 'UserPromptSubmit', { prompt: 'go' });
  const file = rejectedCallTranscript(`late-reject-${sessionId}`, 'echo late no');
  const approval = permission(sessionId, 'echo late no', { transcript_path: file });
  store.resolveApproval(approval.id, 'expired');

  send(sessionId, 'Notification', { message: 'idle' });

  assert.equal(stored(approval.id).status, 'rejected');
  assert.equal(stored(approval.id).resolvedBy, 'terminal');
});

test('an expired row is not upgraded across a new UserPromptSubmit (1b)', () => {
  const sessionId = randomUUID();
  send(sessionId, 'UserPromptSubmit', { prompt: 'first' });
  const approval = permission(sessionId, 'echo old');
  store.resolveApproval(approval.id, 'expired');
  send(sessionId, 'UserPromptSubmit', { prompt: 'second' });

  const result = postToolUse(sessionId, 'echo old');

  assert.deepEqual(result.resolved, []);
  assert.equal(stored(approval.id).status, 'expired');
  assert.equal(stored(approval.id).resolvedBy, undefined);
});

test('an expired row is not closed by a Stop, only upgraded', () => {
  const sessionId = randomUUID();
  send(sessionId, 'UserPromptSubmit', { prompt: 'go' });
  const approval = permission(sessionId, 'echo exp');
  store.resolveApproval(approval.id, 'expired');
  send(sessionId, 'Stop');
  assert.equal(stored(approval.id).status, 'expired');
});

test('with no UserPromptSubmit recorded, an expired row can be upgraded (only the limit bounds it)', () => {
  const sessionId = randomUUID();
  const approval = permission(sessionId, 'echo unbounded');
  store.resolveApproval(approval.id, 'expired');

  postToolUse(sessionId, 'echo unbounded');

  assert.equal(stored(approval.id).status, 'approved');
  assert.equal(stored(approval.id).resolvedBy, 'terminal');
});

test('a terminal row is never overwritten', async () => {
  const sessionId = randomUUID();
  const approval = permission(sessionId, 'echo final');
  const waiter = store.waitForApproval(approval.id, 80);
  postToolUse(sessionId, 'echo final');
  await waiter;

  // The dashboard, the close handler and a later event all find nothing to change.
  assert.equal(store.resolveApproval(approval.id, 'rejected', 'dashboard'), undefined);
  assert.equal(store.resolveApproval(approval.id, 'approved', 'dashboard'), undefined);
  assert.equal(store.resolveApproval(approval.id, 'expired'), undefined);
  // The timer was cleared when the waiter was released.
  await new Promise((resolve) => setTimeout(resolve, 160));
  // A new store runs startup expiry.
  new StateStore(db);
  // A later event, with a matching call and a rejecting transcript.
  const file = rejectedCallTranscript(`final-${sessionId}`, 'echo final');
  send(sessionId, 'Notification', { transcript_path: file });
  postToolUse(sessionId, 'echo final');

  const row = stored(approval.id);
  assert.equal(row.status, 'approved');
  assert.equal(row.resolvedBy, 'terminal');
});

test('an expired row that already carries a terminal outcome is not changed again', () => {
  const sessionId = randomUUID();
  send(sessionId, 'UserPromptSubmit', { prompt: 'go' });
  const approval = permission(sessionId, 'echo guarded');
  const guarded: ApprovalRequest = { ...approval, status: 'expired', resolvedBy: 'terminal', resolvedAt: new Date().toISOString() };
  db.upsertApproval(guarded);

  const result = postToolUse(sessionId, 'echo guarded');

  assert.deepEqual(result.resolved, []);
  assert.equal(stored(approval.id).status, 'expired');
});

test('listExpiredApprovals respects sinceIso, the limit, the agent and the status', () => {
  const agentId = `agent-${randomUUID()}`;
  const otherId = `agent-${randomUUID()}`;
  const base = Date.now() - 10 * 60 * 1000;
  const make = (agent: string, n: number, status: ApprovalRequest['status'], provider: ApprovalRequest['provider'] = 'claude'): ApprovalRequest => ({
    id: `${agent}-${n}-${status}-${provider}`,
    agentId: agent,
    provider,
    toolName: 'Bash',
    summary: `Bash ${n}`,
    status,
    payload: { tool_name: 'Bash', tool_input: { command: String(n) } },
    createdAt: new Date(base + n * 1000).toISOString()
  });
  for (let n = 0; n < 60; n += 1) db.upsertApproval(make(agentId, n, 'expired'));
  db.upsertApproval(make(agentId, 100, 'pending'));
  db.upsertApproval(make(agentId, 101, 'approved'));
  db.upsertApproval(make(otherId, 5, 'expired'));
  db.upsertApproval(make(agentId, 102, 'expired', 'grok'));

  const newest50 = db.listExpiredApprovals(agentId, undefined, 50);
  assert.equal(newest50.length, 50);
  assert.equal(newest50[0].summary, 'Bash 10');
  assert.equal(newest50[49].summary, 'Bash 59');
  assert.ok(newest50.every((row) => row.status === 'expired' && row.agentId === agentId && row.provider === 'claude'));

  const since = new Date(base + 55 * 1000).toISOString();
  const recent = db.listExpiredApprovals(agentId, since, 50);
  assert.deepEqual(recent.map((row) => row.summary), ['Bash 55', 'Bash 56', 'Bash 57', 'Bash 58', 'Bash 59']);

  assert.deepEqual(db.listExpiredApprovals(agentId, undefined, 2).map((row) => row.summary), ['Bash 58', 'Bash 59']);
});

test('Grok and Codex approvals are not touched by a Claude Stop or SessionEnd of the same session id', () => {
  const sessionId = randomUUID();
  const grokEvent = eventFromHook('grok', {
    hook_event_name: 'pre_tool_use',
    session_id: sessionId,
    cwd: '/tmp/terminal-project',
    tool_name: 'run_terminal_command',
    tool_input: { command: 'echo grok' }
  });
  grokEvent.ts = nextTs();
  const grok = store.applyEvent(grokEvent).approval;
  assert.ok(grok, 'a Grok approval must be created');

  const codexEvent = eventFromHook('codex', {
    hook_event_name: 'PermissionRequest',
    session_id: sessionId,
    cwd: '/tmp/terminal-project',
    tool_name: 'Bash',
    tool_input: { command: 'echo codex' }
  });
  codexEvent.ts = nextTs();
  const codex = store.applyEvent(codexEvent).approval;
  assert.ok(codex, 'a Codex approval must be created');

  const stop = send(sessionId, 'Stop');
  send(sessionId, 'SessionEnd');
  assert.deepEqual(stop.resolved, []);

  // A Grok `stop` event resolves nothing either.
  const grokStop = eventFromHook('grok', { hook_event_name: 'stop', session_id: sessionId, cwd: '/tmp/terminal-project' });
  grokStop.ts = nextTs();
  assert.deepEqual(store.applyEvent(grokStop).resolved, []);

  assert.equal(stored(grok.id).status, 'pending');
  assert.equal(stored(codex.id).status, 'pending');
});

test('a Codex tool_finished still resolves its matching approval as before', () => {
  const sessionId = randomUUID();
  const permissionEvent = eventFromHook('codex', {
    hook_event_name: 'PermissionRequest',
    session_id: sessionId,
    cwd: '/tmp/terminal-project',
    tool_name: 'Bash',
    tool_input: { command: 'echo codex-finish' }
  });
  permissionEvent.ts = nextTs();
  const codex = store.applyEvent(permissionEvent).approval;
  assert.ok(codex);

  const finished = eventFromHook('codex', {
    hook_event_name: 'PostToolUse',
    session_id: sessionId,
    cwd: '/tmp/terminal-project',
    tool_name: 'Bash',
    tool_input: { command: 'echo codex-finish' }
  });
  finished.ts = nextTs();
  const result = store.applyEvent(finished);

  assert.deepEqual(result.resolved, []);
  assert.equal(stored(codex.id).status, 'approved');
  assert.equal(stored(codex.id).resolvedBy, undefined);
});

function providerEvent(provider: 'grok' | 'codex', hookEvent: string, extra: Record<string, unknown> = {}) {
  const event = eventFromHook(provider, {
    hook_event_name: hookEvent,
    session_id: extra.session_id,
    cwd: '/tmp/terminal-project',
    ...extra
  });
  event.ts = nextTs();
  return store.applyEvent(event);
}

for (const provider of ['grok', 'codex'] as const) {
  test(`a ${provider} pending approval is not closed by Stop, SessionEnd or UserPromptSubmit of its own provider`, () => {
    const sessionId = randomUUID();
    const opened = providerEvent(provider, provider === 'grok' ? 'pre_tool_use' : 'PermissionRequest', {
      session_id: sessionId,
      tool_name: provider === 'grok' ? 'run_terminal_command' : 'Bash',
      tool_input: { command: `echo ${provider}` }
    });
    assert.ok(opened.approval, `a ${provider} approval must be created`);

    for (const hookEvent of ['Stop', 'SessionEnd', 'UserPromptSubmit']) {
      const result = providerEvent(provider, hookEvent, { session_id: sessionId, prompt: 'next' });
      assert.deepEqual(result.resolved, [], `${hookEvent} must resolve nothing for ${provider}`);
      assert.equal(stored(opened.approval.id).status, 'pending', `${hookEvent} must leave the ${provider} row pending`);
    }
  });
}

test('a discovery merge of a Codex card with a pending approval is not forced to waiting_approval', () => {
  const sessionId = randomUUID();
  const opened = providerEvent('codex', 'PermissionRequest', {
    session_id: sessionId,
    tool_name: 'Bash',
    tool_input: { command: 'echo discovery' }
  });
  assert.ok(opened.approval);
  assert.equal(opened.agent.status, 'waiting_approval');

  const merged = store.upsertDiscovered({
    ...opened.agent,
    status: 'running',
    waitingFor: undefined,
    approval: undefined,
    metadata: {},
    updatedAt: new Date().toISOString()
  });

  // The Claude rule must not apply here: Codex keeps the status discovery reported.
  assert.equal(merged.agent.status, 'running');
  assert.equal(merged.agent.waitingFor, undefined);
});

test('of 60 expired rows of the current turn only the newest 50 can be upgraded', () => {
  const sessionId = randomUUID();
  send(sessionId, 'UserPromptSubmit', { prompt: 'many' });
  const rows = [];
  for (let n = 0; n < 60; n += 1) {
    const row = permission(sessionId, `echo many-${n}`);
    store.resolveApproval(row.id, 'expired');
    rows.push(row);
  }

  // Index 0 is the oldest. The newest 50 are indexes 10 to 59.
  postToolUse(sessionId, 'echo many-9');
  assert.equal(stored(rows[9].id).status, 'expired', 'the 51st newest row is out of reach');
  assert.equal(stored(rows[9].id).resolvedBy, undefined);

  postToolUse(sessionId, 'echo many-10');
  assert.equal(stored(rows[10].id).status, 'approved', 'the 50th newest row can still be upgraded');
  assert.equal(stored(rows[10].id).resolvedBy, 'terminal');
});

test('a Claude Stop leaves the card finished even when a subagent row is still pending', () => {
  const sessionId = randomUUID();
  const sub = permission(sessionId, 'echo sub-left', { agent_id: 'ag-left', agent_type: 'builder' });

  const result = send(sessionId, 'Stop');

  assert.equal(stored(sub.id).status, 'pending', 'a main Stop does not close a subagent row');
  assert.equal(result.agent.status, 'finished');
});

test('a Claude error event leaves the card error even when a row is still pending', () => {
  const sessionId = randomUUID();
  const sub = permission(sessionId, 'echo sub-err', { agent_id: 'ag-err', agent_type: 'builder' });

  const result = send(sessionId, 'StopFailure');

  assert.equal(stored(sub.id).status, 'pending');
  assert.equal(result.agent.status, 'error');
});

test('a subagent rejection is read from its own transcript file while the row points at the main file', () => {
  const sessionId = randomUUID();
  const main = path.join(transcriptDir, `${sessionId}.jsonl`);
  const subDir = path.join(transcriptDir, sessionId, 'subagents');
  fs.mkdirSync(subDir, { recursive: true });
  // The main file holds an approved identical call: only the subagent file has the rejection.
  fs.writeFileSync(main, [
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'm1', name: 'Bash', input: { command: 'echo sub-rej' } }] } }),
    JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'm1', content: 'ok' }] } })
  ].join('\n') + '\n');
  fs.writeFileSync(path.join(subDir, 'agent-ag-rej.jsonl'), [
    JSON.stringify({ type: 'assistant', isSidechain: true, message: { content: [{ type: 'tool_use', id: 's1', name: 'Bash', input: { command: 'echo sub-rej' } }] } }),
    JSON.stringify({
      type: 'user',
      isSidechain: true,
      message: { content: [{ type: 'tool_result', tool_use_id: 's1', content: "The user doesn't want to proceed with this tool use. The tool use was rejected." }] }
    })
  ].join('\n') + '\n');
  const row = permission(sessionId, 'echo sub-rej', { agent_id: 'ag-rej', agent_type: 'builder', transcript_path: main });

  const result = send(sessionId, 'Notification', { message: 'idle' });

  assert.deepEqual(result.resolved.map((item) => item.id), [row.id]);
  assert.equal(stored(row.id).status, 'rejected');
  assert.equal(stored(row.id).resolvedBy, 'terminal');
});

test('the event transcript_path is used when the row payload has none', () => {
  const sessionId = randomUUID();
  const row = permission(sessionId, 'echo fallback');
  assert.equal(stored(row.id).status, 'pending');
  const file = rejectedCallTranscript(`fallback-${sessionId}`, 'echo fallback');

  const result = send(sessionId, 'Notification', { transcript_path: file, message: 'idle' });

  assert.deepEqual(result.resolved.map((item) => item.id), [row.id]);
  assert.equal(stored(row.id).status, 'rejected');
});
