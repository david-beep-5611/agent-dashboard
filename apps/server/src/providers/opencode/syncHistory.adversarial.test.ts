import { after, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { OPENCODE_STALE_BUSY_MS, openCodeStore } from './opencodeStore.js';
import type { OpenCodeSession } from './opencodeStore.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-monitor-opencode-sync-adv-'));
process.env.AGENT_MONITOR_DATA_DIR = tmpDir;

const { AppDatabase } = await import('../../db/Database.js');
const { syncOpenCodeHistory } = await import('./syncHistory.js');
const appDb = new AppDatabase();

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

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

const SCHEMA = `
  CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, model TEXT, tokens_input INTEGER,
    tokens_output INTEGER, time_created INTEGER, time_updated INTEGER, time_archived INTEGER, time_busy INTEGER, time_idle INTEGER, idle_outcome TEXT);
  CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT);
  CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, data TEXT);
`;

let seqCounter = 0;
class World {
  db = new DatabaseSync(':memory:');
  liveIds = new Set<string>();
  // When set, getActiveSessions serves this stale snapshot (simulates sessions() read before messages() change).
  frozenSessions?: OpenCodeSession[];
  // Injected store clock: 10 minutes after `base`, so busy fixtures are fresh unless a test moves it.
  now = base + 10 * minute;
  constructor() { this.db.exec(SCHEMA); }

  session(id: string, createdAt: number, extra: { updated?: number; busy?: number | null; idle?: number | null; parent?: string } = {}): void {
    this.db.prepare(`INSERT INTO session_v2 (id, parent_id, directory, title, model, tokens_input, tokens_output, time_created, time_updated, time_busy, time_idle)
      VALUES (?, ?, '/w', 't', '{"id":"m"}', 1, 2, ?, ?, ?, ?)`).run(id, extra.parent ?? null, createdAt, extra.updated ?? createdAt, extra.busy ?? null, extra.idle ?? null);
  }
  setTimes(id: string, t: { busy?: number | null; idle?: number | null; updated?: number }): void {
    if ('busy' in t) this.db.prepare(`UPDATE session_v2 SET time_busy = ? WHERE id = ?`).run(t.busy ?? null, id);
    if ('idle' in t) this.db.prepare(`UPDATE session_v2 SET time_idle = ? WHERE id = ?`).run(t.idle ?? null, id);
    if (t.updated !== undefined) this.db.prepare(`UPDATE session_v2 SET time_updated = ? WHERE id = ?`).run(t.updated, id);
  }
  message(sessionId: string, type: string, at: number, data: unknown, seq?: number): string {
    seqCounter += 1;
    const id = `${sessionId}_m${seqCounter}`;
    this.db.prepare(`INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)`).run(id, sessionId, type, seq ?? seqCounter, at, JSON.stringify(data));
    return id;
  }
  user(sessionId: string, at: number, text: string): string { return this.message(sessionId, 'user', at, { text, time: { created: at } }); }
  assistant(sessionId: string, at: number, opts: { text?: string; completed?: number | null; finish?: string }): string {
    const content: unknown[] = [{ type: 'reasoning', text: 'r' }];
    if (opts.text !== undefined) content.push({ type: 'text', text: opts.text });
    const time: { created: number; completed?: number } = { created: at };
    if (opts.completed !== null && opts.completed !== undefined) time.completed = opts.completed;
    return this.message(sessionId, 'assistant', at, { content, finish: opts.finish ?? 'stop', time });
  }
  idle(sessionId: string, at: number): void { this.message(sessionId, 'idle', at, { outcome: 'succeeded', time: { created: at } }); }

  sync() {
    const store = openCodeStore(this.db, { now: () => this.now });
    return syncOpenCodeHistory({
      getActiveSessions: () => this.frozenSessions ?? store.sessions({ includeArchived: true }),
      getSessionMessages: (id) => store.messages(id),
      getLiveSessionIds: () => this.liveIds
    }, appDb);
  }
}

const rows = (id: string) => appDb.listSessionHistory(id).map((r) => ({ task: r.task, result: r.resultSummary, startedAt: r.startedAt, endedAt: r.endedAt }));
const minute = 60_000;
const base = Date.now() - 600 * minute;
const iso = (ms: number) => new Date(ms).toISOString();

// ================= 4. fuzzed interleavings =================

