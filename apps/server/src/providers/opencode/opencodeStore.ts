import type { DatabaseSync } from 'node:sqlite';

export interface OpenCodeSession {
  id: string;
  title: string;
  directory: string;
  time_created: number;
  time_updated: number;
  time_archived: number | null;
  tokens_input: number;
  tokens_output: number;
  model: string;
  // v2 only: derived from time_busy / time_idle / idle_outcome.
  activity?: { busy: boolean; outcome?: 'succeeded' | 'failed' | 'interrupted'; lastActiveAt: number };
}

export interface OpenCodeMessage {
  role: string;
  content: string;
  timestamp: number;
  // 助手消息的 time.completed；未完成（仍在生成或被打断）时为空
  completed?: number;
  // v2 only: the outcome of the `idle` message that closed this message's turn, and its error text.
  outcome?: 'succeeded' | 'failed' | 'interrupted';
  error?: string;
  // v2 assistant messages only: request timing (ms epoch) and token counts of the step.
  response?: {
    startedAt?: number; firstTokenAt?: number; streamedAt?: number; completedAt?: number;
    outputTokens?: number; reasoningTokens?: number; failed?: boolean;
  };
}

export interface OpenCodeStore {
  sessions(opts: { limit?: number; includeArchived: boolean }): OpenCodeSession[];
  messages(sessionId: string): OpenCodeMessage[];
}

export interface OpenCodeStoreOptions {
  now?: () => number;
}

// While the store is not v2 (OpenCode may not have migrated yet), detection is repeated at most this often.
export const OPENCODE_REDETECT_MS = 60_000;

export function openCodeStore(db: DatabaseSync, options: OpenCodeStoreOptions = {}): OpenCodeStore {
  const now = options.now ?? Date.now;
  let detected = detectStore(db, now);
  let detectedAt = now();

  // Once v2 is found it is kept for good; before that, look again after OPENCODE_REDETECT_MS.
  const current = (): OpenCodeStore => {
    if (detected.kind !== 'v2') {
      const at = now();
      if (at - detectedAt >= OPENCODE_REDETECT_MS) {
        detected = detectStore(db, now);
        detectedAt = at;
      }
    }
    return detected.store;
  };

  return {
    sessions: (opts) => current().sessions(opts),
    messages: (sessionId) => current().messages(sessionId)
  };
}

