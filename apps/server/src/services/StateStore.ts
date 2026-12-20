import type { AgentEvent, AgentStatus, ApprovalRequest, DashboardSnapshot, HistoryDetail, HistoryProviderFilter, TaskHistory } from '@agent-monitor/shared';
import { AppDatabase } from '../db/Database.js';
import { MAX_TIMER_MS } from '../util/approvalTimeout.js';
import { subagentOf } from '../util/claudeApproval.js';
import { newId, stableId } from '../util/ids.js';
import { isUserRejectedCall, taskStartFromTranscriptFile } from '../util/claudeTranscript.js';
import { planTerminalAnswers } from './terminalAnswers.js';
import { cleanTaskText } from '../util/taskText.js';
import { isRecentFinishedClaude } from './recentFinished.js';

export class StateStore {
  private agents = new Map<string, AgentStatus>();
  private activeTasks = new Map<string, { startedAt: string; task?: string }>();
  private approvalWaiters = new Map<string, {
    agentId: string;
    resolve: (approval: ApprovalRequest | undefined) => void;
    timer: NodeJS.Timeout | undefined;
  }>();

  constructor(private db: AppDatabase) {
    db.deleteDeadAgents(isProcessAlive);
    const expiredAgentIds = new Set(db.expirePendingApprovals('claude', new Date().toISOString()));
    for (const agentId of db.expireInvalidPendingApprovals(new Date().toISOString())) expiredAgentIds.add(agentId);
    const pendingAgentIds = new Set(db.listApprovals().map((approval) => approval.agentId));
    for (const agent of db.listAgents()) {
      if ((expiredAgentIds.has(agent.id) || !pendingAgentIds.has(agent.id)) && agent.status === 'waiting_approval') {
        agent.status = 'idle';
        agent.currentTool = undefined;
        agent.waitingFor = undefined;
        agent.activeSince = undefined;
        agent.updatedAt = new Date().toISOString();
        db.upsertAgent(agent);
      }
      // Nothing reports in across a restart, so an agent that is still marked active
      // but carries no pid cannot be confirmed alive. Park it as idle instead of
      // leaving a card for a process that is long gone; the next hook event revives it.
      if (agent.pid === undefined && ['running', 'waiting_input'].includes(agent.status)) {
        agent.status = 'idle';
        agent.currentTool = undefined;
        agent.waitingFor = undefined;
        agent.activeSince = undefined;
        agent.updatedAt = new Date().toISOString();
        db.upsertAgent(agent);
      }
      this.agents.set(agent.id, agent);
    }
  }

  upsertDiscovered(agent: AgentStatus): { agent: AgentStatus; changed: boolean } {
    const previous = this.agents.get(agent.id);
    const codexDiscovery = agent.provider === 'codex' && Boolean(agent.metadata?.statusSource);
    const keepHookState = codexDiscovery && previous &&
      previous.metadata?.statusSource === 'hook' &&
      !previous.metadata?.discoveryMissing &&
      (agent.metadata?.statusSource === 'process' || Date.parse(previous.updatedAt) > Date.parse(agent.updatedAt));
    let merged: AgentStatus = {
      ...agent,
      startedAt: previous?.startedAt ?? agent.startedAt,
      task: codexDiscovery ? agent.task : agent.task ?? previous?.task,
      currentTool: codexDiscovery ? agent.currentTool : agent.currentTool ?? previous?.currentTool,
      lastResult: codexDiscovery ? agent.lastResult ?? previous?.lastResult : previous?.lastResult,
      activeSince: codexDiscovery ? agent.activeSince : agent.activeSince ?? previous?.activeSince,
      approval: previous?.approval,
      metrics: agent.metrics ?? previous?.metrics,
      ...(keepHookState ? {
        status: previous.status,
        task: previous.task,
        currentTool: previous.currentTool,
        waitingFor: previous.waitingFor,
        activeSince: previous.activeSince,
        finishedAt: previous.finishedAt,
        updatedAt: previous.updatedAt,
        metadata: { ...agent.metadata, statusSource: 'hook' }
      } : {})
    };
    // Discovery re-stamps a terminal session's finishedAt on every poll (the CLI row
    // has no end time), which would keep a long-finished Claude session inside the
    // 12 h "recently finished" window forever. Preserve the first recorded end time.
    if (previous &&
      (previous.status === 'finished' || previous.status === 'error') &&
      previous.finishedAt &&
      agent.finishedAt &&
      (merged.status === 'finished' || merged.status === 'error')) {
      merged.finishedAt = previous.finishedAt;
    }
    // A discovery poll reports the CLI's own status ("running"); it must not hide an
    // approval that is still pending (issue #4).
    if (merged.provider === 'claude') merged = this.applyClaudeWaitingRule(merged);
    const changed = !previous || comparableAgent(previous) !== comparableAgent(merged);
    this.agents.set(agent.id, merged);
    if (changed) this.db.upsertAgent(merged);
    return { agent: merged, changed };
  }

