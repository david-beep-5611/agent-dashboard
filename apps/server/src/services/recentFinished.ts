import type { AgentStatus } from '@agent-monitor/shared';

export const RECENT_FINISHED_MS = 12 * 60 * 60 * 1000;

export function isRecentFinishedClaude(agent: AgentStatus, nowMs: number): boolean {
  if (agent.provider !== 'claude' || agent.status !== 'finished') return false;
  const finishedMs = Date.parse(agent.finishedAt ?? agent.updatedAt);
  return Number.isFinite(finishedMs) && finishedMs >= nowMs - RECENT_FINISHED_MS;
}
