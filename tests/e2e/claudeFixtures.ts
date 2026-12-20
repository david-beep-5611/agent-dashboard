// Hand-written Claude Code hook payloads for E1. The keys follow what Claude sends;
// every value is made up.
import { tmpdir } from 'node:os';
import { join } from 'node:path';

interface Base {
  sessionId: string;
  cwd: string;
}

function base(hookEventName: string, { sessionId, cwd }: Base): Record<string, unknown> {
  return {
    hook_event_name: hookEventName,
    session_id: sessionId,
    // Never read, so the file does not need to exist.
    transcript_path: join(tmpdir(), `e1-transcript-${sessionId}.jsonl`),
    cwd
  };
}

export function permissionRequest(options: Base & {
  toolName?: string;
  toolInput?: Record<string, unknown>;
  agentId?: string;
  agentType?: string;
  transcriptPath?: string;
}): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    ...base('PermissionRequest', options),
    ...(options.transcriptPath !== undefined ? { transcript_path: options.transcriptPath } : {}),
    prompt_id: `prompt-${options.sessionId}`,
    permission_mode: 'default',
    tool_name: options.toolName ?? 'Bash',
    tool_input: options.toolInput ?? { command: 'echo e1', description: 'e1' },
    permission_suggestions: []
  };
  if (options.agentId !== undefined) payload.agent_id = options.agentId;
  if (options.agentType !== undefined) payload.agent_type = options.agentType;
  return payload;
}

export function userPromptSubmit(options: Base & { prompt: string }): Record<string, unknown> {
  return {
    ...base('UserPromptSubmit', options),
    prompt_id: `prompt-${options.sessionId}`,
    permission_mode: 'default',
    prompt: options.prompt
  };
}

export function postToolUse(options: Base & {
  toolName?: string;
  toolInput?: Record<string, unknown>;
  agentId?: string;
  agentType?: string;
}): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    ...base('PostToolUse', options),
    permission_mode: 'default',
    tool_name: options.toolName ?? 'Read',
    tool_input: options.toolInput ?? { file_path: '/tmp/e1' },
    tool_response: { ok: true }
  };
  if (options.agentId !== undefined) payload.agent_id = options.agentId;
  if (options.agentType !== undefined) payload.agent_type = options.agentType;
  return payload;
}

export function preToolUse(options: Base & {
  toolName?: string;
  toolInput?: Record<string, unknown>;
  agentId?: string;
  agentType?: string;
}): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    ...base('PreToolUse', options),
    permission_mode: 'default',
    tool_name: options.toolName ?? 'Bash',
    tool_input: options.toolInput ?? { command: 'echo e1', description: 'e1' }
  };
  if (options.agentId !== undefined) payload.agent_id = options.agentId;
  if (options.agentType !== undefined) payload.agent_type = options.agentType;
  return payload;
}

export function notification(options: Base & { agentId?: string; agentType?: string; message?: string }): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    ...base('Notification', options),
    notification_type: 'idle_prompt',
    message: options.message ?? 'Claude is waiting for your input'
  };
  if (options.agentId !== undefined) payload.agent_id = options.agentId;
  if (options.agentType !== undefined) payload.agent_type = options.agentType;
  return payload;
}

export function stop(options: Base & { agentId?: string; agentType?: string }): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    ...base('Stop', options),
    permission_mode: 'default',
    stop_hook_active: false
  };
  if (options.agentId !== undefined) payload.agent_id = options.agentId;
  if (options.agentType !== undefined) payload.agent_type = options.agentType;
  return payload;
}

export function subagentStop(options: Base & { agentId: string; agentType?: string }): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    ...base('SubagentStop', options),
    permission_mode: 'default',
    stop_hook_active: false,
    agent_id: options.agentId
  };
  if (options.agentType !== undefined) payload.agent_type = options.agentType;
  return payload;
}

export function sessionEnd(options: Base & { reason?: string }): Record<string, unknown> {
  return { ...base('SessionEnd', options), reason: options.reason ?? 'other' };
}
