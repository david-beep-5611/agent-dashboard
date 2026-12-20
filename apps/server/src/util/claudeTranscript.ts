import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { sameToolCall } from './claudeApproval.js';

export interface TranscriptTaskStart {
  startedAt: string;
  task: string;
}

export function taskStartFromTranscriptFile(path: string, beforeTs?: string): TranscriptTaskStart | undefined {
  const cutoff = beforeTs ? Date.parse(beforeTs) : undefined;
  const hasCutoff = typeof cutoff === 'number' && Number.isFinite(cutoff);
  try {
    const lines = readFileSync(path, 'utf8').trim().split(/\r?\n/).reverse();
    for (const line of lines) {
      const row = JSON.parse(line) as Record<string, unknown>;
      const rowTs = Date.parse(String(row.timestamp ?? ''));
      if (hasCutoff && Number.isFinite(rowTs) && rowTs > cutoff) continue;
      const task = typedPromptText(row);
      if (task) return { startedAt: Number.isFinite(rowTs) ? String(row.timestamp) : beforeTs ?? new Date().toISOString(), task };
    }
  } catch {
    return undefined;
  }
}

function typedPromptText(row: Record<string, unknown>): string | undefined {
  if (row.type !== 'user' || row.isMeta === true || row.isSidechain === true) return undefined;
  const text = userMessageText(row.message);
  if (!text) return undefined;
  if (row.promptSource === 'typed') return text;
  return commandPromptText(text);
}

function commandPromptText(text: string): string | undefined {
  const name = text.match(/<command-name>([\s\S]*?)<\/command-name>/)?.[1]?.trim();
  if (!name) return undefined;
  const args = text.match(/<command-args>([\s\S]*?)<\/command-args>/)?.[1]?.trim();
  return args ? `${name} ${args}` : name;
}

function userMessageText(message: unknown): string | undefined {
  const row = message as Record<string, unknown> | undefined;
  if (!row || row.role !== 'user') return undefined;
  if (typeof row.content === 'string') return row.content.trim() || undefined;
  if (!Array.isArray(row.content)) return undefined;
  return row.content
    .map((item) => typeof item === 'string'
      ? item
      : typeof item === 'object' && item !== null && (item as Record<string, unknown>).type === 'text'
        ? String((item as Record<string, unknown>).text ?? '')
        : '')
    .join('')
    .trim() || undefined;
}

const REJECTION_PREFIX = "The user doesn't want to proceed with this tool use";
const MAX_CACHED_TRANSCRIPTS = 32;
// A transcript of tens of MB is normal for a long session; anything bigger is not read.
const MAX_TRANSCRIPT_BYTES = 256 * 1024 * 1024;
// Hook events and transcript rows are stamped by different clocks of the same machine.
const CLOCK_SLACK_MS = 2000;

interface ParsedToolUse {
  id: string;
  name: string;
  input: unknown;
  sidechain: boolean;
}

interface ParsedResult {
  rejected: boolean;
  sidechain: boolean;
  /** Epoch ms of the result row, when the row has a parsable `timestamp`. */
  timestamp?: number;
}

interface ParsedTranscript {
  toolUses: ParsedToolUse[];
  /** tool_use_id to its result, split by sidechain flag of its row. */
  results: Map<string, ParsedResult>;
}

interface CacheEntry {
  size: number;
  mtimeMs: number;
  /** Byte offset just after the last complete (newline-terminated) line that was parsed. */
  offset: number;
  parsed: ParsedTranscript;
}

const transcriptCache = new Map<string, CacheEntry>();

