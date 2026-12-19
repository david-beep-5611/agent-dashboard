// Fake Claude Code transcript files for E1, written to a temp dir. Only the keys the
// server reads are present; every value is made up.
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export interface TranscriptDir {
  dir: string;
  cleanup(): void;
}

export function makeTranscriptDir(): TranscriptDir {
  const dir = mkdtempSync(join(tmpdir(), 'e1-transcripts-'));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export function mainTranscriptPath(dir: string, sessionId: string): string {
  return join(dir, `${sessionId}.jsonl`);
}

// A subagent's rows live next to the main file: <main minus .jsonl>/subagents/agent-<id>.jsonl.
export function subagentTranscriptPath(mainPath: string, agentId: string): string {
  return join(mainPath.replace(/\.jsonl$/, ''), 'subagents', `agent-${agentId}.jsonl`);
}

function append(file: string, row: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify(row)}\n`);
}

export function writeToolUse(
  file: string,
  call: { id: string; name?: string; input: Record<string, unknown> }
): void {
  append(file, {
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id: call.id, name: call.name ?? 'Bash', input: call.input }] }
  });
}

// The row Claude Code writes when the user answers "no" at the permission prompt.
export function writeRejection(file: string, toolUseId: string): void {
  append(file, {
    type: 'user',
    message: {
      content: [{
        type: 'tool_result',
        tool_use_id: toolUseId,
        content: "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file).",
        is_error: true
      }]
    }
  });
}

// The row for a call that ran: not a rejection.
export function writeApprovedResult(file: string, toolUseId: string): void {
  append(file, {
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'ok', is_error: false }] }
  });
}
