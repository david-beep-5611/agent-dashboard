import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { AgentStatus } from '@agent-monitor/shared';

// `Database.ts` reads AGENT_MONITOR_DATA_DIR through `serverConfig` at module load,
// so point it at a throwaway directory before importing anything that pulls it in.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-monitor-claude-discovery-'));
process.env.AGENT_MONITOR_DATA_DIR = tmpDir;

const { StateStore, eventFromHook } = await import('./StateStore.js');
const { AppDatabase } = await import('../db/Database.js');

const db = new AppDatabase();
const store = new StateStore(db);

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// A CLI-shaped discovery row, as `claude agents` reports it: running, no approval info.
function discoveryRow(base: AgentStatus, overrides: Partial<AgentStatus> = {}): AgentStatus {
  return {
    id: base.id,
    provider: 'claude',
    providerInstanceId: base.providerInstanceId,
    name: base.name,
    status: 'running',
    cwd: base.cwd,
    updatedAt: new Date().toISOString(),
    ...overrides
  };
}

function permissionRequest(sessionId: string) {
  const { approval, agent } = store.applyEvent(eventFromHook('claude', {
    hook_event_name: 'PermissionRequest',
    session_id: sessionId,
    cwd: '/tmp/project',
    tool_name: 'Bash',
    tool_input: { command: 'ls' }
  }));
  assert.ok(approval);
  assert.equal(agent.status, 'waiting_approval');
  return { approval, agent };
}

test('a discovery poll does not flip a Claude card with a pending approval to running', () => {
  const { approval, agent } = permissionRequest(randomUUID());

  const merged = store.upsertDiscovered(discoveryRow(agent));

  assert.equal(merged.agent.status, 'waiting_approval');
  assert.equal(merged.agent.approval?.id, approval.id);
  assert.equal(merged.agent.waitingFor, approval.summary);
  assert.equal(db.listAgents().find((item) => item.id === agent.id)?.status, 'waiting_approval');
});

test('after the approval is resolved, the next discovery merge applies the discovery status', () => {
  const { approval, agent } = permissionRequest(randomUUID());
  store.resolveApproval(approval.id, 'rejected');
  assert.equal(db.listAgents().find((item) => item.id === agent.id)?.status, 'idle');

  const merged = store.upsertDiscovered(discoveryRow(agent, { status: 'running' }));

  assert.equal(merged.agent.status, 'running');
});

test('a Claude discovery row for an agent with no pending approval keeps the discovery status', () => {
  const merged = store.upsertDiscovered({
    id: 'claude-plain',
    provider: 'claude',
    providerInstanceId: randomUUID(),
    name: 'Claude plain',
    status: 'running',
    updatedAt: new Date().toISOString()
  });
  assert.equal(merged.agent.status, 'running');
});

test('Codex regression: a hook-sourced running card is kept over a stale process-sourced row', () => {
  const sessionId = randomUUID();
  const event = eventFromHook('codex', {
    hook_event_name: 'UserPromptSubmit',
    session_id: sessionId,
    cwd: '/tmp/project',
    prompt: 'do the thing'
  });
  const { agent } = store.applyEvent(event);
  assert.equal(agent.status, 'running');
  assert.equal(agent.metadata?.statusSource, 'hook');

  const merged = store.upsertDiscovered({
    id: agent.id,
    provider: 'codex',
    providerInstanceId: sessionId,
    name: agent.name,
    status: 'idle',
    updatedAt: new Date(Date.now() - 60_000).toISOString(),
    metadata: { statusSource: 'process' }
  });

  assert.equal(merged.agent.status, 'running');
  assert.equal(merged.agent.metadata?.statusSource, 'hook');
});
