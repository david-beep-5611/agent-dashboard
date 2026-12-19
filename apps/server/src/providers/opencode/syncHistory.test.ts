import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openCodeStore } from './opencodeStore.js';

// `Database.ts` reads AGENT_MONITOR_DATA_DIR through `serverConfig` at module load,
// so point it at a throwaway directory before importing anything that pulls it in.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-monitor-opencode-sync-'));
process.env.AGENT_MONITOR_DATA_DIR = tmpDir;

const { AppDatabase } = await import('../../db/Database.js');
const { syncOpenCodeHistory } = await import('./syncHistory.js');

const appDb = new AppDatabase();

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ---- v2 fixture (same shape as opencodeStore.test.ts, only the columns the adapter reads) ----

function createV2Schema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE session_v2 (
      id TEXT PRIMARY KEY,
      parent_id TEXT,
      directory TEXT,
      title TEXT,
      model TEXT,
      tokens_input INTEGER,
      tokens_output INTEGER,
      time_created INTEGER,
      time_updated INTEGER,
      time_archived INTEGER,
      time_busy INTEGER,
      time_idle INTEGER,
      idle_outcome TEXT
    );
    CREATE TABLE session_message (
      id TEXT PRIMARY KEY,
      session_id TEXT,
      type TEXT,
      seq INTEGER,
      time_created INTEGER,
      data TEXT
    );
    CREATE TABLE session_part (
      message_id TEXT,
      session_id TEXT,
      ordinal INTEGER,
      type TEXT,
      data TEXT
    );
  `);
}

interface SessionInit {
  id: string;
  parent_id?: string | null;
  time_created: number;
  time_updated?: number;
  time_busy?: number | null;
  time_idle?: number | null;
}

function insertSession(db: DatabaseSync, s: SessionInit): void {
  db.prepare(`
    INSERT INTO session_v2 (id, parent_id, directory, title, model, tokens_input, tokens_output,
                            time_created, time_updated, time_archived, time_busy, time_idle, idle_outcome)
    VALUES (?, ?, '/work', 'title', '{"id":"m"}', 0, 0, ?, ?, NULL, ?, ?, NULL)
  `).run(s.id, s.parent_id ?? null, s.time_created, s.time_updated ?? s.time_created, s.time_busy ?? null, s.time_idle ?? null);
}

function updateSession(db: DatabaseSync, id: string, s: { time_busy?: number | null; time_idle?: number | null }): void {
  db.prepare(`UPDATE session_v2 SET time_busy = ?, time_idle = ? WHERE id = ?`)
    .run(s.time_busy ?? null, s.time_idle ?? null, id);
}

let seq = 0;
function insertMessage(db: DatabaseSync, sessionId: string, type: string, timeCreated: number, data: unknown): string {
  seq += 1;
  const id = `${sessionId}_m${seq}`;
  db.prepare(`INSERT INTO session_message (id, session_id, type, seq, time_created, data) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(id, sessionId, type, seq, timeCreated, JSON.stringify(data));
  return id;
}

function user(db: DatabaseSync, sessionId: string, at: number, text: string): void {
  insertMessage(db, sessionId, 'user', at, { text, time: { created: at } });
}

function assistant(db: DatabaseSync, sessionId: string, at: number, opts: { text?: string; finish?: string; completed?: number | null }): string {
  const content: unknown[] = [{ type: 'reasoning', text: 'thinking' }];
  if (opts.text !== undefined) content.push({ type: 'text', text: opts.text });
  const time: { created: number; completed?: number } = { created: at };
  if (opts.completed !== null && opts.completed !== undefined) time.completed = opts.completed;
  return insertMessage(db, sessionId, 'assistant', at, { content, finish: opts.finish ?? 'stop', time });
}

function idle(db: DatabaseSync, sessionId: string, at: number): void {
  insertMessage(db, sessionId, 'idle', at, { outcome: 'succeeded', time: { created: at } });
}

function makeSource(db: DatabaseSync, now: () => number) {
  const store = openCodeStore(db, { now });
  const liveIds = new Set<string>();
  return {
    liveIds,
    source: {
      getActiveSessions: () => store.sessions({ includeArchived: true }),
      getSessionMessages: (id: string) => store.messages(id),
      getLiveSessionIds: () => liveIds
    }
  };
}

const minute = 60 * 1000;
const base = Date.now() - 60 * minute;

// The store clock is injected: by default 20 minutes after `base`, so busy fixtures are not stale.
function setup(now: () => number = () => base + 20 * minute) {
  const db = new DatabaseSync(':memory:');
  createV2Schema(db);
  return { db, ...makeSource(db, now) };
}
const iso = (ms: number) => new Date(ms).toISOString();

