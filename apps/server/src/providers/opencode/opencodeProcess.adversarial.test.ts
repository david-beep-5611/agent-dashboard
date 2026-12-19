import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyOpencodeCommand, sessionIdFromCommand } from './opencodeProcess.js';

// Deterministic PRNG (mulberry32) so fuzz failures reproduce.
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
const pick = <T>(r: () => number, items: readonly T[]): T => items[Math.floor(r() * items.length)];

const KINDS = new Set(['tui', 'host', 'ignore']);
const NOISE = ['/home/user/project', './rel/path', '"quoted', "arg'", '日本語', 'émoji-😀', '--flag=value', '-x', '--', '=', '--=', 'ses_abc', '/a b/c',
  'attach', 'mini', '/', '\\\\win\\path', 'a'.repeat(500), '--port=4096', 'name=value', '~', '$HOME', '`tick`', ';', '&&', '|'];
// Tokens that make the classifier return 'ignore' regardless of position; excluded when we want to assert 'host'.
const POISON = /(^|\s)(--help|-h|--version|-v|--completions)(=|\s|$)|agent-monitor|agent-hook-forwarder|rg\s+.*opencode|ps\s+-eo|which\s+opencode/i;

function randomArgs(r: () => number, count: number): string[] {
  const args: string[] = [];
  for (let i = 0; i < count; i++) args.push(pick(r, NOISE));
  return args;
}

function globalFlags(r: () => number): string[] {
  const out: string[] = [];
  const n = Math.floor(r() * 4);
  for (let i = 0; i < n; i++) {
    out.push(...pick(r, [
      ['-s', 'ses_abc123'], ['--session', 'ses_abc123'], ['--session=ses_abc123'],
      ['-p', 'word'], ['--prompt', 'word'], ['--prompt=word'],
      ['--server', 'http://127.0.0.1:1'], ['--server=http://x'], ['--log-level', 'DEBUG'], ['--log-level=INFO'],
      ['--print-logs'], ['--pure'], ['-q']
    ] as string[][]));
  }
  return out;
}

test('fuzz: classify never throws and always returns one of the three kinds', () => {
  const r = rng(1234);
  const exes = ['opencode', '/home/u/.opencode/bin/opencode', '/usr/bin/opencode', 'node', '', ' ', 'opencode-pty', '/x/opencode', 'OPENCODE'];
  for (let i = 0; i < 5000; i++) {
    const exe = pick(r, exes);
    const tokens = [exe, ...globalFlags(r), ...randomArgs(r, Math.floor(r() * 8))];
    const joiner = pick(r, [' ', '  ', '\t', ' \n ']);
    const command = tokens.join(joiner);
    let kind: unknown;
    assert.doesNotThrow(() => { kind = classifyOpencodeCommand(command); }, command);
    assert.ok(KINDS.has(kind as string), `kind ${String(kind)} for ${JSON.stringify(command)}`);
  }
});

test('fuzz: `serve` and `run` after any global flags are never classified as tui', () => {
  const r = rng(99);
  for (let i = 0; i < 5000; i++) {
    const exe = pick(r, ['opencode', '/home/u/.opencode/bin/opencode', '/usr/local/bin/opencode']);
    const sub = pick(r, ['serve', 'run']);
    const command = [exe, ...globalFlags(r), sub, ...randomArgs(r, Math.floor(r() * 6))].join(' ');
    if (POISON.test(command)) continue;
    // A root -p/--prompt before the subcommand is a TUI by design (ps drops the quoting).
    if (/(^|\s)(-p|--prompt)(=|\s|$)/.test(command)) continue;
    assert.equal(classifyOpencodeCommand(command), 'host', command);
  }
});

test('fuzz: executables other than opencode / */bin/opencode are always ignored, whatever the arguments', () => {
  const r = rng(7);
  const exes = ['node', 'python3', 'opencode-pty', 'opencodex', '/usr/bin/opencode-pty', '/usr/local/bin/opencode2', 'xopencode',
    '/home/u/.cache/opencode/bin/opencode-pty/1.0/opencode-pty', 'bash', 'sh', '/opt/opencode', 'tsx', 'OpenCode'];
  for (let i = 0; i < 3000; i++) {
    const command = [pick(r, exes), ...globalFlags(r), pick(r, ['serve', 'run', 'attach', '/p', '']), ...randomArgs(r, Math.floor(r() * 5))].join(' ');
    assert.equal(classifyOpencodeCommand(command), 'ignore', command);
  }
});

