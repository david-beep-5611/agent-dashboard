import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { OPENCODE_SESSION_START_GRACE_MS, planLiveCards, sessionLiveStatus } from './opencodeLive.js';
import type { TuiProcess } from './opencodeLive.js';
import type { OpenCodeSession } from './opencodeStore.js';

function session(id: string, directory: string, timeUpdated: number, activity?: OpenCodeSession['activity']): OpenCodeSession {
  return {
    id,
    title: id,
    directory,
    time_created: 1_000,
    time_updated: timeUpdated,
    time_archived: null,
    tokens_input: 0,
    tokens_output: 0,
    model: '{}',
    ...(activity ? { activity } : {})
  };
}

function tui(pid: number, cwd: string | undefined, startedAt?: number, command = 'opencode'): TuiProcess {
  return { pid, cwd, startedAt, command };
}

const legacy = session('ses_legacy', '/p', 10_000);
const busy = session('ses_busy', '/p', 10_000, { busy: true, lastActiveAt: 10_000 });
const idle = session('ses_idle', '/p', 10_000, { busy: false, outcome: 'succeeded', lastActiveAt: 10_000 });

describe('sessionLiveStatus', () => {
  it('legacy session: running with a TUI, no card without', () => {
    assert.equal(sessionLiveStatus(legacy, true, false), 'running');
    assert.equal(sessionLiveStatus(legacy, true, true), 'running');
    assert.equal(sessionLiveStatus(legacy, false, true), undefined);
    assert.equal(sessionLiveStatus(legacy, false, false), undefined);
  });

  it('busy session: running with a TUI; without a TUI only while a host is alive', () => {
    assert.equal(sessionLiveStatus(busy, true, false), 'running');
    assert.equal(sessionLiveStatus(busy, false, true), 'running');
    assert.equal(sessionLiveStatus(busy, false, false), undefined);
  });

  it('idle session: waiting_input with a TUI, never a card without', () => {
    assert.equal(sessionLiveStatus(idle, true, false), 'waiting_input');
    assert.equal(sessionLiveStatus(idle, true, true), 'waiting_input');
    assert.equal(sessionLiveStatus(idle, false, false), undefined);
    assert.equal(sessionLiveStatus(idle, false, true), undefined);
  });
});

