import test from 'node:test';
import assert from 'node:assert/strict';
import type { WsMessage } from '@agent-monitor/shared';
import { openLiveConnection, type WsDeps, type WsLike } from './wsConnection';

class FakeSocket implements WsLike {
  onopen: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  closed = false;
  closeCalls = 0;

  constructor(readonly url: string) {}

  // The interface's close() only marks the socket closed; the browser delivers
  // the close event asynchronously, which tests trigger via closeEvent().
  close(): void {
    this.closed = true;
    this.closeCalls++;
  }

  open(): void {
    this.onopen?.({});
  }

  closeEvent(): void {
    this.closed = true;
    this.onclose?.({});
  }

  error(): void {
    this.onerror?.({});
  }

  message(data: unknown): void {
    this.onmessage?.({ data });
  }
}

class FakeTimers {
  private nextId = 1;
  pending: { id: number; fn: () => void; ms: number }[] = [];
  private cleared: { id: number; fn: () => void; ms: number }[] = [];

  setTimeout(fn: () => void, ms: number): number {
    const id = this.nextId++;
    this.pending.push({ id, fn, ms });
    return id;
  }

  clearTimeout(id: number): void {
    const index = this.pending.findIndex((entry) => entry.id === id);
    if (index < 0) return;
    const [entry] = this.pending.splice(index, 1);
    this.cleared.push(entry);
  }

  fire(id: number): void {
    const index = this.pending.findIndex((entry) => entry.id === id);
    if (index < 0) return;
    const [entry] = this.pending.splice(index, 1);
    entry.fn();
  }

  // Fires a timer that was cleared, simulating the race where a retry callback
  // runs after clearTimeout. The module's own `cleanedUp` guard must make it a
  // no-op, so tests can assert no socket is created.
  fireCleared(id: number): void {
    const index = this.cleared.findIndex((entry) => entry.id === id);
    if (index < 0) return;
    const [entry] = this.cleared.splice(index, 1);
    entry.fn();
  }
}

function makeDeps(): { deps: WsDeps; sockets: FakeSocket[]; timers: FakeTimers } {
  const sockets: FakeSocket[] = [];
  const timers = new FakeTimers();
  const deps: WsDeps = {
    create: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket;
    },
    setTimeout: (fn, ms) => timers.setTimeout(fn, ms),
    clearTimeout: (id) => timers.clearTimeout(id)
  };
  return { deps, sockets, timers };
}

const noop = () => {};

test('open reports onStatus(true)', () => {
  const { deps, sockets } = makeDeps();
  const statuses: boolean[] = [];
  openLiveConnection('ws://host/ws', deps, noop, (s) => statuses.push(s));
  assert.equal(sockets.length, 1);
  sockets[0].open();
  assert.deepEqual(statuses, [true]);
});

test('a JSON frame is delivered to onMessage', () => {
  const { deps, sockets } = makeDeps();
  const messages: WsMessage[] = [];
  openLiveConnection('ws://host/ws', deps, (m) => messages.push(m), noop);
  const message: WsMessage = { type: 'error', payload: { message: 'boom' } };
  sockets[0].message(JSON.stringify(message));
  assert.deepEqual(messages, [message]);
});

test('a malformed frame is ignored', () => {
  const { deps, sockets } = makeDeps();
  const messages: WsMessage[] = [];
  openLiveConnection('ws://host/ws', deps, (m) => messages.push(m), noop);
  sockets[0].message('not json');
  assert.deepEqual(messages, []);
});

test('close reports onStatus(false) and schedules one retry after retryMs that opens a new socket', () => {
  const { deps, sockets, timers } = makeDeps();
  const statuses: boolean[] = [];
  const cleanup = openLiveConnection('ws://host/ws', deps, noop, (s) => statuses.push(s), 5000);
  sockets[0].open();
  sockets[0].closeEvent();
  assert.deepEqual(statuses, [true, false]);
  assert.equal(timers.pending.length, 1);
  assert.equal(timers.pending[0].ms, 5000);
  timers.fire(timers.pending[0].id);
  assert.equal(sockets.length, 2);
  sockets[1].open();
  assert.deepEqual(statuses, [true, false, true]);
  cleanup();
});

test('after cleanup, a late close and error from the cleaned socket report no offline and schedule no retry', () => {
  const first = makeDeps();
  const second = makeDeps();
  const statuses: boolean[] = [];
  const onStatus = (s: boolean) => statuses.push(s);

  // StrictMode: mount -> cleanup -> mount. Connection 1's socket is closed by
  // its cleanup before it ever opens; connection 2 opens and reports live.
  const cleanupFirst = openLiveConnection('ws://host/ws', first.deps, noop, onStatus);
  cleanupFirst();

  const cleanupSecond = openLiveConnection('ws://host/ws', second.deps, noop, onStatus);
  second.sockets[0].open();
  assert.deepEqual(statuses, [true]);

  // Connection 1's socket now delivers its close and error late. Neither may
  // report offline (the recorded statuses must end with `true`) nor schedule a
  // retry.
  first.sockets[0].closeEvent();
  first.sockets[0].error();
  assert.deepEqual(statuses, [true]);
  assert.equal(first.timers.pending.length, 0);

  cleanupSecond();
});

