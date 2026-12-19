import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

// `Database.ts` reads AGENT_MONITOR_DATA_DIR through `serverConfig` at module load,
// so point it at a throwaway directory before importing anything that pulls it in.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-monitor-subagents-'));
process.env.AGENT_MONITOR_DATA_DIR = tmpDir;

const { StateStore, eventFromHook } = await import('./StateStore.js');
const { AppDatabase } = await import('../db/Database.js');
const { stableId } = await import('../util/ids.js');

const T = Date.now();
function iso(offsetMs: number): string {
  return new Date(T + offsetMs).toISOString();
}

const db = new AppDatabase();
const store = new StateStore(db);

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function claudePermission(
  sessionId: string,
  ts: string,
  opts: { subagent?: { id: string; type?: string }; tool?: string; command?: string } = {}
) {
  const event = eventFromHook('claude', {
    hook_event_name: 'PermissionRequest',
    session_id: sessionId,
    cwd: '/tmp/project',
    tool_name: opts.tool ?? 'Bash',
    tool_input: { command: opts.command ?? 'ls' },
    ...(opts.subagent ? { agent_id: opts.subagent.id, agent_type: opts.subagent.type } : {})
  });
  event.ts = ts;
  const result = store.applyEvent(event);
  assert.ok(result.approval, 'PermissionRequest must create an approval');
  return { approval: result.approval, agent: result.agent, agentId: result.agent.id };
}

function claudeToolEvent(sessionId: string, hookEvent: 'PreToolUse' | 'PostToolUse', ts: string, subagentId?: string) {
  const event = eventFromHook('claude', {
    hook_event_name: hookEvent,
    session_id: sessionId,
    cwd: '/tmp/project',
    tool_name: 'Read',
    tool_input: { file_path: '/tmp/x' },
    ...(subagentId ? { agent_id: subagentId, agent_type: 'Explore' } : {})
  });
  event.ts = ts;
  return store.applyEvent(event);
}

// The in-memory card, as the snapshot serves it (the database does not store `approval`).
function liveAgent(id: string) {
  return store.snapshot().agents.find((agent) => agent.id === id);
}

function storedAgent(id: string) {
  return db.listAgents().find((agent) => agent.id === id);
}

test('a main and two subagent PermissionRequests give three distinct pending rows with their identity', () => {
  const sessionId = randomUUID();
  const ts = iso(0);
  const main = claudePermission(sessionId, ts);
  const one = claudePermission(sessionId, iso(1), { subagent: { id: 'sub-1', type: 'Explore' } });
  const two = claudePermission(sessionId, iso(2), { subagent: { id: 'sub-2', type: 'general-purpose' } });

  assert.equal(new Set([main.approval.id, one.approval.id, two.approval.id]).size, 3);

  assert.equal('subagentId' in main.approval, false);
  assert.equal('subagentType' in main.approval, false);
  assert.equal(main.approval.id, stableId(main.agentId, 'Bash', 'Bash ls', ts));

  assert.equal(one.approval.subagentId, 'sub-1');
  assert.equal(one.approval.subagentType, 'Explore');
  assert.equal(two.approval.subagentId, 'sub-2');
  assert.equal(two.approval.subagentType, 'general-purpose');

  const pending = db.listApprovals().filter((approval) => approval.agentId === main.agentId);
  assert.equal(pending.length, 3);
});

test('two subagent requests with the same tool, input and ts get different ids', () => {
  const sessionId = randomUUID();
  const ts = iso(10);
  const one = claudePermission(sessionId, ts, { subagent: { id: 'sub-a' } });
  const two = claudePermission(sessionId, ts, { subagent: { id: 'sub-b' } });
  assert.notEqual(one.approval.id, two.approval.id);
});

test('tool events from a sibling or subagent do not flip a waiting card to running', () => {
  const sessionId = randomUUID();
  const main = claudePermission(sessionId, iso(0));
  const sub = claudePermission(sessionId, iso(5), { subagent: { id: 'sub-1', type: 'Explore' }, command: 'pwd' });

  const started = claudeToolEvent(sessionId, 'PreToolUse', iso(10), 'sub-2');
  assert.equal(started.agent.status, 'waiting_approval');
  assert.equal(started.agent.approval?.id, sub.approval.id);

  const finished = claudeToolEvent(sessionId, 'PostToolUse', iso(11));
  assert.equal(finished.agent.status, 'waiting_approval');
  assert.equal(finished.agent.approval?.id, sub.approval.id);
  assert.equal(finished.agent.waitingFor, sub.approval.summary);
  assert.equal(finished.agent.currentTool, 'Bash');

  assert.equal(storedAgent(main.agentId)?.status, 'waiting_approval');
});

