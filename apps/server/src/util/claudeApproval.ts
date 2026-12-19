// A Claude subagent shares its parent's session_id; its hook payloads carry its own
// `agent_id` (and `agent_type`). These helpers read that identity from a payload.

export function subagentOf(payload: unknown): { id: string; type?: string } | undefined {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return undefined;
  const record = payload as Record<string, unknown>;
  const id = typeof record.agent_id === 'string' ? record.agent_id.trim() : '';
  if (!id) return undefined;
  const type = typeof record.agent_type === 'string' ? record.agent_type.trim() : '';
  return type ? { id, type } : { id };
}

export function approvalKey(approval: { agentId: string; subagentId?: string }): string {
  return `${approval.agentId}:${approval.subagentId ?? ''}`;
}