describe('planLiveCards', () => {
  it('explicit -s binds that session even when another session in the cwd is newer', () => {
    const older = session('ses_older', '/p', 5_000, { busy: false, lastActiveAt: 5_000 });
    const newer = session('ses_newer', '/p', 9_000, { busy: false, lastActiveAt: 9_000 });
    const cards = planLiveCards({
      tuis: [tui(1, '/p', 1_000, 'opencode -s ses_older')],
      hostAlive: false,
      sessions: [newer, older]
    });
    assert.equal(cards.length, 1);
    const card = cards[0];
    assert.equal(card.kind, 'session');
    assert.ok(card.kind === 'session');
    assert.equal(card.session.id, 'ses_older');
    assert.equal(card.pid, 1);
  });

  it('a -s id that is not found falls back to cwd matching', () => {
    const s = session('ses_a', '/p', 9_000, { busy: false, lastActiveAt: 9_000 });
    const cards = planLiveCards({
      tuis: [tui(1, '/p', 1_000, 'opencode -s ses_missing')],
      hostAlive: false,
      sessions: [s]
    });
    assert.equal(cards.length, 1);
    assert.ok(cards[0].kind === 'session');
    assert.equal(cards[0].session.id, 'ses_a');
    assert.equal(cards[0].status, 'waiting_input');
  });

  it('two TUIs in one directory get different sessions, newest process gets newest session', () => {
    const s1 = session('ses_1', '/p', 5_000);
    const s2 = session('ses_2', '/p', 8_000);
    const cards = planLiveCards({
      tuis: [tui(10, '/p', 1_000), tui(20, '/p', 2_000)],
      hostAlive: false,
      sessions: [s1, s2]
    });
    const byPid = new Map(cards.map((c) => [c.kind === 'session' ? c.pid : c.pid, c]));
    const c20 = byPid.get(20);
    const c10 = byPid.get(10);
    assert.ok(c20 && c20.kind === 'session' && c10 && c10.kind === 'session');
    assert.equal(c20.session.id, 'ses_2');
    assert.equal(c10.session.id, 'ses_1');
  });

  it('grace window: a TUI started well after the last activity gets a placeholder', () => {
    const s = session('ses_old', '/p', 10_000);
    const late = planLiveCards({
      tuis: [tui(1, '/p', 10_000 + OPENCODE_SESSION_START_GRACE_MS + 1)],
      hostAlive: false,
      sessions: [s]
    });
    assert.deepEqual(late, [{ kind: 'placeholder', pid: 1, cwd: '/p', status: 'waiting_input' }]);

    const within = planLiveCards({
      tuis: [tui(1, '/p', 10_000 + OPENCODE_SESSION_START_GRACE_MS)],
      hostAlive: false,
      sessions: [s]
    });
    assert.equal(within.length, 1);
    assert.ok(within[0].kind === 'session');
    assert.equal(within[0].session.id, 'ses_old');
  });

  it('a TUI without a start time binds the newest session', () => {
    const cards = planLiveCards({ tuis: [tui(1, '/p')], hostAlive: false, sessions: [session('ses_x', '/p', 1)] });
    assert.ok(cards[0].kind === 'session');
    assert.equal(cards[0].session.id, 'ses_x');
  });

  it('normalizes trailing slashes and backslashes in directories', () => {
    const trailing = planLiveCards({ tuis: [tui(1, '/p/q')], hostAlive: false, sessions: [session('ses_t', '/p/q/', 1)] });
    assert.ok(trailing[0].kind === 'session');
    assert.equal(trailing[0].session.id, 'ses_t');

    const backslash = planLiveCards({ tuis: [tui(1, '/p/q')], hostAlive: false, sessions: [session('ses_b', '\\p\\q\\', 1)] });
    assert.ok(backslash[0].kind === 'session');
    assert.equal(backslash[0].session.id, 'ses_b');
  });

  it('a TUI with no cwd and no -s gets no card', () => {
    const cards = planLiveCards({ tuis: [tui(1, undefined)], hostAlive: true, sessions: [session('ses_x', '/p', 1)] });
    assert.deepEqual(cards, []);
  });

  it('placeholder uses the raw cwd and is waiting_input', () => {
    const cards = planLiveCards({ tuis: [tui(7, '/fresh/dir/')], hostAlive: true, sessions: [] });
    assert.deepEqual(cards, [{ kind: 'placeholder', pid: 7, cwd: '/fresh/dir/', status: 'waiting_input' }]);
  });

  it('a session bound to a TUI never also appears as a host card; busy bound session has pid', () => {
    const cards = planLiveCards({ tuis: [tui(3, '/p', 1_000)], hostAlive: true, sessions: [busy] });
    assert.equal(cards.length, 1);
    assert.ok(cards[0].kind === 'session');
    assert.equal(cards[0].session.id, 'ses_busy');
    assert.equal(cards[0].pid, 3);
    assert.equal(cards[0].status, 'running');
  });

  it('host cards have pid undefined and only exist when a host is alive', () => {
    const other = session('ses_other', '/elsewhere', 1, { busy: true, lastActiveAt: 1 });
    const withHost = planLiveCards({ tuis: [], hostAlive: true, sessions: [other, idle, legacy] });
    assert.equal(withHost.length, 1);
    assert.ok(withHost[0].kind === 'session');
    assert.equal(withHost[0].session.id, 'ses_other');
    assert.equal(withHost[0].pid, undefined);
    assert.equal(withHost[0].status, 'running');

    assert.deepEqual(planLiveCards({ tuis: [], hostAlive: false, sessions: [other] }), []);
  });

  it('orders explicit-bound cards first, then cwd groups, then host cards', () => {
    const explicit = session('ses_exp', '/a', 1, { busy: false, lastActiveAt: 1 });
    const cwdSession = session('ses_cwd', '/b', 1, { busy: false, lastActiveAt: 1 });
    const hosted = session('ses_host', '/c', 1, { busy: true, lastActiveAt: 1 });
    const cards = planLiveCards({
      tuis: [tui(1, '/b'), tui(2, '/z'), tui(3, '/a', undefined, 'opencode -s ses_exp')],
      hostAlive: true,
      sessions: [hosted, cwdSession, explicit]
    });
    assert.deepEqual(
      cards.map((c) => (c.kind === 'session' ? c.session.id : `proc_${c.pid}`)),
      ['ses_exp', 'ses_cwd', 'proc_2', 'ses_host']
    );
  });

  it('does not mutate its inputs', () => {
    const sessions = [session('ses_1', '/p', 5_000), session('ses_2', '/p', 8_000)];
    const tuis = [tui(10, '/p', 1_000), tui(20, '/p', 2_000)];
    const sessionsBefore = structuredClone(sessions);
    const tuisBefore = structuredClone(tuis);
    planLiveCards({ tuis, hostAlive: true, sessions });
    assert.deepEqual(sessions, sessionsBefore);
    assert.deepEqual(tuis, tuisBefore);
  });
});