  applyEvent(event: AgentEvent): {
    agent: AgentStatus;
    approval?: ApprovalRequest;
    completed?: boolean;
    history?: TaskHistory;
    resolved: ApprovalRequest[];
  } {
    this.db.insertEvent(event);
    const current = this.ensureAgent(event);
    let agent = reduceAgent(current, event);
    this.agents.set(agent.id, agent);
    this.db.upsertAgent(agent);

    if (event.type === 'started') {
      const payload = event.payload as Record<string, unknown>;
      this.activeTasks.set(agent.id, {
        startedAt: event.ts,
        task: getTask(payload, event.ts) ?? agent.task
      });
    }

    // A later event can show that the terminal answered an open prompt. Close those rows
    // (and release their held hooks) before any new approval of this event is created.
    const resolved = event.provider === 'claude' ? this.applyTerminalAnswers(agent, event) : [];
    const payload = event.payload as Record<string, unknown>;

    let approval: ApprovalRequest | undefined;
    if (event.type === 'approval_requested') {
      approval = createApproval(agent, event);
      this.db.upsertApproval(approval);
      agent.approval = approval;
    }
    if (event.provider === 'claude' && event.type !== 'finished' && event.type !== 'error') {
      // Any tool event, from the main session or a subagent, must not flip a card to
      // running while approvals are still pending. A Stop or an error ends the turn, so
      // the card follows its normal reduction.
      agent = this.applyClaudeWaitingRule(agent);
      this.agents.set(agent.id, agent);
      this.db.upsertAgent(agent);
    }
    if (resolved.length && agent.status === 'waiting_approval' && !this.hasPendingApproval(agent.id)) {
      // The event itself does not move the card (a Notification, a SubagentStop, a SessionEnd),
      // and the last prompt was answered in the terminal: nothing is waiting any more. A
      // session with an open turn is still working; a SessionEnd or no open turn means idle.
      const stillWorking = this.activeTasks.has(agent.id) &&
        String(payload.hook_event_name ?? payload.hookEventName ?? '') !== 'SessionEnd';
      agent = {
        ...agent,
        status: stillWorking ? 'running' : 'idle',
        currentTool: undefined,
        waitingFor: undefined,
        activeSince: stillWorking ? agent.activeSince : undefined,
        approval: undefined
      };
      this.agents.set(agent.id, agent);
      this.db.upsertAgent(agent);
    }
    if ((event.provider === 'codex' || event.provider === 'grok') && event.type === 'tool_finished') {
      this.resolveMatchingProviderApproval(event, 'approved');
    }

    const hasActiveTask = this.activeTasks.has(agent.id);
    // Grok Ctrl+Q emits stop(reason=shutdown) after end_turn; idle_prompt may also
    // flip the agent back to waiting_input. Only record shutdown when a turn is still open.
    const isOrphanShutdown = event.type === 'finished' &&
      String(payload.reason ?? '') === 'shutdown' &&
      !hasActiveTask;
    const completed = ['finished', 'error'].includes(event.type) &&
      !isOrphanShutdown &&
      !this.db.hasHistoryForCompletion(agent.id, event.ts) &&
      (isCompletingActiveAgent(current, hasActiveTask) || isCompletableCompletionEvent(event));
    let history: TaskHistory | undefined;
    if (completed) {
      const endedAt = event.ts;
      const eventTask = getTask(payload, endedAt);
      const activeTask = this.activeTasks.get(agent.id) ??
        taskStartFromTranscript(payload, endedAt) ??
        this.db.findLatestTaskStart(agent.id, endedAt);
      const fallbackStartedAt = earlierIso(current.activeSince, current.startedAt) ?? endedAt;
      const activeStartedAt = activeTask?.startedAt ?? endedAt;
      const startedAt = activeStartedAt === endedAt ? fallbackStartedAt : activeStartedAt;
      // One user turn (startedAt) maps to one history row; ignore later duplicate stops.
      if (!this.db.hasHistoryForTaskStart(agent.id, startedAt)) {
        history = this.db.insertHistory({
          agentId: agent.id,
          provider: agent.provider,
          providerInstanceId: agent.providerInstanceId,
          task: cleanTaskText(eventTask ?? activeTask?.task ?? agent.task),
          startedAt,
          endedAt,
          durationMs: durationMs(startedAt, endedAt),
          finalStatus: event.type === 'finished' ? 'finished' : agent.status,
          resultSummary: agent.lastResult
        });
      }
      this.activeTasks.delete(agent.id);
    }

    return { agent, approval, completed, history, resolved };
  }

