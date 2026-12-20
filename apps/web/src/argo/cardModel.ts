import type {
  AgentProviderType,
  AgentState,
  AgentStatus,
  ApprovalRequest,
  DashboardSnapshot,
  SessionMetrics,
  WsMessage
} from '@agent-monitor/shared';
import {
  isActionableApproval,
  isCurrentApproval,
  isPendingSessionPlaceholder,
  isVisibleAgent,
  normalizeAgents,
  normalizeSnapshot,
  providerLabel,
  upsert
} from '../agentModel';

export type CardTone = 'attention' | 'error' | 'running' | 'idle';

export type CardQuestion =
  | { kind: 'approval'; approval: ApprovalRequest; actionable: boolean; label?: string }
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
  ttft: string;             // mean TTFT, or `-`
  outSpeed: string;         // output tokens per second, or `-`
  metricsHint?: string;     // title text for the two rows above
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

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

// The chip text of a subagent row: its type, else `subagent`. The main session has none.
export function approvalRowLabel(approval: ApprovalRequest): string | undefined {
  if (isNonEmptyString(approval.subagentType)) return approval.subagentType;
  if (isNonEmptyString(approval.subagentId)) return 'subagent';
  return undefined;
}

// Session metrics come from the wire, so every field is checked before use.
function metricsObject(metrics: unknown): Partial<Record<keyof SessionMetrics, unknown>> | undefined {
  return isNonEmptyObject(metrics) ? metrics : undefined;
}

export function formatTtft(metrics: unknown): string {
  const source = metricsObject(metrics);
  const ttftMs = source?.ttftMs;
  if (typeof ttftMs !== 'number' || !Number.isFinite(ttftMs) || ttftMs < 0) return '-';
  const prefix = source?.approximate === true ? '~' : '';
  const ms = Math.round(ttftMs);
  if (ms < 1000) return `${prefix}${ms} ms`;
  const seconds = Math.round(ttftMs / 100) / 10;
  return seconds < 10
    ? `${prefix}${seconds.toFixed(1)} s`
    : `${prefix}${Math.round(ttftMs / 1000)} s`;
}

export function formatOutSpeed(metrics: unknown): string {
  const source = metricsObject(metrics);
  const value = source?.outTokensPerSec;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '-';
  const prefix = source?.approximate === true ? '~' : '';
  const rounded = Math.round(value * 10) / 10;
  return rounded < 100 ? `${prefix}${rounded.toFixed(1)}` : `${prefix}${Math.round(value)}`;
}

export function metricsHint(metrics: unknown): string | undefined {
  const source = metricsObject(metrics);
  const responses = source?.responses;
  if (typeof responses !== 'number' || !Number.isFinite(responses) || responses < 1) return undefined;
  const hint = `Mean of ${responses} ${responses === 1 ? 'response' : 'responses'}`;
  return source?.approximate === true ? `${hint} Estimated from the transcript's write times.` : hint;
}

function approvalQuestion(approval: ApprovalRequest): CardQuestion {
  const label = approvalRowLabel(approval);
  return {
    kind: 'approval',
    approval,
    actionable: isActionableApproval(approval),
    ...(label === undefined ? {} : { label })
  };
}

// A plain code-unit (UTF-16) comparison. `String.prototype.localeCompare` collapses
// some distinct ids to "equal" (e.g. `ab` and `a\u0001b`), which makes sort order
// depend on the input order. Code-unit comparison is a strict total order.
function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function newestFirst(a: ApprovalRequest, b: ApprovalRequest): number {
  return compareCodeUnits(b.createdAt, a.createdAt) || compareCodeUnits(a.id, b.id);
}

function claudeKey(approval: ApprovalRequest): string {
  return `${approval.provider}:${approval.agentId}:${approval.subagentId ?? ''}`;
}