type Op =
  | { kind: 'newTurn'; text: string }
  | { kind: 'toolCalls' }
  | { kind: 'text'; text: string }
  | { kind: 'finish' }
  | { kind: 'strip' }
  | { kind: 'sync'; live: boolean };

function generateOps(r: () => number): Op[] {
  const ops: Op[] = [];
  const turns = 1 + int(r, 4);
  for (let t = 0; t < turns; t++) {
    ops.push({ kind: 'newTurn', text: pick(r, [`task ${t}`, 'same text', 'same text', '  padded  ']) });
    if (r() < 0.6) ops.push({ kind: 'sync', live: r() < 0.5 });
    const steps = int(r, 4);
    for (let s = 0; s < steps; s++) {
      ops.push(r() < 0.5 ? { kind: 'toolCalls' } : { kind: 'text', text: pick(r, ['partial', 'more', '', '  ']) });
      if (r() < 0.6) ops.push({ kind: 'sync', live: r() < 0.5 });
    }
    ops.push({ kind: 'text', text: pick(r, ['final answer', 'final answer', ''] ) });
    if (r() < 0.5) ops.push({ kind: 'sync', live: r() < 0.5 });
    ops.push({ kind: 'finish' });
    if (r() < 0.7) ops.push({ kind: 'sync', live: r() < 0.5 });
    if (r() < 0.3) { ops.push({ kind: 'strip' }); if (r() < 0.7) ops.push({ kind: 'sync', live: r() < 0.5 }); }
  }
  return ops;
}

interface Applied { openStart?: number; stripped: Set<number> }

function applyOp(w: World, id: string, op: Op, clock: { t: number }, state: Applied & { busy: boolean; turnStart?: number; assistants: string[]; turnStarts: Map<string, number> }): void {
  clock.t += 1_000;
  switch (op.kind) {
    case 'newTurn':
      w.user(id, clock.t, op.text);
      w.setTimes(id, { busy: clock.t });
      state.busy = true;
      state.turnStart = clock.t;
      break;
    case 'toolCalls':
      state.assistants.push(w.assistant(id, clock.t, { finish: 'tool-calls', completed: clock.t + 100 }));
      break;
    case 'text':
      state.assistants.push(w.assistant(id, clock.t, { text: op.text, completed: clock.t + 100 }));
      break;
    case 'finish': {
      // The last message of a turn must be a completed assistant message (otherwise it is an interrupted turn, tested separately).
      state.assistants.push(w.assistant(id, clock.t, { finish: 'stop', completed: clock.t + 100 }));
      clock.t += 1_000;
      w.idle(id, clock.t);
      w.setTimes(id, { idle: clock.t });
      state.busy = false;
      break;
    }
    case 'strip':
      for (const mid of state.assistants) {
        w.db.prepare(`UPDATE session_message SET data = json_remove(data, '$.content') WHERE id = ?`).run(mid);
        w.db.prepare(`DELETE FROM session_part WHERE message_id = ?`).run(mid);
      }
      state.stripped.add(-1); // marker: some result text was removed
      break;
    case 'sync':
      break;
  }
}

