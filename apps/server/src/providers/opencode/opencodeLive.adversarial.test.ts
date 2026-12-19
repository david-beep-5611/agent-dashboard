import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { OPENCODE_SESSION_START_GRACE_MS, planLiveCards, sessionLiveStatus } from './opencodeLive.js';
import type { LiveCard, TuiProcess } from './opencodeLive.js';
import { mapV2Session, openCodeStore } from './opencodeStore.js';
import type { OpenCodeSession } from './opencodeStore.js';
import { sessionIdFromCommand } from './opencodeProcess.js';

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

function session(id: string, directory: string, timeUpdated: number, activity?: OpenCodeSession['activity']): OpenCodeSession {
  return {
    id, title: id, directory, time_created: 1_000, time_updated: timeUpdated, time_archived: null,
    tokens_input: 0, tokens_output: 0, model: '{}', ...(activity ? { activity } : {})
  };
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

const DIRS = ['/a', '/a/b', '/a/b/', '/c', 'C:\\w', 'C:/w', '/'];
interface Scenario { tuis: TuiProcess[]; hostAlive: boolean; sessions: OpenCodeSession[] }

function randomScenario(r: () => number, opts: { activity: 'none' | 'mixed'; explicit: boolean }): Scenario {
  const sessions: OpenCodeSession[] = [];
  const sessionCount = int(r, 8);
  for (let i = 0; i < sessionCount; i++) {
    const updated = 1_000 + int(r, 20) * 1_000;
    const activity = opts.activity === 'none' ? undefined
      : pick(r, [undefined, { busy: true, lastActiveAt: updated }, { busy: false, outcome: 'succeeded' as const, lastActiveAt: updated }]);
    sessions.push(session(`ses_${i}`, pick(r, DIRS), updated, activity));
  }
  sessions.sort((a, b) => b.time_updated - a.time_updated);
  const tuis: TuiProcess[] = [];
  const tuiCount = int(r, 6);
  for (let i = 0; i < tuiCount; i++) {
    let command = 'opencode';
    if (opts.explicit && r() < 0.4) command = `opencode -s ses_${int(r, 10)}`;
    tuis.push({ pid: 100 + i, startedAt: r() < 0.15 ? undefined : 1_000 + int(r, 20) * 1_000, cwd: r() < 0.15 ? undefined : pick(r, DIRS), command });
  }
  return { tuis, hostAlive: r() < 0.5, sessions };
}

const sessionCards = (cards: LiveCard[]) => cards.filter((c): c is Extract<LiveCard, { kind: 'session' }> => c.kind === 'session');

test('fuzz: planner invariants hold on random session and TUI sets', () => {
  const r = rng(2024);
  for (let n = 0; n < 4000; n++) {
    const scenario = randomScenario(r, { activity: 'mixed', explicit: true });
    const before = structuredClone(scenario);
    const frozen = deepFreeze(structuredClone(scenario));
    const cards = planLiveCards(frozen);
    const again = planLiveCards(structuredClone(scenario));
    const label = JSON.stringify(scenario);

    assert.deepEqual(scenario, before, 'inputs unchanged');
    assert.deepEqual(cards, again, `same output for same input ${label}`);

    const ids = sessionCards(cards).map((c) => c.session.id);
    assert.equal(new Set(ids).size, ids.length, `session twice ${label}`);

    const pids = cards.filter((c) => c.pid !== undefined).map((c) => c.pid);
    assert.equal(new Set(pids).size, pids.length, `pid twice ${label}`);

    for (const tui of scenario.tuis) {
      const own = cards.filter((c) => c.pid === tui.pid);
      if (tui.cwd) assert.equal(own.length, 1, `tui ${tui.pid} with cwd needs exactly one card ${label}`);
      else assert.ok(own.length <= 1, `tui ${tui.pid} without cwd`);
    }

    for (const card of cards) {
      if (card.kind === 'placeholder') {
        assert.equal(card.status, 'waiting_input');
        continue;
      }
      assert.equal(card.status, sessionLiveStatus(card.session, card.pid !== undefined, scenario.hostAlive), label);
      if (card.pid === undefined) {
        assert.ok(scenario.hostAlive, `host card without host ${label}`);
        assert.equal(card.session.activity?.busy, true, `host card for non-busy session ${label}`);
      }
    }

    // Every busy session with no TUI is shown iff a host is alive.
    const boundIds = new Set(ids.filter((_, i) => sessionCards(cards)[i].pid !== undefined));
    for (const s of scenario.sessions) {
      if (boundIds.has(s.id)) continue;
      const shown = ids.includes(s.id);
      assert.equal(shown, scenario.hostAlive && s.activity?.busy === true, `host card rule ${s.id} ${label}`);
    }
  }
});

// ---- oracle: the binding of the pre-change discover() at 3c630e6 (status ignored) ----

type Binding = Array<{ pid: number; session: string | null }>;

function oldBinding(tuis: TuiProcess[], sessions: OpenCodeSession[], explicitOf: (command: string) => string | undefined): Binding {
  const out: Binding = [];
  const assigned = new Set<string>();
  const explicitPids = new Set<number>();
  for (const row of tuis) {
    const explicitId = explicitOf(row.command);
    if (!explicitId) continue;
    const found = sessions.find((item) => item.id === explicitId);
    if (!found) continue;
    explicitPids.add(row.pid);
    assigned.add(found.id);
    out.push({ pid: row.pid, session: found.id });
  }
  const byDir = new Map<string, TuiProcess[]>();
  for (const row of tuis) {
    if (explicitPids.has(row.pid)) continue;
    const cwd = row.cwd;
    if (!cwd) continue;
    const list = byDir.get(cwd) ?? [];
    list.push(row);
    byDir.set(cwd, list);
  }
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '');
  for (const [cwd, rows] of byDir) {
    const dirSessions = sessions
      .filter((s) => !assigned.has(s.id) && norm(s.directory) === norm(cwd))
      .sort((a, b) => b.time_updated - a.time_updated);
    for (const row of [...rows].sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))) {
      const found = dirSessions.find((item) => !assigned.has(item.id)
        && (row.startedAt === undefined || item.time_updated >= row.startedAt - 5_000));
      if (found) {
        assigned.add(found.id);
        out.push({ pid: row.pid, session: found.id });
      } else {
        out.push({ pid: row.pid, session: null });
      }
    }
  }
  return out;
}

