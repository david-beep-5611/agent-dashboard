import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentStatus } from '@agent-monitor/shared';

// `Database.ts` reads AGENT_MONITOR_DATA_DIR through `serverConfig` at module load,
// so point it at a throwaway directory before importing anything that pulls it in.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-monitor-state-store-'));
process.env.AGENT_MONITOR_DATA_DIR = tmpDir;

const { StateStore } = await import('./StateStore.js');
const { AppDatabase } = await import('../db/Database.js');

const day = 24 * 60 * 60 * 1000;
const hour = 60 * 60 * 1000;
const T = Date.parse('2026-01-01T00:00:00.000Z');

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function claude(overrides: Partial<AgentStatus> = {}): AgentStatus {
  return {
    id: 'claude-1',
    provider: 'claude',
    providerInstanceId: 'session-1',
    name: 'Claude session-1',
    status: 'running',
    updatedAt: iso(T),
    ...overrides
  };
}

const db = new AppDatabase();
const store = new StateStore(db);

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('discovery keeps the first finishedAt of an already finished Claude session', () => {
  const first = store.upsertDiscovered(claude({
    id: 'a1',
    status: 'finished',
    finishedAt: iso(T),
    updatedAt: iso(T)
  }));
  assert.equal(first.agent.finishedAt, iso(T));

  const restamped = store.upsertDiscovered(claude({
    id: 'a1',
    status: 'finished',
    finishedAt: iso(T + 7 * day),
    updatedAt: iso(T + 7 * day)
  }));
  assert.equal(restamped.agent.finishedAt, iso(T));

  const stored = db.listAgents().find((agent) => agent.id === 'a1');
  assert.equal(stored?.finishedAt, iso(T));
});

test('snapshot with recent=1 drops a long-finished Claude session and lists a recent one', () => {
  const finishedAt = T + 40 * day;
  store.upsertDiscovered(claude({
    id: 'a2',
    status: 'finished',
    finishedAt: iso(finishedAt),
    updatedAt: iso(finishedAt)
  }));
  // Re-stamp like the discovery poll does; the preserved finishedAt keeps the session
  // out of the 12 h window once it is older than that.
  store.upsertDiscovered(claude({
    id: 'a2',
    status: 'finished',
    finishedAt: iso(finishedAt + 7 * day),
    updatedAt: iso(finishedAt + 7 * day)
  }));

  const originalNow = Date.now;
  try {
    Date.now = () => finishedAt + 13 * hour;
    const stale = store.snapshot('', 50, 0, 'all', '', false, true);
    assert.equal(stale.agents.some((agent) => agent.id === 'a2'), false);

    Date.now = () => finishedAt + 1 * hour;
    const recent = store.snapshot('', 50, 0, 'all', '', false, true);
    assert.equal(recent.agents.some((agent) => agent.id === 'a2'), true);
  } finally {
    Date.now = originalNow;
  }
});

test('a running → finished transition takes the new finishedAt', () => {
  store.upsertDiscovered(claude({ id: 'a3', status: 'running', updatedAt: iso(T) }));
  const result = store.upsertDiscovered(claude({
    id: 'a3',
    status: 'finished',
    finishedAt: iso(T + 20 * day),
    updatedAt: iso(T + 20 * day)
  }));
  assert.equal(result.agent.finishedAt, iso(T + 20 * day));
});

test('a finished → running → finished cycle takes the newer finishedAt', () => {
  store.upsertDiscovered(claude({
    id: 'a4',
    status: 'finished',
    finishedAt: iso(T + 20 * day),
    updatedAt: iso(T + 20 * day)
  }));
  store.upsertDiscovered(claude({ id: 'a4', status: 'running', updatedAt: iso(T + 22 * day) }));
  const result = store.upsertDiscovered(claude({
    id: 'a4',
    status: 'finished',
    finishedAt: iso(T + 25 * day),
    updatedAt: iso(T + 25 * day)
  }));
  assert.equal(result.agent.finishedAt, iso(T + 25 * day));
});

test('a terminal session rediscovered without finishedAt drops it and restarts clean', () => {
  store.upsertDiscovered(claude({
    id: 'a5',
    status: 'error',
    finishedAt: iso(T),
    updatedAt: iso(T)
  }));

  // The discovery poll carries no finishedAt for this row; before step 9 the merge
  // cleared the old value, and it must keep doing so rather than keeping it around.
  const cleared = store.upsertDiscovered(claude({
    id: 'a5',
    status: 'error',
    updatedAt: iso(T + 7 * day)
  }));
  assert.equal(cleared.agent.finishedAt, undefined);

  const stored = db.listAgents().find((agent) => agent.id === 'a5');
  assert.equal(stored?.finishedAt, undefined);

  // A later `started` event restarts the agent with no stale finishedAt from T.
  const restarted = store.applyEvent({
    agentId: 'a5',
    provider: 'claude',
    providerInstanceId: 'session-1',
    type: 'started',
    ts: iso(T + 8 * day),
    payload: { prompt: 'restart' }
  });
  assert.equal(restarted.agent.status, 'running');
  assert.equal(restarted.agent.finishedAt, undefined);
});

test('a started event restarting a finished agent drops the old finishedAt and takes the newer one', () => {
  store.upsertDiscovered(claude({
    id: 'b1',
    status: 'finished',
    finishedAt: iso(T),
    updatedAt: iso(T)
  }));

  // The started reducer leaves the old finishedAt in place while the agent is
  // running again; discovery must not mistake that running agent for a terminal
  // one and carry the stale value into the next finish.
  const restarted = store.applyEvent({
    agentId: 'b1',
    provider: 'claude',
    providerInstanceId: 'session-1',
    type: 'started',
    ts: iso(T + hour),
    payload: { prompt: 'restart' }
  });
  assert.equal(restarted.agent.status, 'running');
  assert.equal(restarted.agent.finishedAt, iso(T));

  const result = store.upsertDiscovered(claude({
    id: 'b1',
    status: 'finished',
    finishedAt: iso(T + 1 * day),
    updatedAt: iso(T + 1 * day)
  }));
  assert.equal(result.agent.finishedAt, iso(T + 1 * day));

  const stored = db.listAgents().find((agent) => agent.id === 'b1');
  assert.equal(stored?.finishedAt, iso(T + 1 * day));
});

test('an error discovery keeps the first finishedAt of an already finished session', () => {
  store.upsertDiscovered(claude({
    id: 'b2',
    status: 'finished',
    finishedAt: iso(T),
    updatedAt: iso(T)
  }));

  const result = store.upsertDiscovered(claude({
    id: 'b2',
    status: 'error',
    finishedAt: iso(T + 7 * day),
    updatedAt: iso(T + 7 * day)
  }));
  assert.equal(result.agent.status, 'error');
  assert.equal(result.agent.finishedAt, iso(T));

  const stored = db.listAgents().find((agent) => agent.id === 'b2');
  assert.equal(stored?.status, 'error');
  assert.equal(stored?.finishedAt, iso(T));
});

test('a terminal session rediscovered without finishedAt takes the newly discovered time', () => {
  store.upsertDiscovered(claude({
    id: 'b3',
    status: 'error',
    updatedAt: iso(T)
  }));

  const result = store.upsertDiscovered(claude({
    id: 'b3',
    status: 'error',
    finishedAt: iso(T),
    updatedAt: iso(T)
  }));
  assert.equal(result.agent.finishedAt, iso(T));

  const stored = db.listAgents().find((agent) => agent.id === 'b3');
  assert.equal(stored?.finishedAt, iso(T));
});