test('fuzz: interleaved syncs never duplicate a turn, never record an open busy turn, never lose a stored result, and converge to a fresh sync', () => {
  const r = rng(90210);
  const coverage = { openBusySyncs: 0, keptAfterStrip: 0, rowsSeen: 0, liveSyncs: 0 };
  for (let run = 0; run < 400; run++) {
    const ops = generateOps(r);
    const id = `ses_fz_${run}`;
    const w = new World();
    w.session(id, base);
    const clock = { t: base };
    const state = { stripped: new Set<number>(), busy: false, turnStart: undefined as number | undefined, assistants: [] as string[], turnStarts: new Map<string, number>() };
    const everNonEmpty = new Map<string, string>();
    const label = () => `run ${run} ops ${JSON.stringify(ops.map((o) => o.kind === 'sync' ? (o.live ? 'S' : 's') : o.kind))}`;

    for (const op of ops) {
      if (op.kind === 'sync') {
        if (op.live) w.liveIds.add(id); else w.liveIds.delete(id);
        w.sync();
        const current = rows(id);
        const starts = current.map((x) => x.startedAt);
        assert.equal(new Set(starts).size, starts.length, `duplicate turn start ${label()}`);
        coverage.rowsSeen += current.length;
        if (op.live) coverage.liveSyncs++;
        if (state.stripped.size && current.some((x) => x.result)) coverage.keptAfterStrip++;
        if (state.busy && state.turnStart !== undefined) {
          coverage.openBusySyncs++;
          assert.ok(!starts.includes(iso(state.turnStart)), `open busy turn recorded ${label()}`);
        }
        for (const row of current) {
          const prior = everNonEmpty.get(row.startedAt!);
          if (prior !== undefined) assert.ok(row.result && row.result.trim() !== '', `stored result replaced by empty ${label()}`);
          if (row.result) everNonEmpty.set(row.startedAt!, row.result);
        }
        continue;
      }
      applyOp(w, id, op, clock, state);
    }

    // Final state: the session is idle (every turn ended with `finish`).
    assert.equal(state.busy, false);
    w.liveIds.delete(id);
    w.sync();
    w.sync();
    const incremental = rows(id);

    // Fresh one-shot sync of the same final database under another session id.
    const fresh = `${id}_fresh`;
    w.db.exec(`
      INSERT INTO session_v2 SELECT '${fresh}', parent_id, directory, title, model, tokens_input, tokens_output, time_created, time_updated, time_archived, time_busy, time_idle, idle_outcome FROM session_v2 WHERE id = '${id}';
      INSERT INTO session_message SELECT id || '_f', '${fresh}', type, seq, time_created, data FROM session_message WHERE session_id = '${id}';
    `);
    w.sync();
    const oneShot = rows(fresh);

    assert.deepEqual(incremental.map((x) => [x.task, x.startedAt, x.endedAt]), oneShot.map((x) => [x.task, x.startedAt, x.endedAt]), `final rows differ from one-shot ${label()}`);
    if (!state.stripped.size) {
      assert.deepEqual(incremental.map((x) => x.result), oneShot.map((x) => x.result), `results differ from one-shot ${label()}`);
    } else {
      incremental.forEach((x, i) => {
        // Stripped text may linger in the incremental result (kept on purpose) but must never appear from nowhere.
        if (oneShot[i].result !== undefined) assert.equal(x.result, oneShot[i].result);
      });
    }
  }
  // The generator must actually reach the interesting states.
  assert.ok(coverage.openBusySyncs > 200, JSON.stringify(coverage));
  assert.ok(coverage.keptAfterStrip > 20, JSON.stringify(coverage));
  assert.ok(coverage.rowsSeen > 500 && coverage.liveSyncs > 200, JSON.stringify(coverage));
});

// ================= targeted sequences =================

test('lifecycle: busy -> tool-calls -> text -> idle -> new turn -> busy records exactly the finished turn at each step', () => {
  const w = new World();
  const id = 'ses_life';
  w.session(id, base, { busy: base + 1_000 });
  w.user(id, base + 1_000, 'turn one');
  w.sync();
  assert.deepEqual(rows(id), [], 'busy, nothing yet');

  w.assistant(id, base + 2_000, { finish: 'tool-calls', completed: base + 2_500 });
  w.sync();
  assert.deepEqual(rows(id), [], 'busy with a completed tool-calls message');

  w.assistant(id, base + 3_000, { text: 'one done', completed: base + 3_500 });
  w.sync();
  assert.deepEqual(rows(id), [], 'still busy: the text message alone does not end the turn');

  w.idle(id, base + 4_000);
  w.setTimes(id, { idle: base + 4_000 });
  w.sync();
  assert.deepEqual(rows(id).map((x) => [x.task, x.result]), [['turn one', 'one done']]);

  w.user(id, base + 10_000, 'turn two');
  w.setTimes(id, { busy: base + 10_000 });
  w.sync();
  assert.equal(rows(id).length, 1, 'new busy turn does not add or change a row');
  w.assistant(id, base + 11_000, { text: 'two done', completed: base + 11_500 });
  w.idle(id, base + 12_000);
  w.setTimes(id, { idle: base + 12_000 });
  w.sync();
  assert.deepEqual(rows(id).map((x) => [x.task, x.result]), [['turn one', 'one done'], ['turn two', 'two done']]);
});