export function isUserRejectedCall(
  transcriptPath: string,
  call: { sessionId: string; subagentId?: string; toolName: string; toolInput: unknown; after?: string }
): boolean {
  try {
    const path = transcriptFileFor(transcriptPath, call.subagentId);
    const parsed = parsedTranscript(path);
    if (!parsed) return false;
    const skipSidechain = !call.subagentId && !path.includes('/subagents/');
    const afterMs = call.after === undefined ? Number.NaN : Date.parse(call.after);
    for (let i = parsed.toolUses.length - 1; i >= 0; i -= 1) {
      const use = parsed.toolUses[i];
      if (skipSidechain && use.sidechain) continue;
      if (use.name !== call.toolName) continue;
      if (!sameToolCall({ toolName: use.name, toolInput: use.input }, { toolName: call.toolName, toolInput: call.toolInput })) continue;
      const result = parsed.results.get(use.id);
      if (!result || !result.rejected || (skipSidechain && result.sidechain)) return false;
      // A rejection written before the request existed belongs to an older identical call.
      if (Number.isFinite(afterMs) && result.timestamp !== undefined && result.timestamp < afterMs - CLOCK_SLACK_MS) return false;
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function transcriptFileFor(transcriptPath: string, subagentId: string | undefined): string {
  if (!subagentId || transcriptPath.includes('/subagents/')) return transcriptPath;
  return `${transcriptPath.replace(/\.jsonl$/, '')}/subagents/agent-${subagentId}.jsonl`;
}

function parsedTranscript(path: string): ParsedTranscript | undefined {
  let stat;
  try {
    stat = statSync(path);
  } catch {
    return undefined;
  }
  // A FIFO or a device would block the read, and a huge file would stall the server.
  if (!stat.isFile() || stat.size > MAX_TRANSCRIPT_BYTES) return undefined;
  const cached = transcriptCache.get(path);
  if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) return cached.parsed;
  // A file that only grew is read from the end of the last complete line. Anything else
  // (smaller, or same size with a new mtime) was rewritten and is parsed from the start.
  const incremental = cached !== undefined && stat.size > cached.size && cached.offset <= stat.size;
  const start = incremental ? cached.offset : 0;
  let chunk: Buffer;
  try {
    chunk = readRange(path, start, stat.size);
  } catch {
    transcriptCache.delete(path);
    return undefined;
  }
  const lastNewline = chunk.lastIndexOf(0x0a);
  const complete = lastNewline < 0 ? Buffer.alloc(0) : chunk.subarray(0, lastNewline + 1);
  const parsed: ParsedTranscript = incremental ? cached.parsed : { toolUses: [], results: new Map() };
  parseInto(parsed, complete.toString('utf8'));
  transcriptCache.delete(path);
  transcriptCache.set(path, { size: stat.size, mtimeMs: stat.mtimeMs, offset: start + complete.length, parsed });
  while (transcriptCache.size > MAX_CACHED_TRANSCRIPTS) {
    const oldest = transcriptCache.keys().next().value;
    if (oldest === undefined) break;
    transcriptCache.delete(oldest);
  }
  return parsed;
}

function readRange(path: string, start: number, end: number): Buffer {
  const length = end - start;
  const buffer = Buffer.alloc(length);
  const fd = openSync(path, 'r');
  try {
    let read = 0;
    while (read < length) {
      const n = readSync(fd, buffer, read, length - read, start + read);
      if (n <= 0) break;
      read += n;
    }
    return read === length ? buffer : buffer.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}

function parseInto(parsed: ParsedTranscript, text: string): void {
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof row !== 'object' || row === null || Array.isArray(row)) continue;
    const record = row as Record<string, unknown>;
    const sidechain = record.isSidechain === true;
    const message = record.message;
    if (typeof message !== 'object' || message === null) continue;
    const content = (message as Record<string, unknown>).content;
    if (!Array.isArray(content)) continue;
    const rowTs = typeof record.timestamp === 'string' ? Date.parse(record.timestamp) : Number.NaN;
    for (const item of content) {
      if (typeof item !== 'object' || item === null) continue;
      const entry = item as Record<string, unknown>;
      if (record.type === 'assistant' && entry.type === 'tool_use' && typeof entry.id === 'string' && typeof entry.name === 'string') {
        parsed.toolUses.push({ id: entry.id, name: entry.name, input: entry.input, sidechain });
      } else if (record.type === 'user' && entry.type === 'tool_result' && typeof entry.tool_use_id === 'string') {
        parsed.results.set(entry.tool_use_id, {
          rejected: toolResultText(entry.content).startsWith(REJECTION_PREFIX),
          sidechain,
          ...(Number.isFinite(rowTs) ? { timestamp: rowTs } : {})
        });
      }
    }
  }
}

function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((item) => (typeof item === 'object' && item !== null && typeof (item as Record<string, unknown>).text === 'string'
      ? (item as Record<string, string>).text
      : ''))
    .join('');
}
