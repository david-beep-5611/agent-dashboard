import type { ApprovalRequest } from '@agent-monitor/shared';

export function claudeHookResponse(approval: ApprovalRequest | undefined): Record<string, unknown> {
  const by = approval?.resolvedBy;
  if (approval?.status === 'approved' && (by === 'dashboard' || by === 'auto-approve')) {
    return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } };
  }
  if (approval?.status === 'rejected' && by === 'dashboard') {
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
