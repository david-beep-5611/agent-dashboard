import { sessionIdFromCommand } from './opencodeProcess.js';
import type { OpenCodeSession } from './opencodeStore.js';

export interface TuiProcess {
  pid: number;
  startedAt?: number;
  cwd?: string;
  command: string;
}

export type LiveStatus = 'running' | 'waiting_input';

export type LiveCard =
  | { kind: 'session'; session: OpenCodeSession; pid?: number; status: LiveStatus }
  | { kind: 'placeholder'; pid: number; cwd: string; status: LiveStatus };

// 进程启动后与当前进程匹配的会话，其最后活动时间允许的容差。
// 新开 opencode 时会话行要等第一条消息才写入，过早启动的进程按目录取最近会话会错配到上次的任务。
export const OPENCODE_SESSION_START_GRACE_MS = 5_000;

// The status policy: the only place that decides whether a session has a card and which status it shows.
export function sessionLiveStatus(session: OpenCodeSession, hasTui: boolean, hostAlive: boolean): LiveStatus | undefined {
  if (!session.activity) return hasTui ? 'running' : undefined;
  if (session.activity.busy) {
    if (hasTui) return 'running';
    // Default chosen for plan open question 1 (busy session with no TUI); may change.
    return hostAlive ? 'running' : undefined;
  }
  return hasTui ? 'waiting_input' : undefined;
}

export function planLiveCards(input: { tuis: TuiProcess[]; hostAlive: boolean; sessions: OpenCodeSession[] }): LiveCard[] {
  const { tuis, hostAlive, sessions } = input;
  const bound: Array<{ kind: 'bound'; session: OpenCodeSession; pid: number } | { kind: 'placeholder'; pid: number; cwd: string }> = [];
  const assignedSessions = new Set<string>();
  const explicitlyAssignedPids = new Set<number>();

  // 显式指定了会话（opencode -s/--session）优先，直接绑定该会话
  for (const tuiProc of tuis) {
    const explicitId = sessionIdFromCommand(tuiProc.command);
    if (!explicitId) continue;
    const session = sessions.find((item) => item.id === explicitId);
    if (!session || assignedSessions.has(session.id)) continue;
    explicitlyAssignedPids.add(tuiProc.pid);
    assignedSessions.add(session.id);
    bound.push({ kind: 'bound', session, pid: tuiProc.pid });
  }

  // 其余进程按工作目录分配会话：新进程优先，取「启动后有活动」且尚未分配的最近会话，
  // 避免同一目录多开 opencode 时全部错配到同一个会话
  const tuisByDirectory = new Map<string, TuiProcess[]>();
  for (const tuiProc of tuis) {
    if (explicitlyAssignedPids.has(tuiProc.pid)) continue;
    if (!tuiProc.cwd) continue;
    const list = tuisByDirectory.get(tuiProc.cwd) ?? [];
    list.push(tuiProc);
    tuisByDirectory.set(tuiProc.cwd, list);
  }

  for (const [cwd, group] of tuisByDirectory) {
    const normalizedDir = normalizePath(cwd);
    const dirSessions = sessions
      .filter((session) => !assignedSessions.has(session.id) && normalizePath(session.directory) === normalizedDir)
      .sort((a, b) => b.time_updated - a.time_updated);

    for (const tuiProc of [...group].sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))) {
      const session = dirSessions.find((item) => !assignedSessions.has(item.id) && sessionActiveSince(tuiProc.startedAt, item));
      if (session) {
        assignedSessions.add(session.id);
        bound.push({ kind: 'bound', session, pid: tuiProc.pid });
      } else {
        // 进程在跑但会话还没落库（新窗口还没发第一条消息）：展示「待命题」临时卡片
        bound.push({ kind: 'placeholder', pid: tuiProc.pid, cwd });
      }
    }
  }

  const cards: LiveCard[] = bound.map((item): LiveCard =>
    item.kind === 'bound'
      ? { kind: 'session', session: item.session, pid: item.pid, status: sessionLiveStatus(item.session, true, hostAlive)! }
      : { kind: 'placeholder', pid: item.pid, cwd: item.cwd, status: 'waiting_input' }
  );

  for (const session of sessions) {
    if (assignedSessions.has(session.id)) continue;
    const status = sessionLiveStatus(session, false, hostAlive);
    if (status) cards.push({ kind: 'session', session, pid: undefined, status });
  }

  return cards;
}

// 会话对某进程来说「活跃」：其最后活动时间不早于进程启动（允许少量容差）。
// 新会话行要等第一条消息才写入，进程启动后还没有活动的会话说明它还没落库，不应错配。
function sessionActiveSince(processStartedAt: number | undefined, session: OpenCodeSession): boolean {
  if (processStartedAt === undefined) return true;
  return session.time_updated >= processStartedAt - OPENCODE_SESSION_START_GRACE_MS;
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, '/').replace(/\/+$/, '');
}
