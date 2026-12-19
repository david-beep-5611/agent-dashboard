import { readFileSync, statSync } from 'node:fs';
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

interface ParsedToolUse {
  id: string;
  name: string;
  input: unknown;
  sidechain: boolean;
}

interface ParsedTranscript {
  toolUses: ParsedToolUse[];
  /** tool_use_id to whether the result is a rejection, split by sidechain flag of its row. */
  results: Map<string, { rejected: boolean; sidechain: boolean }>;
}

const transcriptCache = new Map<string, { size: number; mtimeMs: number; parsed: ParsedTranscript }>();

export function isUserRejectedCall(
  transcriptPath: string,
  call: { sessionId: string; subagentId?: string; toolName: string; toolInput: unknown }
): boolean {
  try {
    const path = transcriptFileFor(transcriptPath, call.subagentId);
    const parsed = parsedTranscript(path);
    if (!parsed) return false;
    const skipSidechain = !call.subagentId && !path.includes('/subagents/');
    for (let i = parsed.toolUses.length - 1; i >= 0; i -= 1) {
      const use = parsed.toolUses[i];
      if (skipSidechain && use.sidechain) continue;
      if (use.name !== call.toolName) continue;
      if (!sameToolCall({ toolName: use.name, toolInput: use.input }, { toolName: call.toolName, toolInput: call.toolInput })) continue;
      const result = parsed.results.get(use.id);
      return Boolean(result && result.rejected && !(skipSidechain && result.sidechain));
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
  const cached = transcriptCache.get(path);
  if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) return cached.parsed;
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    transcriptCache.delete(path);
    return undefined;
  }
  const parsed = parseTranscript(text);
  transcriptCache.delete(path);
  transcriptCache.set(path, { size: stat.size, mtimeMs: stat.mtimeMs, parsed });
  while (transcriptCache.size > MAX_CACHED_TRANSCRIPTS) {
    const oldest = transcriptCache.keys().next().value;
    if (oldest === undefined) break;
    transcriptCache.delete(oldest);
  }
  return parsed;
}

function parseTranscript(text: string): ParsedTranscript {
  const parsed: ParsedTranscript = { toolUses: [], results: new Map() };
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
    for (const item of content) {
      if (typeof item !== 'object' || item === null) continue;
      const entry = item as Record<string, unknown>;
      if (record.type === 'assistant' && entry.type === 'tool_use' && typeof entry.id === 'string' && typeof entry.name === 'string') {
        parsed.toolUses.push({ id: entry.id, name: entry.name, input: entry.input, sidechain });
      } else if (record.type === 'user' && entry.type === 'tool_result' && typeof entry.tool_use_id === 'string') {
        parsed.results.set(entry.tool_use_id, { rejected: toolResultText(entry.content).startsWith(REJECTION_PREFIX), sidechain });
      }
    }
  }
  return parsed;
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
