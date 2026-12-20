import test from 'node:test';
import assert from 'node:assert/strict';
import type { AgentStatus, ApprovalRequest, DashboardSnapshot, WsMessage } from '@agent-monitor/shared';
import {
  applyLiveMessage,
  applyResolvedApproval,
  approvalRowLabel,
  buildSessionCards,
  cardTone,
  formatElapsed,
  formatOutSpeed,
  formatTtft,
  isRecentFinishedClaude,
  metricsHint,
  normalizeCardAgents,
  providerIconPath,
  removeApproval,
  statusLabel
} from './cardModel';

const nowMs = Date.parse('2026-12-14T12:00:00.000Z');
const hour = 60 * 60 * 1000;

function isoAgo(ms: number): string {
  return new Date(nowMs - ms).toISOString();
}

function claude(overrides: Partial<AgentStatus> = {}): AgentStatus {
  return {
    id: 'claude-1',
    provider: 'claude',
    providerInstanceId: 'session-1',
    name: 'Claude · repo',
    status: 'running',
    updatedAt: new Date(nowMs).toISOString(),
    ...overrides
  };
}

function opencode(overrides: Partial<AgentStatus> = {}): AgentStatus {
  return {
    id: 'opencode-1',
    provider: 'opencode',
    providerInstanceId: 'ses_1',
    name: 'OpenCode · repo',
    status: 'running',
    updatedAt: new Date(nowMs).toISOString(),
    ...overrides
  };
}

function codex(overrides: Partial<AgentStatus> = {}): AgentStatus {
  return {
    id: 'codex-1',
    provider: 'codex',
    providerInstanceId: 'codex-session-1',
    name: 'Codex · repo',
    status: 'running',
    updatedAt: new Date(nowMs).toISOString(),
    ...overrides
  };
}

function approval(overrides: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    id: 'approval-1',
    agentId: 'claude-1',
    provider: 'claude',
    toolName: 'Bash',
    summary: 'run a command',
    status: 'pending',
    payload: {},
    createdAt: new Date(nowMs).toISOString(),
    ...overrides
  };
}

function snapshot(agents: AgentStatus[], approvals: ApprovalRequest[] = []): DashboardSnapshot {
  return {
    agents,
    approvals,
    history: [],
    historyTotal: 0,
    stats: { todayFinished: 0, todayError: 0 },
    updatedAt: new Date(nowMs).toISOString()
  };
}

test('attention cards sort before error/running even when older; finished Claude sorts last as idle', () => {
  const newer = new Date(nowMs).toISOString();
  const older = isoAgo(hour);
  const waiting = claude({ id: 'waiting', status: 'waiting_approval', updatedAt: older });
  const error = claude({ id: 'error', status: 'error', updatedAt: newer });
  const running = claude({ id: 'running', status: 'running', updatedAt: newer });
  const finished = claude({ id: 'finished', status: 'finished', updatedAt: newer, finishedAt: newer });
  const pending = approval({ id: 'a1', agentId: 'waiting', createdAt: older });

  const cards = buildSessionCards([waiting, error, running, finished], [pending]);
  assert.deepEqual(cards.map((card) => card.id), ['waiting', 'error', 'running', 'finished']);
  assert.equal(cards[0].tone, 'attention');
  assert.equal(cards[cards.length - 1].tone, 'idle');
});

test('isRecentFinishedClaude at 1 h and 13 h, with and without finishedAt, and false for OpenCode finished', () => {
  assert.equal(isRecentFinishedClaude(
    claude({ status: 'finished', finishedAt: isoAgo(hour), updatedAt: isoAgo(hour) }), nowMs), true);
  assert.equal(isRecentFinishedClaude(
    claude({ status: 'finished', finishedAt: isoAgo(13 * hour), updatedAt: isoAgo(13 * hour) }), nowMs), false);
  assert.equal(isRecentFinishedClaude(
    claude({ status: 'finished', updatedAt: isoAgo(hour) }), nowMs), true);
  assert.equal(isRecentFinishedClaude(
    opencode({ status: 'finished', finishedAt: isoAgo(hour) }), nowMs), false);
});

test('normalizeCardAgents keeps a recent finished Claude and drops stale, idle and OpenCode finished', () => {
  const recentFinished = claude({ id: 'recent', status: 'finished', finishedAt: isoAgo(hour), updatedAt: isoAgo(hour) });
  const staleFinished = claude({ id: 'stale', status: 'finished', finishedAt: isoAgo(13 * hour), updatedAt: isoAgo(13 * hour) });
  const idleClaude = claude({ id: 'idle', status: 'idle' });
  const finishedOpenCode = opencode({ id: 'oc-finished', status: 'finished', finishedAt: isoAgo(hour) });
  const running = claude({ id: 'running', status: 'running' });

  const result = normalizeCardAgents([recentFinished, staleFinished, idleClaude, finishedOpenCode, running], nowMs);
  assert.deepEqual(result.map((agent) => agent.id), ['recent', 'running']);
});

