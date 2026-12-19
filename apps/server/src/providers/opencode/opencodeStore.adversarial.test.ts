import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { OPENCODE_REDETECT_MS, mapV2Message, mapV2Session, openCodeStore } from './opencodeStore.js';
import type { V2SessionRow } from './opencodeStore.js';

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const int = (r: () => number, n: number) => Math.floor(r() * n);
const pick = <T>(r: () => number, items: readonly T[]): T => items[int(r, items.length)];

// Silence the adapter's own console.error for the cases that are expected to fail inside it.
function quiet<T>(fn: () => T): T {
  const original = console.error;
  console.error = () => {};
  try { return fn(); } finally { console.error = original; }
}

// ================= 3. equivalence of the legacy adapter with the pre-change code (3c630e6) =================

const LEGACY_SCHEMA = `
  CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER,
    time_archived INTEGER, tokens_input INTEGER, tokens_output INTEGER, model TEXT);
  CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
  CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
`;

// ---- oracle: verbatim logic of the old OpenCodeProvider.loadSessions / getSessionMessages / extractMessageText ----
function oldParseJson(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function oldLoadSessions(db: DatabaseSync, limit?: number, includeArchived = false) {
  const sql = `
    SELECT id, title, directory, time_created, time_updated, time_archived,
           tokens_input, tokens_output, model
    FROM session
    ${includeArchived ? '' : 'WHERE time_archived IS NULL'}
    ORDER BY time_updated DESC
    ${limit === undefined ? '' : 'LIMIT ?'}
  `;
  return limit === undefined ? db.prepare(sql).all() : db.prepare(sql).all(limit);
}

function oldExtractMessageText(db: DatabaseSync, messageId: string): string {
  try {
    const parts = db.prepare(`SELECT data FROM part WHERE message_id = ? ORDER BY time_created ASC`).all(messageId) as Array<{ data: string }>;
    return parts.map((part) => oldParseJson(part.data))
      .filter((part) => part.type === 'text' && typeof part.text === 'string')
      .map((part) => String(part.text).trim())
      .filter(Boolean)
      .join('\n');
  } catch {
    return '';
  }
}

function oldGetSessionMessages(db: DatabaseSync, sessionId: string) {
  const messages = db.prepare(`SELECT id, data, time_created FROM message WHERE session_id = ? ORDER BY time_created ASC`)
    .all(sessionId) as Array<{ id: string; data: string; time_created: number }>;
  return messages.map((msg) => {
    const data = oldParseJson(msg.data);
    const role = String(data.role ?? '').trim();
    const time = data.time && typeof data.time === 'object' ? data.time as { completed?: unknown } : undefined;
    const completed = Number(time?.completed ?? NaN);
    return {
      role: role || 'unknown',
      content: role === 'user' || role === 'assistant' ? oldExtractMessageText(db, msg.id) : '',
      timestamp: Number(msg.time_created),
      completed: role === 'assistant' && Number.isFinite(completed) && completed > 0 ? completed : undefined
    };
  });
}

function randomLegacyDb(r: () => number): { db: DatabaseSync; sessionIds: string[] } {
  const db = new DatabaseSync(':memory:');
  db.exec(LEGACY_SCHEMA);
  const sessionIds: string[] = [];
  const nSessions = 1 + int(r, 6);
  let partSeq = 0;
  for (let s = 0; s < nSessions; s++) {
    const id = `ses_${s}`;
    sessionIds.push(id);
    db.prepare(`INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, pick(r, ['t', '', 'ti"tle']), pick(r, ['/a', '/a/b', '']), 1000 + int(r, 5), int(r, 6) * 100,
      r() < 0.3 ? 5000 : null, int(r, 100), int(r, 100), pick(r, ['{"id":"m"}', '', 'junk'])
    );
    const nMessages = int(r, 8);
    for (let m = 0; m < nMessages; m++) {
      const mid = `${id}_m${m}`;
      const role = pick(r, ['user', 'assistant', 'assistant', 'tool', '', ' user ', undefined, 5]);
      const data = r() < 0.1 ? pick(r, ['{bad', '[]', 'null', '7', '"s"'])
        : JSON.stringify({ role, time: pick(r, [undefined, { completed: 100 + int(r, 5) }, { completed: 0 }, { completed: -3 }, { completed: 'x' }, {}, 'str']) });
      db.prepare(`INSERT INTO message VALUES (?, ?, ?, ?)`).run(mid, id, int(r, 6) * 10, data);
      const nParts = int(r, 5);
      for (let p = 0; p < nParts; p++) {
        const partData = r() < 0.1 ? pick(r, ['{bad', '[]', 'null'])
          : JSON.stringify({ type: pick(r, ['text', 'text', 'tool', 'reasoning', undefined]), text: pick(r, ['a', ' b ', '', '   ', 7, null, 'multi\nline', undefined]) });
        db.prepare(`INSERT INTO part VALUES (?, ?, ?, ?, ?)`).run(`p${partSeq++}`, mid, id, int(r, 4) * 10, partData);
      }
    }
  }
  return { db, sessionIds };
}

test('equivalence: legacy sessions() and messages() equal the pre-change code on 300 random databases', () => {
  const r = rng(8080);
  for (let n = 0; n < 300; n++) {
    const { db, sessionIds } = randomLegacyDb(r);
    const store = openCodeStore(db);
    for (const includeArchived of [false, true]) {
      for (const limit of [undefined, 1, 3, 100]) {
        assert.deepEqual(store.sessions({ limit, includeArchived }), oldLoadSessions(db, limit, includeArchived), `db ${n} limit ${limit} archived ${includeArchived}`);
      }
    }
    for (const id of [...sessionIds, 'ses_missing']) {
      assert.deepEqual(store.messages(id), oldGetSessionMessages(db, id), `db ${n} messages ${id}`);
    }
  }
});

test('FINDING: legacy equivalence: a part whose session_id differs from its message session_id is ignored now (old code joined on message_id only)', { todo: 'legacy parts are now joined on session_id; real OpenCode rows always carry the same session_id on message and part' }, () => {
  // Real OpenCode rows always carry the same session_id on message and part, so this is only a risk for
  // hand-edited or imported databases.
  const db = new DatabaseSync(':memory:');
  db.exec(LEGACY_SCHEMA);
  db.prepare(`INSERT INTO message VALUES ('m1', 'ses_1', 1, '{"role":"user"}')`).run();
  db.prepare(`INSERT INTO part VALUES ('p1', 'm1', 'ses_OTHER', 1, '{"type":"text","text":"hi"}')`).run();
  db.prepare(`INSERT INTO part VALUES ('p2', 'm1', NULL, 2, '{"type":"text","text":"there"}')`).run();
  const store = openCodeStore(db);
  const old = oldGetSessionMessages(db, 'ses_1');
  assert.equal(old[0].content, 'hi\nthere');
  assert.equal(store.messages('ses_1')[0].content, old[0].content);
});

// ================= 5. SQL injection-ish ids =================

const EVIL_IDS = ["ses_1' OR '1'='1", 'ses_%', 'ses_1%', '%', '_', 'ses__', "'; DROP TABLE session_message;--", '"; DROP TABLE message;--', 'ses_1;--',
  '', ' ', 'ses_1\u0000x', '日本語', 'a'.repeat(100_000), '\\', 'ses_1 ', 'SES_1'];

test('SQL-ish session ids only ever match the exact id, in both adapters, and never damage the tables', () => {
  const legacy = new DatabaseSync(':memory:');
  legacy.exec(LEGACY_SCHEMA);
  legacy.prepare(`INSERT INTO message VALUES ('m1', 'ses_1', 1, '{"role":"user"}')`).run();
  legacy.prepare(`INSERT INTO part VALUES ('p1', 'm1', 'ses_1', 1, '{"type":"text","text":"secret"}')`).run();

  const v2 = new DatabaseSync(':memory:');
  v2.exec(`
    CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, model TEXT, tokens_input INTEGER,
      tokens_output INTEGER, time_created INTEGER, time_updated INTEGER, time_archived INTEGER, time_busy INTEGER, time_idle INTEGER, idle_outcome TEXT);
    CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT);
    CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, data TEXT);
  `);
  v2.prepare(`INSERT INTO session_message VALUES ('m1', 'ses_1', 'user', 1, 1, '{"text":"secret"}')`).run();
  v2.prepare(`INSERT INTO session_part VALUES ('m1', 'ses_1', 0, 'text', '{"type":"text","text":"secret"}')`).run();

  for (const db of [legacy, v2]) {
    const store = openCodeStore(db);
    for (const id of EVIL_IDS) {
      assert.deepEqual(quiet(() => store.messages(id)), [], `id ${JSON.stringify(id.slice(0, 30))}`);
    }
    assert.equal(store.messages('ses_1').length, 1, 'tables intact');
  }
  assert.doesNotThrow(() => quiet(() => (openCodeStore(v2).messages as (id: unknown) => unknown)(undefined)));
  assert.doesNotThrow(() => quiet(() => (openCodeStore(v2).messages as (id: unknown) => unknown)(null)));
  assert.doesNotThrow(() => quiet(() => (openCodeStore(legacy).messages as (id: unknown) => unknown)({})));
});

// ================= 2. malformed v2 data =================

// No NOT NULL anywhere, no declared constraints beyond the primary key: every column can hold NULL or any type.
const V2_SCHEMA = `
  CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, model TEXT, tokens_input INTEGER,
    tokens_output INTEGER, time_created INTEGER, time_updated INTEGER, time_archived INTEGER, time_busy INTEGER, time_idle INTEGER, idle_outcome TEXT);
  CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT);
  CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, data TEXT);
