import type { ApprovalRequest } from '@agent-monitor/shared';

export function claudeHookResponse(approval: ApprovalRequest | undefined): Record<string, unknown> {
  if (approval?.status === 'approved') {
    return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } };
  }
  if (approval?.status === 'rejected') {
    return {
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: { behavior: 'deny', message: 'Rejected in Agent Monitor' }
      }
    };
  }
  // The forwarder prints only bodies with hookSpecificOutput or decision, so { ok: true } means no decision.
  return { ok: true };
}
