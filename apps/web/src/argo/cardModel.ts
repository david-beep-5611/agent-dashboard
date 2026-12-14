import type {
  AgentProviderType,
  AgentState,
  AgentStatus,
  ApprovalRequest,
  DashboardSnapshot,
  WsMessage
} from '@agent-monitor/shared';
import {
  isActionableApproval,
  isCurrentApproval,
  isVisibleAgent,
  normalizeAgents,
  normalizeSnapshot,
  providerLabel,
  upsert
} from '../agentModel';

export type CardTone = 'attention' | 'error' | 'running' | 'idle';

export type CardQuestion =
  | { kind: 'approval'; approval: ApprovalRequest; actionable: boolean }
  | { kind: 'input'; text: string };

export interface SessionCard {
  id: string;               // agent id; `approval:<agentId>` for an orphan approval card
  provider: AgentProviderType;
  title: string;            // agent.name (already display-named)
  location: string;         // agent.cwd, else `PID <pid>`, else providerInstanceId
  status: AgentState;
  statusLabel: string;
  tone: CardTone;
  task?: string;
  tool?: string;            // agent.waitingFor ?? agent.currentTool
  since?: string;           // agent.activeSince ?? agent.startedAt
  updatedAt: string;
  questions: CardQuestion[];
}

export const RECENT_FINISHED_MS = 12 * 60 * 60 * 1000;

export function isRecentFinishedClaude(agent: AgentStatus, nowMs: number): boolean {
  if (agent.provider !== 'claude' || agent.status !== 'finished') return false;
  const finishedMs = Date.parse(agent.finishedAt ?? agent.updatedAt);
  return Number.isFinite(finishedMs) && finishedMs >= nowMs - RECENT_FINISHED_MS;
}

export function isCardVisible(agent: AgentStatus, nowMs: number): boolean {
  return isVisibleAgent(agent) || isRecentFinishedClaude(agent, nowMs);
}

export function normalizeCardAgents(rows: AgentStatus[], nowMs: number): AgentStatus[] {
  return normalizeAgents(rows, (agent) => isCardVisible(agent, nowMs));
}

export function statusLabel(status: AgentState): string {
  switch (status) {
    case 'running': return 'Running';
    case 'waiting_approval': return 'Needs approval';
    case 'waiting_input': return 'Needs input';
    case 'finished': return 'Finished';
    case 'error': return 'Error';
    case 'idle': return 'Idle';
  }
}

export function cardTone(status: AgentState, questionCount: number): CardTone {
  if (questionCount > 0 || status === 'waiting_approval' || status === 'waiting_input') return 'attention';
  if (status === 'error') return 'error';
  if (status === 'running') return 'running';
  return 'idle';
}

const toneRank: Record<CardTone, number> = {
  attention: 0,
  error: 1,
  running: 2,
  idle: 3
};

function cardLocation(agent: AgentStatus): string {
  if (agent.cwd) return agent.cwd;
  if (agent.pid !== undefined) return `PID ${agent.pid}`;
  return agent.providerInstanceId;
}

function approvalQuestion(approval: ApprovalRequest): CardQuestion {
  return { kind: 'approval', approval, actionable: isActionableApproval(approval) };
}

