import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Provider wiring test: a fake `ps` and a fake `claude` found through PATH, a throwaway $HOME holding the
// transcripts, and a real `sleep` process so the fake CLI row has a live pid. No real Claude session.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-monitor-claude-metrics-'));
const home = path.join(tmp, 'home');
const binDir = path.join(tmp, 'bin');
const psFixture = path.join(tmp, 'ps.out');
const agentsFixture = path.join(tmp, 'agents.json');
fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(binDir, { recursive: true });
fs.writeFileSync(path.join(binDir, 'ps'), `#!/bin/sh\ncat "${psFixture}"\n`, { mode: 0o755 });
fs.writeFileSync(path.join(binDir, 'claude'), `#!/bin/sh\ncat "${agentsFixture}"\n`, { mode: 0o755 });

const saved = {
  HOME: process.env.HOME,
  PATH: process.env.PATH,
  WPS: process.env.AGENT_MONITOR_WINDOWS_PS,
  CACHE: process.env.AGENT_MONITOR_CLAUDE_AGENTS_CACHE_MS
};
process.env.HOME = home;
process.env.PATH = `${binDir}:${process.env.PATH}`;
process.env.AGENT_MONITOR_WINDOWS_PS = '0';
process.env.AGENT_MONITOR_CLAUDE_AGENTS_CACHE_MS = '0';

const { ClaudeProvider, claudeTranscriptPath } = await import('./ClaudeProvider.js');

const child: ChildProcess = spawn('sleep', ['600'], { stdio: 'ignore' });
const pid = child.pid!;
fs.writeFileSync(psFixture, `${pid} 1 S 00:30 claude\n`);

after(() => {
  child.kill();
  process.env.HOME = saved.HOME;
  process.env.PATH = saved.PATH;
  if (saved.WPS === undefined) delete process.env.AGENT_MONITOR_WINDOWS_PS; else process.env.AGENT_MONITOR_WINDOWS_PS = saved.WPS;
  if (saved.CACHE === undefined) delete process.env.AGENT_MONITOR_CLAUDE_AGENTS_CACHE_MS; else process.env.AGENT_MONITOR_CLAUDE_AGENTS_CACHE_MS = saved.CACHE;
  fs.rmSync(tmp, { recursive: true, force: true });
});

function slug(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-');
}

function transcriptFile(cwd: string, sessionId: string): string {
  return path.join(home, '.claude', 'projects', slug(cwd), `${sessionId}.jsonl`);
}

function setSession(sessionId: string, cwd: string): void {
  fs.writeFileSync(agentsFixture, JSON.stringify([
    { id: sessionId, cwd, state: 'working', pid, sessionId, name: `name-${sessionId}`, startedAt: Date.now() - 60_000 }
  ]));
}

const base = Date.now() - 5 * 60_000;
function at(seconds: number): string {
  return new Date(base + seconds * 1000).toISOString();
}

function user(uuid: string, parentUuid: string | null, seconds: number): string {
  return JSON.stringify({ type: 'user', uuid, parentUuid, timestamp: at(seconds), message: { role: 'user', content: 'x' } });
}

function assistant(uuid: string, parentUuid: string, messageId: string, seconds: number, outputTokens: number): string {
  return JSON.stringify({
    type: 'assistant', uuid, parentUuid, timestamp: at(seconds), requestId: `req_${messageId}`,
    message: { id: messageId, role: 'assistant', model: 'claude-x', usage: { output_tokens: outputTokens } }
  });
}

// Two finished responses (closed by a following user record):
//   response 1: prompt at +0 s, first block +2 s, last block +4 s, 100 tokens -> ttft 2000 ms, gen 4000 ms
//   response 2: prompt at +10 s, first block +11 s, last block +13 s, 60 tokens -> ttft 1000 ms, gen 3000 ms
// Mean ttft 1500 ms; speed 160 tokens / 7 s = 22.857 -> 22.9.
function twoResponses(prefix: string): string[] {
  return [
    user(`${prefix}u1`, null, 0),
    assistant(`${prefix}a1`, `${prefix}u1`, `${prefix}m1`, 2, 50),
    assistant(`${prefix}a2`, `${prefix}a1`, `${prefix}m1`, 4, 100),
    user(`${prefix}u2`, `${prefix}a2`, 10),
    assistant(`${prefix}a3`, `${prefix}u2`, `${prefix}m2`, 11, 20),
    assistant(`${prefix}a4`, `${prefix}a3`, `${prefix}m2`, 13, 60),
    user(`${prefix}u3`, `${prefix}a4`, 20)
  ];
}

