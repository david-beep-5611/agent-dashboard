import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentStatus } from '@agent-monitor/shared';
import { isRecentFinishedClaude } from './recentFinished.js';

const nowMs = Date.parse('2026-12-14T12:00:00.000Z');
const hour = 60 * 60 * 1000;

function claudeAgent(status: AgentStatus['status'], overrides: Partial<AgentStatus> = {}): AgentStatus {
  return {
    id: 'agent-1',
    provider: 'claude',
    providerInstanceId: 'session-1',
    name: 'Claude session-1',
    status,
    updatedAt: new Date(nowMs).toISOString(),
    ...overrides
  };
}

function isoAgo(ms: number): string {
  return new Date(nowMs - ms).toISOString();
}

test('true for a Claude finished agent finished 1 h ago', () => {
  const agent = claudeAgent('finished', {
    finishedAt: isoAgo(hour),
    updatedAt: isoAgo(hour)
  });
  assert.equal(isRecentFinishedClaude(agent, nowMs), true);
});

test('false at 13 h ago', () => {
  const agent = claudeAgent('finished', {
    finishedAt: isoAgo(13 * hour),
    updatedAt: isoAgo(13 * hour)
  });
  assert.equal(isRecentFinishedClaude(agent, nowMs), false);
});

test('uses updatedAt when finishedAt is missing', () => {
  const agent = claudeAgent('finished', {
    updatedAt: isoAgo(hour)
  });
  assert.equal(isRecentFinishedClaude(agent, nowMs), true);
});

test('false for an unparsable date', () => {
  const agent = claudeAgent('finished', {
    finishedAt: 'not-a-date',
    updatedAt: 'also-not-a-date'
  });
  assert.equal(isRecentFinishedClaude(agent, nowMs), false);
});

test('false for a Claude idle agent', () => {
  const agent = claudeAgent('idle', {
    finishedAt: isoAgo(hour)
  });
  assert.equal(isRecentFinishedClaude(agent, nowMs), false);
});

test('false for a Claude running agent', () => {
  const agent = claudeAgent('running', {
    finishedAt: isoAgo(hour)
  });
  assert.equal(isRecentFinishedClaude(agent, nowMs), false);
});

test('false for an OpenCode finished agent', () => {
  const agent = claudeAgent('finished', {
    provider: 'opencode',
    finishedAt: isoAgo(hour)
  });
  assert.equal(isRecentFinishedClaude(agent, nowMs), false);
});
