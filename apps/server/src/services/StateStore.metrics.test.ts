import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentStatus, SessionMetrics } from '@agent-monitor/shared';

// `Database.ts` reads AGENT_MONITOR_DATA_DIR through `serverConfig` at module load,
// so point it at a throwaway directory before importing anything that pulls it in.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-monitor-state-metrics-'));
process.env.AGENT_MONITOR_DATA_DIR = tmpDir;

const { StateStore } = await import('./StateStore.js');
const { AppDatabase } = await import('../db/Database.js');

const T = Date.parse('2026-01-01T00:00:00.000Z');

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function claude(id: string, overrides: Partial<AgentStatus> = {}): AgentStatus {
  return {
    id,
    provider: 'claude',
    providerInstanceId: `session-${id}`,
    name: `Claude ${id}`,
    status: 'running',
    updatedAt: iso(T),
    ...overrides
  };
}

const first: SessionMetrics = { responses: 2, ttftMs: 1500, outTokensPerSec: 21.4, approximate: true };
const second: SessionMetrics = { responses: 3, ttftMs: 1200, outTokensPerSec: 25, approximate: true };

const db = new AppDatabase();
const store = new StateStore(db);

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('a discovery row without metrics keeps the metrics stored before', () => {
  store.upsertDiscovered(claude('m1', { metrics: first }));
  const result = store.upsertDiscovered(claude('m1', { metrics: undefined, updatedAt: iso(T + 1000) }));
  assert.deepEqual(result.agent.metrics, first);
  assert.equal(result.changed, false);
});

test('a row with different metrics replaces them and counts as changed', () => {
  store.upsertDiscovered(claude('m2', { metrics: first }));
  const result = store.upsertDiscovered(claude('m2', { metrics: second, updatedAt: iso(T + 1000) }));
  assert.deepEqual(result.agent.metrics, second);
  assert.equal(result.changed, true);
});

test('the same metrics again is not a change when nothing else differs', () => {
  store.upsertDiscovered(claude('m3', { metrics: first }));
  const result = store.upsertDiscovered(claude('m3', { metrics: { ...first }, updatedAt: iso(T + 1000) }));
  assert.equal(result.changed, false);
  assert.deepEqual(result.agent.metrics, first);
});

test('a hook event keeps the metrics of the agent', () => {
  store.upsertDiscovered(claude('m4', { metrics: first }));
  const result = store.applyEvent({
    agentId: 'm4',
    provider: 'claude',
    providerInstanceId: 'session-m4',
    type: 'started',
    ts: iso(T + 2000),
    payload: { prompt: 'go' }
  });
  assert.equal(result.agent.status, 'running');
  assert.deepEqual(result.agent.metrics, first);
});
