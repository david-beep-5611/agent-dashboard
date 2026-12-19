import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyOpencodeCommand,
  OPENCODE_SUBCOMMANDS,
  sessionIdFromCommand
} from './opencodeProcess.js';

test('classifies interactive TUI commands as tui', () => {
  const tuiCommands = [
    'opencode',
    '/home/user/.opencode/bin/opencode',
    'opencode -s ses_abc123',
    'opencode --session ses_abc123 /home/user/proj',
    'opencode /home/user/proj',
    'opencode .',
    'opencode --standalone',
    'opencode -c',
    'opencode mini',
    'opencode attach http://127.0.0.1:4096',
    'opencode -p run',
    'opencode --log-level debug',
    'opencode --server=http://x serve-dir'
  ];
  for (const command of tuiCommands) {
    assert.equal(classifyOpencodeCommand(command), 'tui', command);
  }
});

test('classifies background/headless commands as host', () => {
  const hostCommands = [
    '/home/user/.opencode/bin/opencode serve --service',
    'opencode serve',
    'opencode run fix the tests',
    'opencode run --attach http://127.0.0.1:4096 hi',
    'opencode --auto run hi',
    'opencode web',
    'opencode acp'
  ];
  for (const command of hostCommands) {
    assert.equal(classifyOpencodeCommand(command), 'host', command);
  }
});

test('classifies non-TUI processes as ignore', () => {
  const ignoreCommands = [
    '/home/user/.cache/opencode/bin/opencode-pty/0.6.1-abc/opencode-pty daemon --runtime-dir /tmp/x',
    'opencode auth login',
    'opencode models',
    'opencode session list',
    'opencode service stop',
    'opencode upgrade',
    'opencode --version',
    'opencode -h',
    'opencode --completions bash',
    'node /x/agent-monitor/opencode',
    'rg -n opencode src',
    'ps -eo pid,args',
    'which opencode',
    'vim opencode.json',
    '/usr/bin/opencodex',
    ''
  ];
  for (const command of ignoreCommands) {
    assert.equal(classifyOpencodeCommand(command), 'ignore', JSON.stringify(command));
  }
});

test('every subcommand classifies to its own kind', () => {
  for (const [subcommand, kind] of Object.entries(OPENCODE_SUBCOMMANDS)) {
    assert.equal(classifyOpencodeCommand(`opencode ${subcommand}`), kind, subcommand);
  }
});

test('sessionIdFromCommand extracts an explicit session id', () => {
  assert.equal(sessionIdFromCommand('opencode -s ses_Ab12 x'), 'ses_Ab12');
  assert.equal(sessionIdFromCommand('opencode --session ses_Ab12'), 'ses_Ab12');
});

test('sessionIdFromCommand returns undefined when no valid session id', () => {
  assert.equal(sessionIdFromCommand('opencode'), undefined);
  assert.equal(sessionIdFromCommand('opencode -s notasession'), undefined);
});
