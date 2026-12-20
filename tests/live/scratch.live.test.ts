// Offline tests for the live harness helpers. They are NOT gated by
// AGENT_MONITOR_LIVE and never touch the real ~/.claude or ~/.claude.json:
// every one passes a mkdtemp dir as `home`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { HOOK_LOG_NAME, claudeArgs, createScratch, encodeProjectPath, hookLogCommand, removeProjectEntry } from './scratch.js';
import { ESC, ENTER, startTerminal, stripAnsi } from './terminal.js';

const repoRoot = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));
const FORWARDER_URL = 'http://127.0.0.1:4321/api/hooks/claude';

function tempHome(): string {
  return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'agent-monitor-livetest-home-'));
}

function writeClaudeJson(home: string, value: unknown, indent: number | string = 2): string {
  const file = path.join(home, '.claude.json');
  fs.writeFileSync(file, `${JSON.stringify(value, null, indent)}\n`, { mode: 0o600 });
  return file;
}

function readJson(file: string): any {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---- encodeProjectPath -------------------------------------------------

test('encodeProjectPath replaces every non-alphanumeric character with a dash', () => {
  assert.equal(encodeProjectPath('/home/x/y'), '-home-x-y');
  assert.equal(encodeProjectPath('/tmp/agent-monitor-live-a1B2c3'), '-tmp-agent-monitor-live-a1B2c3');
  assert.equal(encodeProjectPath('/a b/c_d.e'), '-a-b-c-d-e');
});

// ---- claudeArgs --------------------------------------------------------

test('claudeArgs starts Claude on haiku with project settings and the default permission mode', () => {
  const args = claudeArgs();
  assert.deepEqual(args, ['--model', 'haiku', '--setting-sources', 'project,local', '--permission-mode', 'default']);
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'default');
});

// ---- hookLogCommand ----------------------------------------------------

function runLogger(logFile: string, input: string): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync('sh', ['-c', hookLogCommand(logFile)], { input, encoding: 'utf8' });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

