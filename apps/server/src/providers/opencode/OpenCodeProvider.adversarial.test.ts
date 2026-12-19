import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Provider wiring test: a fake `ps` found through PATH, a throwaway $HOME holding a seeded v2 database,
// and real `sleep` processes so that /proc/<pid>/cwd resolves. No network, no real OpenCode.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-monitor-opencode-prov-'));
const home = path.join(tmp, 'home');
const binDir = path.join(tmp, 'bin');
const projectDir = fs.realpathSync(fs.mkdtempSync(path.join(tmp, 'proj-')));
const dbDir = path.join(home, '.local', 'share', 'opencode');
const psFixture = path.join(tmp, 'ps.out');
fs.mkdirSync(dbDir, { recursive: true });
fs.mkdirSync(binDir, { recursive: true });
fs.writeFileSync(path.join(binDir, 'ps'), `#!/bin/sh\ncat "${psFixture}"\n`, { mode: 0o755 });

const saved = { HOME: process.env.HOME, PATH: process.env.PATH, WPS: process.env.AGENT_MONITOR_WINDOWS_PS };
process.env.HOME = home;
process.env.PATH = `${binDir}:${process.env.PATH}`;
process.env.AGENT_MONITOR_WINDOWS_PS = '0';

const { OpenCodeProvider } = await import('./OpenCodeProvider.js');

const children: ChildProcess[] = [];
function spawnIn(cwd: string): number {
  const child = spawn('sleep', ['600'], { cwd, stdio: 'ignore' });
  children.push(child);
  return child.pid!;
}
function setProcesses(rows: Array<{ pid: number; stat?: string; etime?: string; command: string }>): void {
  fs.writeFileSync(psFixture, rows.map((r) => `${r.pid} 1 ${r.stat ?? 'S'} ${r.etime ?? '00:30'} ${r.command}`).join('\n') + '\n');
}