  snapshot(
    search = '',
    historyLimit = 50,
    historyOffset = 0,
    historyProvider: HistoryProviderFilter = 'all',
    historySessionId = '',
    favoritesOnly = false,
    includeRecentFinished = false
  ): DashboardSnapshot {
    this.expireOldProviderApprovals();
    this.clearOrphanedApprovalAgents();
    const agents = [...this.agents.values()];
    const now = Date.now();
    return {
      agents: agents
        .filter((agent) => !isCodexPidDuplicate(agent, this.agents))
        .filter((agent) => isVisibleAgent(agent, this.agents) || (includeRecentFinished && isRecentFinishedClaude(agent, now)))
        .map((agent, _, visibleAgents) => ({ ...agent, name: displayName(agent, visibleAgents) }))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
      approvals: this.db.listApprovals(),
      history: this.db.listHistory(search, historyProvider, historyLimit, historyOffset, historySessionId, favoritesOnly),
      historyTotal: this.db.countHistory(search, historyProvider, historySessionId, favoritesOnly),
      stats: this.db.countTodayHistory(...todayRange()),
      updatedAt: new Date().toISOString()
    };
  }

  historyDetail(id: number): HistoryDetail | undefined {
    const history = this.db.getHistory(id);
    return history ? { history, events: this.db.listEventsForHistory(history) } : undefined;
  }

  sessionHistory(sessionId: string): TaskHistory[] {
    return this.db.listSessionHistory(sessionId);
  }

  setHistoryFavorite(id: number, favorited: boolean): TaskHistory | undefined {
    return this.db.setHistoryFavorite(id, favorited);
  }

  deleteHistory(id: number): { deletedHistory: number; deletedEvents: number } {
    return this.db.deleteHistory(id);
  }

  deleteHistorySession(sessionId: string): { deletedHistory: number; deletedEvents: number } {
    return this.db.deleteHistorySession(sessionId);
  }

  deleteHistoryBatch(ids: number[]): { deletedHistory: number; deletedEvents: number } {
    return this.db.deleteHistoryBatch(ids);
  }

  markProviderMissing(provider: AgentStatus['provider'], seenIds: Set<string>): AgentStatus[] {
    const now = new Date().toISOString();
    const changed: AgentStatus[] = [];
    for (const agent of this.agents.values()) {
      if (
        agent.provider !== provider ||
        seenIds.has(agent.id) ||
        ['finished', 'idle'].includes(agent.status) ||
        // A hook still held open on an approval proves the session is alive even when
        // discovery cannot see it (claude CLI not on PATH, CLI failure, unlisted
        // session). Its own timeout and the connection-close handler expire it.
        this.hasHeldApproval(agent.id) ||
        (agent.status === 'waiting_approval' && shouldKeepMissingApproval(agent, this.agents, seenIds))
      ) {
        continue;
      }
      const updated = {
        ...agent,
        status: 'idle' as const,
        updatedAt: now,
        currentTool: undefined,
        waitingFor: undefined,
        activeSince: undefined,
        metadata: { ...agent.metadata, discoveryMissing: true }
      };
      this.agents.set(agent.id, updated);
      this.db.upsertAgent(updated);
      if (agent.status === 'waiting_approval') this.expirePendingApprovalsForAgent(agent.id);
      this.activeTasks.delete(agent.id);
      changed.push(updated);
    }
    return changed;
  }

  waitForApproval(id: string, timeoutMs: number): Promise<ApprovalRequest | undefined> {
    return new Promise((resolve) => {
      const approval = this.db.listApprovals().find((item) => item.id === id);
      if (!approval) {
        resolve(undefined);
        return;
      }
      // 0 (or negative) means no timeout: only a decision or a closed hook ends the wait.
      const timer = Number.isFinite(timeoutMs) && timeoutMs > 0
        ? setTimeout(() => {
          resolve(this.resolveApproval(id, 'expired'));
        }, Math.min(timeoutMs, MAX_TIMER_MS))
        : undefined;
      this.approvalWaiters.set(id, { agentId: approval.agentId, resolve, timer });
    });
  }