test('hookLogCommand appends one line with the time and the event name, and nothing else', () => {
  const dir = tempHome();
  try {
    const file = path.join(dir, HOOK_LOG_NAME);
    const run = runLogger(file, '{"hook_event_name":"Notification","message":"SECRET"}');
    assert.equal(run.status, 0);
    assert.equal(run.stdout, '');
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(!text.includes('SECRET'));
    const lines = text.split('\n').filter((l) => l !== '');
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^\d+ Notification$/);
    assert.ok(text.endsWith('\n'));

    runLogger(file, '{"hook_event_name":"Stop"}');
    const two = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l !== '');
    assert.equal(two.length, 2);
    assert.match(two[1], /^\d+ Stop$/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('hookLogCommand exits 0 and prints nothing on bad input, and never logs another name', () => {
  const dir = tempHome();
  try {
    const file = path.join(dir, HOOK_LOG_NAME);
    for (const input of ['not json', '', '{"hook_event_name":"Bad Name!"}', '{"hook_event_name":5}', '{}']) {
      const run = runLogger(file, input);
      assert.equal(run.status, 0, JSON.stringify(input));
      assert.equal(run.stdout, '', JSON.stringify(input));
      assert.equal(run.stderr, '', JSON.stringify(input));
    }
    const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    for (const line of text.split('\n').filter((l) => l !== '')) {
      assert.match(line, /^\d+ \?$/);
    }
    assert.ok(!text.includes('Bad'));
    // An unwritable log file does not make the hook fail.
    const unwritable = runLogger(path.join(dir, 'missing-dir', HOOK_LOG_NAME), '{"hook_event_name":"Stop"}');
    assert.equal(unwritable.status, 0);
    assert.equal(unwritable.stdout, '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- createScratch -----------------------------------------------------

test('createScratch writes the project settings, the probe agent and returns the id', async () => {
  const home = tempHome();
  const scratch = await createScratch({ forwarderUrl: FORWARDER_URL, home });
  try {
    assert.equal(path.dirname(scratch.dir), fs.realpathSync(os.tmpdir()));
    assert.match(path.basename(scratch.dir), /^agent-monitor-live-[A-Za-z0-9]+$/);
    assert.equal(scratch.id, path.basename(scratch.dir));

    const settings = readJson(path.join(scratch.dir, '.claude', 'settings.json'));
    const events = ['PermissionRequest', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'Notification',
      'UserPromptSubmit', 'Stop', 'StopFailure', 'SessionEnd', 'SubagentStop'];
    assert.deepEqual(Object.keys(settings.hooks).sort(), [...events].sort());
    const forwarder = path.join(repoRoot, 'scripts', 'agent-hook-forwarder.mjs');
    for (const event of events) {
      assert.equal(settings.hooks[event].length, 1, event);
      const entry = settings.hooks[event][0];
      assert.equal(entry.matcher, '*', event);
      assert.deepEqual(entry.hooks[0], {
        type: 'command',
        command: `node "${forwarder}" claude "${FORWARDER_URL}"`,
        timeout: event === 'PermissionRequest' ? 600 : 5
      }, event);
      if (event === 'PermissionRequest') {
        assert.equal(entry.hooks.length, 1, event);
      } else {
        assert.equal(entry.hooks.length, 2, event);
        assert.deepEqual(entry.hooks[1], {
          type: 'command',
          command: hookLogCommand(path.join(scratch.dir, HOOK_LOG_NAME)),
          timeout: 5
        }, event);
      }
    }
    assert.equal(HOOK_LOG_NAME, 'hook-events.log');
    assert.ok(fs.existsSync(forwarder), 'the forwarder path in the settings must exist');

    const probe = fs.readFileSync(path.join(scratch.dir, '.claude', 'agents', 'probe.md'), 'utf8');
    assert.match(probe, /^---\n/);
    assert.match(probe, /^name: probe$/m);
    assert.match(probe, /^description: Runs one tiny shell command when asked\.$/m);
    assert.match(probe, /^tools: Bash$/m);
    const body = probe.split(/^---$/m)[2] ?? '';
    assert.ok(body.trim().length > 0 && !body.trim().includes('\n'), 'the body is one line');
  } finally {
    await scratch.cleanup();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ---- removeProjectEntry ------------------------------------------------

test('removeProjectEntry removes only the scratch key and keeps everything else identical', () => {
  const home = tempHome();
  try {
    const original = {
      numStartups: 12,
      theme: 'dark',
      nested: { a: [1, 2, { b: null }], c: 'x' },
      projects: {
        '/tmp/scratch-one': { allowedTools: [], hasTrustDialogAccepted: true },
        '/other/project': { allowedTools: ['Bash'], lastCost: 1.5 },
        '/another': {}
      }
    };
    const file = writeClaudeJson(home, original);
    assert.equal(removeProjectEntry(file, '/tmp/scratch-one'), true);
    const expected = structuredClone(original) as any;
    delete expected.projects['/tmp/scratch-one'];
    assert.deepEqual(readJson(file), expected);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'the mode of the original is kept');
    assert.deepEqual(fs.readdirSync(home), ['.claude.json'], 'no temp file is left behind');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('removeProjectEntry returns false and does not write when the key is absent', () => {
  const home = tempHome();
  try {
    const file = writeClaudeJson(home, { projects: { '/other': { a: 1 } } });
    const before = fs.statSync(file);
    const text = fs.readFileSync(file, 'utf8');
    assert.equal(removeProjectEntry(file, '/tmp/not-there'), false);
    assert.equal(fs.readFileSync(file, 'utf8'), text);
    assert.equal(fs.statSync(file).mtimeMs, before.mtimeMs);
    assert.equal(fs.statSync(file).ino, before.ino, 'the file was not replaced');
    // No `projects` object at all, and no file at all.
    const bare = writeClaudeJson(home, { theme: 'dark' });
    assert.equal(removeProjectEntry(bare, '/tmp/x'), false);
    assert.equal(removeProjectEntry(path.join(home, 'missing.json'), '/tmp/x'), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('removeProjectEntry retries when another writer changes the file before the rename', () => {
  const home = tempHome();
  try {
    const file = writeClaudeJson(home, { projects: { '/tmp/scratch-two': {}, '/other': { v: 1 } } });
    const attempts: number[] = [];
    const removed = removeProjectEntry(file, '/tmp/scratch-two', {
      beforeRename(attempt) {
        attempts.push(attempt);
        if (attempt === 1) {
          // Another Claude session writes a new project into the file.
          const current = readJson(file);
          current.projects['/written/meanwhile'] = { v: 2 };
          fs.writeFileSync(file, `${JSON.stringify(current, null, 2)}\n`);
        }
      }
    });
    assert.equal(removed, true);
    assert.deepEqual(attempts, [1, 2]);
    // The other writer's change survives: the result was rebuilt from the new content.
    assert.deepEqual(readJson(file), { projects: { '/other': { v: 1 }, '/written/meanwhile': { v: 2 } } });
    assert.deepEqual(fs.readdirSync(home), ['.claude.json']);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('removeProjectEntry notices a change of mtime alone', () => {
  const home = tempHome();
  try {
    const file = writeClaudeJson(home, { projects: { '/tmp/scratch-three': {} } });
    const attempts: number[] = [];
    removeProjectEntry(file, '/tmp/scratch-three', {
      beforeRename(attempt) {
        attempts.push(attempt);
        if (attempt === 1) {
          const later = new Date(Date.now() + 60_000);
          fs.utimesSync(file, later, later);
        }
      }
    });
    assert.deepEqual(attempts, [1, 2]);
    assert.deepEqual(readJson(file), { projects: {} });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('removeProjectEntry throws after 3 changed attempts and leaves the file as the other writer wrote it', () => {
  const home = tempHome();
  try {
    const file = writeClaudeJson(home, { projects: { '/tmp/scratch-four': {}, '/other': {} } });
    let counter = 0;
    const attempts: number[] = [];
    assert.throws(
      () => removeProjectEntry(file, '/tmp/scratch-four', {
        beforeRename(attempt) {
          attempts.push(attempt);
          counter += 1;
          const current = readJson(file);
          current.counter = counter;
          fs.writeFileSync(file, `${JSON.stringify(current, null, 2)}\n`);
        }
      }),
      /3 attempts/
    );
    assert.deepEqual(attempts, [1, 2, 3]);
    const result = readJson(file);
    assert.equal(result.counter, 3);
    assert.ok('/tmp/scratch-four' in result.projects, 'nothing was written over the other writer');
    assert.deepEqual(fs.readdirSync(home), ['.claude.json'], 'temp files are removed');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ---- cleanup / assertNoTraces -----------------------------------------

function seedTraces(home: string, dir: string): { projectFolder: string; otherFolder: string; claudeJson: string } {
  const projects = path.join(home, '.claude', 'projects');
  const projectFolder = path.join(projects, encodeProjectPath(dir));
  const otherFolder = path.join(projects, '-home-someone-else');
  fs.mkdirSync(path.join(projectFolder, 'sess', 'subagents'), { recursive: true });
  fs.writeFileSync(path.join(projectFolder, 'sess.jsonl'), '{}\n');
  fs.writeFileSync(path.join(projectFolder, 'sess', 'subagents', 'agent-a.jsonl'), '{}\n');
  fs.mkdirSync(otherFolder, { recursive: true });
  fs.writeFileSync(path.join(otherFolder, 'keep.jsonl'), '{}\n');
  const claudeJson = writeClaudeJson(home, {
    theme: 'dark',
    projects: { [dir]: { hasTrustDialogAccepted: true }, '/home/someone/else': { keep: true } }
  });
  return { projectFolder, otherFolder, claudeJson };
}

test('cleanup removes the session folder, the claude.json entry and the scratch dir, and nothing else', async () => {
  const home = tempHome();
  const scratch = await createScratch({ forwarderUrl: FORWARDER_URL, home });
  try {
    const { projectFolder, otherFolder, claudeJson } = seedTraces(home, scratch.dir);
    assert.throws(() => scratch.assertNoTraces(), /agent-monitor-live-/);

    await scratch.cleanup();

    assert.equal(fs.existsSync(projectFolder), false);
    assert.equal(fs.existsSync(scratch.dir), false);
    assert.ok(fs.existsSync(path.join(otherFolder, 'keep.jsonl')), 'another project folder is untouched');
    assert.deepEqual(readJson(claudeJson), { theme: 'dark', projects: { '/home/someone/else': { keep: true } } });
    scratch.assertNoTraces();
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('cleanup runs every step when one fails, then rethrows the first error', async () => {
  const home = tempHome();
  const scratch = await createScratch({ forwarderUrl: FORWARDER_URL, home });
  try {
    const { projectFolder } = seedTraces(home, scratch.dir);
    // A claude.json that is not JSON makes the entry removal throw.
    fs.writeFileSync(path.join(home, '.claude.json'), 'not json');
    await assert.rejects(() => scratch.cleanup());
    assert.equal(fs.existsSync(projectFolder), false, 'the folder step still ran');
    assert.equal(fs.existsSync(scratch.dir), false, 'the dir step still ran');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('assertNoTraces passes when clean and throws for each kind of leftover', async () => {
  const home = tempHome();
  const scratch = await createScratch({ forwarderUrl: FORWARDER_URL, home });
  try {
    // The scratch dir itself still exists.
    assert.throws(() => scratch.assertNoTraces(), /still exists/);
    fs.rmSync(scratch.dir, { recursive: true, force: true });
    scratch.assertNoTraces();

    // A leftover entry in projects/ that carries the id token.
    const leftover = path.join(home, '.claude', 'projects', `-somewhere-${scratch.id}-x`);
    fs.mkdirSync(leftover, { recursive: true });
    assert.throws(() => scratch.assertNoTraces(), /projects/);
    fs.rmSync(leftover, { recursive: true });
    scratch.assertNoTraces();

    // The path in claude.json, in any key or value.
    const file = writeClaudeJson(home, { projects: {}, history: [`opened ${scratch.dir}/a`] });
    assert.throws(() => scratch.assertNoTraces(), /\.claude\.json/);
    writeClaudeJson(home, { note: `token ${scratch.id}` });
    assert.throws(() => scratch.assertNoTraces(), /\.claude\.json/);
    fs.writeFileSync(file, '{"projects":{}}');
    scratch.assertNoTraces();
  } finally {
    fs.rmSync(scratch.dir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ---- terminal.ts --------------------------------------------------------

test('stripAnsi removes escape sequences and carriage returns', () => {
  assert.equal(stripAnsi('\u001b[31mred\u001b[0m text'), 'red text');
  assert.equal(stripAnsi('a\r\nb\r\n'), 'a\nb\n');
  assert.equal(stripAnsi('\u001b[2K\u001b[1G> hi\u001b[?25l'), '> hi');
  assert.equal(stripAnsi('\u001b]0;title\u0007body'), 'body');
  assert.equal(stripAnsi('\u001b]8;;http://x\u001b\\link\u001b]8;;\u001b\\'), 'link');
  assert.equal(stripAnsi('\u001b(Bplain\u001b='), 'plain');
  assert.equal(stripAnsi('Do\u001b[1Cyou\u001b[2Cwant'), 'Do you want', 'cursor-forward keeps words apart');
  assert.equal(stripAnsi('no escapes'), 'no escapes');
});

test('the terminal driver sends keys, reads the screen and stops (no Claude involved)', async (t) => {
  const term = startTerminal({
    cwd: os.tmpdir(),
    command: 'sh',
    args: ['-c', 'echo ready; read line; echo "got:$line"; sleep 30']
  });
  t.after(() => term.stop());
  const first = await term.waitFor(/ready/, 10_000);
  assert.match(first, /ready/);
  term.send('hello');
  term.send(ENTER);
  const screen = await term.waitFor(/got:hello/, 10_000);
  assert.ok(!screen.includes('\r'));
  assert.ok(!screen.includes(ESC));
  await assert.rejects(() => term.waitFor(/never-appears/, 300), /never-appears|last/i);
  const started = Date.now();
  await term.stop();
  assert.ok(Date.now() - started < 5000);
  await term.stop(); // stop never throws and may be called twice
  await sleep(0);
});