test('a Claude orphan approval yields a card even with no agents', () => {
  const orphan = approval({ id: 'orphan-1', agentId: 'ghost', provider: 'claude', createdAt: isoAgo(hour) });
  const cards = buildSessionCards([], [orphan]);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].id, 'approval:ghost');
  assert.equal(cards[0].provider, 'claude');
  assert.equal(cards[0].title, 'Claude · approval');
  assert.equal(cards[0].location, 'ghost');
  assert.equal(cards[0].status, 'waiting_approval');
  assert.equal(cards[0].questions.length, 1);
});

test('of two Claude orphan approvals for the same agentId only the newest is shown', () => {
  const older = approval({ id: 'orphan-older', agentId: 'ghost', provider: 'claude', createdAt: isoAgo(2 * hour) });
  const newer = approval({ id: 'orphan-newer', agentId: 'ghost', provider: 'claude', createdAt: isoAgo(hour) });
  const cards = buildSessionCards([], [older, newer]);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].id, 'approval:ghost');
  assert.equal(cards[0].questions.length, 1);
  const question = cards[0].questions[0];
  assert.equal(question.kind, 'approval');
  assert.equal(question.kind === 'approval' && question.approval.id, 'orphan-newer');
});

test('a non-current (older) Claude approval of a known agent is not shown', () => {
  const waiting = claude({ id: 'claude-1', status: 'waiting_approval' });
  const older = approval({ id: 'appr-old', agentId: 'claude-1', createdAt: isoAgo(2 * hour) });
  const newer = approval({ id: 'appr-new', agentId: 'claude-1', createdAt: isoAgo(hour) });
  const cards = buildSessionCards([waiting], [older, newer]);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].id, 'claude-1');
  assert.equal(cards[0].questions.length, 1);
  const question = cards[0].questions[0];
  assert.equal(question.kind, 'approval');
  assert.equal(question.kind === 'approval' && question.approval.id, 'appr-new');
});

test('a Claude waiting_input agent gets an input question with its waitingFor text', () => {
  const waiting = claude({ id: 'claude-1', status: 'waiting_input', waitingFor: 'What is your name?' });
  const cards = buildSessionCards([waiting], []);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].tone, 'attention');
  assert.deepEqual(cards[0].questions, [{ kind: 'input', text: 'What is your name?' }]);
});

test('an OpenCode pending-session placeholder card has no questions, idle tone and Ready label', () => {
  const placeholder = opencode({ status: 'waiting_input', task: '待命题', metadata: { pendingSession: true } });
  const cards = buildSessionCards([placeholder], []);
  assert.equal(cards.length, 1);
  assert.deepEqual(cards[0].questions, []);
  assert.equal(cards[0].tone, 'idle');
  assert.equal(cards[0].statusLabel, 'Ready');
});

test('a normal OpenCode waiting_input card keeps its input question and attention tone', () => {
  const waiting = opencode({ status: 'waiting_input', waitingFor: 'Your turn' });
  const cards = buildSessionCards([waiting], []);
  assert.equal(cards[0].tone, 'attention');
  assert.deepEqual(cards[0].questions, [{ kind: 'input', text: 'Your turn' }]);
});

test('an OpenCode running agent yields a running card with no questions and the OpenCode icon', () => {
  const agent = opencode({ id: 'opencode-1', status: 'running' });
  const cards = buildSessionCards([agent], []);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].tone, 'running');
  assert.equal(cards[0].questions.length, 0);
  assert.equal(providerIconPath(cards[0].provider), '/provider-icon/opencode.svg');
});

test('a pending Codex approval is a non-actionable question on its Codex card', () => {
  const agent = codex({ id: 'codex-1', status: 'running' });
  const pending = approval({ id: 'codex-approval', agentId: 'codex-1', provider: 'codex' });
  const cards = buildSessionCards([agent], [pending]);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].id, 'codex-1');
  assert.equal(cards[0].provider, 'codex');
  assert.equal(cards[0].questions.length, 1);
  const question = cards[0].questions[0];
  assert.equal(question.kind, 'approval');
  assert.equal(question.kind === 'approval' && question.actionable, false);
  assert.equal(providerIconPath(cards[0].provider), '/provider-icon/openai.svg');
});

test('applyLiveMessage snapshot keeps a recently finished Claude agent but drops one older than 12 h', () => {
  const recent = claude({ id: 'recent', status: 'finished', finishedAt: isoAgo(hour), updatedAt: isoAgo(hour) });
  const stale = claude({ id: 'stale', status: 'finished', finishedAt: isoAgo(13 * hour), updatedAt: isoAgo(13 * hour) });
  const current = snapshot([recent, stale]);
  const payload = snapshot([]);
  const message: WsMessage = { type: 'snapshot', payload };
  const result = applyLiveMessage(current, message, nowMs);
  assert.deepEqual(result.agents.map((agent) => agent.id), ['recent']);
});