test('very long and unicode input does not throw', () => {
  assert.doesNotThrow(() => classifyOpencodeCommand('opencode ' + '日本語 '.repeat(200000)));
  assert.doesNotThrow(() => classifyOpencodeCommand('opencode ' + '-s '.repeat(200000)));
  assert.doesNotThrow(() => classifyOpencodeCommand('\u0000opencode\u0000serve'));
  assert.equal(classifyOpencodeCommand('opencode serve'), classifyOpencodeCommand('opencode serve'));
});

test('FINDING: subcommand names that are Object.prototype keys return a non-kind value', () => {
  // FINDING: `OPENCODE_SUBCOMMANDS[token] ?? 'tui'` looks the token up on a plain object, so
  // `opencode constructor` (a project directory named like a prototype key) returns a function.
  for (const word of ['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__']) {
    const kind = classifyOpencodeCommand(`opencode ${word}`);
    assert.equal(kind, 'tui', `opencode ${word} returned ${typeof kind}`);
  }
});

test('FINDING: words inside a --prompt value that are subcommand names change the classification', () => {
  // FINDING: only the first token after -p/--prompt is skipped. `ps` shows the unquoted prompt, so a TUI
  // started with `opencode --prompt "please run the tests"` is seen as `opencode --prompt please run the tests`.
  assert.equal(classifyOpencodeCommand('opencode --prompt please run the tests'), 'tui');
  assert.equal(classifyOpencodeCommand('opencode -p fix auth'), 'tui');
  assert.equal(classifyOpencodeCommand('opencode -p explain mcp'), 'tui');
});

test('FINDING: a project path or prompt that mentions agent-monitor turns a real opencode command into ignore', () => {
  // FINDING (pre-existing exclusion, now also hides `host` commands): opencode in a directory called agent-monitor.
  assert.equal(classifyOpencodeCommand('opencode /home/u/work/agent-monitor'), 'tui');
  assert.equal(classifyOpencodeCommand('opencode run fix the agent-monitor bug'), 'host');
});

test('FINDING: a long argument made of repeated "rg " blocks the event loop (quadratic exclusion regex)', () => {
  // FINDING: /rg\s+.*opencode/ rescans the rest of the line from every "rg " ("arg ", "org " ... also match).
  const command = 'opencode run ' + 'rg '.repeat(25_000);
  const started = Date.now();
  classifyOpencodeCommand(command);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 500, `classify took ${elapsed} ms for a ${command.length} byte command`);
});

test('surprises (documented, not failures): flag-like values and paths', () => {
  // `--flag=value` and bare flags never reach the subcommand lookup.
  assert.equal(classifyOpencodeCommand('opencode --session=serve'), 'tui');
  assert.equal(classifyOpencodeCommand('opencode -s serve'), 'tui');
  assert.equal(classifyOpencodeCommand('opencode --log-level=serve run'), 'host');
  // Leading whitespace is tolerated (the pre-change regex required the command at column 0).
  assert.equal(classifyOpencodeCommand('   opencode serve'), 'host');
  // Case: the executable match is case-sensitive, the exclusion list is not.
  assert.equal(classifyOpencodeCommand('OPENCODE serve'), 'ignore');
});

test('sessionIdFromCommand: fuzz never throws and only returns ses_ ids that appear in the command', () => {
  const r = rng(55);
  for (let i = 0; i < 3000; i++) {
    const command = [pick(r, ['opencode', '/x/bin/opencode']), ...globalFlags(r), ...randomArgs(r, Math.floor(r() * 5))].join(pick(r, [' ', '\t', '  ']));
    let id: string | undefined;
    assert.doesNotThrow(() => { id = sessionIdFromCommand(command); });
    if (id !== undefined) {
      assert.match(id, /^ses_[A-Za-z0-9]+$/);
      assert.ok(command.includes(id), command);
    }
  }
});

test('FINDING: --session=<id> is skipped by the classifier but not understood by sessionIdFromCommand', () => {
  // FINDING: the classifier knows the `--session=ses_x` form, the explicit binding does not, so such a TUI
  // falls back to cwd matching and may be bound to the wrong session.
  assert.equal(sessionIdFromCommand('opencode --session=ses_abc123'), 'ses_abc123');
});
