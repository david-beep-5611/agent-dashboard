import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ApprovalRequest } from '@agent-monitor/shared';

// `Database.ts` reads AGENT_MONITOR_DATA_DIR through `serverConfig` at module load,
// so point it at a throwaway directory before importing anything that pulls it in.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-monitor-adversarial-'));
process.env.AGENT_MONITOR_DATA_DIR = tmpDir;
const transcriptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-monitor-adversarial-transcripts-'));

const { StateStore, eventFromHook } = await import('./StateStore.js');
const { AppDatabase } = await import('../db/Database.js');

const db = new AppDatabase();
const store = new StateStore(db);

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.rmSync(transcriptDir, { recursive: true, force: true });
});

const T = Date.now();
let tick = 0;
function nextTs(): string {
  tick += 1;
  return new Date(T + tick * 1000).toISOString();
}

function send(sessionId: string, hookEvent: string, extra: Record<string, unknown> = {}) {
  const event = eventFromHook('claude', {
    hook_event_name: hookEvent,
    session_id: sessionId,
    cwd: '/tmp/adversarial-project',
    ...extra
  });
  event.ts = nextTs();
  return store.applyEvent(event);
}

function permission(sessionId: string, command: string, extra: Record<string, unknown> = {}) {
  const result = send(sessionId, 'PermissionRequest', { tool_name: 'Bash', tool_input: { command }, ...extra });
  assert.ok(result.approval, 'PermissionRequest must create an approval');
  return result.approval;
}

function stored(id: string): ApprovalRequest {
  const row = db.getApproval(id);
  assert.ok(row, `approval ${id} must exist`);
  return row;
}

const REJECT = "The user doesn't want to proceed with this tool use. The tool use was rejected.";

function toolUseLine(id: string, command: string, timestamp: string): string {
  return JSON.stringify({ type: 'assistant', timestamp, message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } });
}

function rejectionLine(id: string, timestamp: string): string {
  return JSON.stringify({ type: 'user', timestamp, message: { content: [{ type: 'tool_result', tool_use_id: id, content: REJECT, is_error: true }] } });
}

// F2: the card after a terminal answer.
test('F2: SubagentStop closing the last row while the main turn is open gives running', () => {
  const sessionId = randomUUID();
  send(sessionId, 'UserPromptSubmit', { prompt: 'go' });
  permission(sessionId, 'echo sub', { agent_id: 'ag-1', agent_type: 'builder' });

  const result = send(sessionId, 'SubagentStop', { agent_id: 'ag-1', agent_type: 'builder' });

  assert.equal(result.agent.status, 'running');
  assert.equal(result.agent.waitingFor, undefined);
  assert.equal(result.agent.approval, undefined);
  assert.equal(result.agent.currentTool, undefined);
  assert.equal(typeof result.agent.activeSince, 'string', 'the running turn keeps its start time');
  assert.equal(store.snapshot().agents.find((agent) => agent.id === result.agent.id)?.status, 'running');
});

test('F2: a SessionEnd that closes the last row gives idle even with an open turn', () => {
  const sessionId = randomUUID();
  send(sessionId, 'UserPromptSubmit', { prompt: 'go' });
  permission(sessionId, 'echo end');

  const result = send(sessionId, 'SessionEnd');

  assert.equal(result.agent.status, 'idle');
  assert.equal(result.agent.activeSince, undefined);
});

test('F2: with no open turn, closing the last row gives idle', () => {
  const sessionId = randomUUID();
  permission(sessionId, 'echo noturn', { agent_id: 'ag-2', agent_type: 'builder' });

  const result = send(sessionId, 'SubagentStop', { agent_id: 'ag-2', agent_type: 'builder' });

  assert.equal(result.agent.status, 'idle');
});

// F3: only a rejection written after the request resolves it.
test('F3: an old rejection of an identical call does not resolve a new request', () => {
  const sessionId = randomUUID();
  const file = path.join(transcriptDir, `${sessionId}.jsonl`);
  const old = new Date(T - 3_600_000).toISOString();
  fs.writeFileSync(file, `${toolUseLine('old1', 'rm x', old)}\n${rejectionLine('old1', old)}\n`);

  const approval = permission(sessionId, 'rm x', { transcript_path: file });
  const result = send(sessionId, 'PreToolUse', { tool_name: 'Read', tool_input: { file_path: '/tmp/y' }, transcript_path: file });

  assert.deepEqual(result.resolved, []);
  assert.equal(stored(approval.id).status, 'pending');
  assert.equal(result.agent.status, 'waiting_approval');
});

test('F3: a rejection written after the request resolves it', () => {
  const sessionId = randomUUID();
  const file = path.join(transcriptDir, `${sessionId}.jsonl`);
  const old = new Date(T - 3_600_000).toISOString();
  fs.writeFileSync(file, `${toolUseLine('old1', 'rm x', old)}\n${rejectionLine('old1', old)}\n`);
  const approval = permission(sessionId, 'rm x', { transcript_path: file });

  const later = new Date(T + 3_600_000).toISOString();
  fs.appendFileSync(file, `${toolUseLine('new1', 'rm x', later)}\n${rejectionLine('new1', later)}\n`);
  const result = send(sessionId, 'Notification', { transcript_path: file, message: 'idle' });

  assert.deepEqual(result.resolved.map((row) => row.id), [approval.id]);
  assert.equal(stored(approval.id).status, 'rejected');
  assert.equal(stored(approval.id).resolvedBy, 'terminal');
});