test('applyLiveMessage agent that turns a Claude agent finished keeps its card', () => {
  const current = snapshot([claude({ id: 'claude-1', status: 'running' })]);
  const finished = claude({ id: 'claude-1', status: 'finished', finishedAt: isoAgo(0), updatedAt: isoAgo(0) });
  const message: WsMessage = { type: 'agent', payload: finished };
  const result = applyLiveMessage(current, message, nowMs);
  assert.deepEqual(result.agents.map((agent) => agent.id), ['claude-1']);
  assert.equal(result.agents[0].status, 'finished');
});

test('applyLiveMessage agent that turns an OpenCode agent idle removes it', () => {
  const current = snapshot([opencode({ id: 'opencode-1', status: 'running' })]);
  const idle = opencode({ id: 'opencode-1', status: 'idle' });
  const message: WsMessage = { type: 'agent', payload: idle };
  const result = applyLiveMessage(current, message, nowMs);
  assert.equal(result.agents.length, 0);
});

test('applyLiveMessage approval with a non-pending status removes it', () => {
  const pending = approval({ id: 'approval-1', agentId: 'claude-1' });
  const current = snapshot([], [pending]);
  const resolved = approval({ id: 'approval-1', agentId: 'claude-1', status: 'approved', resolvedAt: isoAgo(0) });
  const message: WsMessage = { type: 'approval', payload: resolved };
  const result = applyLiveMessage(current, message, nowMs);
  assert.equal(result.approvals.length, 0);
});

test('applyLiveMessage history returns the same snapshot object', () => {
  const current = snapshot([]);
  const message: WsMessage = {
    type: 'history',
    payload: { id: 1, agentId: 'claude-1', provider: 'claude', finalStatus: 'finished' }
  };
  const result = applyLiveMessage(current, message, nowMs);
  assert.equal(result, current);
});

test('applyResolvedApproval removes the approval and sets the agent status by resolution', () => {
  const waiting = claude({ id: 'claude-1', status: 'waiting_approval', currentTool: 'Bash', waitingFor: 'Permission needed' });
  const pending = approval({ id: 'approval-1', agentId: 'claude-1' });
  const current = snapshot([waiting], [pending]);

  const approved = applyResolvedApproval(current, approval({ id: 'approval-1', agentId: 'claude-1', status: 'approved', resolvedAt: isoAgo(0) }));
  const approvedAgent = approved.agents.find((agent) => agent.id === 'claude-1');
  assert.equal(approved.approvals.length, 0);
  assert.equal(approvedAgent?.status, 'running');
  assert.equal(approvedAgent?.currentTool, undefined);
  assert.equal(approvedAgent?.waitingFor, undefined);
  assert.equal(approvedAgent?.approval?.id, 'approval-1');

  const rejected = applyResolvedApproval(current, approval({ id: 'approval-1', agentId: 'claude-1', status: 'rejected', resolvedAt: isoAgo(0) }));
  assert.equal(rejected.agents.find((agent) => agent.id === 'claude-1')?.status, 'idle');
});

test('statusLabel maps every state to its English label', () => {
  assert.equal(statusLabel('running'), 'Running');
  assert.equal(statusLabel('waiting_approval'), 'Needs approval');
  assert.equal(statusLabel('waiting_input'), 'Needs input');
  assert.equal(statusLabel('finished'), 'Finished');
  assert.equal(statusLabel('error'), 'Error');
  assert.equal(statusLabel('idle'), 'Idle');
});

test('cardTone picks attention for questions/waiting, then error, running, idle', () => {
  assert.equal(cardTone('running', 0), 'running');
  assert.equal(cardTone('running', 1), 'attention');
  assert.equal(cardTone('waiting_approval', 0), 'attention');
  assert.equal(cardTone('waiting_input', 0), 'attention');
  assert.equal(cardTone('error', 0), 'error');
  assert.equal(cardTone('finished', 0), 'idle');
  assert.equal(cardTone('idle', 0), 'idle');
});

test('providerIconPath returns paths for claude/grok/opencode/codex and undefined for gemini', () => {
  assert.equal(providerIconPath('claude'), '/provider-icon/claude.svg');
  assert.equal(providerIconPath('grok'), '/provider-icon/grok.svg');
  assert.equal(providerIconPath('opencode'), '/provider-icon/opencode.svg');
  assert.equal(providerIconPath('codex'), '/provider-icon/openai.svg');
  assert.equal(providerIconPath('gemini'), undefined);
});

test('formatElapsed at 0 s, 59 s, 61 s, 3661 s and for a bad date', () => {
  assert.equal(formatElapsed(isoAgo(0), nowMs), '0s');
  assert.equal(formatElapsed(isoAgo(59 * 1000), nowMs), '59s');
  assert.equal(formatElapsed(isoAgo(61 * 1000), nowMs), '1m 1s');
  assert.equal(formatElapsed(isoAgo(3661 * 1000), nowMs), '1h 1m');
  assert.equal(formatElapsed('not-a-date', nowMs), '-');
  assert.equal(formatElapsed(undefined, nowMs), '-');
});