// Card-only version of isCurrentApproval. A Claude subagent shares its parent's
// session, so a Claude row is current when it is the newest pending row of its own
// (agentId, subagentId) key; the shared rule would keep only one row per agent.
export function isCurrentCardApproval(
  approval: ApprovalRequest,
  agents: AgentStatus[],
  approvals: ApprovalRequest[]
): boolean {
  if (approval.provider !== 'claude') return isCurrentApproval(approval, agents, approvals);
  const key = claudeKey(approval);
  const newest = approvals
    .filter((item) => item.status === 'pending' && claudeKey(item) === key)
    .sort(newestFirst)[0];
  if (newest?.id !== approval.id) return false;
  const agent = agents.find((item) => item.id === approval.agentId);
  return Boolean(agent?.approval?.id === approval.id ||
    agent?.status === 'waiting_approval' ||
    agent?.waitingFor?.toLowerCase().includes('permission'));
}

export function buildSessionCards(agents: AgentStatus[], approvals: ApprovalRequest[]): SessionCard[] {
  const pending = approvals.filter((approval) => approval.status === 'pending');
  const agentIds = new Set(agents.map((agent) => agent.id));

  const keptApprovals = pending.filter((approval) => {
    if (agentIds.has(approval.agentId)) {
      return isCurrentCardApproval(approval, agents, approvals);
    }
    // Orphan approvals have no agent, so isCurrentApproval is always false for
    // Claude/Grok (it needs the agent). Codex/OpenCode/Gemini orphans are always
    // kept; a Claude/Grok orphan is kept only when it is the newest of its
    // (agentId, provider) group, so a held permission prompt stays visible.
    if (approval.provider !== 'claude' && approval.provider !== 'grok') return true;
    const newest = pending
      .filter((item) => approval.provider === 'claude'
        ? claudeKey(item) === claudeKey(approval)
        : item.agentId === approval.agentId && item.provider === approval.provider)
      .sort(newestFirst)[0];
    return newest?.id === approval.id;
  });

  const cards: SessionCard[] = [];

  for (const agent of agents) {
    const agentApprovals = keptApprovals
      .filter((approval) => approval.agentId === agent.id)
      .sort((a, b) => compareCodeUnits(a.createdAt, b.createdAt));
    const questions: CardQuestion[] = agentApprovals.map(approvalQuestion);
    const placeholder = isPendingSessionPlaceholder(agent);
    if (placeholder) {
      // idle TUI with no session yet: nothing to ask
    } else if (agent.status === 'waiting_input') {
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
      statusLabel: placeholder ? 'Ready' : statusLabel(agent.status),
      tone: placeholder ? 'idle' : cardTone(agent.status, questions.length),
      task: agent.task,
      tool: agent.waitingFor ?? agent.currentTool,
      since: agent.activeSince ?? agent.startedAt,
      updatedAt: agent.updatedAt,
      ttft: formatTtft(agent.metrics),
      outSpeed: formatOutSpeed(agent.metrics),
      metricsHint: metricsHint(agent.metrics),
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
    const sorted = [...group].sort((a, b) => compareCodeUnits(a.createdAt, b.createdAt));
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
      ttft: '-',
      outSpeed: '-',
      questions: sorted.map(approvalQuestion)
    });
  }

  cards.sort((a, b) =>
    toneRank[a.tone] - toneRank[b.tone] ||
    compareCodeUnits(b.updatedAt, a.updatedAt) ||
    compareCodeUnits(a.id, b.id)
  );

  return cards;
}

