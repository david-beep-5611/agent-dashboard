import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { TaskHistory } from '@agent-monitor/shared';
import { startServer, snapshot, waitFor, type RunningServer } from './harness.js';

// End to end: a seeded OpenCode v2 database under $HOME is found by the real
// server, the discovery poll runs the history sync, and the HTTP snapshot
// shows the result.

const idA = 'ses_v2_sys_a';
const idB = 'ses_v2_sys_b';
const idC = 'ses_v2_sys_c';

let server: RunningServer;
let baseUrl: string;

async function seedV2Database(homeDir: string): Promise<void> {
  const dir = join(homeDir, '.local', 'share', 'opencode');
  await mkdir(dir, { recursive: true });

  const db = new DatabaseSync(join(dir, 'opencode.db'));
  try {
    db.exec(`
      CREATE TABLE session_v2 (
        id TEXT PRIMARY KEY,
        parent_id TEXT,
        directory TEXT NOT NULL,
        title TEXT,
        model TEXT,
        tokens_input INTEGER,
        tokens_output INTEGER,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        time_archived INTEGER,
        time_busy INTEGER,
        time_idle INTEGER,
        idle_outcome TEXT
      );
      CREATE TABLE session_message (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        type TEXT NOT NULL,
        seq INTEGER NOT NULL,
        time_created INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      CREATE TABLE session_part (
        id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        type TEXT NOT NULL,
        data TEXT NOT NULL
      );
    `);

    const insertSession = db.prepare(
      `INSERT INTO session_v2 (id, parent_id, directory, title, model, tokens_input, tokens_output,
         time_created, time_updated, time_archived, time_busy, time_idle, idle_outcome)
       VALUES (?, ?, ?, ?, NULL, 0, 0, ?, ?, NULL, ?, ?, 'succeeded')`
    );
    const insertMessage = db.prepare(
      'INSERT INTO session_message (id, session_id, type, seq, time_created, data) VALUES (?, ?, ?, ?, ?, ?)'
    );

    const now = Date.now();
    const base = now - 30 * 60_000;

    function seedSession(
      id: string,
      parentId: string | null,
      directory: string,
      offsetMs: number,
      task: string,
      assistantContent: unknown[]
    ): void {
      const created = base + offsetMs;
      const busy = created + 1_000;
      const completed = created + 5_000;
      const idle = created + 6_000;
      insertSession.run(id, parentId, directory, null, created, idle, busy, idle);
      insertMessage.run(`${id}_m1`, id, 'user', 1, created + 500, JSON.stringify({ text: task, time: { created: created + 500 } }));
      insertMessage.run(
        `${id}_m2`, id, 'assistant', 2, created + 2_000,
        JSON.stringify({ content: assistantContent, time: { created: created + 2_000, completed }, finish: 'stop' })
      );
      insertMessage.run(`${id}_m3`, id, 'idle', 3, idle, JSON.stringify({ outcome: 'succeeded', time: idle }));
    }

    seedSession(idA, null, '/nonexistent/opencode-v2-a', 0, 'task A', [
      { type: 'reasoning', text: 'r' },
      { type: 'text', text: 'result A' }
    ]);
    seedSession(idB, null, '/nonexistent/opencode-v2-b', 60_000, 'task B', [
      { type: 'tool', id: 'call_b', name: 'bash', state: { status: 'completed' } }
    ]);
    seedSession(idC, idA, '/nonexistent/opencode-v2-a', 120_000, 'task C', [
      { type: 'text', text: 'result C' }
    ]);
  } finally {
    db.close();
  }
}

before(async () => {
  server = await startServer({
    env: { AGENT_MONITOR_DISCOVERY: '1', AGENT_MONITOR_POLL_MS: '200' },
    seedHome: seedV2Database
  });
  baseUrl = server.baseUrl;
});

after(async () => {
  await server.stop();
});

test('v2 sessions reach history through the real discovery poll', async () => {
  const snap = await waitFor(async () => {
    const current = await snapshot(baseUrl, 'provider=opencode');
    const ids = new Set(current.history.map((row) => row.providerInstanceId));
    return ids.has(idA) && ids.has(idB) ? current : undefined;
  }, 15_000);

  const rowsFor = (id: string): TaskHistory[] => snap.history.filter((row) => row.providerInstanceId === id);

  const rowsA = rowsFor(idA);
  assert.equal(rowsA.length, 1);
  assert.equal(rowsA[0].task, 'task A');
  assert.equal(rowsA[0].resultSummary, 'result A');
  assert.equal(rowsA[0].finalStatus, 'finished');

  const rowsB = rowsFor(idB);
  assert.equal(rowsB.length, 1);
  assert.equal(rowsB[0].task, 'task B');
  assert.equal(rowsB[0].resultSummary, undefined);

  // The subagent session never becomes a row or a card of its own. Nothing is
  // asserted about live cards for A or B: the host's real OpenCode processes
  // may add cards.
  assert.equal(rowsFor(idC).length, 0);
  assert.equal(snap.agents.some((agent) => agent.providerInstanceId === idC), false);
});