  resolveApproval(
    id: string,
    status: 'approved' | 'rejected' | 'expired' | 'answered_in_terminal',
    resolvedBy?: ApprovalRequest['resolvedBy']
  ): ApprovalRequest | undefined {
    const approval = this.db.listApprovals().find((item) => item.id === id);
    if (!approval) return undefined;
    const resolved = {
      ...approval,
      status,
      resolvedAt: new Date().toISOString(),
      ...(resolvedBy ? { resolvedBy } : {})
    };
    this.db.upsertApproval(resolved);
    const agent = this.agents.get(resolved.agentId);
    const hasPendingApproval = this.db.listApprovals().some((item) => item.agentId === resolved.agentId);
    if (agent && resolved.provider === 'claude' && hasPendingApproval) {
      // Other prompts of this session (main or subagents) are still waiting.
      const updated = this.applyClaudeWaitingRule(agent);
      this.agents.set(updated.id, updated);
      this.db.upsertAgent(updated);
    } else if (agent?.approval?.id === resolved.id || (agent?.status === 'waiting_approval' && !hasPendingApproval)) {
      const updated = {
        ...agent,
        status: status === 'approved' ? 'running' as const : 'idle' as const,
        currentTool: undefined,
        waitingFor: undefined,
        activeSince: status === 'approved' ? agent.activeSince : undefined,
        approval: resolved,
        updatedAt: resolved.resolvedAt
      };
      this.agents.set(updated.id, updated);
      this.db.upsertAgent(updated);
    }
    const waiter = this.approvalWaiters.get(id);
    if (waiter) {
      clearTimeout(waiter.timer);
      this.approvalWaiters.delete(id);
      waiter.resolve(resolved);
    }
    return resolved;
  }

  private hasPendingApproval(agentId: string): boolean {
    return this.db.listApprovals().some((item) => item.agentId === agentId);
  }

  // Terminal detection: asks the planner which open (or recently expired) Claude rows
  // this event shows to be answered in the terminal, and resolves them as `terminal`.
  private applyTerminalAnswers(agent: AgentStatus, event: AgentEvent): ApprovalRequest[] {
    const payload = event.payload as Record<string, unknown>;
    const pending = this.db.listApprovals().filter((item) => item.agentId === agent.id && item.provider === 'claude');
    // Most events find nothing to answer: keep that path to two cheap queries.
    if (!pending.length && !this.db.listExpiredApprovals(agent.id, undefined, 1).length) return [];
    // Only rows of the current turn can be upgraded; without a recorded prompt only the limit bounds it.
    const since = this.db.findLatestTaskStart(agent.id, event.ts)?.startedAt;
    const expired = this.db.listExpiredApprovals(agent.id, since, TERMINAL_EXPIRED_LIMIT);
    const eventTranscript = transcriptPathOf(payload);
    const planned = planTerminalAnswers({
      hookEvent: String(payload.hook_event_name ?? payload.hookEventName ?? ''),
      subagentId: subagentOf(payload)?.id,
      toolName: getToolName(payload),
      toolInput: payload.tool_input ?? payload.toolInput,
      pending,
      expired,
      isUserRejected: (approval) => {
        const transcriptPath = transcriptPathOf(approval.payload) ?? eventTranscript;
        if (!transcriptPath) return false;
        const row = typeof approval.payload === 'object' && approval.payload !== null
          ? approval.payload as Record<string, unknown>
          : {};
        return isUserRejectedCall(transcriptPath, {
          sessionId: agent.providerInstanceId,
          subagentId: approval.subagentId,
          toolName: approval.toolName,
          toolInput: row.tool_input,
          after: approval.createdAt
        });
      }
    });
    const resolved: ApprovalRequest[] = [];
    for (const answer of planned) {
      const row = this.resolveTerminalApproval(answer.id, answer.status);
      if (row) resolved.push(row);
    }
    return resolved;
  }

  // Only the terminal path may take an `expired` row. A row that already carries a
  // terminal outcome is final. It does not touch the card: the caller applies the waiting rule.
  private resolveTerminalApproval(id: string, status: 'approved' | 'rejected' | 'answered_in_terminal'): ApprovalRequest | undefined {
    const row = this.db.getApproval(id);
    if (!row || (row.status !== 'pending' && row.status !== 'expired') || row.resolvedBy === 'terminal') return undefined;
    const resolved: ApprovalRequest = { ...row, status, resolvedBy: 'terminal', resolvedAt: new Date().toISOString() };
    this.db.upsertApproval(resolved);
    const waiter = this.approvalWaiters.get(id);
    if (waiter) {
      clearTimeout(waiter.timer);
      this.approvalWaiters.delete(id);
      waiter.resolve(resolved);
    }
    return resolved;
  }