after(() => {
  for (const child of children) child.kill();
  process.env.HOME = saved.HOME;
  process.env.PATH = saved.PATH;
  if (saved.WPS === undefined) delete process.env.AGENT_MONITOR_WINDOWS_PS; else process.env.AGENT_MONITOR_WINDOWS_PS = saved.WPS;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const dbFile = path.join(dbDir, 'opencode.db');
function seed(sessions: Array<{ id: string; dir?: string; updated?: number; busy?: number | null; idle?: number | null; outcome?: string | null; parent?: string | null }>): void {
  fs.rmSync(dbFile, { force: true });
  const db = new DatabaseSync(dbFile);
  db.exec(`
    CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, model TEXT, tokens_input INTEGER,
      tokens_output INTEGER, time_created INTEGER, time_updated INTEGER, time_archived INTEGER, time_busy INTEGER, time_idle INTEGER, idle_outcome TEXT);
    CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT);
  `);
  let seq = 0;
  for (const s of sessions) {
    const t = s.updated ?? Date.now();
    db.prepare(`INSERT INTO session_v2 VALUES (?, ?, ?, 'title', '{"id":"model-x"}', 1, 2, ?, ?, NULL, ?, ?, ?)`)
      .run(s.id, s.parent ?? null, s.dir ?? projectDir, t - 1_000, t, s.busy ?? null, s.idle ?? null, s.outcome ?? null);
    db.prepare(`INSERT INTO session_message VALUES (?, ?, 'user', ?, ?, ?)`).run(`${s.id}_m`, s.id, ++seq, t - 500, JSON.stringify({ text: `prompt of ${s.id}` }));
  }
  db.close();
}

test('an idle TUI bound to a v2 session is waiting_input, carries the pid and the task, and shows up in getLiveSessionIds', async () => {
  const pid = spawnIn(projectDir);
  seed([{ id: 'ses_idle', idle: Date.now(), busy: Date.now() - 5_000, outcome: 'failed' }]);
  setProcesses([{ pid, command: 'opencode' }]);
  const provider = new OpenCodeProvider();
  const agents = await provider.discover();
  assert.equal(agents.length, 1);
  assert.equal(agents[0].status, 'waiting_input');
  assert.equal(agents[0].pid, pid);
  assert.equal(agents[0].task, 'prompt of ses_idle');
  assert.equal(agents[0].metadata?.idleOutcome, 'failed');
  assert.equal(agents[0].metadata?.model, 'model-x');
  assert.deepEqual([...provider.getLiveSessionIds()], ['ses_idle']);
});

test('a SIGSTOPped (state T) opencode TUI is ignored entirely', async () => {
  const pid = spawnIn(projectDir);
  seed([{ id: 'ses_stopped', idle: Date.now() }]);
  setProcesses([{ pid, stat: 'T', command: 'opencode' }]);
  const agents = await new OpenCodeProvider().discover();
  assert.deepEqual(agents, []);
});

test('a busy session with no TUI gets no card, whether or not a host runs; it still counts as live for the sync', async () => {
  seed([{ id: 'ses_host', busy: Date.now() }]);
  setProcesses([{ pid: 4242, command: '/home/u/.opencode/bin/opencode serve --service' }]);
  const provider = new OpenCodeProvider();
  assert.deepEqual(await provider.discover(), []);
  // History sync treats busy sessions as live through `activity.busy`, not through getLiveSessionIds().
  assert.deepEqual([...provider.getLiveSessionIds()], []);

  setProcesses([]);
  assert.deepEqual(await new OpenCodeProvider().discover(), []);
});

test('the opencode service alone produces no card and no placeholder, even with an idle session in its cwd', async () => {
  seed([{ id: 'ses_service', dir: os.homedir(), idle: Date.now() }]);
  setProcesses([
    { pid: 10, command: '/home/u/.opencode/bin/opencode serve --service' },
    { pid: 11, command: '/home/u/.cache/opencode/bin/opencode-pty/1.0/opencode-pty daemon' }
  ]);
  assert.deepEqual(await new OpenCodeProvider().discover(), []);
});

test('subagent sessions are never cards, even when busy with a live host', async () => {
  seed([{ id: 'ses_parent', idle: Date.now() }, { id: 'ses_child', parent: 'ses_parent', busy: Date.now() }]);
  setProcesses([{ pid: 10, command: 'opencode serve' }]);
  assert.deepEqual(await new OpenCodeProvider().discover(), []);
});

test('a TUI without a database yet gets the 待命题 placeholder as waiting_input', async () => {
  fs.rmSync(dbFile, { force: true });
  const pid = spawnIn(projectDir);
  setProcesses([{ pid, command: 'opencode' }]);
  const agents = await new OpenCodeProvider().discover();
  assert.equal(agents.length, 1);
  assert.equal(agents[0].status, 'waiting_input');
  assert.equal(agents[0].task, '待命题');
  assert.equal(agents[0].metadata?.pendingSession, true);
});

test('a card disappears when the TUI exits (status idle is filtered) and the live ids follow the last plan', async () => {
  const pid = spawnIn(projectDir);
  seed([{ id: 'ses_gone', idle: Date.now() }]);
  setProcesses([{ pid, command: 'opencode' }]);
  const provider = new OpenCodeProvider();
  assert.equal((await provider.discover()).length, 1);
  setProcesses([]);
  assert.deepEqual(await provider.discover(), []);
  assert.deepEqual([...provider.getLiveSessionIds()], []);
});

test('a TUI whose session goes busy flips to running on the next poll and back to waiting_input', async () => {
  const pid = spawnIn(projectDir);
  seed([{ id: 'ses_flip', idle: Date.now() }]);
  setProcesses([{ pid, command: 'opencode' }]);
  const provider = new OpenCodeProvider();
  assert.equal((await provider.discover())[0].status, 'waiting_input');
  const db = new DatabaseSync(dbFile);
  db.prepare(`UPDATE session_v2 SET time_busy = ? WHERE id = 'ses_flip'`).run(Date.now() + 1_000);
  db.close();
  assert.equal((await provider.discover())[0].status, 'running');
  const db2 = new DatabaseSync(dbFile);
  db2.prepare(`UPDATE session_v2 SET time_idle = ? WHERE id = 'ses_flip'`).run(Date.now() + 2_000);
  db2.close();
  assert.equal((await provider.discover())[0].status, 'waiting_input');
});

test('FINDING: a TUI started with --prompt "... run ..." is still a TUI card', async () => {
  // FINDING: see opencodeProcess.adversarial.test.ts; here the effect is a lost card.
  const pid = spawnIn(projectDir);
  seed([{ id: 'ses_prompt', idle: Date.now() }]);
  setProcesses([{ pid, command: 'opencode --prompt please run the tests' }]);
  const agents = await new OpenCodeProvider().discover();
  assert.equal(agents.length, 1);
});

test('FINDING: one v2 session row with a NULL directory makes discover() reject, so no card is shown at all', async () => {
  // FINDING (risk): normalizePath(null) throws inside planLiveCards; DiscoveryService gets a rejected promise.
  const pid = spawnIn(projectDir);
  seed([{ id: 'ses_ok', idle: Date.now() }, { id: 'ses_nulldir', idle: Date.now() - 1_000 }]);
  const db = new DatabaseSync(dbFile);
  db.prepare(`UPDATE session_v2 SET directory = NULL WHERE id = 'ses_nulldir'`).run();
  db.close();
  setProcesses([{ pid, command: 'opencode' }]);
  const agents = await new OpenCodeProvider().discover();
  assert.equal(agents.length, 1);
});

test('one v2 session row with a non-numeric time_updated does not make discover() reject (was FINDING F2)', async () => {
  // mapV2Session used to yield NaN, and buildSessionCard then threw RangeError on new Date(NaN).toISOString().
  seed([{ id: 'ses_nan', busy: Date.now() }, { id: 'ses_fine', busy: Date.now() - 1_000 }]);
  const db = new DatabaseSync(dbFile);
  db.prepare(`UPDATE session_v2 SET time_updated = 'soon', time_busy = 'x' WHERE id = 'ses_nan'`).run();
  db.close();
  const pidNan = spawnIn(projectDir);
  const pidFine = spawnIn(projectDir);
  setProcesses([
    { pid: pidNan, command: 'opencode -s ses_nan' },
    { pid: pidFine, command: 'opencode -s ses_fine' }
  ]);
  const agents = await new OpenCodeProvider().discover();
  assert.deepEqual(agents.map((a) => a.providerInstanceId).sort(), ['ses_fine', 'ses_nan']);
});
