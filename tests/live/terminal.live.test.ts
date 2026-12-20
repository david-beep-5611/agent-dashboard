// Offline tests for the failure formatter of the live harness. NOT gated by
// AGENT_MONITOR_LIVE: no Claude, no real home.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DOWN, ENTER, describeAgentFrames, describeFailure, describeHookEvents, describeRowHistory, newScreenText, squash, startTerminal, trustDialogKeys } from './terminal.js';

const AGENT_PREFIX = 'Agent frames (status/currentTool, in order): ';
const HOOK_PREFIX = 'Hook events (seconds after the first, name): ';
const ROW_PREFIX = 'Frames for this approval (status/resolvedBy, in order): ';

test('describeRowHistory ignores frames of other ids', () => {
  const text = describeRowHistory(
    [{ id: 'a', status: 'pending' }, { id: 'b', status: 'rejected', resolvedBy: 'terminal' }, { id: 'a', status: 'approved', resolvedBy: 'dashboard' }],
    'a'
  );
  assert.equal(text, `${ROW_PREFIX}pending/-, approved/dashboard`);
});

test('describeRowHistory keeps the order of the frames', () => {
  const text = describeRowHistory(
    [{ id: 'a', status: 'pending' }, { id: 'a', status: 'expired' }, { id: 'a', status: 'rejected', resolvedBy: 'terminal' }],
    'a'
  );
  assert.equal(text, `${ROW_PREFIX}pending/-, expired/-, rejected/terminal`);
});

test('describeRowHistory shows - for a missing resolvedBy', () => {
  assert.equal(describeRowHistory([{ id: 'a', status: 'expired' }], 'a'), `${ROW_PREFIX}expired/-`);
});

test('describeRowHistory ends with none when no frame has the id', () => {
  assert.equal(describeRowHistory([], 'a'), `${ROW_PREFIX}none`);
  assert.equal(describeRowHistory([{ id: 'b', status: 'pending' }], 'a'), `${ROW_PREFIX}none`);
});

test('describeRowHistory never shows other fields', () => {
  const frame = { id: 'a', status: 'pending', command: 'SECRET' } as { id: string; status: string; resolvedBy?: string };
  const text = describeRowHistory([frame], 'a');
  assert.ok(!text.includes('SECRET'));
  assert.equal(text, `${ROW_PREFIX}pending/-`);
});

function agent(status?: unknown, currentTool?: unknown): { type: string; payload: unknown } {
  const payload: Record<string, unknown> = {};
  if (status !== undefined) payload.status = status;
  if (currentTool !== undefined) payload.currentTool = currentTool;
  return { type: 'agent', payload };
}

test('describeAgentFrames says none when there are no frames or no agent frames', () => {
  assert.equal(describeAgentFrames([]), `${AGENT_PREFIX}none`);
  assert.equal(describeAgentFrames([{ type: 'snapshot' }, { type: 'approval', payload: { status: 'pending' } }]), `${AGENT_PREFIX}none`);
});

test('describeAgentFrames ignores frames that are not agent frames', () => {
  const text = describeAgentFrames([
    agent('running', 'Bash'),
    { type: 'approval', payload: { status: 'pending', currentTool: 'Edit' } },
    agent('running', 'Bash')
  ]);
  assert.equal(text, `${AGENT_PREFIX}running/Bash x2`);
});

test('describeAgentFrames collapses consecutive equal tokens and starts a new group after a different one', () => {
  const text = describeAgentFrames([
    agent('running', 'Bash'), agent('running', 'Bash'), agent('waiting_approval', 'Bash'),
    agent('running', 'Bash'), agent('idle', 'Read')
  ]);
  assert.equal(text, `${AGENT_PREFIX}running/Bash x2, waiting_approval/Bash x1, running/Bash x1, idle/Read x1`);
});

test('describeAgentFrames shows - for a missing currentTool', () => {
  assert.equal(describeAgentFrames([agent('running')]), `${AGENT_PREFIX}running/- x1`);
});

test('describeAgentFrames reads odd payloads defensively', () => {
  const text = describeAgentFrames([
    { type: 'agent' },
    { type: 'agent', payload: 'text' },
    { type: 'agent', payload: null },
    { type: 'agent', payload: 42 },
    { type: 'agent', payload: { status: 5, currentTool: { name: 'Bash' } } }
  ]);
  assert.equal(text, `${AGENT_PREFIX}-/- x5`);
});

