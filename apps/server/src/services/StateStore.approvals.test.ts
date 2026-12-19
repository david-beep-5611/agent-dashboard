import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

// `Database.ts` reads AGENT_MONITOR_DATA_DIR through `serverConfig` at module load,
// so point it at a throwaway directory before importing anything that pulls it in.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-monitor-approvals-'));
process.env.AGENT_MONITOR_DATA_DIR = tmpDir;

const { StateStore, eventFromHook } = await import('./StateStore.js');
const { AppDatabase } = await import('../db/Database.js');

const db = new AppDatabase();
const store = new StateStore(db);

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// A Claude PermissionRequest exactly as the hook forwarder posts it.
function permissionRequest(sessionId = randomUUID()) {
  const { approval, agent } = store.applyEvent(eventFromHook('claude', {
    hook_event_name: 'PermissionRequest',
    session_id: sessionId,
    cwd: '/tmp/project',
    tool_name: 'Bash',
    tool_input: { command: 'ls' }
  }));
  assert.ok(approval, 'PermissionRequest must create an approval');
  assert.equal(agent.status, 'waiting_approval');
  return { approval, agentId: agent.id };
}

function pendingIds(): string[] {
  return db.listApprovals().map((approval) => approval.id);
}

function agentStatus(id: string) {
  return store.snapshot().agents.find((agent) => agent.id === id)?.status;
}

test('a held Claude approval survives a discovery poll that does not see its session', async () => {
  const { approval, agentId } = permissionRequest();
  const decision = store.waitForApproval(approval.id, 60_000);

  // Discovery found no CLI row for this session (claude not on PATH, cached CLI
  // failure, or a session `claude agents` does not list): seenIds lacks it.
  store.markProviderMissing('claude', new Set());
  store.markProviderMissing('claude', new Set());

  assert.ok(pendingIds().includes(approval.id), 'approval must stay pending');
  assert.equal(agentStatus(agentId), 'waiting_approval');

  store.resolveApproval(approval.id, 'approved');
  assert.equal((await decision)?.status, 'approved');
});

test('a held approval can still be rejected after unseen discovery polls', async () => {
  const { approval } = permissionRequest();
  const decision = store.waitForApproval(approval.id, 60_000);
  store.markProviderMissing('claude', new Set());
  store.resolveApproval(approval.id, 'rejected');
  assert.equal((await decision)?.status, 'rejected');
});

test('a held approval still expires on its own timeout', async () => {
  const { approval, agentId } = permissionRequest();
  const decision = store.waitForApproval(approval.id, 50);
  store.markProviderMissing('claude', new Set());
  assert.equal((await decision)?.status, 'expired');
  assert.ok(!pendingIds().includes(approval.id));
  // Once nothing holds the session, the next unseen poll parks it as idle.
  store.markProviderMissing('claude', new Set());
  assert.equal(agentStatus(agentId), undefined, 'idle agents are not listed');
  assert.equal(db.listAgents().find((agent) => agent.id === agentId)?.status, 'idle');
});

test('when the hook connection closes, the unseen session is expired and parked idle', async () => {
  const { approval, agentId } = permissionRequest();
  const decision = store.waitForApproval(approval.id, 60_000);
  store.markProviderMissing('claude', new Set());
  // router.ts expireOnClose: the forwarder died with its Claude session.
  store.resolveApproval(approval.id, 'expired');
  assert.equal((await decision)?.status, 'expired');
  store.markProviderMissing('claude', new Set());
  assert.equal(db.listAgents().find((agent) => agent.id === agentId)?.status, 'idle');
});

test('an approval nobody is waiting on is still expired when its session vanishes', () => {
  const { approval, agentId } = permissionRequest();
  store.markProviderMissing('claude', new Set());
  assert.ok(!pendingIds().includes(approval.id), 'unheld approval must expire');
  assert.equal(db.listAgents().find((agent) => agent.id === agentId)?.status, 'idle');
});
