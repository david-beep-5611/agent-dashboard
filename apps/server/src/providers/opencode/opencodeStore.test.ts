import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { OPENCODE_REDETECT_MS, OPENCODE_STALE_BUSY_MS, openCodeStore } from './opencodeStore.js';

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

// ---- v2 adapter ----

// Fixture: only the v2 columns that are read. `withParts: false` leaves out session_part.
function createV2Schema(db: DatabaseSync, opts: { withParts?: boolean; withMessages?: boolean } = {}): void {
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
  `);
  if (opts.withMessages !== false) {
    db.exec(`
      CREATE TABLE session_message (
        id TEXT PRIMARY KEY,
        session_id TEXT,
        type TEXT,
        seq INTEGER,
        time_created INTEGER,
        data TEXT
      );
    `);
  }
  if (opts.withParts !== false) {
    db.exec(`
      CREATE TABLE session_part (
        message_id TEXT,
        session_id TEXT,
        ordinal INTEGER,
        type TEXT,
        data TEXT
      );
    `);
  }
}

interface V2SessionRow {
  id: string;
  parent_id?: string | null;
  directory?: string;
  title?: string | null;
  model?: string | null;
  tokens_input?: number;
  tokens_output?: number;
  time_created?: number;
  time_updated?: number;
  time_archived?: number | null;
  time_busy?: number | null;
  time_idle?: number | null;
  idle_outcome?: string | null;
}

function insertV2Session(db: DatabaseSync, s: V2SessionRow): void {
  db.prepare(`
    INSERT INTO session_v2 (id, parent_id, directory, title, model, tokens_input, tokens_output,
                            time_created, time_updated, time_archived, time_busy, time_idle, idle_outcome)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    s.id,
    s.parent_id ?? null,
    s.directory ?? '/work',
    s.title === undefined ? 'title' : s.title,
    s.model === undefined ? '{"id":"m"}' : s.model,
    s.tokens_input ?? 0,
    s.tokens_output ?? 0,
    s.time_created ?? 0,
    s.time_updated ?? 0,
    s.time_archived ?? null,
    s.time_busy ?? null,
    s.time_idle ?? null,
    s.idle_outcome ?? null
  );
}

