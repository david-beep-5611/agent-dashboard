import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Provider wiring test: a fake `ps` found through PATH, a throwaway $HOME holding a seeded v2 database,
// and real `sleep` processes so that /proc/<pid>/cwd resolves. No network, no real OpenCode.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-monitor-opencode-metrics-'));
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
function setProcesses(rows: Array<{ pid: number; command: string }>): void {
  fs.writeFileSync(psFixture, rows.map((r) => `${r.pid} 1 S 00:30 ${r.command}`).join('\n') + '\n');
}

after(() => {
  for (const child of children) child.kill();
  process.env.HOME = saved.HOME;
  process.env.PATH = saved.PATH;
  if (saved.WPS === undefined) delete process.env.AGENT_MONITOR_WINDOWS_PS; else process.env.AGENT_MONITOR_WINDOWS_PS = saved.WPS;
  fs.rmSync(tmp, { recursive: true, force: true });
});

interface AssistantSeed {
  created?: number;
  firstToken?: number;
  streamed?: number;
  completed?: number;
  output?: number;
  reasoning?: number;
}

const dbFile = path.join(dbDir, 'opencode.db');
let seq = 0;

function seed(sessions: Array<{ id: string; parent?: string | null; updated?: number }>): void {
  fs.rmSync(dbFile, { force: true });
  const db = new DatabaseSync(dbFile);
  db.exec(`
    CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, model TEXT, tokens_input INTEGER,
      tokens_output INTEGER, time_created INTEGER, time_updated INTEGER, time_archived INTEGER, time_busy INTEGER, time_idle INTEGER, idle_outcome TEXT);
    CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT);
  `);
  for (const s of sessions) {
    const t = s.updated ?? Date.now();
    db.prepare(`INSERT INTO session_v2 VALUES (?, ?, ?, 'title', '{"id":"model-x"}', 1, 2, ?, ?, NULL, NULL, ?, NULL)`)
      .run(s.id, s.parent ?? null, projectDir, t - 100_000, t, t);
    db.prepare(`INSERT INTO session_message VALUES (?, ?, 'user', ?, ?, ?)`).run(`${s.id}_u`, s.id, ++seq, t - 90_000, JSON.stringify({ text: `prompt of ${s.id}` }));
  }
  db.close();
}

function addAssistant(sessionId: string, name: string, m: AssistantSeed): void {
  const time: Record<string, number> = {};
  if (m.created !== undefined) time.created = m.created;
  if (m.firstToken !== undefined) time.firstToken = m.firstToken;
  if (m.streamed !== undefined) time.streamed = m.streamed;
  if (m.completed !== undefined) time.completed = m.completed;
  const data = {
    role: 'assistant',
    time,
    tokens: { input: 10, output: m.output ?? 0, reasoning: m.reasoning ?? 0, cache: { read: 0, write: 0 } },
    finish: 'stop'
  };
  const db = new DatabaseSync(dbFile);
  db.prepare(`INSERT INTO session_message VALUES (?, ?, 'assistant', ?, ?, ?)`)
    .run(`${sessionId}_${name}`, sessionId, ++seq, m.created ?? Date.now(), JSON.stringify(data));
  db.close();
}

function setUpdated(sessionId: string, value: number): void {
  const db = new DatabaseSync(dbFile);
  db.prepare(`UPDATE session_v2 SET time_updated = ?, time_idle = ? WHERE id = ?`).run(value, value, sessionId);
  db.close();
}

test('a card carries the metrics of the session assistant messages', async () => {
  const t = Date.now() - 60_000;
  seed([{ id: 'ses_two' }]);
  addAssistant('ses_two', 'a1', { created: t, firstToken: t + 2_000, streamed: t + 10_000, completed: t + 10_500, output: 100, reasoning: 60 });
  addAssistant('ses_two', 'a2', { created: t + 20_000, firstToken: t + 21_000, streamed: t + 25_000, completed: t + 25_500, output: 80, reasoning: 0 });
  const pid = spawnIn(projectDir);
  setProcesses([{ pid, command: 'opencode' }]);
  const agents = await new OpenCodeProvider().discover();
  assert.equal(agents.length, 1);
  // TTFT (2000 + 1000) / 2; speed (160 + 80) tokens / (10 000 + 5 000) ms = 16 tok/s.
  assert.deepEqual(agents[0].metrics, { responses: 2, ttftMs: 1500, outTokensPerSec: 16, approximate: false });
});