test('card id tie-break is a total order: ids ab and a\\u0001b sort identically for both input orders', () => {
  const sameUpdatedAt = isoAgo(0);
  const a = claude({ id: 'ab', status: 'running', updatedAt: sameUpdatedAt });
  const b = claude({ id: 'a\u0001b', status: 'running', updatedAt: sameUpdatedAt });
  const forward = buildSessionCards([a, b], []).map((card) => card.id);
  const reverse = buildSessionCards([b, a], []).map((card) => card.id);
  assert.deepEqual(forward, ['a\u0001b', 'ab']);
  assert.deepEqual(reverse, ['a\u0001b', 'ab']);
});

test('applyLiveMessage returns the same snapshot for malformed snapshot/agent/approval payloads', () => {
  const current = snapshot([claude({ id: 'claude-1', status: 'running' })]);
  const malformed = [
    { type: 'snapshot', payload: null },
    { type: 'snapshot', payload: {} },
    { type: 'snapshot', payload: { agents: 'nope', approvals: [] } },
    { type: 'snapshot', payload: { agents: [], approvals: 'nope' } },
    { type: 'agent' },
    { type: 'agent', payload: null },
    { type: 'agent', payload: {} },
    { type: 'agent', payload: { id: 42 } },
    { type: 'approval', payload: null },
    { type: 'approval', payload: { id: 42 } }
  ] as unknown as WsMessage[];

  for (const message of malformed) {
    assert.equal(applyLiveMessage(current, message, nowMs), current);
  }
});

test('a valid agent frame still applies after a malformed frame', () => {
  const current = snapshot([claude({ id: 'claude-1', status: 'running' })]);
  assert.equal(applyLiveMessage(current, { type: 'agent' } as unknown as WsMessage, nowMs), current);

  const finished = claude({ id: 'claude-1', status: 'finished', finishedAt: isoAgo(0), updatedAt: isoAgo(0) });
  const result = applyLiveMessage(current, { type: 'agent', payload: finished }, nowMs);
  assert.notEqual(result, current);
  assert.equal(result.agents[0].status, 'finished');
});

test('applyResolvedApproval returns the same snapshot for a null or id-less resolved approval', () => {
  const waiting = claude({ id: 'claude-1', status: 'waiting_approval' });
  const pending = approval({ id: 'approval-1', agentId: 'claude-1' });
  const current = snapshot([waiting], [pending]);

  const malformed = [null, undefined, 42, 'approval-1', {}, { id: 42 }];
  for (const resolved of malformed) {
    assert.equal(applyResolvedApproval(current, resolved as unknown as ApprovalRequest), current);
  }
});

test('a valid resolved approval still applies after a malformed one', () => {
  const waiting = claude({ id: 'claude-1', status: 'waiting_approval' });
  const pending = approval({ id: 'approval-1', agentId: 'claude-1' });
  const current = snapshot([waiting], [pending]);

  assert.equal(applyResolvedApproval(current, null as unknown as ApprovalRequest), current);

  const resolved = approval({ id: 'approval-1', agentId: 'claude-1', status: 'approved', resolvedAt: isoAgo(0) });
  const result = applyResolvedApproval(current, resolved);
  assert.notEqual(result, current);
  assert.equal(result.approvals.length, 0);
  assert.equal(result.agents.find((agent) => agent.id === 'claude-1')?.status, 'running');
});

test('applyLiveMessage returns the same snapshot for malformed agent rows', () => {
  const valid = claude({ id: 'claude-1', status: 'running' });
  const current = snapshot([valid]);
  const messages: WsMessage[] = [
    { type: 'agent', payload: claude({ id: 'claude-1', providerInstanceId: 4242 as unknown as string }) },
    { type: 'agent', payload: claude({ id: 'claude-1', cwd: 42 as unknown as string }) },
    { type: 'agent', payload: claude({ id: 'claude-1', cwd: { path: '/x' } as unknown as string }) }
  ];

  for (const message of messages) {
    assert.equal(applyLiveMessage(current, message, nowMs), current);
  }
});

test('applyLiveMessage returns the same snapshot for malformed snapshot rows', () => {
  const valid = claude({ id: 'claude-1', status: 'running' });
  const current = snapshot([valid]);
  const messages: WsMessage[] = [
    { type: 'snapshot', payload: snapshot([null as unknown as AgentStatus]) },
    { type: 'snapshot', payload: snapshot([valid, null as unknown as AgentStatus]) },
    { type: 'snapshot', payload: snapshot([{ id: 'x', status: 'running' } as unknown as AgentStatus]) },
    { type: 'snapshot', payload: snapshot([{ ...valid, metadata: [] } as unknown as AgentStatus]) },
    { type: 'snapshot', payload: snapshot([], [null as unknown as ApprovalRequest]) }
  ];

  for (const message of messages) {
    assert.equal(applyLiveMessage(current, message, nowMs), current);
  }
});