test('a Claude tool event with no pending approval still gives running', () => {
  const sessionId = randomUUID();
  const started = claudeToolEvent(sessionId, 'PreToolUse', iso(0));
  assert.equal(started.agent.status, 'running');
});

test('resolving one of two pending rows keeps the card waiting; the last one gives running or idle', () => {
  const approvedSession = randomUUID();
  const first = claudePermission(approvedSession, iso(0));
  const second = claudePermission(approvedSession, iso(1), { subagent: { id: 'sub-1' }, command: 'pwd' });

  store.resolveApproval(second.approval.id, 'approved');
  assert.equal(storedAgent(first.agentId)?.status, 'waiting_approval');
  assert.equal(liveAgent(first.agentId)?.status, 'waiting_approval');
  assert.equal(liveAgent(first.agentId)?.approval?.id, first.approval.id);

  store.resolveApproval(first.approval.id, 'approved');
  assert.equal(storedAgent(first.agentId)?.status, 'running');
  assert.equal(liveAgent(first.agentId)?.status, 'running');

  const rejectedSession = randomUUID();
  const a = claudePermission(rejectedSession, iso(0));
  const b = claudePermission(rejectedSession, iso(1), { subagent: { id: 'sub-1' }, command: 'pwd' });
  store.resolveApproval(a.approval.id, 'rejected');
  assert.equal(storedAgent(a.agentId)?.status, 'waiting_approval');
  assert.equal(liveAgent(a.agentId)?.approval?.id, b.approval.id);
  store.resolveApproval(b.approval.id, 'rejected');
  assert.equal(storedAgent(a.agentId)?.status, 'idle');
});

test('listApprovals returns subagentId and subagentType from the stored payload', () => {
  const sessionId = randomUUID();
  const main = claudePermission(sessionId, iso(0));
  const sub = claudePermission(sessionId, iso(1), { subagent: { id: 'sub-9', type: 'Plan' }, command: 'pwd' });

  const reopened = new AppDatabase();
  const rows = reopened.listApprovals();
  const mainRow = rows.find((row) => row.id === main.approval.id);
  const subRow = rows.find((row) => row.id === sub.approval.id);
  assert.ok(mainRow && subRow);
  assert.equal('subagentId' in mainRow, false);
  assert.equal('subagentType' in mainRow, false);
  assert.equal(subRow.subagentId, 'sub-9');
  assert.equal(subRow.subagentType, 'Plan');
});

test('Grok regression: a later tool_started does not keep the card waiting_approval', () => {
  const sessionId = randomUUID();
  const approvalEvent = eventFromHook('grok', {
    hook_event_name: 'pre_tool_use',
    session_id: sessionId,
    cwd: '/tmp/project',
    tool_name: 'run_terminal_command',
    tool_input: { command: 'ls' },
    agent_id: 'not-a-claude-subagent'
  });
  approvalEvent.ts = iso(0);
  const requested = store.applyEvent(approvalEvent);
  assert.ok(requested.approval);
  assert.equal(requested.agent.status, 'waiting_approval');
  assert.equal('subagentId' in requested.approval, false);
  assert.equal(requested.approval.id, stableId(requested.agent.id, 'run_terminal_command', 'run_terminal_command ls', iso(0)));

  const toolEvent = eventFromHook('grok', {
    hook_event_name: 'pre_tool_use',
    session_id: sessionId,
    cwd: '/tmp/project',
    tool_name: 'read_file',
    tool_input: { path: '/tmp/x' }
  });
  toolEvent.ts = iso(1);
  const started = store.applyEvent(toolEvent);
  assert.equal(started.agent.status, 'running');
});

test('a Claude Stop with pending rows left over leaves the card finished', () => {
  const sessionId = randomUUID();
  const { agentId } = claudePermission(sessionId, iso(0));

  const stop = eventFromHook('claude', {
    hook_event_name: 'Stop',
    session_id: sessionId,
    cwd: '/tmp/project',
    last_assistant_message: 'done'
  });
  stop.ts = iso(1);
  const result = store.applyEvent(stop);

  assert.equal(result.agent.status, 'finished');
  assert.equal(storedAgent(agentId)?.status, 'finished');
});