test('describeAgentFrames keeps only the last 30 groups', () => {
  const frames = Array.from({ length: 40 }, (_, i) => agent(i % 2 === 0 ? 'running' : 'idle', `T${i}`));
  const text = describeAgentFrames(frames);
  const groups = text.slice(AGENT_PREFIX.length).split(', ');
  assert.equal(groups.length, 30);
  assert.equal(groups[0], 'running/T10 x1');
  assert.equal(groups[29], 'idle/T39 x1');
  assert.ok(!text.includes('T9 '), 'older groups are dropped');
});

test('describeAgentFrames never shows other payload fields', () => {
  const text = describeAgentFrames([
    { type: 'agent', payload: { status: 'running', currentTool: 'Bash', lastMessage: 'SECRET', prompt: 'SECRET' } }
  ]);
  assert.ok(!text.includes('SECRET'));
  assert.equal(text, `${AGENT_PREFIX}running/Bash x1`);
});

test('describeFailure states whether hello.txt exists when told', () => {
  assert.match(describeFailure('', [], '/tmp/scratch', true, true), /hello\.txt exists: yes/);
  assert.match(describeFailure('', [], '/tmp/scratch', true, false), /hello\.txt exists: no/);
});

test('describeFailure has no hello.txt line without the fifth argument', () => {
  assert.ok(!describeFailure('', [], '/tmp/scratch', true).includes('hello.txt'));
});

test('describeFailure appends the agent-frame line after the existing lines', () => {
  const text = describeFailure('', [agent('running', 'Bash')], '/tmp/scratch', true, false);
  const lines = text.split('\n');
  assert.equal(lines.at(-4), 'Scratch dir .claude/settings.json exists: yes');
  assert.equal(lines.at(-3), `${AGENT_PREFIX}running/Bash x1`);
  assert.equal(lines.at(-2), 'hello.txt exists: no');
  assert.equal(lines.at(-1), `${HOOK_PREFIX}none`);
});

test('describeFailure ends with the hook-events line, from the sixth argument', () => {
  const log = '1000 UserPromptSubmit\n1500 Notification\n';
  const withLog = describeFailure('', [], '/tmp/scratch', true, false, log).split('\n');
  assert.equal(withLog.at(-1), `${HOOK_PREFIX}+0.0s UserPromptSubmit, +0.5s Notification`);
  const without = describeFailure('', [], '/tmp/scratch', true).split('\n');
  assert.equal(without.at(-1), `${HOOK_PREFIX}none`);
  assert.equal(describeFailure('', [], '/tmp/scratch', true, undefined, undefined).split('\n').at(-1), `${HOOK_PREFIX}none`);
});

test('describeHookEvents says none for undefined, empty and garbage text', () => {
  assert.equal(describeHookEvents(undefined), `${HOOK_PREFIX}none`);
  assert.equal(describeHookEvents(''), `${HOOK_PREFIX}none`);
  assert.equal(describeHookEvents('garbage\nmore garbage here\n12x Stop\n'), `${HOOK_PREFIX}none`);
});

test('describeHookEvents shows seconds after the first line, with one decimal, in file order', () => {
  assert.equal(
    describeHookEvents('1000 A\n1500 B\n61000 C\n'),
    `${HOOK_PREFIX}+0.0s A, +0.5s B, +60.0s C`
  );
});

test('describeHookEvents skips invalid lines and measures from the first valid one', () => {
  assert.equal(
    describeHookEvents('junk\n2000 A\nnot valid\n3300 B C\n3300 B\n'),
    `${HOOK_PREFIX}+0.0s A, +1.3s B`
  );
});

test('describeHookEvents keeps only the last 40 events', () => {
  const text = Array.from({ length: 50 }, (_, i) => `${1000 + i * 1000} E${i}`).join('\n');
  const tokens = describeHookEvents(text).slice(HOOK_PREFIX.length).split(', ');
  assert.equal(tokens.length, 40);
  assert.equal(tokens[0], '+10.0s E10');
  assert.equal(tokens[39], '+49.0s E49');
});

test('describeFailure keeps only the last 2000 characters of the screen', () => {
  const screen = `HEAD${'x'.repeat(1990)}${'y'.repeat(10)}`;
  const text = describeFailure(screen, [], '/tmp/scratch', true);
  assert.match(text, /Terminal screen \(last 2000 characters\):/);
  assert.ok(!text.includes('HEAD'), 'the start of a long screen is cut');
  assert.ok(text.includes(`${'x'.repeat(1990)}${'y'.repeat(10)}`), 'the last 2000 characters are kept');
});