test('applyLiveMessage returns the same snapshot for a pending approval missing required fields', () => {
  const current = snapshot([claude({ id: 'claude-1', status: 'running' })]);
  const message: WsMessage = { type: 'approval', payload: { id: 'a1', status: 'pending' } as unknown as ApprovalRequest };
  assert.equal(applyLiveMessage(current, message, nowMs), current);
});

test('applyLiveMessage applies a snapshot whose optional fields are null and buildSessionCards does not throw', () => {
  const current = snapshot([]);
  const row = { ...claude({ id: 'claude-1', status: 'running' }), cwd: null, task: null, pid: null } as unknown as AgentStatus;
  const message: WsMessage = { type: 'snapshot', payload: snapshot([row]) };
  const result = applyLiveMessage(current, message, nowMs);
  assert.notEqual(result, current);
  assert.equal(result.agents.length, 1);
  const cards = buildSessionCards(result.agents, result.approvals);
  assert.equal(cards.length, 1);
});

test('within one tone the card with the newer updatedAt comes first', () => {
  const older = claude({ id: 'older', status: 'running', updatedAt: isoAgo(hour) });
  const newer = claude({ id: 'newer', status: 'running', updatedAt: isoAgo(0) });
  const cards = buildSessionCards([older, newer], []);
  assert.deepEqual(cards.map((card) => card.id), ['newer', 'older']);
});

test('two pending approvals on one card are ordered oldest createdAt first', () => {
  const agentRow = codex({ id: 'codex-1', status: 'running' });
  const older = approval({ id: 'appr-old', agentId: 'codex-1', provider: 'codex', createdAt: isoAgo(2 * hour) });
  const newer = approval({ id: 'appr-new', agentId: 'codex-1', provider: 'codex', createdAt: isoAgo(hour) });
  const cards = buildSessionCards([agentRow], [newer, older]);
  assert.equal(cards.length, 1);
  const ids = cards[0].questions.map((question) => (question.kind === 'approval' ? question.approval.id : ''));
  assert.deepEqual(ids, ['appr-old', 'appr-new']);
});

test('a Claude approval question is actionable and an OpenCode approval question is not', () => {
  const claudeAgent = claude({ id: 'claude-1', status: 'waiting_approval' });
  const claudeApproval = approval({ id: 'appr-c', agentId: 'claude-1', provider: 'claude' });
  const claudeQuestion = buildSessionCards([claudeAgent], [claudeApproval])[0].questions[0];
  assert.equal(claudeQuestion.kind, 'approval');
  assert.equal(claudeQuestion.kind === 'approval' && claudeQuestion.actionable, true);

  const opencodeAgent = opencode({ id: 'opencode-1', status: 'running' });
  const opencodeApproval = approval({ id: 'appr-o', agentId: 'opencode-1', provider: 'opencode' });
  const opencodeQuestion = buildSessionCards([opencodeAgent], [opencodeApproval])[0].questions[0];
  assert.equal(opencodeQuestion.kind, 'approval');
  assert.equal(opencodeQuestion.kind === 'approval' && opencodeQuestion.actionable, false);
});

test('a Codex orphan approval gets its own card', () => {
  const orphan = approval({ id: 'appr-orphan', agentId: 'ghost-codex', provider: 'codex', createdAt: isoAgo(hour) });
  const cards = buildSessionCards([], [orphan]);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].id, 'approval:ghost-codex');
  assert.equal(cards[0].provider, 'codex');
  assert.equal(cards[0].questions.length, 1);
});

test('an orphan card uses the newest createdAt of its group as updatedAt', () => {
  const older = approval({ id: 'appr-1', agentId: 'ghost-codex', provider: 'codex', createdAt: isoAgo(2 * hour) });
  const newer = approval({ id: 'appr-2', agentId: 'ghost-codex', provider: 'codex', createdAt: isoAgo(hour) });
  const cards = buildSessionCards([], [older, newer]);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].id, 'approval:ghost-codex');
  assert.equal(cards[0].updatedAt, newer.createdAt);
  assert.equal(cards[0].questions.length, 2);
});

