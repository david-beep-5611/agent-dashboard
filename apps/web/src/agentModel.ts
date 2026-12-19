import type { AgentStatus, ApprovalRequest, DashboardSnapshot } from '@agent-monitor/shared';

export const emptySnapshot: DashboardSnapshot = {
  agents: [],
  approvals: [],
  history: [],
  historyTotal: 0,
  stats: {
    todayFinished: 0,
    todayError: 0
  },
  updatedAt: new Date().toISOString()
};

export function upsert<T extends { id: string }>(rows: T[], row: T): T[] {
  const index = rows.findIndex((item) => item.id === row.id);
  if (index === -1) return [row, ...rows];
  const next = [...rows];
  next[index] = row;
  return next;
}

export function normalizeAgents(
  rows: AgentStatus[],
  isVisible: (agent: AgentStatus) => boolean = (agent) => isVisibleAgent(agent)
): AgentStatus[] {
  const visible = rows
    .filter(isVisible)
    .filter((agent) => !isCodexPidDuplicate(agent, rows));
  return visible.map((agent) => ({ ...agent, name: displayName(agent, visible) }));
}

export function normalizeSnapshot(snapshot: DashboardSnapshot): DashboardSnapshot {
  return {
    ...snapshot,
    agents: normalizeAgents(snapshot.agents),
    historyTotal: snapshot.historyTotal ?? snapshot.history.length,
    stats: snapshot.stats ?? emptySnapshot.stats
  };
}

export function isActionableApproval(approval: ApprovalRequest): boolean {
  return approval.provider === 'claude' || approval.provider === 'grok';
}

export function isCurrentApproval(approval: ApprovalRequest, agents: AgentStatus[], approvals: ApprovalRequest[]): boolean {
  if (approval.provider !== 'claude' && approval.provider !== 'grok') return true;
  const latestApproval = approvals
    .filter((item) => item.provider === approval.provider && item.agentId === approval.agentId)
    .sort((a, b) => (b.createdAt < a.createdAt ? -1 : b.createdAt > a.createdAt ? 1 : 0))[0];
  if (latestApproval?.id !== approval.id) return false;
  const agent = agents.find((item) => item.id === approval.agentId);
  return Boolean(agent?.approval?.id === approval.id ||
    agent?.status === 'waiting_approval' ||
    agent?.waitingFor?.toLowerCase().includes('permission'));
}

export function isVisibleAgent(agent: AgentStatus, rows?: AgentStatus[]): boolean {
  return isBaseVisibleAgent(agent);
}

// An OpenCode TUI that has not created a session yet; it is idle, not asking for anything.
export function isPendingSessionPlaceholder(agent: AgentStatus): boolean {
  return agent.provider === 'opencode' && agent.metadata?.pendingSession === true;
}

function isBaseVisibleAgent(agent: AgentStatus): boolean {
  if (isStaleCodexSession(agent)) return false;
  return agent.status === 'running' ||
    agent.status === 'waiting_approval' ||
    agent.status === 'waiting_input' ||
    agent.status === 'error';
}

function isStaleCodexSession(agent: AgentStatus): boolean {
  return isCodexSessionAgent(agent) &&
    agent.status === 'running' &&
    !agent.activeSince &&
    !agent.currentTool &&
    !agent.waitingFor;
}

function isCodexPidDuplicate(agent: AgentStatus, rows: AgentStatus[]): boolean {
  if (!isCodexPidFallback(agent)) return false;
  const agentPid = Number(agent.providerInstanceId);
  const explicitDuplicate = rows.some((candidate) => {
    if (candidate.provider !== 'codex' || candidate.id === agent.id || candidate.providerInstanceId === agent.providerInstanceId) {
      return false;
    }
    if (candidate.metadata?.discoveryMissing || candidate.status === 'idle') return false;
    const pids = candidate.metadata?.pids;
    return Array.isArray(pids) && pids.some((pid) => Number(pid) === agentPid);
  });
  return explicitDuplicate;
}

function isCodexPidFallback(agent: AgentStatus): boolean {
  return agent.provider === 'codex' && /^\d+$/.test(agent.providerInstanceId);
}

function isCodexSessionAgent(agent: AgentStatus): boolean {
  return agent.provider === 'codex' && !/^\d+$/.test(agent.providerInstanceId);
}

export function displayName(agent: AgentStatus, rows: AgentStatus[]): string {
  const base = `${providerLabel(agent.provider)} · ${workspaceName(agent)}`;
  const sameBase = rows
    .filter((item) => `${providerLabel(item.provider)} · ${workspaceName(item)}` === base)
    .sort((a, b) => (a.providerInstanceId < b.providerInstanceId ? -1 : a.providerInstanceId > b.providerInstanceId ? 1 : 0));
  const index = sameBase.findIndex((item) => item.id === agent.id);
  return index > 0 ? `${base} #${index + 1}` : base;
}

export function providerLabel(provider: AgentStatus['provider']): string {
  switch (provider) {
    case 'claude': return 'Claude';
    case 'codex': return 'Codex';
    case 'grok': return 'Grok';
    case 'gemini': return 'Gemini';
    case 'opencode': return 'OpenCode';
    default: return provider;
  }
}

export function workspaceName(agent: AgentStatus): string {
  if (agent.cwd) {
    const normalized = agent.cwd.replace(/\\/g, '/').replace(/\/+$/, '');
    return normalized.split('/').filter(Boolean).pop() ?? normalized;
  }
  return agent.pid ? `PID ${agent.pid}` : agent.providerInstanceId.slice(0, 8);
}
