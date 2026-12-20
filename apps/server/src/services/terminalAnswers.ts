import type { ApprovalRequest } from '@agent-monitor/shared';
import { approvalKey, sameToolCall } from '../util/claudeApproval.js';

export interface TerminalAnswer {
  id: string;
  status: 'approved' | 'rejected' | 'answered_in_terminal';
}

// Decides which open Claude approval rows a later hook event shows to be answered in
// the terminal. Pure: the caller loads the rows and supplies the transcript check.
export function planTerminalAnswers(input: {
  hookEvent: string;
  subagentId?: string;
  toolName?: string;
  toolInput?: unknown;
  pending: ApprovalRequest[];
  expired: ApprovalRequest[];
  isUserRejected: (approval: ApprovalRequest) => boolean;
}): TerminalAnswer[] {
  const { hookEvent, subagentId, pending, expired } = input;
  const result: TerminalAnswer[] = [];
  const taken = new Set<string>();
  const take = (id: string, status: TerminalAnswer['status']): void => {
    taken.add(id);
    result.push({ id, status });
  };

  // Rule 1: the transcript says the user rejected this call.
  for (const approval of [...pending, ...expired]) {
    if (taken.has(approval.id)) continue;
    if (input.isUserRejected(approval)) take(approval.id, 'rejected');
  }

  // Rule 2: a finished tool call that equals a row's call means the user allowed it.
  if (hookEvent === 'PostToolUse' || hookEvent === 'PostToolUseFailure') {
    const eventKey = keyOf(pending[0]?.agentId ?? expired[0]?.agentId ?? '', subagentId);
    const matches = (approval: ApprovalRequest): boolean =>
      !taken.has(approval.id) &&
      approvalKey(approval) === eventKey &&
      sameToolCall(
        { toolName: approval.toolName, toolInput: toolInputOf(approval) },
        { toolName: input.toolName, toolInput: input.toolInput }
      );
    const match = [...oldestFirst(pending), ...oldestFirst(expired)].find(matches);
    if (match) take(match.id, 'approved');
  }

  // Rule 3: the turn, the subagent or the session ended with the prompt still open.
  const closes = closingScope(hookEvent, subagentId);
  if (closes) {
    for (const approval of pending) {
      if (taken.has(approval.id)) continue;
      if (closes === 'all' || (approval.subagentId ?? '') === closes.subagentId) {
        take(approval.id, 'answered_in_terminal');
      }
    }
  }

  return result;
}

function closingScope(hookEvent: string, subagentId: string | undefined): 'all' | { subagentId: string } | undefined {
  switch (hookEvent) {
    case 'SessionEnd':
      return 'all';
    case 'SubagentStop':
      return subagentId ? { subagentId } : undefined;
    case 'Stop':
      return { subagentId: subagentId ?? '' };
    case 'UserPromptSubmit':
      return subagentId ? undefined : { subagentId: '' };
    default:
      return undefined;
  }
}

function keyOf(agentId: string, subagentId: string | undefined): string {
  return approvalKey({ agentId, subagentId });
}

function toolInputOf(approval: ApprovalRequest): unknown {
  const payload = approval.payload;
  return typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>).tool_input : undefined;
}

function oldestFirst(rows: ApprovalRequest[]): ApprovalRequest[] {
  return [...rows].sort((a, b) => compareCodeUnits(a.createdAt, b.createdAt) || compareCodeUnits(a.id, b.id));
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