test('a late message on a cleaned-up socket is not delivered', () => {
  const { deps, sockets } = makeDeps();
  const messages: WsMessage[] = [];
  const cleanup = openLiveConnection('ws://host/ws', deps, (m) => messages.push(m), noop);
  cleanup();
  sockets[0].message(JSON.stringify({ type: 'error', payload: { message: 'late' } }));
  assert.deepEqual(messages, []);
});

test('cleanup during a pending retry cancels it', () => {
  const { deps, sockets, timers } = makeDeps();
  const statuses: boolean[] = [];
  const cleanup = openLiveConnection('ws://host/ws', deps, noop, (s) => statuses.push(s));
  sockets[0].open();
  sockets[0].closeEvent();
  assert.equal(timers.pending.length, 1);
  const retryId = timers.pending[0].id;

  cleanup();
  assert.equal(timers.pending.length, 0);

  // Firing the cancelled timer id must not reconnect.
  timers.fire(retryId);
  assert.equal(sockets.length, 1);
  assert.deepEqual(statuses, [true, false]);
});

test('events from a socket that is no longer the current one are ignored', () => {
  const { deps, sockets, timers } = makeDeps();
  const statuses: boolean[] = [];
  const messages: WsMessage[] = [];
  openLiveConnection('ws://host/ws', deps, (m) => messages.push(m), (s) => statuses.push(s));
  sockets[0].open();
  sockets[0].closeEvent();
  timers.fire(timers.pending[0].id); // reconnect: socket B becomes current
  sockets[1].open();

  // A late error and message from the replaced socket A are ignored.
  sockets[0].error();
  sockets[0].message(JSON.stringify({ type: 'error', payload: { message: 'late' } }));
  assert.deepEqual(statuses, [true, false, true]);
  assert.deepEqual(messages, []);
});

test('cleanup called from inside onStatus(false) schedules no retry and no new socket', () => {
  const { deps, sockets, timers } = makeDeps();
  const statuses: boolean[] = [];
  let cleanup: (() => void) | undefined;
  const onStatus = (s: boolean) => {
    statuses.push(s);
    if (!s) cleanup?.();
  };
  cleanup = openLiveConnection('ws://host/ws', deps, noop, onStatus);
  sockets[0].open();
  sockets[0].closeEvent();
  assert.deepEqual(statuses, [true, false]);
  assert.equal(timers.pending.length, 0);
  assert.equal(sockets.length, 1);
});

test('an error on the current socket reports offline once and schedules nothing', () => {
  const { deps, sockets, timers } = makeDeps();
  const statuses: boolean[] = [];
  openLiveConnection('ws://host/ws', deps, noop, (s) => statuses.push(s));
  sockets[0].open();
  sockets[0].error();
  assert.deepEqual(statuses, [true, false]);
  assert.equal(timers.pending.length, 0);
});

test('with retryMs omitted the retry is scheduled after exactly 1500 ms', () => {
  const { deps, sockets, timers } = makeDeps();
  openLiveConnection('ws://host/ws', deps, noop, noop);
  sockets[0].closeEvent();
  assert.equal(timers.pending.length, 1);
  assert.equal(timers.pending[0].ms, 1500);
});

test('cleanup closes the current socket once and a second cleanup does nothing more', () => {
  const { deps, sockets } = makeDeps();
  const cleanup = openLiveConnection('ws://host/ws', deps, noop, noop);
  sockets[0].open();
  cleanup();
  assert.equal(sockets[0].closeCalls, 1);
  cleanup();
  assert.equal(sockets[0].closeCalls, 1);
  assert.equal(sockets.length, 1);
});

test('a late open and close from a replaced socket are ignored', () => {
  const { deps, sockets, timers } = makeDeps();
  const statuses: boolean[] = [];
  openLiveConnection('ws://host/ws', deps, noop, (s) => statuses.push(s));
  sockets[0].open();
  sockets[0].closeEvent();
  timers.fire(timers.pending[0].id); // reconnect: socket B becomes current
  sockets[1].open();
  assert.deepEqual(statuses, [true, false, true]);

  // A late open and close from the replaced socket A produce no onStatus and
  // schedule no retry.
  sockets[0].open();
  sockets[0].closeEvent();
  assert.deepEqual(statuses, [true, false, true]);
  assert.equal(timers.pending.length, 0);
});

test('a retry timer that fires after cleanup does not create a socket', () => {
  const { deps, sockets, timers } = makeDeps();
  const statuses: boolean[] = [];
  const cleanup = openLiveConnection('ws://host/ws', deps, noop, (s) => statuses.push(s));
  sockets[0].open();
  sockets[0].closeEvent();
  const retryId = timers.pending[0].id;

  cleanup();
  // Simulate the race where the retry callback runs despite clearTimeout; the
  // module's `cleanedUp` guard must make it a no-op.
  timers.fireCleared(retryId);
  assert.equal(sockets.length, 1);
  assert.deepEqual(statuses, [true, false]);
});