`;

function v2Db(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(V2_SCHEMA);
  return db;
}

const BAD_DATA: unknown[] = [
  null, 5, -1, 1.5, true, 'plain string', '', '[]', '[1,2,3]', 'null', '{', '{"a":', '"\\ud800"', '{"text":5}', '{"text":null}', '{"text":["x"]}',
  '{"content":"str"}', '{"content":5}', '{"content":{"type":"text","text":"obj"}}', '{"content":[null,5,"x",[],{"type":"text"},{"type":"text","text":5},{"type":"text","text":"ok"}]}',
  '{"time":"str"}', '{"time":[]}', '{"time":{"completed":"123"}}', '{"time":{"completed":true}}', '{"time":{"completed":-5}}', '{"time":{"completed":1e308}}',
  '{"time":{"completed":null}}', '{"time":null}', '[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]',
  '{"a":'.repeat(20_000) + '1' + '}'.repeat(20_000)
];

test('mapV2Message never throws on any JSON shape for user and assistant rows and always returns sane fields', () => {
  for (const data of BAD_DATA) {
    for (const type of ['user', 'assistant']) {
      const message = mapV2Message({ type, time_created: 5, data: data as string }, []);
      assert.ok(message, `${type} ${String(data).slice(0, 30)}`);
      assert.equal(message.role, type);
      assert.equal(typeof message.content, 'string');
      assert.equal(message.timestamp, 5);
      assert.ok(message.completed === undefined || (Number.isFinite(message.completed) && message.completed > 0));
    }
    for (const type of ['idle', 'system', 'synthetic', 'compaction', 'agent-switched', 'model-switched', '', 'weird', 'USER', null as unknown as string]) {
      assert.equal(mapV2Message({ type, time_created: 5, data: data as string }, ['x']), undefined, `type ${type}`);
    }
  }
});

test('adapter end to end: every bad data shape in session_message and session_part yields an array, never throws', () => {
  const db = v2Db();
  db.prepare(`INSERT INTO session_v2 (id, directory, time_created, time_updated) VALUES ('s', '/a', 1, 2)`).run();
  let n = 0;
  for (const raw of BAD_DATA) {
    const data = typeof raw === 'boolean' ? String(raw) : raw; // SQLite cannot bind booleans
    for (const type of ['user', 'assistant', 'idle', null, 5]) {
      db.prepare(`INSERT INTO session_message VALUES (?, 's', ?, ?, ?, ?)`).run(`m${n}`, type as string, n, n, data as string);
      db.prepare(`INSERT INTO session_part VALUES (?, 's', ?, 'text', ?)`).run(`m${n}`, 0, data as string);
      n++;
    }
  }
  const messages = openCodeStore(db).messages('s');
  assert.ok(Array.isArray(messages));
  assert.ok(messages.every((m) => m.role === 'user' || m.role === 'assistant'));
  assert.ok(messages.every((m) => typeof m.content === 'string'));
});

test('FINDING: `time.completed: true` is accepted as completed = 1 (Number(true))', () => {
  // FINDING (nit): a boolean completed flag turns an unfinished assistant message into "completed at 1970-01-01".
  const message = mapV2Message({ type: 'assistant', time_created: 5, data: '{"time":{"completed":true}}' }, []);
  assert.equal(message?.completed, undefined);
});

test('seq NULL or tied: messages stay in insertion order and none are lost', () => {
  const db = v2Db();
  db.prepare(`INSERT INTO session_v2 (id, directory, time_created, time_updated) VALUES ('s', '/a', 1, 2)`).run();
  for (let i = 0; i < 20; i++) {
    // time_created rises with i: ties on seq are ordered by time_created, then rowid.
    db.prepare(`INSERT INTO session_message VALUES (?, 's', 'user', ?, ?, ?)`).run(`m${i}`, i < 10 ? null : 7, 100 + i, JSON.stringify({ text: `t${i}` }));
  }
  const messages = openCodeStore(db).messages('s');
  assert.equal(messages.length, 20);
  assert.deepEqual(messages.map((m) => m.content), Array.from({ length: 20 }, (_, i) => `t${i}`));
});

test('FINDING: ties on seq are ordered by unspecified engine order, not by time_created', () => {
  // FINDING (nit): the ORDER BY has no tie-breaker. Equal seq values (or NULL) fall back to whatever
  // order SQLite scans in; time_created would be the natural second key. Here the later message was inserted first.
  const db = v2Db();
  db.prepare(`INSERT INTO session_v2 (id, directory, time_created, time_updated) VALUES ('s', '/a', 1, 2)`).run();
  db.prepare(`INSERT INTO session_message VALUES ('late', 's', 'user', 1, 200, '{"text":"late"}')`).run();
  db.prepare(`INSERT INTO session_message VALUES ('early', 's', 'user', 1, 100, '{"text":"early"}')`).run();
  assert.deepEqual(openCodeStore(db).messages('s').map((m) => m.content), ['early', 'late']);
});

test('session_part with an unexpected schema: inline text survives, nothing throws, no console noise from the part query', () => {
  for (const ddl of [
    `CREATE TABLE session_part (id TEXT, blob TEXT)`,
    `CREATE TABLE session_part (message_id TEXT, data TEXT)`,
    `CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal TEXT, type INTEGER, data BLOB)`,
    `CREATE VIEW session_part AS SELECT 1 AS x`
  ]) {
    const db = new DatabaseSync(':memory:');
    db.exec(V2_SCHEMA.replace(/CREATE TABLE session_part[^;]*;/, ''));
    db.exec(ddl);
    db.prepare(`INSERT INTO session_message VALUES ('m1', 's', 'assistant', 1, 1, '{"content":[{"type":"text","text":"inline"}],"time":{"completed":9}}')`).run();
    const messages = openCodeStore(db).messages('s');
    assert.deepEqual(messages.map((m) => [m.content, m.completed]), [['inline', 9]], ddl);
  }
});

test('session_part rows with NULL columns and BLOB data are skipped', () => {
  const db = v2Db();
  db.prepare(`INSERT INTO session_message VALUES ('m1', 's', 'assistant', 1, 1, '{"time":{"completed":9}}')`).run();
  db.prepare(`INSERT INTO session_part VALUES ('m1', 's', NULL, 'text', NULL)`).run();
  db.prepare(`INSERT INTO session_part VALUES (NULL, 's', 1, 'text', '{"type":"text","text":"orphan"}')`).run();
  db.prepare(`INSERT INTO session_part VALUES ('m1', 's', 2, 'text', ?)`).run(new Uint8Array([123, 125]));
  db.prepare(`INSERT INTO session_part VALUES ('m1', 's', 3, 'text', '{"type":"text","text":"real"}')`).run();
  db.prepare(`INSERT INTO session_part VALUES ('m1', 's', 'x', 'text', '{"type":"text","text":"after"}')`).run();
  const messages = openCodeStore(db).messages('s');
  assert.equal(messages.length, 1);
  assert.match(messages[0].content, /real/);
  assert.ok(!messages[0].content.includes('orphan'));
});

test('sessions(): rows with NULLs in every nullable column map to defaults without throwing', () => {
  const db = v2Db();
  db.prepare(`INSERT INTO session_v2 (id) VALUES ('only_id')`).run();
  const [s] = openCodeStore(db).sessions({ includeArchived: false });
  assert.equal(s.id, 'only_id');
  assert.equal(s.title, '');
  assert.equal(s.model, '');
  assert.equal(s.activity?.busy, false);
  assert.equal(s.time_updated, 0);
});

test('FINDING: numeric columns that are NULL are passed through as null instead of 0', () => {
  // FINDING (nit): tokens_input / tokens_output / time_created / directory stay null, and flow into card
  // metadata, finish events and `new Date(null)`. Only title and model get defaults.
  const db = v2Db();
  db.prepare(`INSERT INTO session_v2 (id) VALUES ('only_id')`).run();
  const [s] = openCodeStore(db).sessions({ includeArchived: false });
  assert.equal(s.tokens_input, 0);
  assert.equal(s.tokens_output, 0);
  assert.equal(s.time_created, 0);
  assert.equal(s.directory, '');
});

test('FINDING: non-numeric time columns make time_updated NaN, which breaks new Date(...).toISOString() downstream', () => {
  // FINDING (risk): `Number('abc')` is NaN and Math.max(NaN, ...) is NaN. buildSessionCard does
  // `new Date(session.time_updated).toISOString()`, which throws RangeError for the whole discover() poll.
  const db = v2Db();
  db.prepare(`INSERT INTO session_v2 (id, directory, time_created, time_updated) VALUES ('s', '/a', 1, 'abc')`).run();
  const [s] = openCodeStore(db).sessions({ includeArchived: false });
  assert.ok(Number.isFinite(s.time_updated), `time_updated = ${s.time_updated}`);
});

test('mapV2Session fuzz: derived fields follow the busy rule and normalization for any numeric / null combination', () => {
  const r = rng(404);
  const values = [null, 0, 1, 5, 5, 100, -3];
  for (let n = 0; n < 3000; n++) {
    const row: V2SessionRow = {
      id: 's', title: null, directory: '/a', model: null, tokens_input: 0, tokens_output: 0, time_created: 1,
      time_updated: pick(r, values), time_archived: null, time_busy: pick(r, values), time_idle: pick(r, values),
      idle_outcome: pick(r, [null, 'succeeded', 'failed', 'interrupted', 'other', '', 'Succeeded'])
    };
    const mapped = mapV2Session(row, 150); // far inside the stale-busy window for every fuzz value
    const updated = Math.max(row.time_updated ?? 0, row.time_busy ?? 0, row.time_idle ?? 0);
    assert.equal(mapped.time_updated, updated);
    assert.equal(mapped.activity?.lastActiveAt, updated);
    const expectedBusy = row.time_busy !== null && (row.time_idle === null || row.time_idle < row.time_busy);
    assert.equal(mapped.activity?.busy, expectedBusy, JSON.stringify(row));
    assert.ok([undefined, 'succeeded', 'failed', 'interrupted'].includes(mapped.activity?.outcome));
  }
});

test('mapV2Session: time_busy = 0 counts as busy (0 is not null) and a negative time_busy is busy forever', () => {
  const base: V2SessionRow = { id: 's', title: '', directory: '/a', model: '', tokens_input: 0, tokens_output: 0, time_created: 1,
    time_updated: 1, time_archived: null, time_busy: null, time_idle: null, idle_outcome: null };
  assert.equal(mapV2Session({ ...base, time_busy: 0 }, 10).activity?.busy, true);
  assert.equal(mapV2Session({ ...base, time_busy: -5, time_idle: null }, 10).activity?.busy, true);
  assert.equal(mapV2Session({ ...base, time_busy: 5, time_idle: 5 }, 10).activity?.busy, false);
});

test('SQL ordering of sessions uses the same normalization as the mapper (busy-only session sorts by time_busy)', () => {
  const db = v2Db();
  db.prepare(`INSERT INTO session_v2 (id, directory, time_created, time_updated, time_busy, time_idle) VALUES ('a', '/a', 1, 10, NULL, NULL)`).run();
  db.prepare(`INSERT INTO session_v2 (id, directory, time_created, time_updated, time_busy, time_idle) VALUES ('b', '/a', 1, 5, 50, NULL)`).run();
  db.prepare(`INSERT INTO session_v2 (id, directory, time_created, time_updated, time_busy, time_idle) VALUES ('c', '/a', 1, 5, 5, 20)`).run();
  const sessions = openCodeStore(db).sessions({ includeArchived: false });
  assert.deepEqual(sessions.map((s) => s.id), ['b', 'c', 'a']);
  for (let i = 1; i < sessions.length; i++) assert.ok(sessions[i - 1].time_updated >= sessions[i].time_updated);
});

test('sessions(): limit applies after the subagent filter, and parent_id empty string counts as a subagent', () => {
  const db = v2Db();
  db.prepare(`INSERT INTO session_v2 (id, parent_id, directory, time_created, time_updated) VALUES ('sub1', 'p', '/a', 1, 900)`).run();
  db.prepare(`INSERT INTO session_v2 (id, parent_id, directory, time_created, time_updated) VALUES ('sub2', '', '/a', 1, 800)`).run();
  db.prepare(`INSERT INTO session_v2 (id, parent_id, directory, time_created, time_updated) VALUES ('p', NULL, '/a', 1, 100)`).run();
  const sessions = openCodeStore(db).sessions({ limit: 1, includeArchived: false });
  assert.deepEqual(sessions.map((s) => s.id), ['p']);
});

test('limit edge values do not throw', () => {
  const db = v2Db();
  db.prepare(`INSERT INTO session_v2 (id, directory, time_created, time_updated) VALUES ('a', '/a', 1, 1)`).run();
  const store = openCodeStore(db);
  for (const limit of [0, -1, 1.5, NaN, Infinity, 1e20, '3' as unknown as number]) {
    assert.doesNotThrow(() => quiet(() => store.sessions({ limit, includeArchived: false })), String(limit));
  }
  assert.equal(store.sessions({ limit: 0, includeArchived: false }).length, 0);
});

// ================= detection =================

test('tables created after openCodeStore() are picked up after the re-detect interval (was FINDING F4)', () => {
  // If the dashboard opens opencode.db before OpenCode migrates it (fresh install, or an upgrade from legacy
  // to v2 while the server runs), detection is repeated until v2 is found.
  const db = new DatabaseSync(':memory:');
  let clock = 1_000_000;
  const store = openCodeStore(db, { now: () => clock });
  assert.deepEqual(store.sessions({ includeArchived: false }), []);
  db.exec(V2_SCHEMA);
  db.prepare(`INSERT INTO session_v2 (id, directory, time_created, time_updated) VALUES ('s', '/a', 1, 2)`).run();
  clock += OPENCODE_REDETECT_MS;
  assert.equal(store.sessions({ includeArchived: false }).length, 1);
});

test('detection: session_v2 without session_message falls back to legacy, then to empty', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE session_v2 (id TEXT)`);
  assert.deepEqual(openCodeStore(db).sessions({ includeArchived: false }), []);
  db.exec(LEGACY_SCHEMA);
  db.prepare(`INSERT INTO session (id, directory, time_created, time_updated) VALUES ('legacy', '/a', 1, 2)`).run();
  assert.deepEqual(openCodeStore(db).sessions({ includeArchived: false }).map((s) => s.id), ['legacy']);
});

test('detection: v2 tables with the wrong columns give an empty result, not an exception', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE session_v2 (id TEXT); CREATE TABLE session_message (id TEXT); INSERT INTO session_v2 VALUES ('x');`);
  const store = openCodeStore(db);
  assert.deepEqual(quiet(() => store.sessions({ includeArchived: false })), []);
  assert.deepEqual(quiet(() => store.messages('x')), []);
});

test('a closed database gives empty results instead of throwing', () => {
  const db = v2Db();
  const store = openCodeStore(db);
  db.close();
  assert.deepEqual(quiet(() => store.sessions({ includeArchived: false })), []);
  assert.deepEqual(quiet(() => store.messages('s')), []);
  assert.doesNotThrow(() => openCodeStore(db));
});