test('for two Claude orphan approvals with the same createdAt the id tie-break picks the smaller id in both orders', () => {
  const a = approval({ id: 'orphan-a', agentId: 'ghost', provider: 'claude', createdAt: isoAgo(hour) });
  const b = approval({ id: 'orphan-b', agentId: 'ghost', provider: 'claude', createdAt: isoAgo(hour) });

  const forward = buildSessionCards([], [a, b]);
  const reverse = buildSessionCards([], [b, a]);

  assert.equal(forward[0].questions.length, 1);
  assert.equal(reverse[0].questions.length, 1);
  const forwardQuestion = forward[0].questions[0];
  const reverseQuestion = reverse[0].questions[0];
  assert.equal(forwardQuestion.kind, 'approval');
  assert.equal(forwardQuestion.kind === 'approval' && forwardQuestion.approval.id, 'orphan-a');
  assert.equal(reverseQuestion.kind, 'approval');
  assert.equal(reverseQuestion.kind === 'approval' && reverseQuestion.approval.id, 'orphan-a');
});

function grok(overrides: Partial<AgentStatus> = {}): AgentStatus {
  return {
    id: 'grok-1',
    provider: 'grok',
    providerInstanceId: 'grok-session-1',
    name: 'Grok · repo',
    status: 'waiting_approval',
    updatedAt: new Date(nowMs).toISOString(),
    ...overrides
  };
}

function approvalIds(card: { questions: Array<{ kind: string }> } | undefined): string[] {
  return (card?.questions ?? []).flatMap((question) =>
    question.kind === 'approval' ? [(question as { approval: ApprovalRequest }).approval.id] : []);
}

test('buildSessionCards shows the main row and two subagent rows of one Claude agent on one card', () => {
  const agent = claude({ id: 'claude-1', status: 'waiting_approval' });
  const main = approval({ id: 'main', createdAt: isoAgo(3000) });
  const subA = approval({ id: 'sub-a', subagentId: 'sa', subagentType: 'Explore', createdAt: isoAgo(2000) });
  const subB = approval({ id: 'sub-b', subagentId: 'sb', subagentType: 'Plan', createdAt: isoAgo(1000) });

  const cards = buildSessionCards([agent], [subB, main, subA]);

  assert.equal(cards.length, 1);
  assert.deepEqual(approvalIds(cards[0]), ['main', 'sub-a', 'sub-b']);
});

test('buildSessionCards shows only the newest of two Claude rows with the same key', () => {
  const agent = claude({ id: 'claude-1', status: 'waiting_approval' });
  const older = approval({ id: 'old', subagentId: 'sa', createdAt: isoAgo(2000) });
  const newer = approval({ id: 'new', subagentId: 'sa', createdAt: isoAgo(1000) });
  const mainOld = approval({ id: 'main-old', createdAt: isoAgo(5000) });
  const mainNew = approval({ id: 'main-new', createdAt: isoAgo(4000) });

  const cards = buildSessionCards([agent], [older, newer, mainOld, mainNew]);

  assert.deepEqual(approvalIds(cards[0]), ['main-new', 'new']);
});

test('buildSessionCards keeps a Claude orphan row per key and only the newest of each key', () => {
  const main = approval({ id: 'o-main', agentId: 'orphan', createdAt: isoAgo(3000) });
  const subOld = approval({ id: 'o-sub-old', agentId: 'orphan', subagentId: 'sa', createdAt: isoAgo(2000) });
  const subNew = approval({ id: 'o-sub-new', agentId: 'orphan', subagentId: 'sa', createdAt: isoAgo(1000) });

  const cards = buildSessionCards([], [subNew, main, subOld]);

  assert.equal(cards.length, 1);
  assert.deepEqual(approvalIds(cards[0]), ['o-main', 'o-sub-new']);
});

test('buildSessionCards hides a Claude row when the agent is no longer waiting for it', () => {
  const agent = claude({ id: 'claude-1', status: 'running' });
  const cards = buildSessionCards([agent], [approval({ id: 'stale', subagentId: 'sa' })]);
  assert.deepEqual(approvalIds(cards[0]), []);
});

test('buildSessionCards keeps the shared rule for Grok: only the newest row of the agent', () => {
  const agent = grok();
  const older = approval({ id: 'g-old', agentId: 'grok-1', provider: 'grok', createdAt: isoAgo(2000) });
  const newer = approval({ id: 'g-new', agentId: 'grok-1', provider: 'grok', createdAt: isoAgo(1000) });

  const cards = buildSessionCards([agent], [older, newer]);

  assert.deepEqual(approvalIds(cards[0]), ['g-new']);
});

test('applyResolvedApproval keeps waiting_approval while another pending row of that Claude agent remains', () => {
  const waiting = claude({ id: 'claude-1', status: 'waiting_approval', currentTool: 'Bash', waitingFor: 'Bash ls' });
  const first = approval({ id: 'first', createdAt: isoAgo(2000) });
  const second = approval({ id: 'second', subagentId: 'sa', createdAt: isoAgo(1000) });
  const current = snapshot([waiting], [first, second]);

  const result = applyResolvedApproval(current, { ...second, status: 'approved', resolvedAt: isoAgo(0) });
  const agent = result.agents.find((item) => item.id === 'claude-1');

  assert.deepEqual(result.approvals.map((item) => item.id), ['first']);
  assert.equal(agent?.status, 'waiting_approval');
  assert.equal(agent?.currentTool, 'Bash');
  assert.equal(agent?.waitingFor, 'Bash ls');
  assert.equal(agent?.approval, undefined);
  assert.equal(agent?.updatedAt, isoAgo(0));
});

