// Offline tests for the failure formatter of the live harness. NOT gated by
// AGENT_MONITOR_LIVE: no Claude, no real home.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeFailure } from './terminal.js';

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
