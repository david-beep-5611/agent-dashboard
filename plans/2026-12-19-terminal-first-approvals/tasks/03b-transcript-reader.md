# Task 03b: transcript rejection reader

Repository: an npm workspace in TypeScript. Server: `apps/server` (Node 22, ESM, relative imports end in `.js`). Plan: `plans/2026-12-19-terminal-first-approvals/plan.md`, step 3b (read Approach item 3 and the Context section "Transcripts"). Other steps are being built in parallel in other worktrees. Touch only your files.

## Why

When the user rejects a permission prompt in the terminal (Esc or "No"), Claude Code writes a rejection into the session transcript. A later step uses this to see that a held dashboard request was answered in the terminal. This task adds the pure reader and the call-matching helper. Nothing calls them yet.

## Facts from the probe (orchestrator, read-only, counts and shapes only)

- Main transcript: `<projects>/<encoded-cwd>/<session_id>.jsonl`. Subagent transcripts: `<projects>/<encoded-cwd>/<session_id>/subagents/agent-<agent_id>.jsonl`. So a subagent file is the main transcript path without `.jsonl`, plus `/subagents/agent-<agent_id>.jsonl`.
- A subagent's `PermissionRequest` carries `transcript_path` of the MAIN transcript (55 of 55 rows), never the subagent file.
- A subagent's `tool_use` and `tool_result` rows are in its own subagent file (rows carry `agentId` and `isSidechain: true`). None were found in the main file. So for a subagent call, read only the subagent file.
- A user rejection is a JSONL row with `type: 'user'` and `message.content` as an array that has an item `{ type: 'tool_result', tool_use_id, content, is_error }`. `content` is a string that starts with `The user doesn't want to proceed with this tool use` (it may be followed by more text, for example the user's feedback). `is_error` is `true` in most rows and absent in a few, so do not rely on it. The row also has a top-level `toolUseResult` (a string, an object or missing): do not rely on it either.
- The matching call is an assistant row with `message.content` array items `{ type: 'tool_use', id, name, input }`, where `id === tool_use_id`.

## What to do

1. `apps/server/src/util/claudeApproval.ts`: add (at the end of the file, if the file exists; create it with only this if it does not):
   ```ts
   export function sameToolCall(
     a: { toolName?: string; toolInput?: unknown },
     b: { toolName?: string; toolInput?: unknown }
   ): boolean;
   ```
   It is true when both `toolName` values are equal and non-empty, and `toolInput` is deeply equal ignoring object key order (canonical JSON with recursively sorted keys; arrays keep their order). It never throws (return false on cyclic or odd input).
   Note: a parallel branch also creates `claudeApproval.ts` with other exports (`subagentOf`, `approvalKey`). The orchestrator merges the two files. Do not define those names.
2. `apps/server/src/util/claudeTranscript.ts`: add
   ```ts
   export function isUserRejectedCall(
     transcriptPath: string,
     call: { sessionId: string; subagentId?: string; toolName: string; toolInput: unknown }
   ): boolean;
   ```
   - File to read: with no `subagentId`, `transcriptPath` itself. With a `subagentId`, `transcriptPath` minus a trailing `.jsonl`, plus `/subagents/agent-<subagentId>.jsonl`. If `transcriptPath` already contains `/subagents/`, use it as is. Do not use `sessionId` for the path; keep it in the signature, it is for the caller's logging and future use.
   - When reading the main file for a main call, skip rows with `isSidechain: true`.
   - Find the LAST `tool_use` in the file whose `name` equals `toolName` and whose `input` satisfies `sameToolCall`. Return true only if a `tool_result` with that `tool_use_id` exists and its content (a string, or an array of items with `text` strings joined) starts with the fixed prefix above. Using the last match avoids a false positive from an identical, earlier rejected call. Return false when no match, no result, or the result is not a rejection.
   - Cache the parsed file per path, keyed by `(size, mtimeMs)` from `fs.statSync`. A second call with an unchanged file does not read it again. The cache keeps at most 32 paths (drop the oldest).
   - Never throw: a missing file, a directory, a read error, malformed lines (skip them) and a non-object row all give a quiet `false` or a skipped line.
   - The existing exports and behaviour of the file do not change.
3. Export the prefix as a named constant only if the tests need it; keep the public surface small.

## Tests

Write them first and see them fail. Use hand-written fixture files in a `mkdtempSync` dir under the OS temp dir (remove it in `after`), shaped as in the Facts. No real transcript content, and never read `~/.claude`.

`apps/server/src/util/claudeTranscript.test.ts` (extend if it exists, otherwise create; keep any existing tests):
- A main-session rejection is true.
- A main call that was approved (a normal `tool_result`) is false.
- A call whose result is not there yet is false.
- The same tool with other input is false; the same input with another tool name is false.
- A rejection with trailing user feedback text after the prefix is true; a `content` array of `{ type: 'text', text }` items works too.
- A subagent call (`subagentId: 'x'`, `transcriptPath` is the MAIN path) reads `<main minus .jsonl>/subagents/agent-x.jsonl` and is true when that file has the rejection. A rejection for the same call that exists only in the main file does not count for the subagent, and a rejection in the subagent file does not count for a main call.
- Two identical calls where the first was rejected and the last has no result yet: false (last match wins). The reverse (first approved, last rejected): true.
- A missing file, a directory path and a file with garbage lines (mixed with one valid rejection) never throw; garbage lines are skipped.
- Cache: after the first call, append a rejection row for a new `tool_use` and call again (the file's size changes): the new result is seen. Also check an unchanged file is not re-read, for example by asserting the cached parse is reused through a small exported counter or through `fs.readFileSync` being called once (a `mock.method` on `fs`); choose whichever works with the ESM imports in this repo.

`apps/server/src/util/claudeApproval.test.ts` (extend if it exists, otherwise create): `sameToolCall` ignores key order (also nested), tells apart a different tool, a different nested value, a different array order, and a missing `toolName`; and it does not throw on a cyclic input.

Misses: real format drift. The live harness (a later step) covers it.

## Rules

- Touch only these files:
  - `apps/server/src/util/claudeTranscript.ts`
  - `apps/server/src/util/claudeTranscript.test.ts`
  - `apps/server/src/util/claudeApproval.ts`
  - `apps/server/src/util/claudeApproval.test.ts`
- Do not touch the classic UI, any other file, or Grok and Codex behaviour. No new dependencies. Use `import type` for type-only imports; relative imports end in `.js`.
- Follow `AGENTS.md`, Machine safety: never read or write the real session stores (`~/.claude/...`). Tests use only temp fixtures.
- Work test-first.

## Verify

- `node_modules/.bin/tsx --test apps/server/src/util/claudeTranscript.test.ts apps/server/src/util/claudeApproval.test.ts`
- `npm run typecheck && npm test && npm run test:system && npm run build`