test('applyResolvedApproval gives running or idle when no other pending row of that Claude agent remains', () => {
  const waiting = claude({ id: 'claude-1', status: 'waiting_approval', currentTool: 'Bash', waitingFor: 'Bash ls' });
  const other = approval({ id: 'other-agent-row', agentId: 'claude-2' });
  const only = approval({ id: 'only', subagentId: 'sa' });
  const current = snapshot([waiting], [only, other]);

  const approved = applyResolvedApproval(current, { ...only, status: 'approved', resolvedAt: isoAgo(0) });
  assert.equal(approved.agents.find((item) => item.id === 'claude-1')?.status, 'running');
  const rejected = applyResolvedApproval(current, { ...only, status: 'rejected', resolvedAt: isoAgo(0) });
  assert.equal(rejected.agents.find((item) => item.id === 'claude-1')?.status, 'idle');
});

test('applyResolvedApproval is unchanged for Grok even when another row of that agent remains', () => {
  const waiting = grok({ status: 'waiting_approval' });
  const first = approval({ id: 'g1', agentId: 'grok-1', provider: 'grok', createdAt: isoAgo(2000) });
  const second = approval({ id: 'g2', agentId: 'grok-1', provider: 'grok', createdAt: isoAgo(1000) });
  const current = snapshot([waiting], [first, second]);

  const result = applyResolvedApproval(current, { ...second, status: 'approved', resolvedAt: isoAgo(0) });

  assert.equal(result.agents.find((item) => item.id === 'grok-1')?.status, 'running');
});

test('approvalRowLabel gives the subagent type, else subagent for an id only, else undefined', () => {
  assert.equal(approvalRowLabel(approval({ subagentId: 'sa', subagentType: 'builder' })), 'builder');
  assert.equal(approvalRowLabel(approval({ subagentId: 'sa' })), 'subagent');
  assert.equal(approvalRowLabel(approval()), undefined);
  assert.equal(approvalRowLabel(approval({ subagentId: 'sa', subagentType: '' })), 'subagent');
  assert.equal(approvalRowLabel(approval({ subagentId: '', subagentType: '' })), undefined);
  assert.equal(approvalRowLabel(approval({ subagentId: 5 as unknown as string })), undefined);
  assert.equal(approvalRowLabel(approval({ subagentType: 7 as unknown as string })), undefined);
});

test('an approval question carries label only for subagent rows', () => {
  const agent = claude({ status: 'waiting_approval' });
  const main = approval({ id: 'main', createdAt: isoAgo(3000) });
  const sub = approval({ id: 'sub', subagentId: 'sa', subagentType: 'reviewer', createdAt: isoAgo(2000) });
  const [card] = buildSessionCards([agent], [main, sub]);
  const [mainQuestion, subQuestion] = card.questions;
  assert.equal(mainQuestion.kind, 'approval');
  assert.equal('label' in mainQuestion, false);
  assert.equal(subQuestion.kind === 'approval' ? subQuestion.label : undefined, 'reviewer');
});

test('removeApproval removes only the named row and keeps agents untouched', () => {
  const agent = claude({ status: 'waiting_approval' });
  const one = approval({ id: 'one' });
  const two = approval({ id: 'two', subagentId: 'sa' });
  const before = snapshot([agent], [one, two]);
  const after = removeApproval(before, 'one');
  assert.deepEqual(after.approvals.map((item) => item.id), ['two']);
  assert.equal(after.agents, before.agents);
  assert.equal(before.approvals.length, 2);
});

test('removeApproval returns the same snapshot object when the id is absent', () => {
  const before = snapshot([claude()], [approval({ id: 'one' })]);
  assert.equal(removeApproval(before, 'missing'), before);
});

const malformedMetrics: unknown[] = [undefined, null, [], 'x', 42];

test('formatTtft formats milliseconds, seconds and rounds at the boundaries', () => {
  assert.equal(formatTtft({ responses: 1, ttftMs: 850, approximate: false }), '850 ms');
  assert.equal(formatTtft({ responses: 1, ttftMs: 1200, approximate: false }), '1.2 s');
  assert.equal(formatTtft({ responses: 1, ttftMs: 12000, approximate: false }), '12 s');
  assert.equal(formatTtft({ responses: 1, ttftMs: 9950, approximate: false }), '10 s');
  assert.equal(formatTtft({ responses: 1, ttftMs: 0, approximate: false }), '0 ms');
  assert.equal(formatTtft({ responses: 1, ttftMs: 999.6, approximate: false }), '1.0 s');
});