test('describeFailure keeps a short screen whole', () => {
  const text = describeFailure('Welcome to Claude', [], '/tmp/scratch', true);
  assert.ok(text.includes('Welcome to Claude'));
});

test('describeFailure counts frame types in first-seen order', () => {
  const frames = [
    { type: 'agent' }, { type: 'snapshot' }, { type: 'agent' },
    { type: 'approval' }, { type: 'snapshot' }, { type: 'agent' }
  ];
  const text = describeFailure('', frames, '/tmp/scratch', true);
  assert.match(text, /Hook frames since the start of this scenario: 6 \(agent x3, snapshot x2, approval x1\)/);
});

test('describeFailure reports zero frames', () => {
  const text = describeFailure('', [], '/tmp/scratch', true);
  assert.match(text, /Hook frames since the start of this scenario: 0/);
});

test('describeFailure states the scratch dir and whether settings.json exists', () => {
  const yes = describeFailure('', [], '/tmp/scratch-a', true);
  assert.match(yes, /Scratch dir: \/tmp\/scratch-a/);
  assert.match(yes, /\.claude\/settings\.json exists: yes/);
  const no = describeFailure('', [], '/tmp/scratch-b', false);
  assert.match(no, /Scratch dir: \/tmp\/scratch-b/);
  assert.match(no, /\.claude\/settings\.json exists: no/);
});

const TRUST_DIALOG_NO_HIGHLIGHTED = [
  'Accessingworkspace: /tmp/agent-monitor-live-XXXXXX',
  'Quicksafetycheck: Isthisaprojectyoucreatedoroneyoutrust? ...',
  'Thisfolderconfigureshooksthatcanruncommandswithoutasking, declaredin.claude/settings.json',
  '❯No,exit',
  'Yes,Itrustthisfolder',
  'Entertoconfirm·Esctocancel'
].join('\n');

test('squash removes every whitespace character', () => {
  assert.equal(squash(' a b\tc\nd\r\ne  f '), 'abcdef');
  assert.equal(squash(''), '');
  assert.equal(squash('Do you want to proceed?'), 'Doyouwanttoproceed?');
});

test('trustDialogKeys presses Down then Enter when "No, exit" is highlighted', () => {
  assert.deepEqual(trustDialogKeys(TRUST_DIALOG_NO_HIGHLIGHTED), [DOWN, ENTER]);
  assert.equal(DOWN, '\u001b[B');
});

test('trustDialogKeys presses only Enter when "Yes" is highlighted', () => {
  const screen = TRUST_DIALOG_NO_HIGHLIGHTED.replace('❯No,exit\nYes,Itrustthisfolder', 'No,exit\n❯Yes,Itrustthisfolder');
  assert.deepEqual(trustDialogKeys(screen), [ENTER]);
});

test('trustDialogKeys presses only Enter when neither option is marked', () => {
  const screen = TRUST_DIALOG_NO_HIGHLIGHTED.replace('❯', '');
  assert.deepEqual(trustDialogKeys(screen), [ENTER]);
});

test('trustDialogKeys reads a spaced screen too', () => {
  const spaced = '❯ No, exit\n  Yes, I trust this folder\nEnter to confirm';
  assert.deepEqual(trustDialogKeys(spaced), [DOWN, ENTER]);
});

test('trustDialogKeys sends nothing when there is no trust dialog', () => {
  assert.deepEqual(trustDialogKeys(''), []);
  assert.deepEqual(trustDialogKeys('Welcome to Claude Code\n❯ Try "fix lint errors"'), []);
});

test('waitFor matches a pattern against the screen with its whitespace removed', async () => {
  const term = startTerminal({
    cwd: process.cwd(),
    command: 'sh',
    args: ['-c', "printf ' 1.   Yes\\n  2. No\\n'; sleep 5"]
  });
  try {
    // The raw screen has spaces after "1." so only the squashed form matches.
    const screen = await term.waitFor(/1\.Yes/, 5000);
    assert.match(screen, /1\.\s+Yes/);
  } finally {
    await term.stop();
  }
});

test('newScreenText returns the text added after the earlier screen', () => {
  assert.equal(newScreenText('abc', 'abcdef'), 'def');
});

test('newScreenText returns an empty string when the screen did not grow', () => {
  assert.equal(newScreenText('abc', 'abc'), '');
  assert.equal(newScreenText('', ''), '');
});

test('newScreenText returns undefined when the new screen does not start with the earlier one', () => {
  assert.equal(newScreenText('abc', 'bcdef'), undefined);
  assert.equal(newScreenText('abc', 'ab'), undefined);
});