  // Claude waiting rule: while the card has pending approvals it is waiting_approval and
  // shows the newest one. With none pending the card is returned unchanged.
  private applyClaudeWaitingRule(agent: AgentStatus): AgentStatus {
    const pending = this.db.listApprovals().filter((item) => item.agentId === agent.id);
    const newest = pending.sort((a, b) => compareCodeUnits(b.createdAt, a.createdAt) || compareCodeUnits(a.id, b.id))[0];
    if (!newest) return agent;
    return {
      ...agent,
      status: 'waiting_approval',
      approval: newest,
      waitingFor: newest.summary,
      currentTool: newest.toolName,
      activeSince: agent.activeSince ?? newest.createdAt
    };
  }

  private ensureAgent(event: AgentEvent): AgentStatus {
    const existing = this.agents.get(event.agentId);
    if (existing) return existing;
    const now = event.ts;
    return {
      id: event.agentId,
      provider: event.provider,
      providerInstanceId: event.providerInstanceId,
      name: `${event.provider} ${event.providerInstanceId.slice(0, 8)}`,
      status: 'idle',
      startedAt: now,
      updatedAt: now
    };
  }

  private resolveMatchingProviderApproval(event: AgentEvent, status: 'approved' | 'rejected' | 'expired'): void {
    const payload = event.payload as Record<string, unknown>;
    const toolName = getToolName(payload);
    const summary = summarizeApproval(payload);
    const approval = this.db.listApprovals()
      .filter((item) => item.provider === event.provider && item.agentId === event.agentId)
      .filter((item) => !toolName || item.toolName === toolName)
      .filter((item) => item.summary === summary)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    if (approval) this.resolveApproval(approval.id, status);
  }

  private expireOldProviderApprovals(): void {
    const cutoff = Date.now() - providerApprovalTtlMs();
    for (const approval of this.db.listApprovals()) {
      if ((approval.provider === 'codex' || approval.provider === 'grok') && Date.parse(approval.createdAt) < cutoff) {
        this.resolveApproval(approval.id, 'expired');
      }
    }
  }

  private clearOrphanedApprovalAgents(): void {
    const pendingAgentIds = new Set(this.db.listApprovals().map((approval) => approval.agentId));
    for (const agent of this.agents.values()) {
      if (agent.status !== 'waiting_approval' || pendingAgentIds.has(agent.id)) continue;
      const updated = {
        ...agent,
        status: 'idle' as const,
        currentTool: undefined,
        waitingFor: undefined,
        activeSince: undefined,
        approval: undefined,
        updatedAt: new Date().toISOString()
      };
      this.agents.set(updated.id, updated);
      this.db.upsertAgent(updated);
    }
  }

  private hasHeldApproval(agentId: string): boolean {
    for (const waiter of this.approvalWaiters.values()) {
      if (waiter.agentId === agentId) return true;
    }
    return false;
  }

  private expirePendingApprovalsForAgent(agentId: string): void {
    for (const approval of this.db.listApprovals()) {
      if (approval.agentId === agentId) this.resolveApproval(approval.id, 'expired');
    }
  }
}

// How many expired rows of a card the terminal detection looks at per event.
const TERMINAL_EXPIRED_LIMIT = 50;

function transcriptPathOf(payload: unknown): string | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const record = payload as Record<string, unknown>;
  const value = record.transcript_path ?? record.transcriptPath;
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function providerApprovalTtlMs(): number {
  return Number(process.env.AGENT_MONITOR_CODEX_APPROVAL_TTL_MS ?? 2 * 60 * 1000);
}

// Signal 0 only performs the permission and existence check. EPERM means the
// process is alive but owned by another user, so it must not count as dead.
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function durationMs(startedAt: string, endedAt: string): number | undefined {
  const duration = Date.parse(endedAt) - Date.parse(startedAt);
  return Number.isFinite(duration) && duration >= 0 ? duration : undefined;
}

function earlierIso(...values: Array<string | undefined>): string | undefined {
  return values
    .filter((value): value is string => {
      if (!value) return false;
      return Number.isFinite(Date.parse(value));
    })
    .sort((a, b) => Date.parse(a) - Date.parse(b))[0];
}

function todayRange(): [string, string] {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  return [start.toISOString(), end.toISOString()];
}