// A third response: prompt u3 at +20 s, first block +24 s, last +28 s, 80 tokens, closed by u4 at +30 s.
// Three responses: mean ttft (2000 + 1000 + 4000) / 3 = 2333 ms; speed 240 tokens / 15 s = 16.
function thirdResponse(prefix: string): string[] {
  return [
    assistant(`${prefix}a5`, `${prefix}u3`, `${prefix}m3`, 24, 30),
    assistant(`${prefix}a6`, `${prefix}a5`, `${prefix}m3`, 28, 80),
    user(`${prefix}u4`, `${prefix}a6`, 30)
  ];
}

function writeTranscript(file: string, lines: string[]): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.join('\n') + '\n');
}

function appendTranscript(file: string, lines: string[]): void {
  fs.appendFileSync(file, lines.join('\n') + '\n');
}

test('the card carries metrics read from the transcript of a cwd with dots and underscores', async () => {
  const cwd = path.join(tmp, 'my.proj_x');
  const sessionId = 'ses-two';
  writeTranscript(transcriptFile(cwd, sessionId), twoResponses('s1'));
  setSession(sessionId, cwd);
  const agents = await new ClaudeProvider().discover();
  assert.equal(agents.length, 1);
  assert.deepEqual(agents[0].metrics, { responses: 2, ttftMs: 1500, outTokensPerSec: 22.9, approximate: true });
});

test('a second discover after an append counts the new response, also behind 2 MB of earlier records', async () => {
  const cwd = path.join(tmp, 'big.proj_y');
  const sessionId = 'ses-big';
  const file = transcriptFile(cwd, sessionId);
  const padding: string[] = [];
  const padText = 'p'.repeat(1000);
  for (let i = 0; i < 2100; i++) {
    padding.push(JSON.stringify({ type: 'user', uuid: `pad${i}`, parentUuid: null, timestamp: at(-100), message: { content: padText } }));
  }
  writeTranscript(file, [...padding, ...twoResponses('s2')]);
  assert.ok(fs.statSync(file).size > 2 * 1024 * 1024);
  setSession(sessionId, cwd);
  const provider = new ClaudeProvider();
  const first = await provider.discover();
  assert.deepEqual(first[0].metrics, { responses: 2, ttftMs: 1500, outTokensPerSec: 22.9, approximate: true });

  appendTranscript(file, thirdResponse('s2'));
  const second = await provider.discover();
  assert.deepEqual(second[0].metrics, { responses: 3, ttftMs: 2333, outTokensPerSec: 16, approximate: true });
});

test('a session without a transcript file has metrics undefined', async () => {
  const cwd = path.join(tmp, 'nofile.proj');
  setSession('ses-none', cwd);
  const agents = await new ClaudeProvider().discover();
  assert.equal(agents.length, 1);
  assert.equal(agents[0].metrics, undefined);
});

test('claudeTranscriptPath follows the slug rule, needs a cwd and falls back to id', () => {
  const cwd = '/home/u/my.proj_x/ünï dir';
  const expected = path.join(home, '.claude', 'projects', '-home-u-my-proj-x--n--dir', 'abc.jsonl');
  assert.equal(claudeTranscriptPath({ sessionId: 'abc', cwd }), expected);
  assert.equal(claudeTranscriptPath({ sessionId: 'abc' }), undefined);
  assert.equal(claudeTranscriptPath({ id: 'abc', cwd }), expected);
  assert.equal(claudeTranscriptPath({ id: 'other', sessionId: 'abc', cwd }), expected);
  assert.equal(claudeTranscriptPath({ cwd }), undefined);
});