function insertV2Message(db: DatabaseSync, id: string, sessionId: string, type: string, seq: number, timeCreated: number, data: unknown): void {
  db.prepare(`INSERT INTO session_message (id, session_id, type, seq, time_created, data) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(id, sessionId, type, seq, timeCreated, typeof data === 'string' ? data : JSON.stringify(data));
}

function insertV2Part(db: DatabaseSync, messageId: string, sessionId: string, ordinal: number, type: string, data: unknown): void {
  db.prepare(`INSERT INTO session_part (message_id, session_id, ordinal, type, data) VALUES (?, ?, ?, ?, ?)`)
    .run(messageId, sessionId, ordinal, type, JSON.stringify(data));
}

test('v2 tables win over a legacy session table that has rows', () => {
  const db = inMemoryDb();
  createLegacySchema(db);
  createV2Schema(db);
  insertSession(db, { id: 'legacy_1', time_updated: 999 });
  insertV2Session(db, { id: 'v2_1', time_updated: 10 });

  const ids = openCodeStore(db).sessions({ includeArchived: false }).map((s) => s.id);
  assert.deepEqual(ids, ['v2_1']);
});

test('session_v2 without session_message is not the v2 adapter', () => {
  const db = inMemoryDb();
  createV2Schema(db, { withMessages: false });
  insertV2Session(db, { id: 'v2_1' });
  assert.deepEqual(openCodeStore(db).sessions({ includeArchived: false }), []);

  const withLegacy = inMemoryDb();
  createLegacySchema(withLegacy);
  createV2Schema(withLegacy, { withMessages: false });
  insertSession(withLegacy, { id: 'legacy_1' });
  insertV2Session(withLegacy, { id: 'v2_1' });
  assert.deepEqual(openCodeStore(withLegacy).sessions({ includeArchived: false }).map((s) => s.id), ['legacy_1']);
});

test('v2 sessions never include subagent sessions, with or without archived', () => {
  const db = inMemoryDb();
  createV2Schema(db);
  insertV2Session(db, { id: 'parent', time_updated: 10 });
  insertV2Session(db, { id: 'child', parent_id: 'parent', time_updated: 20 });
  insertV2Session(db, { id: 'old_child', parent_id: 'parent', time_updated: 30, time_archived: 5 });

  const store = openCodeStore(db);
  assert.deepEqual(store.sessions({ includeArchived: false }).map((s) => s.id), ['parent']);
  assert.deepEqual(store.sessions({ includeArchived: true }).map((s) => s.id), ['parent']);
});

test('v2 archived filter and limit', () => {
  const db = inMemoryDb();
  createV2Schema(db);
  insertV2Session(db, { id: 's1', time_updated: 100 });
  insertV2Session(db, { id: 's2', time_updated: 300 });
  insertV2Session(db, { id: 's3', time_updated: 200, time_archived: 999 });
  insertV2Session(db, { id: 's4', time_updated: 50 });

  const store = openCodeStore(db);
  assert.deepEqual(store.sessions({ includeArchived: false }).map((s) => s.id), ['s2', 's1', 's4']);
  assert.deepEqual(store.sessions({ includeArchived: true }).map((s) => s.id), ['s2', 's3', 's1', 's4']);
  assert.deepEqual(store.sessions({ limit: 2, includeArchived: false }).map((s) => s.id), ['s2', 's1']);
});

test('v2 sessions are ordered by the normalized time, then id', () => {
  const db = inMemoryDb();
  createV2Schema(db);
  insertV2Session(db, { id: 'recent_update', time_updated: 500 });
  insertV2Session(db, { id: 'recent_idle', time_updated: 100, time_idle: 900 });
  insertV2Session(db, { id: 'recent_busy', time_updated: 100, time_busy: 700, time_idle: 600 });
  insertV2Session(db, { id: 'b_tie', time_updated: 50 });
  insertV2Session(db, { id: 'a_tie', time_updated: 50 });

  const sessions = openCodeStore(db).sessions({ includeArchived: false });
  assert.deepEqual(sessions.map((s) => [s.id, s.time_updated]), [
    ['recent_idle', 900],
    ['recent_busy', 700],
    ['recent_update', 500],
    ['a_tie', 50],
    ['b_tie', 50]
  ]);
  // limit is applied after the normalized ordering
  assert.deepEqual(openCodeStore(db).sessions({ limit: 1, includeArchived: false }).map((s) => s.id), ['recent_idle']);
});

test('v2 null title and null model map to empty strings; the rest is copied', () => {
  const db = inMemoryDb();
  createV2Schema(db);
  insertV2Session(db, { id: 'a', title: null, model: null, directory: '/abs/dir', tokens_input: 7, tokens_output: 9, time_created: 11 });
  insertV2Session(db, { id: 'b', title: 'T', model: '{"id":"x"}', time_updated: -1 });

  const [a] = openCodeStore(db).sessions({ includeArchived: false }).filter((s) => s.id === 'a');
  assert.equal(a.title, '');
  assert.equal(a.model, '');
  assert.equal(a.directory, '/abs/dir');
  assert.equal(a.tokens_input, 7);
  assert.equal(a.tokens_output, 9);
  assert.equal(a.time_created, 11);
  assert.equal(a.time_archived, null);

  const [b] = openCodeStore(db).sessions({ includeArchived: false }).filter((s) => s.id === 'b');
  assert.equal(b.title, 'T');
  assert.equal(b.model, '{"id":"x"}');
});

test('v2 activity.busy follows time_busy and time_idle', () => {
  const db = inMemoryDb();
  createV2Schema(db);
  insertV2Session(db, { id: 'busy_no_idle', time_busy: 100 });
  insertV2Session(db, { id: 'busy_after_idle', time_busy: 200, time_idle: 100 });
  insertV2Session(db, { id: 'idle_equal', time_busy: 100, time_idle: 100 });
  insertV2Session(db, { id: 'idle_after', time_busy: 100, time_idle: 200 });
  insertV2Session(db, { id: 'never_busy', time_idle: 100 });
  insertV2Session(db, { id: 'fresh' });

  const busy = Object.fromEntries(
    openCodeStore(db, { now: () => 1_000 }).sessions({ includeArchived: false }).map((s) => [s.id, s.activity?.busy])
  );
  assert.deepEqual(busy, {
    busy_no_idle: true,
    busy_after_idle: true,
    idle_equal: false,
    idle_after: false,
    never_busy: false,
    fresh: false
  });
});

test('v2 busy session with a recent message is busy', () => {
  const db = inMemoryDb();
  createV2Schema(db);
  const now = 10 * OPENCODE_STALE_BUSY_MS;
  insertV2Session(db, { id: 'a', time_busy: now - 5 * 60_000 });
  insertV2Message(db, 'm1', 'a', 'user', 1, now - 60_000, { text: 'x' });

  const [s] = openCodeStore(db, { now: () => now }).sessions({ includeArchived: false });
  assert.equal(s.activity?.busy, true);
});

test('v2 busy 31 minutes ago with no newer message is not busy', () => {
  const db = inMemoryDb();
  createV2Schema(db);
  const now = 10 * OPENCODE_STALE_BUSY_MS;
  insertV2Session(db, { id: 'a', time_busy: now - 31 * 60_000 });
  insertV2Message(db, 'm1', 'a', 'user', 1, now - 40 * 60_000, { text: 'x' });

  const [s] = openCodeStore(db, { now: () => now }).sessions({ includeArchived: false });
  assert.equal(s.activity?.busy, false);
});

test('v2 busy 31 minutes ago but a message 1 minute ago is still busy', () => {
  const db = inMemoryDb();
  createV2Schema(db);
  const now = 10 * OPENCODE_STALE_BUSY_MS;
  insertV2Session(db, { id: 'a', time_busy: now - 31 * 60_000 });
  insertV2Message(db, 'm1', 'a', 'assistant', 1, now - 60_000, {});

  const [s] = openCodeStore(db, { now: () => now }).sessions({ includeArchived: false });
  assert.equal(s.activity?.busy, true);
});

test('v2 busy exactly 30 minutes ago is not busy', () => {
  const db = inMemoryDb();
  createV2Schema(db);
  const now = 10 * OPENCODE_STALE_BUSY_MS;
  insertV2Session(db, { id: 'a', time_busy: now - OPENCODE_STALE_BUSY_MS });
  insertV2Session(db, { id: 'b', time_busy: now - OPENCODE_STALE_BUSY_MS + 1 });

  const busy = Object.fromEntries(
    openCodeStore(db, { now: () => now }).sessions({ includeArchived: false }).map((s) => [s.id, s.activity?.busy])
  );
  assert.deepEqual(busy, { a: false, b: true });
});

test('v2 activity.outcome maps known values only', () => {
  const db = inMemoryDb();
  createV2Schema(db);
  insertV2Session(db, { id: 'ok', idle_outcome: 'succeeded' });
  insertV2Session(db, { id: 'bad', idle_outcome: 'failed' });
  insertV2Session(db, { id: 'int', idle_outcome: 'interrupted' });
  insertV2Session(db, { id: 'weird', idle_outcome: 'exploded' });
  insertV2Session(db, { id: 'none', idle_outcome: null });

  const outcome = Object.fromEntries(
    openCodeStore(db).sessions({ includeArchived: false }).map((s) => [s.id, s.activity?.outcome])
  );
  assert.deepEqual(outcome, {
    ok: 'succeeded',
    bad: 'failed',
    int: 'interrupted',
    weird: undefined,
    none: undefined
  });
});

test('v2 activity.lastActiveAt equals the normalized time_updated', () => {
  const db = inMemoryDb();
  createV2Schema(db);
  insertV2Session(db, { id: 'a', time_updated: 100, time_idle: 400, time_busy: 300 });
  insertV2Session(db, { id: 'b', time_updated: 800, time_idle: 400 });

  const sessions = openCodeStore(db).sessions({ includeArchived: false });
  for (const s of sessions) assert.equal(s.activity?.lastActiveAt, s.time_updated);
  assert.deepEqual(sessions.map((s) => [s.id, s.time_updated]), [['b', 800], ['a', 400]]);
});

test('v2 messages come back in seq order even when inserted out of order, with time_created as timestamp', () => {
  const db = inMemoryDb();
  createV2Schema(db);
  insertV2Message(db, 'm3', 'ses_1', 'user', 3, 300, { text: 'third' });
  insertV2Message(db, 'm1', 'ses_1', 'user', 1, 900, { text: 'first' });
  insertV2Message(db, 'm2', 'ses_1', 'user', 2, 100, { text: 'second' });

  const messages = openCodeStore(db).messages('ses_1');
  assert.deepEqual(messages.map((m) => [m.content, m.timestamp]), [
    ['first', 900],
    ['second', 100],
    ['third', 300]
  ]);
});

test('v2 user text is inline and trimmed; non-string text gives empty content', () => {
  const db = inMemoryDb();
  createV2Schema(db);
  insertV2Message(db, 'm1', 'ses_1', 'user', 1, 100, { text: '  hello  ' });
  insertV2Message(db, 'm2', 'ses_1', 'user', 2, 200, { text: 42 });
  insertV2Message(db, 'm3', 'ses_1', 'user', 3, 300, {});

  const messages = openCodeStore(db).messages('ses_1');
  assert.deepEqual(messages.map((m) => [m.role, m.content]), [
    ['user', 'hello'],
    ['user', ''],
    ['user', '']
  ]);
});

test('v2 assistant text joins inline text entries in order and skips reasoning and tool entries', () => {
  const db = inMemoryDb();
  createV2Schema(db);
  insertV2Message(db, 'm1', 'ses_1', 'assistant', 1, 100, {
    content: [
      { type: 'reasoning', text: 'thinking' },
      { type: 'text', text: ' one ' },
      { type: 'tool', name: 'bash', text: 'not text' },
      { type: 'text', text: '   ' },
      { type: 'text', text: 'two' },
      { type: 'text', text: 7 }
    ],
    time: { created: 100, completed: 150 }
  });

  const [message] = openCodeStore(db).messages('ses_1');
  assert.equal(message.role, 'assistant');
  assert.equal(message.content, 'one\ntwo');
  assert.equal(message.completed, 150);
});

test('v2 inline text comes before part text, parts ordered by ordinal and grouped by message', () => {
  const db = inMemoryDb();
  createV2Schema(db);
  insertV2Message(db, 'm1', 'ses_1', 'assistant', 1, 100, { content: [{ type: 'text', text: 'inline' }], time: { completed: 1 } });
  insertV2Message(db, 'm2', 'ses_1', 'assistant', 2, 200, { content: [], time: { completed: 2 } });
  insertV2Part(db, 'm1', 'ses_1', 2, 'text', { type: 'text', text: 'part b' });
  insertV2Part(db, 'm2', 'ses_1', 1, 'text', { type: 'text', text: 'other message' });
  insertV2Part(db, 'm1', 'ses_1', 1, 'text', { type: 'text', text: ' part a ' });
  insertV2Part(db, 'm1', 'ses_1', 3, 'reasoning', { type: 'reasoning', text: 'ignored' });
  insertV2Part(db, 'm1', 'ses_2', 4, 'text', { type: 'text', text: 'wrong session' });

  const messages = openCodeStore(db).messages('ses_1');
  assert.deepEqual(messages.map((m) => m.content), ['inline\npart a\npart b', 'other message']);
});

test('v2 assistant message with no text keeps completed and has empty content', () => {
  const db = inMemoryDb();
  createV2Schema(db);
  insertV2Message(db, 'm1', 'ses_1', 'assistant', 1, 100, {
    content: [{ type: 'tool', name: 'bash' }],
    time: { created: 100, completed: 4242 }
  });
  insertV2Message(db, 'm2', 'ses_1', 'assistant', 2, 200, { content: [], time: { completed: 0 } });
  insertV2Message(db, 'm3', 'ses_1', 'assistant', 3, 300, { content: 'not an array', time: { completed: 'x' } });

  const messages = openCodeStore(db).messages('ses_1');
  assert.deepEqual(messages.map((m) => [m.role, m.content, m.completed]), [
    ['assistant', '', 4242],
    ['assistant', '', undefined],
    ['assistant', '', undefined]
  ]);
});

test('v2 messages of other types are dropped so they cannot hide a turn completion', () => {
  const db = inMemoryDb();
  createV2Schema(db);
  insertV2Message(db, 'm1', 'ses_1', 'user', 1, 100, { text: 'task' });
  insertV2Message(db, 'm2', 'ses_1', 'assistant', 2, 200, { content: [{ type: 'text', text: 'done' }], time: { completed: 250 } });
  insertV2Message(db, 'm3', 'ses_1', 'idle', 3, 300, { outcome: 'succeeded' });
  insertV2Message(db, 'm4', 'ses_1', 'system', 4, 400, { text: 'sys' });
  insertV2Message(db, 'm5', 'ses_1', 'synthetic', 5, 500, { text: 'synth' });
  insertV2Message(db, 'm6', 'ses_1', 'compaction', 6, 600, { summary: 's' });
  insertV2Message(db, 'm7', 'ses_1', 'agent-switched', 7, 700, {});
  insertV2Message(db, 'm8', 'ses_1', 'model-switched', 8, 800, {});
  insertV2Message(db, 'm9', 'ses_1', 'brand-new-type', 9, 900, { text: 'future' });

  const messages = openCodeStore(db).messages('ses_1');
  assert.deepEqual(messages.map((m) => m.role), ['user', 'assistant']);
});

test('v2 malformed data JSON gives empty defaults and never throws', () => {
  const db = inMemoryDb();
  createV2Schema(db);
  insertV2Message(db, 'm1', 'ses_1', 'user', 1, 100, '{not json');
  insertV2Message(db, 'm2', 'ses_1', 'assistant', 2, 200, '{still not json');
  insertV2Message(db, 'm3', 'ses_1', 'assistant', 3, 300, '[1,2,3]');

  const messages = openCodeStore(db).messages('ses_1');
  assert.deepEqual(messages.map((m) => [m.role, m.content, m.completed]), [
    ['user', '', undefined],
    ['assistant', '', undefined],
    ['assistant', '', undefined]
  ]);
});

test('v2 without a session_part table still returns inline text', () => {
  const db = inMemoryDb();
  createV2Schema(db, { withParts: false });
  insertV2Message(db, 'm1', 'ses_1', 'user', 1, 100, { text: 'task' });
  insertV2Message(db, 'm2', 'ses_1', 'assistant', 2, 200, { content: [{ type: 'text', text: 'reply' }], time: { completed: 250 } });

  const messages = openCodeStore(db).messages('ses_1');
  assert.deepEqual(messages.map((m) => [m.role, m.content]), [['user', 'task'], ['assistant', 'reply']]);
});

test('v2 messages of another session are not returned', () => {
  const db = inMemoryDb();
  createV2Schema(db);
  insertV2Message(db, 'm1', 'ses_1', 'user', 1, 100, { text: 'mine' });
  insertV2Message(db, 'm2', 'ses_2', 'user', 1, 100, { text: 'theirs' });

  assert.deepEqual(openCodeStore(db).messages('ses_1').map((m) => m.content), ['mine']);
});

test('v2 session_part query failure means no parts, inline text is kept', () => {
  const db = inMemoryDb();
  createV2Schema(db);
  insertV2Message(db, 'm1', 'ses_1', 'assistant', 1, 100, { content: [{ type: 'text', text: 'inline' }], time: { completed: 5 } });
  const store = openCodeStore(db);
  db.exec('DROP TABLE session_part');

  assert.deepEqual(store.messages('ses_1').map((m) => m.content), ['inline']);
});

// ---- re-detection while the store is not v2 ----

test('a missing-table store is not re-checked within the interval, then picks up v2', () => {
  const db = inMemoryDb();
  let clock = 5_000_000;
  const store = openCodeStore(db, { now: () => clock });
  assert.deepEqual(store.sessions({ includeArchived: false }), []);

  createV2Schema(db);
  insertV2Session(db, { id: 'ses_new', time_created: 1, time_updated: 2 });
  clock += OPENCODE_REDETECT_MS - 1;
  assert.deepEqual(store.sessions({ includeArchived: false }), [], 'too early: still the empty store');

  clock += 1;
  assert.deepEqual(store.sessions({ includeArchived: false }).map((s) => s.id), ['ses_new']);
});

test('a legacy store switches to v2 when the v2 tables appear', () => {
  const db = inMemoryDb();
  createLegacySchema(db);
  insertSession(db, { id: 'legacy_1', directory: '/a', time_created: 1, time_updated: 2 });
  let clock = 1_000;
  const store = openCodeStore(db, { now: () => clock });
  assert.deepEqual(store.sessions({ includeArchived: false }).map((s) => s.id), ['legacy_1']);

  createV2Schema(db);
  insertV2Session(db, { id: 'v2_1', time_created: 1, time_updated: 2 });
  clock += OPENCODE_REDETECT_MS;
  assert.deepEqual(store.sessions({ includeArchived: false }).map((s) => s.id), ['v2_1']);
});

test('once v2 is detected, sqlite_master is not queried again', () => {
  const db = inMemoryDb();
  createV2Schema(db);
  let detections = 0;
  const prepare = db.prepare.bind(db);
  db.prepare = ((sql: string) => {
    if (sql.includes('sqlite_master')) detections++;
    return prepare(sql);
  }) as typeof db.prepare;

  let clock = 0;
  const store = openCodeStore(db, { now: () => clock });
  assert.equal(detections, 1);
  for (let i = 0; i < 5; i++) {
    clock += 10 * OPENCODE_REDETECT_MS;
    store.sessions({ includeArchived: false });
    store.messages('x');
  }
  assert.equal(detections, 1);
});

// ---- idle outcome attached to the closing message ----

function turnWithIdle(idleData: unknown): ReturnType<ReturnType<typeof openCodeStore>['messages']> {
  const db = inMemoryDb();
  createV2Schema(db);
  insertV2Message(db, 'm1', 'ses_1', 'user', 1, 100, { text: 'task' });
  insertV2Message(db, 'm2', 'ses_1', 'assistant', 2, 200, { content: [], time: { completed: 250 } });
  insertV2Message(db, 'm3', 'ses_1', 'idle', 3, 300, idleData);
  return openCodeStore(db).messages('ses_1');
}

test('v2 idle outcome and error message are attached to the preceding assistant message', () => {
  const messages = turnWithIdle({ outcome: 'failed', time: 300, error: { type: 'x', message: ' quota exhausted ', status: 429 } });
  assert.deepEqual(messages.map((m) => m.role), ['user', 'assistant'], 'the idle message itself is not returned');
  assert.equal(messages[1].outcome, 'failed');
  assert.equal(messages[1].error, 'quota exhausted');
  assert.equal(messages[0].outcome, undefined);
});

test('v2 idle succeeded and interrupted are attached without an error', () => {
  assert.equal(turnWithIdle({ outcome: 'succeeded', time: 300 })[1].outcome, 'succeeded');
  const interrupted = turnWithIdle({ outcome: 'interrupted', time: 300 })[1];
  assert.equal(interrupted.outcome, 'interrupted');
  assert.equal(interrupted.error, undefined);
});

test('v2 idle with an unknown outcome is ignored', () => {
  const message = turnWithIdle({ outcome: 'weird', time: 300 })[1];
  assert.equal(message.outcome, undefined);
});

test('v2 idle error as a plain string is used, and long errors are capped at 500 characters', () => {
  assert.equal(turnWithIdle({ outcome: 'failed', error: 'plain' })[1].error, 'plain');
  assert.equal(turnWithIdle({ outcome: 'failed', error: { message: 'x'.repeat(900) } })[1].error?.length, 500);
});

test('v2 idle as the first message is ignored', () => {
  const db = inMemoryDb();
  createV2Schema(db);
  insertV2Message(db, 'm1', 'ses_1', 'idle', 1, 100, { outcome: 'failed' });
  assert.deepEqual(openCodeStore(db).messages('ses_1'), []);
});

test('v2 a later idle overwrites an earlier outcome on the same message', () => {
  const db = inMemoryDb();
  createV2Schema(db);
  insertV2Message(db, 'm1', 'ses_1', 'assistant', 1, 100, { content: [], time: { completed: 150 } });
  insertV2Message(db, 'm2', 'ses_1', 'idle', 2, 200, { outcome: 'failed', error: 'boom' });
  insertV2Message(db, 'm3', 'ses_1', 'idle', 3, 300, { outcome: 'succeeded' });
  const [message] = openCodeStore(db).messages('ses_1');
  assert.equal(message.outcome, 'succeeded');
  assert.equal(message.error, undefined);
});

// ---- v2 response timing and tokens ----

function v2Assistant(data: unknown): ReturnType<ReturnType<typeof openCodeStore>['messages']>[number] {
  const db = inMemoryDb();
  createV2Schema(db);
  insertV2Message(db, 'm1', 'ses_r', 'assistant', 1, 100, data);
  return openCodeStore(db).messages('ses_r')[0];
}

test('v2 assistant response is filled from numeric ms times and token counts', () => {
  const message = v2Assistant({
    content: [{ type: 'text', text: 'hi' }],
    time: { created: 1000, firstToken: 3000, streamed: 11000, completed: 12000 },
    tokens: { output: 100, reasoning: 60 }
  });
  assert.deepEqual(message.response, {
    startedAt: 1000, firstTokenAt: 3000, streamedAt: 11000, completedAt: 12000,
    outputTokens: 100, reasoningTokens: 60
  });
  assert.equal(message.completed, 12000);
  assert.equal(message.content, 'hi');
});

test('v2 assistant response converts ISO string times to ms', () => {
  const message = v2Assistant({
    time: { created: '2026-01-01T00:00:00.000Z', firstToken: '2026-01-01T00:00:02.000Z', streamed: '2026-01-01T00:00:10.000Z' }
  });
  const start = Date.parse('2026-01-01T00:00:00.000Z');
  assert.deepEqual(message.response, { startedAt: start, firstTokenAt: start + 2000, streamedAt: start + 10_000 });
});

test('v2 assistant response leaves missing fields undefined', () => {
  const message = v2Assistant({ time: { created: 1000 }, tokens: { output: 5 } });
  assert.deepEqual(message.response, { startedAt: 1000, outputTokens: 5 });
  assert.equal(message.response?.firstTokenAt, undefined);
  assert.equal(message.response?.reasoningTokens, undefined);
  assert.equal(message.response?.failed, undefined);
});

test('v2 assistant with none of the fields has no response key', () => {
  assert.equal('response' in v2Assistant({ content: [] }), false);
  assert.equal('response' in v2Assistant({ time: {}, tokens: {} }), false);
  assert.equal('response' in v2Assistant({ time: 'x', tokens: 5 }), false);
});

test('v2 assistant response.failed is true for data.error and finish error, undefined otherwise', () => {
  assert.equal(v2Assistant({ time: { created: 1 }, error: { message: 'boom' } }).response?.failed, true);
  assert.equal(v2Assistant({ time: { created: 1 }, error: 'boom' }).response?.failed, true);
  assert.equal(v2Assistant({ time: { created: 1 }, finish: 'error' }).response?.failed, true);
  assert.equal(v2Assistant({ error: { message: 'boom' } }).response?.failed, true);
  assert.equal(v2Assistant({ time: { created: 1 }, error: null, finish: 'tool-calls' }).response?.failed, undefined);
  assert.equal(v2Assistant({ time: { created: 1 } }).response?.failed, undefined);
});

test('v2 assistant response ignores invalid times', () => {
  const message = v2Assistant({
    time: { created: -5, firstToken: 0, streamed: 'not a date', completed: true },
    tokens: { output: 3 }
  });
  assert.deepEqual(message.response, { outputTokens: 3 });
  const objects = v2Assistant({ time: { created: {}, firstToken: [], streamed: null, completed: NaN }, tokens: { output: 3 } });
  assert.deepEqual(objects.response, { outputTokens: 3 });
});

test('v2 assistant response ignores negative and non-number token counts', () => {
  const message = v2Assistant({ time: { created: 1000 }, tokens: { output: -1, reasoning: '60' } });
  assert.deepEqual(message.response, { startedAt: 1000 });
  const nan = v2Assistant({ time: { created: 1000 }, tokens: { output: null, reasoning: {} } });
  assert.deepEqual(nan.response, { startedAt: 1000 });
  const zero = v2Assistant({ time: { created: 1000 }, tokens: { output: 0, reasoning: 0 } });
  assert.deepEqual(zero.response, { startedAt: 1000, outputTokens: 0, reasoningTokens: 0 });
});

test('v2 user messages and the legacy adapter have no response', () => {
  const db = inMemoryDb();
  createV2Schema(db);
  insertV2Message(db, 'u1', 'ses_r', 'user', 1, 100, { text: 'hi', time: { created: 1000 }, tokens: { output: 3 } });
  const [user] = openCodeStore(db).messages('ses_r');
  assert.equal('response' in user, false);

  const legacy = inMemoryDb();
  createLegacySchema(legacy);
  legacy.prepare(`INSERT INTO message (id, session_id, time_created, data) VALUES (?, ?, ?, ?)`)
    .run('m1', 'ses_l', 100, JSON.stringify({ role: 'assistant', time: { created: 1000, completed: 5000 }, tokens: { output: 3 } }));
  const [old] = openCodeStore(legacy).messages('ses_l');
  assert.equal(old.completed, 5000);
  assert.equal('response' in old, false);
});
