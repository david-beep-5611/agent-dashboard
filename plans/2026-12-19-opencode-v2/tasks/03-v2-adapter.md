# Task 3: OpenCode v2 adapter in the store seam

Repository: an npm workspace in TypeScript. The server is `apps/server` (Node 22, ESM, relative imports use `.js` extensions, `node:sqlite`). Plan: `plans/2026-12-19-opencode-v2/plan.md`, step 3 and "Approach 2". Host facts: `plans/2026-12-19-opencode-v2/status.md` Notes, probes P1 to P6.

## Why

OpenCode 2.6.1 writes sessions to `session_v2`, `session_message` and `session_part`. The legacy `session` table is stale. `apps/server/src/providers/opencode/opencodeStore.ts` already has the `OpenCodeStore` seam with a legacy adapter and an empty store. This task adds the v2 adapter behind the same interface. The provider and `syncHistory.ts` need no change in this task.

## v2 schema (only the columns that are read)

- `session_v2`: `id`, `parent_id` (null for a top-level session), `directory` (absolute; do not use `path`), `title` (nullable), `model` (nullable JSON text), `tokens_input`, `tokens_output`, `time_created`, `time_updated`, `time_archived`, `time_busy`, `time_idle` (nullable integers, ms), `idle_outcome` (nullable text: `succeeded`, `failed`, `interrupted`).
- `session_message`: `id`, `session_id`, `type`, `seq` (integer order within a session), `time_created`, `data` (JSON text).
  - `type` is one of `user`, `assistant`, `idle`, `synthetic`, `system`, `compaction`, `agent-switched`, `model-switched`.
  - `user` data: `{ text: string, time: { created }, files?, agents? }`.
  - `assistant` data: `{ content: Array<{ type: 'text', text } | { type: 'reasoning', text, ... } | { type: 'tool', ... }>, time: { created, completed?, ... }, finish?, ... }`. The visible reply text is inline in `content[]` entries with `type === 'text'`. One user turn is usually several assistant messages.
- `session_part` (may be missing): `message_id`, `session_id`, `ordinal`, `type`, `data` (JSON text; for `type = 'text'` it is `{ type: 'text', text }`). It is rarely used, but read it as an extra source.

## What to do

1. `apps/server/src/providers/opencode/opencodeStore.ts`:
   - Extend `OpenCodeSession` with an optional, v2-only field:
     ```ts
     activity?: { busy: boolean; outcome?: 'succeeded' | 'failed' | 'interrupted'; lastActiveAt: number };
     ```
   - Detection: when the tables include both `session_v2` and `session_message`, return the v2 adapter. This check comes before the legacy check (v2 wins even if `session` exists). Remember whether `session_part` exists.
   - v2 `sessions({ limit, includeArchived })`:
     - Select from `session_v2` with `parent_id IS NULL`, and add `time_archived IS NULL` unless `includeArchived`.
     - Order by the normalized update time, descending, then `id`. Apply `limit` in SQL.
     - Map each row to `OpenCodeSession`:
       - `title`: `title ?? ''`.
       - `model`: `model ?? ''` (raw JSON text, as legacy).
       - `time_updated`: `max(time_updated, time_busy ?? 0, time_idle ?? 0)`.
       - `activity.busy`: `time_busy != null && (time_idle == null || time_idle < time_busy)`.
       - `activity.outcome`: `idle_outcome` when it is one of the three known values, otherwise undefined.
       - `activity.lastActiveAt`: the normalized `time_updated`.
     - On error, `console.error('Failed to get OpenCode sessions:', error)` and return `[]`.
   - v2 `messages(sessionId)`:
     - Query `session_message` for the session, ordered by `seq ASC`. When `session_part` exists, run one query: `SELECT message_id, data FROM session_part WHERE session_id = ? AND type = 'text' ORDER BY ordinal ASC`, grouped by `message_id` in memory. If that query throws, there are no parts.
     - Map by `type`:
       - `user`: `role: 'user'`, `content` = `data.text` trimmed when it is a string, otherwise `''`.
       - `assistant`: `role: 'assistant'`. `content` = the `data.content` entries with `type === 'text'` and a string `text`, in array order, then the text parts of this message in `ordinal` order. Trim each, drop empty ones, and join with `'\n'`. `completed` = `data.time.completed` when it is a positive finite number. When there is no text, `content` is `''` and `completed` is kept.
       - Every other type (`idle`, `synthetic`, `system`, `compaction`, `agent-switched`, `model-switched`, and unknown future types) is dropped from the result. The host data shows `system`/`synthetic` messages after the last assistant message of a turn, and keeping them would hide that turn's completion (`syncHistory.ts` needs the last message of a turn to be a completed assistant message). Write this reason as a short comment.
     - `timestamp`: the `time_created` column.
     - Malformed `data` JSON gives the empty defaults: a user message gets `''`, and an assistant message gets `''` and no `completed`. A non-array `content` is treated as empty. Never throw.
     - On a message query error, `console.error('Failed to get OpenCode session messages:', error)` and return `[]`.
   - Keep the row mapping in small exported pure functions, for example `mapV2Session(row)` and `mapV2Message(row, partTexts)`, so edge cases can be tested directly.
   - The legacy adapter and its output stay unchanged.
2. `apps/server/src/providers/opencode/opencodeStore.test.ts`: keep the existing legacy tests. Add a v2 fixture helper (creates only the columns above in `:memory:`, with an option to leave out `session_part`) and tests through `openCodeStore(db)`:
   - **Detection:**
     - With v2 tables and a legacy `session` table that has rows, only v2 sessions are returned.
     - With only `session_v2` (no `session_message`), the legacy adapter or the empty store is used, not v2.
   - **Sessions:**
     - Subagent sessions (`parent_id` set) are never returned, with or without `includeArchived`.
     - The archived filter works. `limit` works.
     - The order follows the normalized time. Example: a session with an old `time_updated` but a recent `time_idle` comes first.
     - Null `title` gives `''` and null `model` gives `''`.
   - **Activity:**
     - `busy` is true for `time_busy` set with `time_idle` null, and for `time_idle < time_busy`.
     - `busy` is false for `time_idle` equal to `time_busy`, for `time_idle > time_busy`, and for `time_busy` null.
     - `outcome` maps `succeeded`, `failed` and `interrupted`. An unknown value and null give undefined.
     - `lastActiveAt` equals the normalized `time_updated`.
   - **Messages:**
     - They come back in `seq` order even when inserted out of order.
     - User text is inline. Assistant text joins two inline text entries in array order and skips reasoning and tool entries.
     - Inline text comes before part text.
     - An assistant message with no text keeps `completed` and has `content: ''`.
     - `idle`, `system`, `synthetic`, `compaction`, `agent-switched`, `model-switched` and an unknown type are all dropped.
     - A user message with non-string `text` gives `''`.
     - Malformed JSON does not throw.
     - With no `session_part` table, inline text is still returned.
     - Messages of another session are not returned.

## Rules

- Only `opencodeStore.ts` and `opencodeStore.test.ts`. Do not touch `OpenCodeProvider.ts`, `syncHistory.ts` or anything else.
- Do not add dependencies. Use `import type` for type-only imports. Keep new comments short and in English.
- `node_modules` is not in this checkout and there is no npm registry access, so you cannot run tests, typecheck or build. Do not try to install anything. In `result.json`, list `node_modules/.bin/tsx --test apps/server/src/providers/opencode/opencodeStore.test.ts` and `npm run typecheck` with result `not-run`, and never claim they pass.