function newBinding(cards: LiveCard[]): Binding {
  return cards.filter((c) => c.pid !== undefined)
    .map((c) => ({ pid: c.pid!, session: c.kind === 'session' ? c.session.id : null }));
}

const byPid = (b: Binding) => [...b].sort((x, y) => x.pid - y.pid);

test('equivalence: without -s the binding equals the pre-change discover() binding on random inputs', () => {
  const r = rng(31337);
  for (let n = 0; n < 4000; n++) {
    const scenario = randomScenario(r, { activity: 'none', explicit: false });
    const expected = byPid(oldBinding(scenario.tuis, scenario.sessions, () => undefined));
    const actual = byPid(newBinding(planLiveCards(scenario)));
    assert.deepEqual(actual, expected, JSON.stringify(scenario));
  }
});

test('equivalence: with -s (using the fixed regex) binding equals the old structure unless two TUIs name the same session', () => {
  const r = rng(555);
  let duplicates = 0;
  for (let n = 0; n < 4000; n++) {
    const scenario = randomScenario(r, { activity: 'none', explicit: true });
    const named = scenario.tuis.map((t) => sessionIdFromCommand(t.command)).filter((id): id is string => id !== undefined && scenario.sessions.some((s) => s.id === id));
    const hasDuplicate = new Set(named).size !== named.length;
    const expected = byPid(oldBinding(scenario.tuis, scenario.sessions, sessionIdFromCommand));
    const actual = byPid(newBinding(planLiveCards(scenario)));
    if (hasDuplicate) { duplicates++; continue; }
    assert.deepEqual(actual, expected, JSON.stringify(scenario));
  }
  assert.ok(duplicates > 0, 'generator must exercise duplicate -s');
});

test('two TUIs naming the same session: the first keeps it, the second falls back to cwd matching (documented deviation)', () => {
  const s = session('ses_x', '/a', 5_000);
  const cards = planLiveCards({
    tuis: [
      { pid: 1, cwd: '/a', startedAt: 1_000, command: 'opencode -s ses_x' },
      { pid: 2, cwd: '/a', startedAt: 1_000, command: 'opencode -s ses_x' }
    ],
    hostAlive: false,
    sessions: [s]
  });
  assert.deepEqual(newBinding(cards), [{ pid: 1, session: 'ses_x' }, { pid: 2, session: null }]);
});

// ---- grace window boundary and ordering ----