test('the metrics refresh when the session is updated and stay cached when it is not', async () => {
  const t = Date.now() - 60_000;
  const updated = Date.now() - 30_000;
  seed([{ id: 'ses_cache', updated }]);
  addAssistant('ses_cache', 'a1', { created: t, firstToken: t + 2_000, streamed: t + 10_000, output: 80, reasoning: 0 });
  const pid = spawnIn(projectDir);
  setProcesses([{ pid, command: 'opencode' }]);
  const provider = new OpenCodeProvider();
  const first = await provider.discover();
  assert.deepEqual(first[0].metrics, { responses: 1, ttftMs: 2000, outTokensPerSec: 8, approximate: false });

  // A new message without a newer time_updated: the cached read is reused, the numbers stay.
  addAssistant('ses_cache', 'a2', { created: t + 20_000, firstToken: t + 20_500, streamed: t + 22_500, output: 100, reasoning: 0 });
  const stale = await provider.discover();
  assert.deepEqual(stale[0].metrics, first[0].metrics);

  // time_updated raised: the next discover reads the messages again.
  setUpdated('ses_cache', updated + 10_000);
  const fresh = await provider.discover();
  // TTFT (2000 + 500) / 2; speed (80 + 100) tokens / (10 000 + 2 500) ms = 14.4 tok/s.
  assert.deepEqual(fresh[0].metrics, { responses: 2, ttftMs: 1250, outTokensPerSec: 14.4, approximate: false });
});

test('a session without assistant messages has no metrics', async () => {
  seed([{ id: 'ses_none' }]);
  const pid = spawnIn(projectDir);
  setProcesses([{ pid, command: 'opencode' }]);
  const agents = await new OpenCodeProvider().discover();
  assert.equal(agents.length, 1);
  assert.equal(agents[0].metrics, undefined);
});

test('a subagent (child) session has no card', async () => {
  const t = Date.now() - 60_000;
  seed([{ id: 'ses_parent_x' }, { id: 'ses_child_x', parent: 'ses_parent_x' }]);
  addAssistant('ses_child_x', 'a1', { created: t, firstToken: t + 1_000, streamed: t + 5_000, output: 50, reasoning: 0 });
  setProcesses([{ pid: 4242, command: 'opencode serve' }]);
  assert.deepEqual(await new OpenCodeProvider().discover(), []);
});

test('a placeholder card (a TUI without a bound session) has no metrics', async () => {
  fs.rmSync(dbFile, { force: true });
  const pid = spawnIn(projectDir);
  setProcesses([{ pid, command: 'opencode' }]);
  const agents = await new OpenCodeProvider().discover();
  assert.equal(agents.length, 1);
  assert.equal(agents[0].metadata?.pendingSession, true);
  assert.equal(agents[0].metrics, undefined);
  assert.equal('metrics' in agents[0], false);
});

test('an old message without streamed and firstToken adds nothing and does not break the others', async () => {
  const t = Date.now() - 60_000;
  seed([{ id: 'ses_old' }]);
  addAssistant('ses_old', 'a0', { created: t - 30_000, completed: t - 25_000, output: 500, reasoning: 0 });
  addAssistant('ses_old', 'a1', { created: t, firstToken: t + 2_000, streamed: t + 10_000, output: 100, reasoning: 60 });
  const pid = spawnIn(projectDir);
  setProcesses([{ pid, command: 'opencode' }]);
  const agents = await new OpenCodeProvider().discover();
  assert.equal(agents.length, 1);
  assert.deepEqual(agents[0].metrics, { responses: 1, ttftMs: 2000, outTokensPerSec: 16, approximate: false });
});