function isVisibleAgent(agent: AgentStatus, agents?: Map<string, AgentStatus>): boolean {
  return isBaseVisibleAgent(agent);
}

function isBaseVisibleAgent(agent: AgentStatus): boolean {
  if (isStaleCodexSession(agent)) return false;
  return ['running', 'waiting_approval', 'waiting_input', 'error'].includes(agent.status);
}

function isStaleCodexSession(agent: AgentStatus): boolean {
  return isCodexSessionAgent(agent) &&
    agent.status === 'running' &&
    !agent.activeSince &&
    !agent.currentTool &&
    !agent.waitingFor;
}

function isCompletingActiveAgent(agent: AgentStatus, hasActiveTask: boolean): boolean {
  return hasActiveTask ||
    ['running', 'waiting_approval', 'waiting_input'].includes(agent.status) ||
    Boolean(agent.activeSince);
}

function isCompletableCompletionEvent(event: AgentEvent): boolean {
  if (event.provider !== 'claude' && event.provider !== 'codex' && event.provider !== 'grok') return false;
  const payload = event.payload as Record<string, unknown>;
  // Shutdown stops are handled via activeTasks only (see isOrphanShutdown).
  if (String(payload.reason ?? '') === 'shutdown') return false;
  return Boolean(
    getTask(payload, event.ts) ||
    payload.transcript_path ||
    payload.transcriptPath ||
    payload.last_assistant_message ||
    payload.lastAssistantMessage ||
    payload.result ||
    payload.error ||
    payload.message
  );
}

function shouldKeepMissingApproval(agent: AgentStatus, agents: Map<string, AgentStatus>, seenIds: Set<string>): boolean {
  if (agent.provider !== 'codex' || !agent.cwd) return false;
  return [...agents.values()].some((candidate) =>
    candidate.id !== agent.id &&
    candidate.provider === agent.provider &&
    candidate.status === 'running' &&
    seenIds.has(candidate.id) &&
    pathsOverlap(normalizedPath(agent.cwd), normalizedPath(candidate.cwd))
  );
}

