import { statSync } from 'node:fs';
import type { SessionMetrics } from '@agent-monitor/shared';
import { RECENT_FINISHED_MS } from '../services/recentFinished.js';
import { readNewLines } from './jsonlTail.js';
import type { TailCursor } from './jsonlTail.js';
import { addSample, emptyTotals, metricsFromTotals } from './responseMetrics.js';
import type { ResponseTotals } from './responseMetrics.js';

// A first record further from its parent than this is a wrong parent link or a resumed session.
export const MAX_CLAUDE_TTFT_MS = 10 * 60 * 1000;

const DEFAULT_MAX_BYTES_PER_READ = 8 * 1024 * 1024;
const MAX_COUNTED_IDS = 1024;
const MAX_UUID_TIMESTAMPS = 256;

interface Group {
  id: string;
  firstTs: number;
  lastTs: number;
  maxTokens?: number;
  startTs?: number;
}

interface PathState {
  cursor: TailCursor;
  totals: ResponseTotals;
  open?: Group;
  counted: Set<string>;
  timestamps: Map<string, number>;
}

function freshState(): PathState {
  return { cursor: { offset: 0 }, totals: emptyTotals(), counted: new Set(), timestamps: new Map() };
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function outputTokens(record: any): number | undefined {
  const value = record?.message?.usage?.output_tokens;
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function maxDefined(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.max(a, b);
}

function remember(state: PathState, uuid: unknown, ts: number): void {
  if (typeof uuid !== 'string') return;
  state.timestamps.set(uuid, ts);
  if (state.timestamps.size > MAX_UUID_TIMESTAMPS) {
    const oldest = state.timestamps.keys().next();
    if (!oldest.done) state.timestamps.delete(oldest.value);
  }
}

function closeGroup(state: PathState): void {
  const group = state.open;
  if (!group) return;
  state.open = undefined;
  state.counted.add(group.id);
  if (state.counted.size > MAX_COUNTED_IDS) {
    const oldest = state.counted.values().next();
    if (!oldest.done) state.counted.delete(oldest.value);
  }
  if (group.startTs === undefined) return;
  const ttft = group.firstTs - group.startTs;
  if (ttft < 0 || ttft > MAX_CLAUDE_TTFT_MS) return;
  addSample(state.totals, { ttftMs: ttft, genMs: group.lastTs - group.startTs, outputTokens: group.maxTokens });
}

function processRecord(state: PathState, record: any): void {
  if (record.isSidechain === true) return;
  const ts = typeof record.timestamp === 'string' ? Date.parse(record.timestamp) : Number.NaN;
  if (!Number.isFinite(ts)) return;

  if (record.type !== 'assistant') {
    closeGroup(state);
    remember(state, record.uuid, ts);
    return;
  }

  if (record.message?.model === '<synthetic>' || record.isApiErrorMessage === true) return;
  const id = nonEmptyString(record.message?.id) ? record.message.id : nonEmptyString(record.requestId) ? record.requestId : undefined;
  if (id === undefined) return;

  if (state.counted.has(id)) {
    remember(state, record.uuid, ts);
    return;
  }
  const tokens = outputTokens(record);
  if (state.open && state.open.id === id) {
    state.open.lastTs = Math.max(state.open.lastTs, ts);
    state.open.maxTokens = maxDefined(state.open.maxTokens, tokens);
  } else {
    closeGroup(state);
    const startTs = typeof record.parentUuid === 'string' ? state.timestamps.get(record.parentUuid) : undefined;
    state.open = { id, firstTs: ts, lastTs: ts, maxTokens: tokens, startTs };
  }
  remember(state, record.uuid, ts);
}

// Reads Claude Code transcripts incrementally and turns them into session metrics.
export class ClaudeMetricsReader {
  private readonly states = new Map<string, PathState>();
  private readonly maxBytesPerRead: number;

  constructor(options: { maxBytesPerRead?: number } = {}) {
    this.maxBytesPerRead = options.maxBytesPerRead ?? DEFAULT_MAX_BYTES_PER_READ;
  }

  retain(paths: Set<string>): void {
    for (const path of this.states.keys()) if (!paths.has(path)) this.states.delete(path);
  }

  read(path: string, nowMs: number): SessionMetrics | undefined {
    // A missing or old file is not read: it keeps no state.
    try {
      if (nowMs - statSync(path).mtimeMs > RECENT_FINISHED_MS) {
        this.states.delete(path);
        return undefined;
      }
    } catch {
      this.states.delete(path);
      return undefined;
    }
    let state = this.states.get(path);
    if (!state) {
      state = freshState();
      this.states.set(path, state);
    }
    const result = readNewLines(state.cursor, path, this.maxBytesPerRead);
    if (!result) {
      this.states.delete(path);
      return undefined;
    }
    if (result.reset) {
      // readNewLines already set the cursor to 0 and advances it from there.
      const cursor = state.cursor;
      state = freshState();
      state.cursor = cursor;
      this.states.set(path, state);
    }
    for (const line of result.lines) {
      let record: unknown;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      if (!record || typeof record !== 'object' || Array.isArray(record)) continue;
      processRecord(state, record);
    }
    if (nowMs - result.mtimeMs > RECENT_FINISHED_MS) return undefined;
    if (!result.reachedEnd) return undefined;
    return metricsFromTotals(state.totals, true);
  }
}
