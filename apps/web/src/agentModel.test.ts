import test from 'node:test';
import assert from 'node:assert/strict';
import type { AgentStatus, ApprovalRequest, DashboardSnapshot } from '@agent-monitor/shared';
import {
  emptySnapshot,
  isActionableApproval,
  isCurrentApproval,
  normalizeAgents,
  normalizeSnapshot,
  upsert,
  workspaceName
} from './agentModel';

function agent(overrides: Partial<AgentStatus> = {}): AgentStatus {
  return {
    id: 'agent-1',
    provider: 'claude',
    providerInstanceId: 'session-1',
    name: 'Claude',
    status: 'running',
    updatedAt: '2026-12-14T00:00:00.000Z',
    ...overrides
  };
}

function approval(overrides: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    id: 'approval-1',
    agentId: 'agent-1',
    provider: 'claude',
    toolName: 'Bash',
    summary: 'run a command',
    status: 'pending',
    payload: {},
    createdAt: '2026-12-14T00:00:00.000Z',
    ...overrides
  };
}

test('normalizeAgents keeps active statuses and drops idle/finished', () => {
  const rows = [
    agent({ id: 'a', providerInstanceId: 's1', status: 'running' }),
    agent({ id: 'b', providerInstanceId: 's2', status: 'waiting_approval' }),
    agent({ id: 'c', providerInstanceId: 's3', status: 'waiting_input' }),
    agent({ id: 'd', providerInstanceId: 's4', status: 'error' }),
    agent({ id: 'e', providerInstanceId: 's5', status: 'idle' }),
    agent({ id: 'f', providerInstanceId: 's6', status: 'finished' })
  ];
  const result = normalizeAgents(rows);
  assert.deepEqual(result.map((item) => item.status), ['running', 'waiting_approval', 'waiting_input', 'error']);
});

test('normalizeAgents names agents by provider and last cwd segment', () => {
  const claude = agent({ id: 'c1', provider: 'claude', providerInstanceId: 's1', cwd: '/home/user/project' });
  const opencode = agent({ id: 'o1', provider: 'opencode', providerInstanceId: 'ses_1', cwd: '/home/user/project' });
  const result = normalizeAgents([claude, opencode]);
  assert.equal(result.find((item) => item.id === 'c1')?.name, 'Claude · project');
  assert.equal(result.find((item) => item.id === 'o1')?.name, 'OpenCode · project');
});

test('normalizeAgents numbers duplicate names #2 by providerInstanceId order', () => {
  const first = agent({ id: 'c-a', provider: 'claude', providerInstanceId: 'session-a', cwd: '/tmp/work/repo' });
  const second = agent({ id: 'c-b', provider: 'claude', providerInstanceId: 'session-b', cwd: '/tmp/work/repo' });
  const result = normalizeAgents([second, first]);
  assert.equal(result.find((item) => item.id === 'c-a')?.name, 'Claude · repo');
  assert.equal(result.find((item) => item.id === 'c-b')?.name, 'Claude · repo #2');
});

test('workspaceName trims a trailing slash and normalizes Windows paths', () => {
  assert.equal(workspaceName(agent({ cwd: '/home/user/project/' })), 'project');
  assert.equal(workspaceName(agent({ cwd: 'C:\\Users\\me\\project' })), 'project');
});

test('workspaceName falls back to PID and the providerInstanceId prefix', () => {
  assert.equal(workspaceName(agent({ pid: 4242 })), 'PID 4242');
  assert.equal(workspaceName(agent({ providerInstanceId: 'abcdefghijkl' })), 'abcdefgh');
});

test('isCurrentApproval keeps only the newest Claude approval of an agent', () => {
  const older = approval({ id: 'appr-1', agentId: 'c1', provider: 'claude', createdAt: '2026-12-14T10:00:00.000Z' });
  const newest = approval({ id: 'appr-2', agentId: 'c1', provider: 'claude', createdAt: '2026-12-14T11:00:00.000Z' });
  const approvals = [older, newest];
  const waiting = agent({ id: 'c1', providerInstanceId: 's1', status: 'waiting_approval' });
  assert.equal(isCurrentApproval(newest, [waiting], approvals), true);
  assert.equal(isCurrentApproval(older, [waiting], approvals), false);
});

test('isCurrentApproval requires the agent to be waiting or carry the approval', () => {
  const newest = approval({ id: 'appr-2', agentId: 'c1', provider: 'claude', createdAt: '2026-12-14T11:00:00.000Z' });
  const approvals = [newest];
  const running = agent({ id: 'c1', providerInstanceId: 's1', status: 'running' });
  assert.equal(isCurrentApproval(newest, [running], approvals), false);
  const attached = agent({ id: 'c1', providerInstanceId: 's1', status: 'running', approval: newest });
  assert.equal(isCurrentApproval(newest, [attached], approvals), true);
});

test('isActionableApproval is true for claude and grok, false for opencode', () => {
  assert.equal(isActionableApproval(approval({ provider: 'claude' })), true);
  assert.equal(isActionableApproval(approval({ provider: 'grok' })), true);
  assert.equal(isActionableApproval(approval({ provider: 'opencode' })), false);
});

test('upsert replaces in place and prepends a new row', () => {
  const a = agent({ id: 'a', providerInstanceId: 's1' });
  const b = agent({ id: 'b', providerInstanceId: 's2' });
  const replaced = upsert([a, b], { ...a, status: 'error' });
  assert.equal(replaced.length, 2);
  assert.equal(replaced[0].id, 'a');
  assert.equal(replaced[0].status, 'error');
  assert.equal(replaced[1].id, 'b');

  const c = agent({ id: 'c', providerInstanceId: 's3' });
  const withNew = upsert(replaced, c);
  assert.equal(withNew.length, 3);
  assert.equal(withNew[0].id, 'c');
  assert.equal(withNew[1].id, 'a');
  assert.equal(withNew[2].id, 'b');
});

test('normalizeSnapshot filters agents and fills default stats/historyTotal', () => {
  const snapshot = {
    agents: [
      agent({ id: 'a', providerInstanceId: 's1', status: 'running' }),
      agent({ id: 'b', providerInstanceId: 's2', status: 'idle' })
    ],
    approvals: [],
    history: [],
    updatedAt: '2026-12-14T00:00:00.000Z'
  } as unknown as DashboardSnapshot;
  const result = normalizeSnapshot(snapshot);
  assert.equal(result.agents.length, 1);
  assert.equal(result.agents[0].id, 'a');
  assert.equal(result.historyTotal, 0);
  assert.deepEqual(result.stats, emptySnapshot.stats);
});