export function parseJson(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

const emptyStore: OpenCodeStore = {
  sessions: () => [],
  messages: () => []
};

// Detect which set of tables is present. v2 wins over legacy when both exist.
function detectStore(db: DatabaseSync, now: () => number): { store: OpenCodeStore; kind: 'v2' | 'legacy' | 'empty' } {
  try {
    const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as Array<{ name: string }>;
    const names = new Set(tables.map((table) => table.name));
    if (names.has('session_v2') && names.has('session_message')) return { store: v2Store(db, names.has('session_part'), now), kind: 'v2' };
    if (names.has('session')) return { store: legacyStore(db), kind: 'legacy' };
  } catch {
    // Detection failed: fall back to an empty store.
  }
  return { store: emptyStore, kind: 'empty' };
}

function legacyStore(db: DatabaseSync): OpenCodeStore {
  return {
    sessions(opts) {
      try {
        const sql = `
          SELECT id, title, directory, time_created, time_updated, time_archived,
                 tokens_input, tokens_output, model
          FROM session
          ${opts.includeArchived ? '' : 'WHERE time_archived IS NULL'}
          ORDER BY time_updated DESC
          ${opts.limit === undefined ? '' : 'LIMIT ?'}
        `;
        return (opts.limit === undefined ? db.prepare(sql).all() : db.prepare(sql).all(opts.limit)) as unknown as OpenCodeSession[];
      } catch (error) {
        console.error('Failed to get OpenCode sessions:', error);
        return [];
      }
    },

    messages(sessionId) {
      try {
        const messages = db.prepare(`
          SELECT id, data, time_created
          FROM message
          WHERE session_id = ?
          ORDER BY time_created ASC
        `).all(sessionId) as Array<{ id: string; data: string; time_created: number }>;

        const textByMessage = loadMessageText(db, sessionId);

        return messages.map((msg) => {
          const data = parseJson(msg.data);
          const role = String(data.role ?? '').trim();
          const time = data.time && typeof data.time === 'object'
            ? data.time as { completed?: unknown }
            : undefined;
          const completed = Number(time?.completed ?? NaN);
          return {
            role: role || 'unknown',
            content: role === 'user' || role === 'assistant' ? (textByMessage.get(msg.id) ?? '') : '',
            timestamp: Number(msg.time_created),
            completed: role === 'assistant' && Number.isFinite(completed) && completed > 0 ? completed : undefined
          };
        });
      } catch (error) {
        console.error('Failed to get OpenCode session messages:', error);
        return [];
      }
    }
  };
}

// Load the whole session's parts in one query, then group by message_id in memory.
function loadMessageText(db: DatabaseSync, sessionId: string): Map<string, string> {
  const result = new Map<string, string>();
  try {
    const parts = db.prepare(`
      SELECT message_id, data
      FROM part
      WHERE session_id = ?
      ORDER BY time_created ASC, rowid ASC
    `).all(sessionId) as Array<{ message_id: string; data: string }>;

    const texts = new Map<string, string[]>();
    for (const part of parts) {
      const text = partText(part.data);
      if (text === '') continue;
      const list = texts.get(part.message_id) ?? [];
      list.push(text);
      texts.set(part.message_id, list);
    }
    for (const [messageId, list] of texts) {
      result.set(messageId, list.join('\n'));
    }
  } catch {
    // Part query failed: every message keeps empty content, as the old per-message catch did.
  }
  return result;
}

// Text of a single part: non-text parts or non-string text yield ''.
function partText(data: string): string {
  const part = parseJson(data);
  if (part.type !== 'text' || typeof part.text !== 'string') return '';
  return String(part.text).trim();
}

// ---- v2 adapter ----

export interface V2SessionRow {
  id: string;
  title: string | null;
  directory: string;
  model: string | null;
  tokens_input: number;
  tokens_output: number;
  time_created: number;
  time_updated: number | null;
  time_archived: number | null;
  time_busy: number | null;
  time_idle: number | null;
  idle_outcome: string | null;
  last_message_at?: number | null;
}

export interface V2MessageRow {
  type: string;
  time_created: number;
  data: string;
}

export const OPENCODE_STALE_BUSY_MS = 30 * 60_000;

const KNOWN_OUTCOMES = ['succeeded', 'failed', 'interrupted'] as const;

// Finite number (digit strings allowed) or undefined; anything else counts as missing.
function finiteOrUndefined(value: unknown): number | undefined {
  if (typeof value !== 'number' && typeof value !== 'string') return undefined;
  if (typeof value === 'string' && value.trim() === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

export function mapV2Session(row: V2SessionRow, now: number = Date.now()): OpenCodeSession {
  const timeBusy = finiteOrUndefined(row.time_busy);
  const timeIdle = finiteOrUndefined(row.time_idle);
  const timeArchived = finiteOrUndefined(row.time_archived);
  const lastMessageAt = finiteOrUndefined(row.last_message_at);
  const updated = Math.max(finiteOrUndefined(row.time_updated) ?? 0, timeBusy ?? 0, timeIdle ?? 0);
  const rawBusy = timeBusy !== undefined && (timeIdle === undefined || timeIdle < timeBusy);
  // A crashed service leaves the busy flag set, so a busy session with no recent sign of life is idle.
  const busy = rawBusy && now - Math.max(timeBusy, lastMessageAt ?? 0) < OPENCODE_STALE_BUSY_MS;
  const outcome = KNOWN_OUTCOMES.find((known) => known === row.idle_outcome);
  return {
    id: row.id,
    title: row.title ?? '',
    directory: typeof row.directory === 'string' ? row.directory : '',
    time_created: finiteOrUndefined(row.time_created) ?? 0,
    time_updated: updated,
    time_archived: timeArchived ?? null,
    tokens_input: finiteOrUndefined(row.tokens_input) ?? 0,
    tokens_output: finiteOrUndefined(row.tokens_output) ?? 0,
    model: row.model ?? '',
    activity: { busy, outcome, lastActiveAt: updated }
  };
}

const MAX_ERROR_CHARS = 500;

// An `idle` message closes a turn: `{ outcome, time, error? }`. It is not returned as a message (it would hide
// the completion of the turn), but its outcome is attached to the message before it.
export function mapV2Idle(row: V2MessageRow): { outcome: NonNullable<OpenCodeMessage['outcome']>; error?: string } | undefined {
  if (row.type !== 'idle') return undefined;
  const data = parseJson(row.data);
  const outcome = KNOWN_OUTCOMES.find((known) => known === data.outcome);
  if (!outcome) return undefined;
  const raw = data.error && typeof data.error === 'object' ? (data.error as { message?: unknown }).message : data.error;
  const error = typeof raw === 'string' && raw.trim() ? raw.trim().slice(0, MAX_ERROR_CHARS) : undefined;
  return { outcome, error };
}

// Only user and assistant messages are kept. Other types (idle, system, synthetic, ...)
// often follow the last assistant message of a turn and would hide its completion from history.
export function mapV2Message(row: V2MessageRow, partTexts: string[]): OpenCodeMessage | undefined {
  if (row.type !== 'user' && row.type !== 'assistant') return undefined;
  const data = parseJson(row.data);
  const timestamp = Number(row.time_created);

  if (row.type === 'user') {
    return { role: 'user', content: typeof data.text === 'string' ? data.text.trim() : '', timestamp };
  }

  const texts: string[] = [];
  if (Array.isArray(data.content)) {
    for (const entry of data.content) {
      if (entry && typeof entry === 'object' && (entry as { type?: unknown }).type === 'text'
        && typeof (entry as { text?: unknown }).text === 'string') {
        texts.push((entry as { text: string }).text);
      }
    }
  }
  texts.push(...partTexts);

  const time = data.time && typeof data.time === 'object' ? data.time as { completed?: unknown } : undefined;
  const completed = time?.completed;
  const message: OpenCodeMessage = {
    role: 'assistant',
    content: texts.map((text) => text.trim()).filter((text) => text !== '').join('\n'),
    timestamp,
    completed: typeof completed === 'number' && Number.isFinite(completed) && completed > 0 ? completed : undefined
  };
  const response = v2Response(data);
  if (response) message.response = response;
  return message;
}

// A time is a positive finite ms number, or a string Date.parse understands (converted to ms).
function responseTime(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : undefined;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function responseCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

// Any error value counts except the empty ones: undefined, null, false, 0 and ''.
function hasError(error: unknown): boolean {
  return error !== undefined && error !== null && error !== false && error !== 0 && error !== '';
}

function v2Response(data: Record<string, unknown>): OpenCodeMessage['response'] | undefined {
  const time = data.time && typeof data.time === 'object' ? data.time as Record<string, unknown> : {};
  const tokens = data.tokens && typeof data.tokens === 'object' ? data.tokens as Record<string, unknown> : {};
  const response: NonNullable<OpenCodeMessage['response']> = {
    startedAt: responseTime(time.created),
    firstTokenAt: responseTime(time.firstToken),
    streamedAt: responseTime(time.streamed),
    completedAt: responseTime(time.completed),
    outputTokens: responseCount(tokens.output),
    reasoningTokens: responseCount(tokens.reasoning),
    failed: hasError(data.error) || data.finish === 'error' ? true : undefined
  };
  const defined = Object.entries(response).filter(([, value]) => value !== undefined);
  return defined.length > 0 ? Object.fromEntries(defined) as NonNullable<OpenCodeMessage['response']> : undefined;
}

// One query for the whole session; a missing or failing part table means no parts.
function loadV2PartTexts(db: DatabaseSync, sessionId: string): Map<string, string[]> {
  const result = new Map<string, string[]>();
  try {
    const parts = db.prepare(`
      SELECT message_id, data
      FROM session_part
      WHERE session_id = ? AND type = 'text'
      ORDER BY ordinal ASC
    `).all(sessionId) as Array<{ message_id: string; data: string }>;
    for (const part of parts) {
      const text = partText(part.data);
      if (text === '') continue;
      const list = result.get(part.message_id) ?? [];
      list.push(text);
      result.set(part.message_id, list);
    }
  } catch {
    // No parts.
  }
  return result;
}

function v2Store(db: DatabaseSync, hasParts: boolean, now: () => number): OpenCodeStore {
  return {
    sessions(opts) {
      try {
        const normalized = 'MAX(COALESCE(time_updated, 0), COALESCE(time_busy, 0), COALESCE(time_idle, 0))';
        const sql = `
          SELECT id, title, directory, model, tokens_input, tokens_output, time_created,
                 time_updated, time_archived, time_busy, time_idle, idle_outcome,
                 (SELECT MAX(time_created) FROM session_message m WHERE m.session_id = session_v2.id) AS last_message_at
          FROM session_v2
          WHERE parent_id IS NULL
          ${opts.includeArchived ? '' : 'AND time_archived IS NULL'}
          ORDER BY ${normalized} DESC, id ASC
          ${opts.limit === undefined ? '' : 'LIMIT ?'}
        `;
        const rows = (opts.limit === undefined ? db.prepare(sql).all() : db.prepare(sql).all(opts.limit)) as unknown as V2SessionRow[];
        const at = now();
        return rows.map((row) => mapV2Session(row, at));
      } catch (error) {
        console.error('Failed to get OpenCode sessions:', error);
        return [];
      }
    },

    messages(sessionId) {
      try {
        const rows = db.prepare(`
          SELECT id, type, time_created, data
          FROM session_message
          WHERE session_id = ?
          ORDER BY seq ASC, time_created ASC, rowid ASC
        `).all(sessionId) as unknown as Array<V2MessageRow & { id: string }>;
        const partTexts = hasParts ? loadV2PartTexts(db, sessionId) : new Map<string, string[]>();
        const messages: OpenCodeMessage[] = [];
        for (const row of rows) {
          const idle = mapV2Idle(row);
          if (idle) {
            const last = messages[messages.length - 1];
            if (last) {
              last.outcome = idle.outcome;
              last.error = idle.error;
            }
            continue;
          }
          const message = mapV2Message(row, partTexts.get(row.id) ?? []);
          if (message) messages.push(message);
        }
        return messages;
      } catch (error) {
        console.error('Failed to get OpenCode session messages:', error);
        return [];
      }
    }
  };
}