// ---- tests ----

test('a completed v2 turn gives one finished row with task, result and times', () => {
  const { db, source } = setup();
  const id = 'ses_complete';
  insertSession(db, { id, time_created: base, time_idle: base + 5 * minute });
  user(db, id, base + 1 * minute, 'fix the bug');
  assistant(db, id, base + 2 * minute, { text: 'bug fixed', completed: base + 3 * minute });
  idle(db, id, base + 4 * minute);

  const sync = syncOpenCodeHistory(source, appDb);
  const rows = appDb.listSessionHistory(id);
  assert.equal(rows.length, 1);
  assert.equal(sync.upserted.length, 1);
  assert.equal(rows[0].task, 'fix the bug');
  assert.equal(rows[0].resultSummary, 'bug fixed');
  assert.equal(rows[0].startedAt, iso(base + 1 * minute));
  assert.equal(rows[0].endedAt, iso(base + 3 * minute));
  assert.equal(rows[0].finalStatus, 'finished');
});

test('a turn with several assistant messages uses the text message as result and the last completed time', () => {
  const { db, source } = setup();
  const id = 'ses_multi';
  insertSession(db, { id, time_created: base, time_idle: base + 9 * minute });
  user(db, id, base + 1 * minute, 'do things');
  assistant(db, id, base + 2 * minute, { finish: 'tool-calls', completed: base + 3 * minute });
  assistant(db, id, base + 4 * minute, { text: 'all done', finish: 'stop', completed: base + 5 * minute });
  idle(db, id, base + 6 * minute);

  syncOpenCodeHistory(source, appDb);
  const rows = appDb.listSessionHistory(id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].resultSummary, 'all done');
  assert.equal(rows[0].endedAt, iso(base + 5 * minute));
});

test('a turn whose assistant messages have no text keeps the task and has no result', () => {
  const { db, source } = setup();
  const id = 'ses_notext';
  insertSession(db, { id, time_created: base, time_idle: base + 9 * minute });
  user(db, id, base + 1 * minute, 'silent task');
  assistant(db, id, base + 2 * minute, { finish: 'tool-calls', completed: base + 3 * minute });
  assistant(db, id, base + 4 * minute, { finish: 'stop', completed: base + 5 * minute });
  idle(db, id, base + 6 * minute);

  syncOpenCodeHistory(source, appDb);
  const rows = appDb.listSessionHistory(id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].task, 'silent task');
  assert.equal(rows[0].resultSummary, undefined);
});

test('two turns in one session give two rows', () => {
  const { db, source } = setup();
  const id = 'ses_two';
  insertSession(db, { id, time_created: base, time_idle: base + 20 * minute });
  user(db, id, base + 1 * minute, 'first task');
  assistant(db, id, base + 2 * minute, { text: 'first result', completed: base + 3 * minute });
  idle(db, id, base + 4 * minute);
  user(db, id, base + 10 * minute, 'second task');
  assistant(db, id, base + 11 * minute, { text: 'second result', completed: base + 12 * minute });
  idle(db, id, base + 13 * minute);

  syncOpenCodeHistory(source, appDb);
  const rows = appDb.listSessionHistory(id);
  assert.deepEqual(rows.map((r) => [r.task, r.resultSummary]), [
    ['first task', 'first result'],
    ['second task', 'second result']
  ]);
});

test('system and synthetic messages after the last assistant message do not hide the turn', () => {
  const { db, source } = setup();
  const id = 'ses_trailing_meta';
  insertSession(db, { id, time_created: base, time_idle: base + 9 * minute });
  user(db, id, base + 1 * minute, 'task with notices');
  assistant(db, id, base + 2 * minute, { text: 'result', completed: base + 3 * minute });
  insertMessage(db, id, 'system', base + 4 * minute, { text: 'notice', time: { created: base + 4 * minute } });
  insertMessage(db, id, 'synthetic', base + 5 * minute, { text: 'injected', time: { created: base + 5 * minute } });

  syncOpenCodeHistory(source, appDb);
  const rows = appDb.listSessionHistory(id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].resultSummary, 'result');
  assert.equal(rows[0].endedAt, iso(base + 3 * minute));
});