test('a session that flips busy -> idle without any new message records its trailing question once', () => {
  const w = new World();
  const id = 'ses_flip';
  w.session(id, base, { busy: base + 1_000 });
  w.user(id, base + 1_000, 'cancelled prompt');
  w.sync();
  assert.deepEqual(rows(id), []);
  w.setTimes(id, { idle: base + 2_000 });
  w.sync();
  w.sync();
  assert.deepEqual(rows(id).map((x) => [x.task, x.result]), [['cancelled prompt', undefined]]);
});

test('duplicate user text in two turns gives two rows', () => {
  const w = new World();
  const id = 'ses_dup_text';
  w.session(id, base, { idle: base + 20_000 });
  w.user(id, base + 1_000, 'again');
  w.assistant(id, base + 2_000, { text: 'r1', completed: base + 3_000 });
  w.user(id, base + 10_000, 'again');
  w.assistant(id, base + 11_000, { text: 'r2', completed: base + 12_000 });
  w.sync();
  assert.deepEqual(rows(id).map((x) => [x.task, x.result]), [['again', 'r1'], ['again', 'r2']]);
});

test('FINDING: two user turns with the same time_created collapse into one history row', { todo: 'history identity (agent, startedAt) comes from the legacy design' }, () => {
  // FINDING (nit): history identity is (agent, startedAt). Two prompts stamped with the same millisecond
  // (queued / batch-inserted) are two turns, but the second overwrites the first row.
  const w = new World();
  const id = 'ses_same_ms';
  w.session(id, base, { idle: base + 20_000 });
  w.user(id, base + 1_000, 'first');
  w.assistant(id, base + 2_000, { text: 'r1', completed: base + 3_000 });
  w.user(id, base + 1_000, 'second');
  w.assistant(id, base + 4_000, { text: 'r2', completed: base + 5_000 });
  w.sync();
  assert.equal(rows(id).length, 2);
});

test('parts deleted between syncs: the stored result survives, live or not, with or without a time bump', () => {
  for (const live of [true, false]) {
    for (const bump of [true, false]) {
      const w = new World();
      const id = `ses_parts_${live}_${bump}`;
      w.session(id, base, { idle: base + 20_000 });
      w.user(id, base + 1_000, 'q');
      const mid = w.assistant(id, base + 2_000, { completed: base + 3_000 });
      w.db.prepare(`INSERT INTO session_part VALUES (?, ?, 0, 'text', ?)`).run(mid, id, JSON.stringify({ type: 'text', text: 'from a part' }));
      if (live) w.liveIds.add(id);
      w.sync();
      assert.equal(rows(id)[0].result, 'from a part');

      w.db.prepare(`DELETE FROM session_part WHERE message_id = ?`).run(mid);
      if (bump) w.setTimes(id, { idle: base + 30_000 });
      w.sync();
      assert.equal(rows(id).length, 1);
      assert.equal(rows(id)[0].result, 'from a part', `live=${live} bump=${bump}`);
    }
  }
});

test('a non-empty stored result is replaced by a different non-empty result, but kept when the rescan is empty after a later edit', () => {
  const w = new World();
  const id = 'ses_replace';
  w.session(id, base, { idle: base + 20_000 });
  w.user(id, base + 1_000, 'q');
  const mid = w.assistant(id, base + 2_000, { text: 'first draft', completed: base + 3_000 });
  w.liveIds.add(id);
  w.sync();
  w.db.prepare(`UPDATE session_message SET data = ? WHERE id = ?`).run(JSON.stringify({ content: [{ type: 'text', text: 'second draft' }], time: { completed: base + 3_000 } }), mid);
  w.sync();
  assert.equal(rows(id)[0].result, 'second draft');
  w.db.prepare(`UPDATE session_message SET data = ? WHERE id = ?`).run(JSON.stringify({ content: [], time: { completed: base + 3_000 } }), mid);
  w.sync();
  assert.equal(rows(id)[0].result, 'second draft');
});

test('documented limitation: a non-live idle session whose busy/idle/updated times do not change is not rescanned', () => {
  // The skip check relies on the normalized time_updated. A turn appended to the message table with no time
  // change (not something OpenCode does, since it sets time_busy/time_idle per turn) is only seen after a bump.
  const w = new World();
  const id = 'ses_nobump';
  w.session(id, base, { idle: base + 20_000 });
  w.user(id, base + 1_000, 'old');
  w.assistant(id, base + 2_000, { text: 'r1', completed: base + 3_000 });
  w.sync();
  w.user(id, base + 30_000, 'late question');
  w.assistant(id, base + 31_000, { text: 'r2', completed: base + 32_000 });
  w.sync();
  assert.equal(rows(id).length, 1, 'missed without a bump');
  w.setTimes(id, { idle: base + 40_000 });
  w.sync();
  assert.equal(rows(id).length, 2, 'seen after the bump');
});