test('formatTtft prefixes ~ for approximate values and never for -', () => {
  assert.equal(formatTtft({ responses: 1, ttftMs: 1200, approximate: true }), '~1.2 s');
  assert.equal(formatTtft({ responses: 1, approximate: true }), '-');
});

test('formatTtft gives - for a missing or invalid value and for malformed metrics', () => {
  assert.equal(formatTtft({ responses: 1, approximate: false }), '-');
  for (const bad of [NaN, Infinity, -5, '1200']) {
    assert.equal(formatTtft({ responses: 1, ttftMs: bad, approximate: true }), '-');
  }
  for (const bad of malformedMetrics) assert.equal(formatTtft(bad), '-');
});

test('formatOutSpeed formats one decimal below 100 and whole numbers from 100', () => {
  assert.equal(formatOutSpeed({ responses: 1, outTokensPerSec: 42.3, approximate: false }), '42.3');
  assert.equal(formatOutSpeed({ responses: 1, outTokensPerSec: 5, approximate: false }), '5.0');
  assert.equal(formatOutSpeed({ responses: 1, outTokensPerSec: 120, approximate: false }), '120');
  assert.equal(formatOutSpeed({ responses: 1, outTokensPerSec: 99.96, approximate: false }), '100');
});

test('formatOutSpeed prefixes ~ for approximate values and never for -', () => {
  assert.equal(formatOutSpeed({ responses: 1, outTokensPerSec: 42.3, approximate: true }), '~42.3');
  assert.equal(formatOutSpeed({ responses: 1, approximate: true }), '-');
});

test('formatOutSpeed gives - for zero, negative, non-finite, missing and malformed metrics', () => {
  for (const bad of [0, -1, NaN, Infinity, '42']) {
    assert.equal(formatOutSpeed({ responses: 1, outTokensPerSec: bad, approximate: false }), '-');
  }
  assert.equal(formatOutSpeed({ responses: 1, approximate: false }), '-');
  for (const bad of malformedMetrics) assert.equal(formatOutSpeed(bad), '-');
});

test('metricsHint counts responses and explains approximate values', () => {
  assert.equal(metricsHint({ responses: 1, approximate: false }), 'Mean of 1 response');
  assert.equal(metricsHint({ responses: 3, approximate: false }), 'Mean of 3 responses');
  assert.equal(
    metricsHint({ responses: 3, approximate: true }),
    "Mean of 3 responses Estimated from the transcript's write times."
  );
});

test('metricsHint is undefined without usable metrics', () => {
  assert.equal(metricsHint({ responses: 0, approximate: false }), undefined);
  assert.equal(metricsHint({ responses: NaN, approximate: false }), undefined);
  assert.equal(metricsHint({ approximate: false }), undefined);
  for (const bad of malformedMetrics) assert.equal(metricsHint(bad), undefined);
});

test('buildSessionCards fills ttft, outSpeed and metricsHint from agent metrics', () => {
  const withMetrics = claude({
    id: 'with',
    metrics: { responses: 2, ttftMs: 1200, outTokensPerSec: 42.3, approximate: true }
  });
  const without = claude({ id: 'without' });
  const cards = buildSessionCards([withMetrics, without], []);
  const a = cards.find((card) => card.id === 'with');
  const b = cards.find((card) => card.id === 'without');
  assert.equal(a?.ttft, '~1.2 s');
  assert.equal(a?.outSpeed, '~42.3');
  assert.equal(a?.metricsHint, "Mean of 2 responses Estimated from the transcript's write times.");
  assert.equal(b?.ttft, '-');
  assert.equal(b?.outSpeed, '-');
  assert.equal(b?.metricsHint, undefined);
});

test('buildSessionCards gives an orphan approval card - and no hint', () => {
  const [card] = buildSessionCards([], [approval({ agentId: 'gone', provider: 'codex' })]);
  assert.equal(card.id, 'approval:gone');
  assert.equal(card.ttft, '-');
  assert.equal(card.outSpeed, '-');
  assert.equal(card.metricsHint, undefined);
});

test('applyLiveMessage keeps metrics on an agent frame', () => {
  const metrics = { responses: 2, ttftMs: 900, outTokensPerSec: 50, approximate: false };
  const current = snapshot([claude({ id: 'claude-1' })]);
  const result = applyLiveMessage(current, { type: 'agent', payload: claude({ id: 'claude-1', metrics }) }, nowMs);
  assert.deepEqual(result.agents[0].metrics, metrics);
});

test('applyLiveMessage returns the same snapshot for malformed metrics', () => {
  const valid = claude({ id: 'claude-1' });
  const current = snapshot([valid]);
  for (const bad of [[], 'x', 42]) {
    const row = { ...valid, metrics: bad } as unknown as AgentStatus;
    assert.equal(applyLiveMessage(current, { type: 'agent', payload: row }, nowMs), current);
    assert.equal(applyLiveMessage(current, { type: 'snapshot', payload: snapshot([row]) }, nowMs), current);
  }
});