test('a busy session does not record its open turn, even when not live; the next sync after idle does', () => {
  const { db, source, liveIds } = setup();
  const id = 'ses_busy_open';
  insertSession(db, { id, time_created: base, time_busy: base + 1 * minute });
  user(db, id, base + 1 * minute, 'long task');
  assistant(db, id, base + 2 * minute, { finish: 'tool-calls' });
  assert.equal(liveIds.size, 0);

  syncOpenCodeHistory(source, appDb);
  assert.equal(appDb.listSessionHistory(id).length, 0);

  // The turn finishes and the session goes idle.
  assistant(db, id, base + 3 * minute, { text: 'finished it', completed: base + 4 * minute });
  idle(db, id, base + 5 * minute);
  updateSession(db, id, { time_busy: base + 1 * minute, time_idle: base + 5 * minute });

  syncOpenCodeHistory(source, appDb);
  const rows = appDb.listSessionHistory(id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].resultSummary, 'finished it');
  assert.equal(rows[0].endedAt, iso(base + 4 * minute));
});

test('a busy open turn ending in a completed tool-calls message is not recorded, an earlier turn is', () => {
  const { db, source } = setup();
  const id = 'ses_busy_toolcalls';
  insertSession(db, { id, time_created: base, time_busy: base + 10 * minute });
  user(db, id, base + 1 * minute, 'earlier task');
  assistant(db, id, base + 2 * minute, { text: 'earlier result', completed: base + 3 * minute });
  idle(db, id, base + 4 * minute);
  user(db, id, base + 10 * minute, 'running task');
  assistant(db, id, base + 11 * minute, { text: 'partial', finish: 'tool-calls', completed: base + 12 * minute });

  syncOpenCodeHistory(source, appDb);
  const rows = appDb.listSessionHistory(id);
  assert.deepEqual(rows.map((r) => [r.task, r.resultSummary]), [['earlier task', 'earlier result']]);
});

test('a stale-busy session (service crashed mid-turn) records its trailing turn', () => {
  const { db, source } = setup(() => base + 40 * minute);
  const id = 'ses_stale_busy';
  insertSession(db, { id, time_created: base, time_busy: base + 1 * minute });
  user(db, id, base + 1 * minute, 'crashed task');
  assistant(db, id, base + 2 * minute, { finish: 'tool-calls' });

  assert.equal(source.getActiveSessions()[0].activity?.busy, false);
  syncOpenCodeHistory(source, appDb);
  const rows = appDb.listSessionHistory(id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].task, 'crashed task');
});

test('a session that is neither live nor busy records its trailing user turn', () => {
  const { db, source } = setup();
  const id = 'ses_trailing_user';
  insertSession(db, { id, time_created: base, time_idle: base + 5 * minute });
  user(db, id, base + 1 * minute, 'unanswered question');

  syncOpenCodeHistory(source, appDb);
  const rows = appDb.listSessionHistory(id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].task, 'unanswered question');
  assert.equal(rows[0].resultSummary, undefined);
});

test('syncing twice writes no duplicate rows and the second run upserts nothing', () => {
  const { db, source } = setup();
  const id = 'ses_twice';
  insertSession(db, { id, time_created: base, time_idle: base + 9 * minute });
  user(db, id, base + 1 * minute, 'once only');
  assistant(db, id, base + 2 * minute, { text: 'result', completed: base + 3 * minute });
  idle(db, id, base + 4 * minute);

  const first = syncOpenCodeHistory(source, appDb);
  assert.equal(first.upserted.length, 1);
  const second = syncOpenCodeHistory(source, appDb);
  assert.equal(second.upserted.length, 0);
  assert.equal(appDb.listSessionHistory(id).length, 1);
});

test('a rescan without assistant text keeps the stored result', () => {
  const { db, source, liveIds } = setup();
  const id = 'ses_keep';
  insertSession(db, { id, time_created: base, time_idle: base + 9 * minute });
  user(db, id, base + 1 * minute, 'keep my result');
  const messageId = assistant(db, id, base + 2 * minute, { text: 'precious result', completed: base + 3 * minute });
  idle(db, id, base + 4 * minute);

  syncOpenCodeHistory(source, appDb);
  assert.equal(appDb.listSessionHistory(id)[0].resultSummary, 'precious result');

  // The text disappears from the message; a live session is rescanned on every sync.
  db.prepare(`UPDATE session_message SET data = ? WHERE id = ?`).run(JSON.stringify({
    content: [{ type: 'reasoning', text: 'thinking' }],
    finish: 'stop',
    time: { created: base + 2 * minute, completed: base + 3 * minute }
  }), messageId);
  liveIds.add(id);

  const sync = syncOpenCodeHistory(source, appDb);
  const rows = appDb.listSessionHistory(id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].resultSummary, 'precious result');
  assert.equal(sync.upserted.length, 0);
});