// A non-null, non-array object. Used to reject malformed WebSocket payloads before
// any property access, so a bad frame leaves the snapshot untouched instead of
// throwing inside a React state updater and unmounting the whole card UI.
function isNonEmptyObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Per-row guards for live frames. A malformed row (a numeric providerInstanceId,
// a missing field, a non-object metadata, ...) must leave the snapshot untouched
// instead of throwing inside a React state updater. Optional fields also accept
// `null` because the server's database stores missing values as NULL.
function isAgentRow(value: unknown): value is AgentStatus {
  if (!isNonEmptyObject(value)) return false;
  if (typeof value.id !== 'string') return false;
  if (typeof value.provider !== 'string') return false;
  if (typeof value.providerInstanceId !== 'string') return false;
  if (typeof value.name !== 'string') return false;
  if (typeof value.status !== 'string') return false;
  if (typeof value.updatedAt !== 'string') return false;

  for (const key of ['cwd', 'task', 'currentTool', 'waitingFor', 'lastResult', 'activeSince', 'startedAt', 'finishedAt']) {
    const field = value[key];
    if (field !== undefined && field !== null && typeof field !== 'string') return false;
  }
  const pid = value.pid;
  if (pid !== undefined && pid !== null && typeof pid !== 'number') return false;
  const metadata = value.metadata;
  if (metadata !== undefined && metadata !== null && !isNonEmptyObject(metadata)) return false;
  const metrics = value.metrics;
  if (metrics !== undefined && metrics !== null && !isNonEmptyObject(metrics)) return false;

  return true;
}

function isApprovalRow(value: unknown): value is ApprovalRequest {
  if (!isNonEmptyObject(value)) return false;
  if (typeof value.id !== 'string') return false;
  if (typeof value.agentId !== 'string') return false;
  if (typeof value.provider !== 'string') return false;
  if (typeof value.status !== 'string') return false;
  if (typeof value.createdAt !== 'string') return false;

  for (const key of ['toolName', 'summary']) {
    const field = value[key];
    if (field !== undefined && field !== null && typeof field !== 'string') return false;
  }
  return true;
}

export function applyLiveMessage(snapshot: DashboardSnapshot, message: WsMessage, nowMs: number): DashboardSnapshot {
  if (!isNonEmptyObject(message?.payload)) return snapshot;

  if (message.type === 'snapshot') {
    const rows = message.payload;
    if (!Array.isArray(rows.agents) || !Array.isArray(rows.approvals)) return snapshot;
    if (!rows.agents.every(isAgentRow) || !rows.approvals.every(isApprovalRow)) return snapshot;
    const normalized = normalizeSnapshot(rows);
    const payloadIds = new Set(rows.agents.map((agent) => agent.id));
    const kept = snapshot.agents.filter((agent) =>
      isRecentFinishedClaude(agent, nowMs) && !payloadIds.has(agent.id)
    );
    return {
      ...normalized,
      agents: normalizeCardAgents([...rows.agents, ...kept], nowMs)
    };
  }
  if (message.type === 'agent') {
    if (!isAgentRow(message.payload)) return snapshot;
    return {
      ...snapshot,
      agents: normalizeCardAgents(upsert(snapshot.agents, message.payload), nowMs)
    };
  }
  if (message.type === 'approval') {
    if (message.payload.status === 'pending') {
      if (!isApprovalRow(message.payload)) return snapshot;
    } else if (typeof message.payload.id !== 'string') {
      return snapshot;
    }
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
  if (!isNonEmptyObject(resolved) || typeof resolved.id !== 'string') return snapshot;
  // Another pending prompt of the same Claude session (main or a subagent) keeps the card waiting.
  const otherPending = resolved.provider === 'claude' && snapshot.approvals.some((item) =>
    item.id !== resolved.id &&
    item.status === 'pending' &&
    item.provider === 'claude' &&
    item.agentId === resolved.agentId);
  return {
    ...snapshot,
    approvals: snapshot.approvals.filter((item) => item.id !== resolved.id),
    agents: snapshot.agents.map((agent) => agent.id === resolved.agentId
      ? otherPending ? { ...agent, updatedAt: resolved.resolvedAt ?? agent.updatedAt } : {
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

// Drops a row that was answered elsewhere. The server's next `agent` frame corrects the status.
export function removeApproval(snapshot: DashboardSnapshot, id: string): DashboardSnapshot {
  if (!snapshot.approvals.some((item) => item.id === id)) return snapshot;
  return { ...snapshot, approvals: snapshot.approvals.filter((item) => item.id !== id) };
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