function isCodexPidDuplicate(agent: AgentStatus, agents: Map<string, AgentStatus>): boolean {
  if (!isCodexPidFallback(agent)) return false;
  const agentPid = Number(agent.providerInstanceId);
  const explicitDuplicate = [...agents.values()].some((candidate) => {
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

function normalizedPath(path?: string): string {
  return path?.replace(/\\/g, '/').replace(/\/+$/, '') ?? '';
}

function pathsOverlap(left: string, right: string): boolean {
  return Boolean(left) && Boolean(right) &&
    (left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`));
}

function displayName(agent: AgentStatus, agents: AgentStatus[]): string {
  const base = `${providerLabel(agent.provider)} · ${workspaceName(agent)}`;
  const sameBase = agents
    .filter((item) => isVisibleAgent(item))
    .filter((item) => !isCodexPidDuplicate(item, new Map(agents.map((candidate) => [candidate.id, candidate]))))
    .filter((item) => `${providerLabel(item.provider)} · ${workspaceName(item)}` === base)
    .sort((a, b) => a.providerInstanceId.localeCompare(b.providerInstanceId));
  const index = sameBase.findIndex((item) => item.id === agent.id);
  return index > 0 ? `${base} #${index + 1}` : base;
}

function providerLabel(provider: AgentStatus['provider']): string {
  switch (provider) {
    case 'claude': return 'Claude';
    case 'codex': return 'Codex';
    case 'grok': return 'Grok';
    case 'gemini': return 'Gemini';
    case 'opencode': return 'OpenCode';
    default: return provider;
  }
}

function workspaceName(agent: AgentStatus): string {
  if (agent.cwd) {
    const normalized = agent.cwd.replace(/\\/g, '/').replace(/\/+$/, '');
    return normalized.split('/').filter(Boolean).pop() ?? normalized;
  }
  return agent.pid ? `PID ${agent.pid}` : agent.providerInstanceId.slice(0, 8);
}

function reduceAgent(current: AgentStatus, event: AgentEvent): AgentStatus {
  const payload = event.payload as Record<string, unknown>;
  const base = {
    ...current,
    cwd: getCwd(payload) ?? current.cwd,
    updatedAt: event.ts,
    metadata: event.provider === 'codex'
      ? { ...current.metadata, statusSource: 'hook', discoveryMissing: false }
      : current.metadata
  };

  switch (event.type) {
    case 'started':
      return {
        ...base,
        status: 'running',
        task: getTask(payload, event.ts) ?? current.task,
        activeSince: event.ts
      };
    case 'heartbeat':
      return { ...base, status: current.status === 'idle' ? 'running' : current.status };
    case 'tool_started':
      return {
        ...base,
        status: 'running',
        activeSince: current.activeSince ?? event.ts,
        currentTool: getToolName(payload),
        task: taskForEvent(current, payload, event.ts),
        waitingFor: undefined,
        approval: undefined
      };
    case 'tool_finished':
      return {
        ...base,
        status: 'running',
        activeSince: current.activeSince,
        currentTool: getToolName(payload) ?? current.currentTool,
        task: taskForEvent(current, payload, event.ts),
        waitingFor: undefined,
        approval: undefined
      };
    case 'approval_requested':
      return {
        ...base,
        status: 'waiting_approval',
        currentTool: getToolName(payload),
        activeSince: event.ts,
        task: taskForEvent(current, payload, event.ts),
        waitingFor: summarizeApproval(payload)
      };
    case 'input_requested':
      return {
        ...base,
        status: 'waiting_input',
        activeSince: event.ts,
        task: taskForEvent(current, payload, event.ts),
        waitingFor: summarizeInputRequest(payload)
      };
    case 'finished':
      return {
        ...base,
        status: 'finished',
        task: taskForEvent(current, payload, event.ts),
        finishedAt: event.ts,
        currentTool: undefined,
        waitingFor: undefined,
        activeSince: undefined,
        lastResult: String(payload.last_assistant_message ?? payload.lastAssistantMessage ?? payload.result ?? current.lastResult ?? '')
      };
    case 'error':
      return {
        ...base,
        status: 'error',
        finishedAt: event.ts,
        currentTool: undefined,
        activeSince: undefined,
        lastResult: String(payload.error ?? payload.message ?? current.lastResult ?? '')
      };
    default:
      return base;
  }
}

function createApproval(agent: AgentStatus, event: AgentEvent): ApprovalRequest {
  const payload = event.payload as Record<string, unknown>;
  const toolName = getToolName(payload) ?? 'unknown';
  const summary = summarizeApproval(payload);
  // A Claude subagent shares its parent's session_id, so its identity joins the id.
  const subagent = agent.provider === 'claude' ? subagentOf(event.payload) : undefined;
  return {
    id: stableId(agent.id, toolName, summary, event.ts, subagent?.id),
    agentId: agent.id,
    provider: agent.provider,
    toolName,
    summary,
    status: 'pending',
    payload: event.payload,
    createdAt: event.ts,
    ...(subagent ? { subagentId: subagent.id, ...(subagent.type ? { subagentType: subagent.type } : {}) } : {})
  };
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function getToolName(payload: Record<string, unknown>): string | undefined {
  return String(payload.tool_name ?? payload.toolName ?? payload.name ?? '').trim() || undefined;
}

function getTask(payload: Record<string, unknown>, beforeTs?: string): string | undefined {
  return cleanTaskText(payload.prompt ?? payload.task ?? payload.message) || taskFromTranscript(payload, beforeTs);
}

// The transcript fallback re-reads the whole JSONL from disk, and almost every Claude
// hook payload carries transcript_path. Outside of turn starts, only pay that cost while
// the agent has no task yet (e.g. first event seen after a server restart).
function taskForEvent(current: AgentStatus, payload: Record<string, unknown>, ts: string): string | undefined {
  return cleanTaskText(payload.prompt ?? payload.task ?? payload.message) ||
    current.task ||
    taskFromTranscript(payload, ts);
}

function getCwd(payload: Record<string, unknown>): string | undefined {
  return String(payload.cwd ?? '').trim() || undefined;
}

function summarizeApproval(payload: Record<string, unknown>): string {
  const toolName = getToolName(payload) ?? 'Tool';
  const input = (payload.tool_input ?? payload.toolInput) as Record<string, unknown> | undefined;
  const command = input?.command ?? input?.file_path ?? input?.path ?? input?.description;
  return command ? `${toolName} ${String(command)}` : `${toolName} approval requested`;
}

// AskUserQuestion carries its prompt in tool_input.questions[], not in `message`. Show the
// question headers so the card says what is being asked, plus a reminder that the options
// can only be picked in the terminal — the panel has no action that answers this.
function summarizeInputRequest(payload: Record<string, unknown>): string {
  const explicit = String(payload.waitingFor ?? payload.message ?? '').trim();
  if (!isQuestionTool(payload)) return explicit || 'input needed';
  const input = (payload.tool_input ?? payload.toolInput) as Record<string, unknown> | undefined;
  const questions = Array.isArray(input?.questions) ? input.questions : [];
  const headers = questions
    .map((item) => String((item as Record<string, unknown>)?.header ?? '').trim())
    .filter(Boolean);
  return headers.length ? `需回终端应答 · ${headers.join(' / ')}` : '需回终端应答';
}

function taskFromTranscript(payload: Record<string, unknown>, beforeTs?: string): string | undefined {
  return taskStartFromTranscript(payload, beforeTs)?.task;
}

function taskStartFromTranscript(payload: Record<string, unknown>, beforeTs?: string): { startedAt: string; task?: string } | undefined {
  const transcriptPath = String(payload.transcript_path ?? payload.transcriptPath ?? '').trim();
  if (!transcriptPath) return undefined;
  return taskStartFromTranscriptFile(transcriptPath, beforeTs);
}

function comparableAgent(agent: AgentStatus): string {
  const { updatedAt, ...stable } = agent;
  return JSON.stringify(stable);
}

export function eventFromHook(provider: 'claude' | 'codex' | 'grok', input: Record<string, unknown>): AgentEvent {
  const providerInstanceId = String(input.session_id ?? input.sessionId ?? input.thread_id ?? input.conversation_id ?? newId('session'));
  const agentId = stableId(provider, providerInstanceId);
  const hookEvent = String(input.hook_event_name ?? input.hookEventName ?? input.type ?? '');
  const type: AgentEvent['type'] =
    // Grok uses PreToolUse as its approval gate; treat risky tools as approval requests.
    hookEvent === 'pre_tool_use' ? (isGrokApprovalTool(input) ? 'approval_requested' : 'tool_started') :
    // AskUserQuestion also gates through PermissionRequest, but "approve" there only
    // lets the dialog render in the terminal — the panel cannot pick an option. Route it
    // to input_requested so no ApprovalRequest is created and the hook is left unblocked.
    hookEvent === 'PermissionRequest' ? (isQuestionTool(input) ? 'input_requested' : 'approval_requested') :
    hookEvent === 'UserPromptSubmit' || hookEvent === 'user_prompt_submit' ? 'started' :
    hookEvent === 'PreToolUse' ? 'tool_started' :
    hookEvent === 'PostToolUse' || hookEvent === 'PostToolUseFailure' ? 'tool_finished' :
    hookEvent === 'post_tool_use' || hookEvent === 'post_tool_use_failure' ? 'tool_finished' :
    (hookEvent === 'Notification' || hookEvent === 'notification') && isWaitingNotification(input) ? 'input_requested' :
    hookEvent === 'Stop' || hookEvent === 'stop' || hookEvent === 'turn.completed' ? 'finished' :
    hookEvent === 'StopFailure' || hookEvent === 'stop_failure' || hookEvent === 'turn.failed' || hookEvent === 'error' ? 'error' :
    'heartbeat';

  return {
    agentId,
    provider,
    providerInstanceId,
    type,
    ts: new Date().toISOString(),
    payload: input
  };
}

// Grok has no dedicated permission hook, so the panel gates only tools matching this
// pattern via PreToolUse. An empty pattern disables grok approvals (monitor-only).
function isGrokApprovalTool(input: Record<string, unknown>): boolean {
  const pattern = process.env.AGENT_MONITOR_GROK_APPROVAL_TOOLS ??
    '^(run_terminal_command|run_terminal_cmd|write|edit|search_replace|apply_patch|write_file|create_file|delete_file|str_replace)$';
  if (!pattern) return false;
  const toolName = getToolName(input);
  if (!toolName) return false;
  try {
    return new RegExp(pattern).test(toolName);
  } catch {
    return false;
  }
}

// Claude fires `idle_prompt` ("Claude is waiting for your input", "Turn complete")
// roughly 60s after the prompt goes quiet — including right after a turn finished, which
// used to drag completed agents back into waiting_input. Every genuine block arrives on
// PermissionRequest instead, so idle pings are noise here and stay heartbeats.
// `permission_prompt` is likewise a duplicate of the PermissionRequest hook.
function isWaitingNotification(input: Record<string, unknown>): boolean {
  const notificationType = String(input.notification_type ?? input.notificationType ?? '').toLowerCase();
  return notificationType === 'agent_needs_input' || notificationType === 'elicitation_dialog';
}

function isQuestionTool(input: Record<string, unknown>): boolean {
  return getToolName(input) === 'AskUserQuestion';
}