export function buildSessionCards(agents: AgentStatus[], approvals: ApprovalRequest[]): SessionCard[] {
  const pending = approvals.filter((approval) => approval.status === 'pending');
  const agentIds = new Set(agents.map((agent) => agent.id));

  const keptApprovals = pending.filter((approval) => {
    if (agentIds.has(approval.agentId)) {
      return isCurrentApproval(approval, agents, approvals);
    }
    // Orphan approvals have no agent, so isCurrentApproval is always false for
    // Claude/Grok (it needs the agent). Codex/OpenCode/Gemini orphans are always
    // kept; a Claude/Grok orphan is kept only when it is the newest of its
    // (agentId, provider) group, so a held permission prompt stays visible.
    if (approval.provider !== 'claude' && approval.provider !== 'grok') return true;
    const newest = pending
      .filter((item) => item.agentId === approval.agentId && item.provider === approval.provider)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id))[0];
    return newest?.id === approval.id;
  });

  const cards: SessionCard[] = [];

  for (const agent of agents) {
    const agentApprovals = keptApprovals
      .filter((approval) => approval.agentId === agent.id)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const questions: CardQuestion[] = agentApprovals.map(approvalQuestion);
    if (agent.status === 'waiting_input') {
      questions.push({ kind: 'input', text: agent.waitingFor || 'Waiting for input' });
    } else if (agent.status === 'waiting_approval' && agentApprovals.length === 0) {
      questions.push({ kind: 'input', text: agent.waitingFor || 'Waiting for approval in the terminal' });
    }

    cards.push({
      id: agent.id,
      provider: agent.provider,
      title: agent.name,
      location: cardLocation(agent),
      status: agent.status,
      statusLabel: statusLabel(agent.status),
      tone: cardTone(agent.status, questions.length),
      task: agent.task,
      tool: agent.waitingFor ?? agent.currentTool,
      since: agent.activeSince ?? agent.startedAt,
      updatedAt: agent.updatedAt,
      questions
    });
  }

  const orphanGroups = new Map<string, ApprovalRequest[]>();
  for (const approval of keptApprovals) {
    if (agentIds.has(approval.agentId)) continue;
    const group = orphanGroups.get(approval.agentId) ?? [];
    group.push(approval);
    orphanGroups.set(approval.agentId, group);
  }

  for (const [agentId, group] of orphanGroups) {
    const sorted = [...group].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const newest = sorted[sorted.length - 1];
    cards.push({
      id: `approval:${agentId}`,
      provider: newest.provider,
      title: `${providerLabel(newest.provider)} · approval`,
      location: agentId,
      status: 'waiting_approval',
      statusLabel: statusLabel('waiting_approval'),
      tone: cardTone('waiting_approval', sorted.length),
      updatedAt: newest.createdAt,
      questions: sorted.map(approvalQuestion)
    });
  }

  cards.sort((a, b) =>
    toneRank[a.tone] - toneRank[b.tone] ||
    b.updatedAt.localeCompare(a.updatedAt) ||
    a.id.localeCompare(b.id)
  );

  return cards;
}

export function applyLiveMessage(snapshot: DashboardSnapshot, message: WsMessage, nowMs: number): DashboardSnapshot {
  if (message.type === 'snapshot') {
    const normalized = normalizeSnapshot(message.payload);
    const payloadIds = new Set(message.payload.agents.map((agent) => agent.id));
    const kept = snapshot.agents.filter((agent) =>
      isRecentFinishedClaude(agent, nowMs) && !payloadIds.has(agent.id)
    );
    return {
      ...normalized,
      agents: normalizeCardAgents([...message.payload.agents, ...kept], nowMs)
    };
  }
  if (message.type === 'agent') {
    return {
      ...snapshot,
      agents: normalizeCardAgents(upsert(snapshot.agents, message.payload), nowMs)
    };
  }
  if (message.type === 'approval') {
    return {
      ...snapshot,
      approvals: message.payload.status === 'pending'
        ? upsert(snapshot.approvals, message.payload)
        : snapshot.approvals.filter((item) => item.id !== message.payload.id)
    };
  }
  return snapshot;
}

export function applyResolvedApproval(snapshot: DashboardSnapshot, resolved: ApprovalRequest): DashboardSnapshot {
  return {
    ...snapshot,
    approvals: snapshot.approvals.filter((item) => item.id !== resolved.id),
    agents: snapshot.agents.map((agent) => agent.id === resolved.agentId
      ? {
        ...agent,
        status: resolved.status === 'approved' ? 'running' : 'idle',
        currentTool: undefined,
        waitingFor: undefined,
        approval: resolved,
        updatedAt: resolved.resolvedAt ?? agent.updatedAt
      }
      : agent)
  };
}

export function formatElapsed(from: string | undefined, nowMs: number): string {
  if (!from) return '-';
  const fromMs = Date.parse(from);
  if (!Number.isFinite(fromMs)) return '-';
  const seconds = Math.floor(Math.max(0, nowMs - fromMs) / 1000);
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
}

export function providerIconPath(provider: AgentProviderType): string | undefined {
  switch (provider) {
    case 'claude': return '/provider-icon/claude.svg';
    case 'grok': return '/provider-icon/grok.svg';
    case 'opencode': return '/provider-icon/opencode.svg';
    case 'codex': return '/provider-icon/openai.svg';
    case 'gemini':
      return undefined;
  }
}