test('grace window: session exactly GRACE before the process start still binds, one ms earlier does not', () => {
  const start = 100_000;
  const exact = planLiveCards({ tuis: [{ pid: 1, cwd: '/a', startedAt: start, command: 'opencode' }], hostAlive: false,
    sessions: [session('s', '/a', start - OPENCODE_SESSION_START_GRACE_MS)] });
  assert.equal(exact[0].kind, 'session');
  const early = planLiveCards({ tuis: [{ pid: 1, cwd: '/a', startedAt: start, command: 'opencode' }], hostAlive: false,
    sessions: [session('s', '/a', start - OPENCODE_SESSION_START_GRACE_MS - 1)] });
  assert.equal(early[0].kind, 'placeholder');
});

// ---- path normalization: surprising matches ----

const matches = (cwd: string, dir: string): boolean =>
  planLiveCards({ tuis: [{ pid: 1, cwd, startedAt: 1_000, command: 'opencode' }], hostAlive: false, sessions: [session('s', dir, 5_000)] })[0].kind === 'session';

test('path normalization: trailing slashes and backslash separators match', () => {
  assert.ok(matches('/a/b', '/a/b/'));
  assert.ok(matches('/a/b///', '/a/b'));
  assert.ok(matches('C:\\w\\', 'C:/w'));
});

test('path normalization: dot segments, inner double slashes, case and "(deleted)" do NOT match (documented)', () => {
  assert.equal(matches('/a/b/../b', '/a/b'), false);
  assert.equal(matches('/a//b', '/a/b'), false);
  assert.equal(matches('/a/./b', '/a/b'), false);
  assert.equal(matches('/A/B', '/a/b'), false);
  // readlink(/proc/pid/cwd) appends " (deleted)" when the directory was removed.
  assert.equal(matches('/a/b (deleted)', '/a/b'), false);
});

test('path normalization: the root directory "/" matches an empty session directory', () => {
  // Surprise: both normalize to ''. A TUI at / is bound to any session whose directory is '' (or '/' or '//').
  assert.equal(matches('/', ''), true);
  assert.equal(matches('//', '/'), true);
});

test('FINDING: a session row with a NULL directory crashes the whole planner when any TUI has a cwd', () => {
  // FINDING: normalizePath(session.directory) is called for every session of every cwd group, and the v2
  // adapter passes `directory` through unchanged, so one bad row makes discover() throw for all cards.
  // The row goes through the v2 mapper, which now turns a NULL directory into ''.
  const bad = mapV2Session({
    id: 'ses_null', title: null, directory: null as unknown as string, model: null, tokens_input: 0, tokens_output: 0,
    time_created: 1_000, time_updated: 5_000, time_archived: null, time_busy: null, time_idle: null, idle_outcome: null
  });
  const good = session('ses_good', '/a', 5_000);
  assert.doesNotThrow(() => planLiveCards({
    tuis: [{ pid: 1, cwd: '/a', startedAt: 1_000, command: 'opencode' }],
    hostAlive: false,
    sessions: [bad, good]
  }));
});

test('FINDING: end to end, a v2 row with NULL directory reaches the planner and throws', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, model TEXT, tokens_input INTEGER,
      tokens_output INTEGER, time_created INTEGER, time_updated INTEGER, time_archived INTEGER, time_busy INTEGER, time_idle INTEGER, idle_outcome TEXT);
    CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT);
    INSERT INTO session_v2 (id, directory, time_created, time_updated) VALUES ('ses_n', NULL, 1, 5000);
  `);
  const sessions = openCodeStore(db).sessions({ includeArchived: false });
  assert.equal(sessions.length, 1);
  assert.doesNotThrow(() => planLiveCards({ tuis: [{ pid: 1, cwd: '/a', startedAt: 1, command: 'opencode' }], hostAlive: false, sessions }));
});

test('a run/host session in the same cwd as an idle TUI with no session row steals the TUI binding (documented design risk)', () => {
  // The placeholder TUI at the prompt has no row yet; an `opencode run` session started after it in the
  // same directory is the newest session there and gets bound to the TUI (card becomes running with the TUI pid).
  const hostRun = session('ses_run', '/a', 10_000, { busy: true, lastActiveAt: 10_000 });
  const cards = planLiveCards({ tuis: [{ pid: 1, cwd: '/a', startedAt: 5_000, command: 'opencode' }], hostAlive: true, sessions: [hostRun] });
  assert.deepEqual(newBinding(cards), [{ pid: 1, session: 'ses_run' }]);
});
