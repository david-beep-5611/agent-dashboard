import { after, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

// `Database.ts` reads AGENT_MONITOR_DATA_DIR through `serverConfig` at module load,
// so point it at a throwaway directory before importing anything that pulls it in.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-monitor-approval-timeout-'));
process.env.AGENT_MONITOR_DATA_DIR = tmpDir;

const { StateStore, eventFromHook } = await import('./StateStore.js');
const { AppDatabase } = await import('../db/Database.js');

const db = new AppDatabase();
const store = new StateStore(db);

after(() => {
  mock.timers.reset();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function permissionRequest() {
  const { approval } = store.applyEvent(eventFromHook('claude', {
    hook_event_name: 'PermissionRequest',
    session_id: randomUUID(),
    cwd: '/tmp/project',
    tool_name: 'Bash',
    tool_input: { command: 'ls' }
  }));
  assert.ok(approval, 'PermissionRequest must create an approval');
  return approval;
}

function isPending(id: string): boolean {
  return db.listApprovals().some((approval) => approval.id === id);
}

test('timeout 0 never expires the approval; it waits for a decision', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const approval = permissionRequest();
    let settled = false;
    const decision = store.waitForApproval(approval.id, 0).then((value) => { settled = true; return value; });
    // A week of fake time: nothing may fire.
    mock.timers.tick(7 * 24 * 60 * 60 * 1000);
    await Promise.resolve();
    assert.equal(settled, false, 'decision must still be open');
    assert.ok(isPending(approval.id), 'approval must still be pending');

    store.resolveApproval(approval.id, 'approved');
    assert.equal((await decision)?.status, 'approved');
  } finally {
    mock.timers.reset();
  }
});

test('timeout 0 can still be rejected, and closing the hook still expires it', async () => {
  const rejected = permissionRequest();
  const rejectedDecision = store.waitForApproval(rejected.id, 0);
  store.resolveApproval(rejected.id, 'rejected');
  assert.equal((await rejectedDecision)?.status, 'rejected');

  // The router's connection-close handler resolves it as expired.
  const closed = permissionRequest();
  const closedDecision = store.waitForApproval(closed.id, 0);
  store.resolveApproval(closed.id, 'expired');
  assert.equal((await closedDecision)?.status, 'expired');
  assert.ok(!isPending(closed.id));
});

test('a positive timeout still expires the approval', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const approval = permissionRequest();
    const decision = store.waitForApproval(approval.id, 1000);
    mock.timers.tick(999);
    assert.ok(isPending(approval.id));
    mock.timers.tick(1);
    assert.equal((await decision)?.status, 'expired');
    assert.ok(!isPending(approval.id));
  } finally {
    mock.timers.reset();
  }
});

test('a timeout above the Node timer limit does not expire at once', async () => {
  const approval = permissionRequest();
  let settled = false;
  const decision = store.waitForApproval(approval.id, 2 ** 31).then((value) => { settled = true; return value; });
  // Unclamped, Node turns this into a 1 ms timer (TimeoutOverflowWarning).
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(settled, false);
  assert.ok(isPending(approval.id));
  store.resolveApproval(approval.id, 'approved');
  assert.equal((await decision)?.status, 'approved');
});