test('turns older than the cutoff: skipped when they ended before it, kept when they ended after it', () => {
  const w = new World();
  const day = 24 * 60 * minute;
  const id = 'ses_cutoff';
  const old = Date.now() - 30 * day;
  w.session(id, old, { idle: Date.now() - minute });
  w.user(id, old + 1_000, 'ancient');
  w.assistant(id, old + 2_000, { text: 'ancient result', completed: old + 3_000 });
  // Started 20 days ago, but finished a minute ago.
  w.user(id, Date.now() - 20 * day, 'long runner');
  w.assistant(id, Date.now() - 2 * minute, { text: 'finally', completed: Date.now() - minute });
  w.sync();
  assert.deepEqual(rows(id).map((x) => x.task), ['long runner']);
  w.sync();
  assert.equal(rows(id).length, 1);
});

test('a turn that ends exactly at the cutoff boundary is deterministic across syncs', () => {
  const w = new World();
  const id = 'ses_boundary';
  const edge = Date.now() - 14 * 24 * 60 * minute;
  w.session(id, edge, { idle: Date.now() });
  w.user(id, edge - 1_000, 'edge');
  w.assistant(id, edge, { text: 'x', completed: edge + 1_000 });
  w.sync();
  const first = rows(id).length;
  w.setTimes(id, { idle: Date.now() + 1 });
  w.sync();
  assert.ok(rows(id).length >= first);
  assert.ok(rows(id).length <= 1);
});

test('race: sessions() snapshot taken before the turn started, messages() read after it began: the transient row heals to the fresh result', () => {
  const w = new World();
  const id = 'ses_race';
  w.session(id, base, { idle: base + 5_000 });
  w.user(id, base + 1_000, 'earlier');
  w.assistant(id, base + 2_000, { text: 'earlier done', completed: base + 3_000 });
  w.sync();
  const store = openCodeStore(w.db, { now: () => w.now });
  w.frozenSessions = store.sessions({ includeArchived: true }); // idle snapshot
  // The turn starts and gets a completed tool-calls message after the snapshot.
  w.user(id, base + 10_000, 'in flight');
  w.setTimes(id, { busy: base + 10_000 });
  w.assistant(id, base + 11_000, { text: 'working on it', finish: 'tool-calls', completed: base + 11_500 });
  w.sync();
  // Self-healing: the next sync with a fresh snapshot, after the turn ends.
  w.frozenSessions = undefined;
  w.assistant(id, base + 20_000, { text: 'all done', completed: base + 21_000 });
  w.idle(id, base + 22_000);
  w.setTimes(id, { idle: base + 22_000 });
  w.sync();
  const final = rows(id);
  assert.equal(final.length, 2);
  assert.deepEqual([final[1].task, final[1].result, final[1].endedAt], ['in flight', 'working on it\nall done', iso(base + 21_000)]);
});

test('FINDING: an interrupted turn followed by a newer turn is kept only if a sync happened in between (history depends on timing)', { todo: 'trailing-turn timing comes from the legacy design' }, () => {
  // FINDING (nit, inherited from the legacy design): the trailing-turn rule records an interrupted turn only
  // while it is the last turn. A fresh one-shot sync after a newer turn exists drops it.
  const incremental = new World();
  const a = 'ses_interrupt_inc';
  incremental.session(a, base, { idle: base + 2_000, busy: base + 1_000 });
  incremental.user(a, base + 1_000, 'interrupted prompt');
  incremental.sync();
  incremental.user(a, base + 10_000, 'next prompt');
  incremental.setTimes(a, { busy: base + 10_000 });
  incremental.assistant(a, base + 11_000, { text: 'ok', completed: base + 12_000 });
  incremental.setTimes(a, { idle: base + 13_000 });
  incremental.sync();

  const oneShot = new World();
  const b = 'ses_interrupt_fresh';
  oneShot.session(b, base, { idle: base + 13_000, busy: base + 10_000 });
  oneShot.user(b, base + 1_000, 'interrupted prompt');
  oneShot.user(b, base + 10_000, 'next prompt');
  oneShot.assistant(b, base + 11_000, { text: 'ok', completed: base + 12_000 });
  oneShot.sync();

  assert.deepEqual(rows(a).map((x) => x.task), rows(b).map((x) => x.task));
});

