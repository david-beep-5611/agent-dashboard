import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

// `Database.ts` reads AGENT_MONITOR_DATA_DIR through `serverConfig` at module load,
// so point it at a throwaway directory before importing anything that pulls it in.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-monitor-outcomes-'));
process.env.AGENT_MONITOR_DATA_DIR = tmpDir;

// A database written by an older build: approval_requests has no resolved_by column.
const OLD_ROW_ID = 'old-row-1';
{
  const old = new DatabaseSync(path.join(tmpDir, 'agent-monitor.sqlite'));
  old.exec(`
    CREATE TABLE approval_requests (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      summary TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      resolved_at TEXT
    );
  `);
  old.prepare(`
    INSERT INTO approval_requests (id, agent_id, provider, tool_name, summary, payload_json, status, created_at, resolved_at)
    VALUES (?, 'claude:old', 'claude', 'Bash', 'ls', '{}', 'approved', ?, ?)
  `).run(OLD_ROW_ID, new Date().toISOString(), new Date().toISOString());
  old.close();
}

const { StateStore, eventFromHook } = await import('./StateStore.js');
const { AppDatabase } = await import('../db/Database.js');
const { claudeHookResponse } = await import('../http/claudeDecision.js');

const db = new AppDatabase();
const store = new StateStore(db);

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function permission(sessionId: string) {
  const event = eventFromHook('claude', {
    hook_event_name: 'PermissionRequest',
    session_id: sessionId,
    cwd: '/tmp/project',
    tool_name: 'Bash',
    tool_input: { command: 'ls' }
  });
  const result = store.applyEvent(event);
  assert.ok(result.approval, 'PermissionRequest must create an approval');
  return { approval: result.approval, agentId: result.agent.id };
}

test('opening a database without resolved_by adds the column and old rows have no resolvedBy', () => {
  const raw = new DatabaseSync(path.join(tmpDir, 'agent-monitor.sqlite'));
  const columns = raw.prepare('PRAGMA table_info(approval_requests)').all() as Array<{ name: string }>;
  raw.close();
  assert.ok(columns.some((column) => column.name === 'resolved_by'));

  const row = db.getApproval(OLD_ROW_ID);
  assert.ok(row);
  assert.equal(row.status, 'approved');
  assert.equal('resolvedBy' in row, false);
});

const outcomes = [
  ['approved', 'dashboard'],
  ['approved', 'auto-approve'],
  ['answered_in_terminal', 'terminal']
] as const;
for (const [status, resolvedBy] of outcomes) {
  test(`a ${status} row by ${resolvedBy} keeps resolvedBy after a reload`, () => {
    const { approval } = permission(randomUUID());
    const resolved = store.resolveApproval(approval.id, status, resolvedBy);
    assert.equal(resolved?.status, status);
    assert.equal(resolved?.resolvedBy, resolvedBy);

    const reloaded = new AppDatabase().getApproval(approval.id);
    assert.equal(reloaded?.status, status);
    assert.equal(reloaded?.resolvedBy, resolvedBy);
  });
}

test('getApproval returns rows of any status and undefined for an unknown id', () => {
  const { approval } = permission(randomUUID());
  assert.equal(db.getApproval(approval.id)?.status, 'pending');
  store.resolveApproval(approval.id, 'rejected', 'dashboard');
  assert.equal(db.getApproval(approval.id)?.status, 'rejected');
  assert.equal(db.getApproval('no-such-approval'), undefined);
});

test('an expiry via resolveApproval leaves resolvedBy unset', () => {
  const { approval } = permission(randomUUID());
  const expired = store.resolveApproval(approval.id, 'expired');
  assert.equal(expired?.status, 'expired');
  assert.equal('resolvedBy' in (expired ?? {}), false);
  const reloaded = db.getApproval(approval.id);
  assert.equal(reloaded?.status, 'expired');
  assert.equal('resolvedBy' in (reloaded ?? {}), false);
});

test('a held waiter resolves with the row that carries resolvedBy, and the hook response follows the rule', async () => {
  const dashboard = permission(randomUUID());
  const held = store.waitForApproval(dashboard.approval.id, 0);
  store.resolveApproval(dashboard.approval.id, 'approved', 'dashboard');
  const approved = await held;
  assert.equal(approved?.resolvedBy, 'dashboard');
  assert.deepEqual(claudeHookResponse(approved), {
    hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } }
  });

  const terminal = permission(randomUUID());
  const heldTerminal = store.waitForApproval(terminal.approval.id, 0);
  store.resolveApproval(terminal.approval.id, 'answered_in_terminal', 'terminal');
  const answered = await heldTerminal;
  assert.equal(answered?.status, 'answered_in_terminal');
  assert.equal(answered?.resolvedBy, 'terminal');
  assert.deepEqual(claudeHookResponse(answered), { ok: true });

  const closed = permission(randomUUID());
  const heldClosed = store.waitForApproval(closed.approval.id, 0);
  store.resolveApproval(closed.approval.id, 'expired');
  assert.deepEqual(claudeHookResponse(await heldClosed), { ok: true });
});

test('after answered_in_terminal a card with no other pending rows is idle', () => {
  const { approval, agentId } = permission(randomUUID());
  assert.equal(store.snapshot().agents.find((agent) => agent.id === agentId)?.status, 'waiting_approval');
  store.resolveApproval(approval.id, 'answered_in_terminal', 'terminal');
  // An idle card without a pid is not in the snapshot, so read the stored row.
  const card = db.listAgents().find((agent) => agent.id === agentId);
  assert.equal(card?.status, 'idle');
  assert.equal(card?.waitingFor, undefined);
});

test('a row stored with an unknown resolved_by reads back without resolvedBy', () => {
  const { approval } = permission(randomUUID());
  db.upsertApproval({ ...approval, status: 'approved', resolvedAt: new Date().toISOString(), resolvedBy: 'bogus' as never });

  const row = db.getApproval(approval.id);
  assert.ok(row);
  assert.equal(row.status, 'approved');
  assert.equal('resolvedBy' in row, false);
});