test('a subagent session gets no rows', () => {
  const { db, source } = setup();
  const parent = 'ses_parent';
  const child = 'ses_child';
  insertSession(db, { id: parent, time_created: base, time_idle: base + 9 * minute });
  insertSession(db, { id: child, parent_id: parent, time_created: base, time_idle: base + 9 * minute });
  user(db, child, base + 1 * minute, 'subagent task');
  assistant(db, child, base + 2 * minute, { text: 'subagent result', completed: base + 3 * minute });

  syncOpenCodeHistory(source, appDb);
  assert.equal(appDb.listSessionHistory(child).length, 0);
});

// ---- failed turns ----

function idleWith(db: DatabaseSync, sessionId: string, at: number, data: Record<string, unknown>): void {
  insertMessage(db, sessionId, 'idle', at, { time: { created: at }, ...data });
}

test('a failed turn without reply text is an error row whose result is the error text, with an error event', () => {
  const { db, source } = setup();
  const id = 'ses_failed_noreply';
  insertSession(db, { id, time_created: base, time_idle: base + 5 * minute });
  user(db, id, base + 1 * minute, 'do it');
  assistant(db, id, base + 2 * minute, { completed: base + 3 * minute, finish: 'error' });
  idleWith(db, id, base + 4 * minute, { outcome: 'failed', error: { message: 'quota exhausted' } });

  syncOpenCodeHistory(source, appDb);
  const [row] = appDb.listSessionHistory(id);
  assert.equal(row.finalStatus, 'error');
  assert.equal(row.resultSummary, 'quota exhausted');
  const finalEvent = appDb.listEventsForHistory(row).find((event) => event.type === 'error' || event.type === 'finished');
  assert.equal(finalEvent?.type, 'error');
});

test('a failed turn with reply text keeps the reply text as its result', () => {
  const { db, source } = setup();
  const id = 'ses_failed_reply';
  insertSession(db, { id, time_created: base, time_idle: base + 5 * minute });
  user(db, id, base + 1 * minute, 'do it');
  assistant(db, id, base + 2 * minute, { text: 'half done', completed: base + 3 * minute });
  idleWith(db, id, base + 4 * minute, { outcome: 'failed', error: { message: 'boom' } });

  syncOpenCodeHistory(source, appDb);
  const [row] = appDb.listSessionHistory(id);
  assert.equal(row.finalStatus, 'error');
  assert.equal(row.resultSummary, 'half done');
});

test('an interrupted turn stays finished', () => {
  const { db, source } = setup();
  const id = 'ses_interrupted';
  insertSession(db, { id, time_created: base, time_idle: base + 5 * minute });
  user(db, id, base + 1 * minute, 'do it');
  assistant(db, id, base + 2 * minute, { text: 'stopped early', completed: base + 3 * minute });
  idleWith(db, id, base + 4 * minute, { outcome: 'interrupted' });

  syncOpenCodeHistory(source, appDb);
  const [row] = appDb.listSessionHistory(id);
  assert.equal(row.finalStatus, 'finished');
});

test('a row first synced as finished becomes error when the failed idle appears and the session is rescanned', () => {
  const { db, source } = setup();
  const id = 'ses_flip';
  insertSession(db, { id, time_created: base, time_idle: base + 5 * minute });
  user(db, id, base + 1 * minute, 'do it');
  assistant(db, id, base + 2 * minute, { text: 'reply', completed: base + 3 * minute });
  syncOpenCodeHistory(source, appDb);
  assert.equal(appDb.listSessionHistory(id)[0].finalStatus, 'finished');

  idleWith(db, id, base + 6 * minute, { outcome: 'failed', error: 'late failure' });
  updateSession(db, id, { time_idle: base + 6 * minute });
  const sync = syncOpenCodeHistory(source, appDb);
  const rows = appDb.listSessionHistory(id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].finalStatus, 'error');
  assert.equal(rows[0].resultSummary, 'reply');
  assert.equal(sync.upserted.length, 1);
});

test('a trailing failed turn of a dead session is recorded as error', () => {
  const { db, source } = setup();
  const id = 'ses_trailing_failed';
  insertSession(db, { id, time_created: base, time_idle: base + 5 * minute });
  user(db, id, base + 1 * minute, 'do it');
  assistant(db, id, base + 2 * minute, { finish: 'error' });
  idleWith(db, id, base + 4 * minute, { outcome: 'failed', error: { message: 'died' } });

  syncOpenCodeHistory(source, appDb);
  const [row] = appDb.listSessionHistory(id);
  assert.equal(row.finalStatus, 'error');
  assert.equal(row.resultSummary, 'died');
});
