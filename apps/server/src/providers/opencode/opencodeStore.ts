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
  activity?: { busy: boolean; outcome?: 'succeeded' | 'failed' | 'interrupted'; lastActiveAt: number };
}

export interface OpenCodeMessage {
  role: string;
  content: string;
  timestamp: number;
  // 助手消息的 time.completed；未完成（仍在生成或被打断）时为空
  completed?: number;
}

export interface OpenCodeStore {
  sessions(opts: { limit?: number; includeArchived: boolean }): OpenCodeSession[];
  messages(sessionId: string): OpenCodeMessage[];
}

export function openCodeStore(db: DatabaseSync): OpenCodeStore {
  return detectStore(db);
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

// Detect which set of tables is present. Today only the legacy adapter exists;
// the next step adds a v2 branch before the legacy one.
function detectStore(db: DatabaseSync): OpenCodeStore {
  try {
    const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as Array<{ name: string }>;
    if (tables.some((table) => table.name === 'session')) return legacyStore(db);
  } catch {
    // Detection failed: fall back to an empty store.
  }
  return emptyStore;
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
