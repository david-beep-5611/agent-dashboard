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

export function sameToolCall(
  a: { toolName?: string; toolInput?: unknown },
  b: { toolName?: string; toolInput?: unknown }
): boolean {
  if (typeof a.toolName !== 'string' || a.toolName === '' || a.toolName !== b.toolName) return false;
  try {
    return canonicalJson(a.toolInput, []) === canonicalJson(b.toolInput, []);
  } catch {
    return false;
  }
}

function canonicalJson(value: unknown, ancestors: object[]): string {
  if (value === undefined) return 'undefined';
  if (typeof value === 'bigint') return `${value}n`;
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? String(value);
  if (ancestors.includes(value)) throw new Error('cyclic input');
  const next = [...ancestors, value];
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item, next)).join(',')}]`;
  const record = value as Record<string, unknown>;
  const body = Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key], next)}`)
    .join(',');
  return `{${body}}`;
}