test('trailing interrupted turn: its endedAt drifts with unrelated session updates (documented)', () => {
  const w = new World();
  const id = 'ses_drift';
  w.session(id, base, { idle: base + 5_000 });
  w.user(id, base + 1_000, 'unanswered');
  w.sync();
  assert.equal(rows(id)[0].endedAt, iso(base + 5_000));
  w.setTimes(id, { updated: base + 50_000 });
  w.sync();
  // Not an assertion about desirability: the end time of the interrupted turn moves to the later time_updated.
  assert.equal(rows(id)[0].endedAt, iso(base + 50_000));
  assert.equal(rows(id).length, 1);
});

test('a stale busy flag (service killed mid-turn) holds the last turn back only until the 30 minute cap', () => {
  const w = new World();
  const id = 'ses_stale_busy';
  w.session(id, base, { busy: base + 10_000, idle: base + 5_000 });
  w.user(id, base + 1_000, 'finished before the crash');
  w.assistant(id, base + 2_000, { text: 'answer', completed: base + 3_000 });
  w.idle(id, base + 4_000);
  w.user(id, base + 10_000, 'killed mid turn');
  w.assistant(id, base + 11_000, { text: 'partial', finish: 'tool-calls', completed: base + 12_000 });
  w.sync();
  assert.deepEqual(rows(id).map((x) => x.task), ['finished before the crash']);
  // The service never comes back: once the busy flag is older than the cap the interrupted turn lands.
  w.now = base + 11_000 + OPENCODE_STALE_BUSY_MS + 1;
  w.sync();
  assert.deepEqual(rows(id).map((x) => x.task), ['finished before the crash', 'killed mid turn']);
});

test('live TUI session: the trailing question is not recorded while live, and is recorded once the TUI is gone', () => {
  const w = new World();
  const id = 'ses_live_trailing';
  w.session(id, base, { idle: base + 5_000 });
  w.user(id, base + 1_000, 'typed, no reply yet');
  w.liveIds.add(id);
  w.sync();
  assert.deepEqual(rows(id), []);
  w.liveIds.delete(id);
  w.sync();
  assert.deepEqual(rows(id).map((x) => x.task), ['typed, no reply yet']);
});

test('subagent sessions and archived sessions: no rows from children, archived parents still sync', () => {
  const w = new World();
  w.session('ses_p', base, { idle: base + 9_000 });
  w.session('ses_c', base, { idle: base + 9_000, parent: 'ses_p' });
  w.db.prepare(`UPDATE session_v2 SET time_archived = 5 WHERE id = 'ses_p'`).run();
  for (const id of ['ses_p', 'ses_c']) {
    w.user(id, base + 1_000, `task of ${id}`);
    w.assistant(id, base + 2_000, { text: 'r', completed: base + 3_000 });
  }
  w.sync();
  assert.equal(rows('ses_c').length, 0);
  assert.equal(rows('ses_p').length, 1);
});

test('a source that throws or returns junk does not escape syncOpenCodeHistory', () => {
  const junkSources = [
    { getActiveSessions: () => { throw new Error('boom'); }, getSessionMessages: () => [], getLiveSessionIds: () => new Set<string>() },
    { getActiveSessions: () => null as unknown as OpenCodeSession[], getSessionMessages: () => [], getLiveSessionIds: () => new Set<string>() },
    { getActiveSessions: () => [], getSessionMessages: () => [], getLiveSessionIds: () => { throw new Error('boom'); } }
  ];
  const original = console.error;
  console.error = () => {};
  try {
    for (const source of junkSources) {
      assert.doesNotThrow(() => syncOpenCodeHistory(source, appDb));
    }
  } finally {
    console.error = original;
  }
});

