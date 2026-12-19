import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { openCodeStore } from './opencodeStore.js';

// Fixture: only the legacy columns that are actually read by the legacy adapter.
function createLegacySchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE session (
      id TEXT PRIMARY KEY,
      title TEXT,
      directory TEXT,
      time_created INTEGER,
      time_updated INTEGER,
      time_archived INTEGER,
      tokens_input INTEGER,
      tokens_output INTEGER,
      model TEXT
    );
    CREATE TABLE message (
      id TEXT PRIMARY KEY,
      session_id TEXT,
      time_created INTEGER,
      data TEXT
    );
    CREATE TABLE part (
      id TEXT PRIMARY KEY,
      message_id TEXT,
      session_id TEXT,
      time_created INTEGER,
      data TEXT
    );
  `);
}

function insertSession(db: DatabaseSync, s: {
  id: string;
  title?: string;
  directory?: string;
  time_created?: number;
  time_updated?: number;
  time_archived?: number | null;
}): void {
  db.prepare(`
    INSERT INTO session (id, title, directory, time_created, time_updated, time_archived, tokens_input, tokens_output, model)
    VALUES (?, ?, ?, ?, ?, ?, 0, 0, '')
  `).run(s.id, s.title ?? '', s.directory ?? '', s.time_created ?? 0, s.time_updated ?? 0, s.time_archived ?? null);
}

function insertMessage(db: DatabaseSync, id: string, sessionId: string, timeCreated: number, data: unknown): void {
  db.prepare(`INSERT INTO message (id, session_id, time_created, data) VALUES (?, ?, ?, ?)`)
    .run(id, sessionId, timeCreated, JSON.stringify(data));
}

function insertPart(db: DatabaseSync, id: string, messageId: string, sessionId: string, timeCreated: number, data: unknown): void {
  db.prepare(`INSERT INTO part (id, message_id, session_id, time_created, data) VALUES (?, ?, ?, ?, ?)`)
    .run(id, messageId, sessionId, timeCreated, JSON.stringify(data));
}

function inMemoryDb(): DatabaseSync {
  return new DatabaseSync(':memory:');
}

test('a database with no tables gives [] from both methods', () => {
  const store = openCodeStore(inMemoryDb());
  assert.deepEqual(store.sessions({ includeArchived: false }), []);
  assert.deepEqual(store.sessions({ includeArchived: true }), []);
  assert.deepEqual(store.messages('ses_1'), []);
});

test('sessions are ordered by time_updated desc, limited, and archived is filtered', () => {
  const db = inMemoryDb();
  createLegacySchema(db);
  insertSession(db, { id: 's1', time_updated: 100 });
  insertSession(db, { id: 's2', time_updated: 300 });
  insertSession(db, { id: 's3', time_updated: 200, time_archived: 999 });
  insertSession(db, { id: 's4', time_updated: 50 });

  const store = openCodeStore(db);

  const active = store.sessions({ includeArchived: false });
  assert.deepEqual(active.map((s) => s.id), ['s2', 's1', 's4']);

  const limited = store.sessions({ limit: 2, includeArchived: false });
  assert.deepEqual(limited.map((s) => s.id), ['s2', 's1']);

  const all = store.sessions({ includeArchived: true });
  assert.deepEqual(all.map((s) => s.id), ['s2', 's3', 's1', 's4']);
});

test('user and assistant text is joined from parts in time_created order', () => {
  const db = inMemoryDb();
  createLegacySchema(db);
  insertMessage(db, 'm1', 'ses_1', 100, { role: 'user' });
  insertMessage(db, 'm2', 'ses_1', 200, { role: 'assistant' });
  // Parts of the two messages are interleaved in time.
  insertPart(db, 'p1', 'm1', 'ses_1', 110, { type: 'text', text: ' first ' });
  insertPart(db, 'p2', 'm2', 'ses_1', 120, { type: 'text', text: ' a ' });
  insertPart(db, 'p3', 'm1', 'ses_1', 130, { type: 'text', text: 'second' });
  insertPart(db, 'p4', 'm2', 'ses_1', 140, { type: 'text', text: ' b ' });
  insertPart(db, 'p5', 'm1', 'ses_1', 150, { type: 'text', text: '   ' });
  insertPart(db, 'p6', 'm1', 'ses_1', 160, { type: 'tool', text: 'ignored' });
  insertPart(db, 'p7', 'm2', 'ses_1', 170, { type: 'text', text: 'c' });

  const messages = openCodeStore(db).messages('ses_1');
  assert.deepEqual(messages.map((m) => [m.role, m.content]), [
    ['user', 'first\nsecond'],
    ['assistant', 'a\nb\nc']
  ]);
});

test('messages of another session are not returned and messages are ordered by time_created', () => {
  const db = inMemoryDb();
  createLegacySchema(db);
  insertMessage(db, 'm1', 'ses_1', 300, { role: 'user' });
  insertMessage(db, 'm2', 'ses_1', 100, { role: 'user' });
  insertMessage(db, 'm3', 'ses_2', 200, { role: 'user' });
  insertPart(db, 'p1', 'm1', 'ses_1', 310, { type: 'text', text: 'late' });
  insertPart(db, 'p2', 'm2', 'ses_1', 110, { type: 'text', text: 'early' });
  insertPart(db, 'p3', 'm3', 'ses_2', 210, { type: 'text', text: 'other' });

  const messages = openCodeStore(db).messages('ses_1');
  assert.deepEqual(messages.map((m) => [m.timestamp, m.content]), [
    [100, 'early'],
    [300, 'late']
  ]);
});

test('a tool message gets empty content', () => {
  const db = inMemoryDb();
  createLegacySchema(db);
  insertMessage(db, 'm1', 'ses_1', 100, { role: 'tool', text: 'tool output' });
  insertPart(db, 'p1', 'm1', 'ses_1', 110, { type: 'text', text: 'should be ignored' });

  const messages = openCodeStore(db).messages('ses_1');
  assert.equal(messages.length, 1);
  assert.equal(messages[0].role, 'tool');
  assert.equal(messages[0].content, '');
});

test('malformed message JSON gives role unknown and empty content; malformed part JSON is skipped', () => {
  const db = inMemoryDb();
  createLegacySchema(db);
  insertMessage(db, 'm1', 'ses_1', 100, { role: 'user' });
  db.prepare(`INSERT INTO message (id, session_id, time_created, data) VALUES (?, ?, ?, ?)`)
    .run('m2', 'ses_1', 200, '{not json');
  insertPart(db, 'p1', 'm1', 'ses_1', 110, { type: 'text', text: 'hello' });
  insertPart(db, 'p2', 'm1', 'ses_1', 120, { type: 'text', text: 'world' });
  db.prepare(`INSERT INTO part (id, message_id, session_id, time_created, data) VALUES (?, ?, ?, ?, ?)`)
    .run('p3', 'm1', 'ses_1', 130, '{bad json');

  const messages = openCodeStore(db).messages('ses_1');
  assert.equal(messages.length, 2);
  assert.deepEqual([messages[0].role, messages[0].content], ['user', 'hello\nworld']);
  assert.deepEqual([messages[1].role, messages[1].content], ['unknown', '']);
});

test('completed is set only for an assistant message with a positive finite time.completed', () => {
  const db = inMemoryDb();
  createLegacySchema(db);
  insertMessage(db, 'm1', 'ses_1', 100, { role: 'assistant', time: { completed: 5000 } });
  insertMessage(db, 'm2', 'ses_1', 200, { role: 'user', time: { completed: 5000 } });
  insertMessage(db, 'm3', 'ses_1', 300, { role: 'assistant', time: { completed: 0 } });
  insertMessage(db, 'm4', 'ses_1', 400, { role: 'assistant', time: { completed: 'not-a-number' } });

  const messages = openCodeStore(db).messages('ses_1');
  assert.deepEqual(messages.map((m) => [m.role, m.completed]), [
    ['assistant', 5000],
    ['user', undefined],
    ['assistant', undefined],
    ['assistant', undefined]
  ]);
});

test('a missing part table still returns messages with empty content', () => {
  const db = inMemoryDb();
  createLegacySchema(db);
  insertMessage(db, 'm1', 'ses_1', 100, { role: 'user' });
  insertMessage(db, 'm2', 'ses_1', 200, { role: 'assistant' });
  db.exec('DROP TABLE part');

  const messages = openCodeStore(db).messages('ses_1');
  assert.deepEqual(messages.map((m) => [m.role, m.content]), [
    ['user', ''],
    ['assistant', '']
  ]);
});
