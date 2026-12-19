import { existsSync, readlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AgentEvent, AgentInstance, AgentStatus } from '@agent-monitor/shared';
import type { AgentProvider } from '../AgentProvider.js';
import { listProcesses, type ProcessRow } from '../../util/ps.js';
import { stableId } from '../../util/ids.js';
import { classifyOpencodeCommand } from './opencodeProcess.js';
import { planLiveCards } from './opencodeLive.js';
import type { LiveStatus, TuiProcess } from './opencodeLive.js';
import { openCodeStore, parseJson } from './opencodeStore.js';
import type { OpenCodeMessage, OpenCodeSession, OpenCodeStore } from './opencodeStore.js';

export class OpenCodeProvider implements AgentProvider {
  readonly type = 'opencode' as const;
  private dbPath: string;
  private db?: DatabaseSync;
  private store?: OpenCodeStore;
  private cache = new Map<string, AgentStatus>();
  private taskCache = new Map<string, { task: string | undefined; timeUpdated: number }>();
  private planSessionIds: string[] = [];

  constructor() {
    // OpenCode 数据库路径
    this.dbPath = join(homedir(), '.local', 'share', 'opencode', 'opencode.db');
  }

  private getDatabase(): DatabaseSync | undefined {
    if (!existsSync(this.dbPath)) {
      return undefined;
    }
    if (!this.db) {
      let db: DatabaseSync;
      try {
        db = new DatabaseSync(this.dbPath, { readOnly: true });
        db.exec('PRAGMA busy_timeout = 5000');
      } catch (error) {
        console.error('Failed to open OpenCode database:', error);
        return undefined;
      }
      this.db = db;
      this.store = openCodeStore(db);
    }
    return this.db;
  }

  async discover(): Promise<AgentInstance[]> {
    const now = new Date().toISOString();
    const processRows = await listProcesses();
    const classified = processRows.filter((row) => !isStoppedProcess(row)).map((row) => ({ row, kind: classifyOpencodeCommand(row.command) }));
    const hostAlive = classified.some((item) => item.kind === 'host');
    const tuis: TuiProcess[] = classified
      .filter((item) => item.kind === 'tui')
      .map(({ row }) => ({ pid: row.pid, startedAt: row.startedAt, cwd: processCwd(row), command: row.command }));
    const db = this.getDatabase();
    const sessions = db ? this.store!.sessions({ limit: 100, includeArchived: false }) : [];
    const cards = planLiveCards({ tuis, hostAlive, sessions });
    const startedAtByPid = new Map(tuis.map((item) => [item.pid, item.startedAt]));
    const seen = new Set<string>();

    this.planSessionIds = [];
    for (const card of cards) {
      if (card.kind === 'session') {
        this.planSessionIds.push(card.session.id);
        seen.add(this.buildSessionCard(card.session, card.pid, card.status, now));
      } else {
        seen.add(this.buildPlaceholderCard(card.pid, card.cwd, card.status, startedAtByPid.get(card.pid), now));
      }
    }

    for (const [id, agent] of this.cache) {
      if (!seen.has(id) && !['finished', 'error'].includes(agent.status)) {
        this.cache.set(id, {
          ...agent,
          status: 'idle',
          currentTool: undefined,
          waitingFor: undefined,
          activeSince: undefined,
          updatedAt: now
        });
      }
    }

    return [...this.cache.values()].filter((agent) => agent.status !== 'idle');
  }

  private buildSessionCard(session: OpenCodeSession, pid: number | undefined, status: LiveStatus, now: string): string {
    const id = stableId(this.type, session.id);
    const existing = this.cache.get(id);
    const task = this.sessionTask(session) ?? existing?.task ?? session.title;
    this.cache.set(id, {
      id,
      provider: this.type,
      providerInstanceId: session.id,
      name: existing?.name ?? opencodeName(session.id),
      cwd: session.directory,
      pid,
      status,
      task,
      startedAt: existing?.startedAt ?? new Date(session.time_created).toISOString(),
      updatedAt: now,
      metadata: {
        sessionId: session.id,
        title: session.title,
        model: openCodeModelId(session.model),
        tokensInput: session.tokens_input,
        tokensOutput: session.tokens_output,
        updatedAt: new Date(session.time_updated).toISOString(),
        ...(pid === undefined ? { host: true } : {}),
        ...(status === 'waiting_input' && session.activity?.outcome ? { idleOutcome: session.activity.outcome } : {})
      }
    });
    return id;
  }

  private buildPlaceholderCard(pid: number, cwd: string, status: LiveStatus, startedAt: number | undefined, now: string): string {
    const id = stableId(this.type, `proc_${pid}`);
    const existing = this.cache.get(id);
    this.cache.set(id, {
      id,
      provider: this.type,
      providerInstanceId: `proc_${pid}`,
      name: existing?.name ?? opencodeName(`proc_${pid}`),
      cwd,
      pid,
      status,
      task: '待命题',
      startedAt: existing?.startedAt ?? new Date(startedAt ?? Date.now()).toISOString(),
      updatedAt: now,
      metadata: { pendingSession: true }
    });
    return id;
  }

  async getStatus(id: string): Promise<AgentStatus | undefined> {
    return this.cache.get(id);
  }

  async subscribe(): Promise<() => void> {
    // OpenCode 纯历史模式，不支持实时订阅
    return () => {};
  }

  // 最近一次规划里有卡片的会话 ID，不论状态（用于历史同步：活会话重扫以捕获新完成的回合）
  getLiveSessionIds(): Set<string> {
    return new Set(this.planSessionIds);
  }

  // 供外部调用，获取所有会话（用于历史同步）
  getActiveSessions(): OpenCodeSession[] {
    const db = this.getDatabase();
    if (!db) return [];
    return this.store!.sessions({ includeArchived: true });
  }

  // 获取会话的所有消息（含正文；content 为空表示该消息没有文本部件）
  getSessionMessages(sessionId: string): OpenCodeMessage[] {
    const db = this.getDatabase();
    if (!db) return [];
    return this.store!.messages(sessionId);
  }

  // 会话当前事务 = 最近一条用户消息的正文（随会话更新刷新，避免继续提问后仍显示旧问题）
  private sessionTask(session: OpenCodeSession): string | undefined {
    const cached = this.taskCache.get(session.id);
    if (cached && cached.timeUpdated >= session.time_updated) return cached.task;
    const task = latestUserMessageText(this.getSessionMessages(session.id));
    this.taskCache.set(session.id, { task, timeUpdated: session.time_updated });
    return task;
  }
}

function latestUserMessageText(messages: Array<{ role: string; content: string }>): string | undefined {
  for (const message of [...messages].reverse()) {
    if (message.role === 'user' && message.content.trim()) return message.content.trim();
  }
  return undefined;
}

function isStoppedProcess(row: ProcessRow): boolean {
  return typeof row.stat === 'string' && row.stat.startsWith('T');
}

function opencodeName(providerInstanceId: string): string {
  return `OpenCode ${providerInstanceId.slice(0, 8)}`;
}

function openCodeModelId(modelJson: string): string | undefined {
  const parsed = parseJson(modelJson);
  const modelId = String(parsed.id ?? '').trim();
  return modelId || undefined;
}

function processCwd(row: ProcessRow): string | undefined {
  if (row.source === 'windows' || row.pid < 1 || process.platform === 'win32') return undefined;
  try {
    return readlinkSync(`/proc/${row.pid}/cwd`);
  } catch {
    return undefined;
  }
}