test('FINDING: one session with a non-numeric time_created aborts the whole sync, so later sessions get no history', () => {
  // FINDING (risk): `new Date(session.time_created).toISOString()` throws RangeError for NaN, and the single
  // try/catch around the loop turns that into "sync nothing more this round" for every following session.
  const w = new World();
  w.session('ses_bad', base, { idle: base + 90_000 });
  w.db.prepare(`UPDATE session_v2 SET time_created = 'garbage' WHERE id = 'ses_bad'`).run();
  w.user('ses_bad', base + 1_000, 'bad session task');
  w.assistant('ses_bad', base + 2_000, { text: 'r', completed: base + 3_000 });
  w.session('ses_after_bad', base, { idle: base + 9_000 });
  w.user('ses_after_bad', base + 1_000, 'good session task');
  w.assistant('ses_after_bad', base + 2_000, { text: 'r', completed: base + 3_000 });
  const original = console.error;
  console.error = () => {};
  try { w.sync(); } finally { console.error = original; }
  assert.equal(rows('ses_after_bad').length, 1);
});

test('NULL / odd ids and texts: a user message of only whitespace never starts a turn and null directory does not break sync', () => {
  const w = new World();
  const id = 'ses_odd';
  w.session(id, base, { idle: base + 9_000 });
  w.db.prepare(`UPDATE session_v2 SET directory = NULL, model = NULL, tokens_input = NULL WHERE id = ?`).run(id);
  w.user(id, base + 1_000, '   ');
  w.assistant(id, base + 2_000, { text: 'orphan reply', completed: base + 3_000 });
  w.user(id, base + 4_000, 'real');
  w.assistant(id, base + 5_000, { text: 'real reply', completed: base + 6_000 });
  w.sync();
  assert.deepEqual(rows(id).map((x) => [x.task, x.result]), [['real', 'real reply']]);
});

// ---- tests added to kill mutation survivors ----

test('an interrupted turn whose last assistant message never completed is recorded only once the session is not live, with the partial text', () => {
  const w = new World();
  const id = 'ses_incomplete_assistant';
  w.session(id, base, { idle: base + 9_000 });
  w.user(id, base + 1_000, 'long question');
  w.assistant(id, base + 2_000, { text: 'half an answ', completed: null });
  w.liveIds.add(id);
  w.sync();
  assert.deepEqual(rows(id), []);
  w.liveIds.delete(id);
  w.sync();
  assert.deepEqual(rows(id).map((x) => [x.task, x.result, x.endedAt]), [['long question', 'half an answ', iso(base + 9_000)]]);
});

test('an unfinished assistant message never produces an invalid end date (sync keeps working for other sessions)', () => {
  const w = new World();
  w.session('ses_unfinished', base, { idle: base + 90_000, updated: base + 90_000 });
  w.user('ses_unfinished', base + 1_000, 'unfinished');
  w.assistant('ses_unfinished', base + 2_000, { text: 'x', completed: null });
  w.session('ses_neighbour', base, { idle: base + 9_000 });
  w.user('ses_neighbour', base + 1_000, 'neighbour');
  w.assistant('ses_neighbour', base + 2_000, { text: 'ok', completed: base + 3_000 });
  w.sync();
  assert.equal(rows('ses_neighbour').length, 1);
  assert.equal(rows('ses_unfinished').length, 1);
});

test('a history row the user deleted is not resurrected by a later rescan', () => {
  const w = new World();
  const id = 'ses_deleted_row';
  w.session(id, base, { idle: base + 9_000 });
  w.user(id, base + 1_000, 'delete me');
  w.assistant(id, base + 2_000, { text: 'r', completed: base + 3_000 });
  w.sync();
  const [row] = appDb.listSessionHistory(id);
  appDb.deleteHistory(row.id);
  w.setTimes(id, { idle: base + 20_000 });
  w.sync();
  w.liveIds.add(id);
  w.sync();
  assert.deepEqual(rows(id), []);
});

test('cutoff boundary: a turn that ended exactly historyDays ago is kept, one millisecond earlier is dropped', () => {
  const fixedNow = Date.now();
  const edge = fixedNow - 14 * 24 * 60 * minute;
  const nowMock = mock.method(Date, 'now', () => fixedNow);
  try {
    for (const [id, endedAt, expected] of [['ses_edge_exact', edge, 1], ['ses_edge_before', edge - 1, 0]] as const) {
      const w = new World();
      w.session(id, edge - 10_000, { idle: fixedNow });
      w.user(id, endedAt - 1_000, 'edge task');
      w.assistant(id, endedAt - 500, { text: 'r', completed: endedAt });
      w.sync();
      assert.equal(rows(id).length, expected, id);
    }
  } finally {
    nowMock.mock.restore();
  }
});
