# Task 2: OpenCode store seam with the legacy adapter (behaviour-preserving)

Repository: an npm workspace in TypeScript. The server is `apps/server` (Node 22, ESM, relative imports use `.js` extensions, `node:sqlite` is used directly). Plan: `plans/2026-12-19-opencode-v2/plan.md`, step 2 (and "Approach 2" for the interface).

## Why

OpenCode 2.x stores sessions in new tables. A later task adds a v2 adapter. This task only moves today's legacy SQL out of `OpenCodeProvider.ts` behind a small interface, so both the provider and the history sync go through one seam. Output must stay exactly as it is today, except that parts are now loaded with one query per session instead of one query per message.

## What to do

1. Create `apps/server/src/providers/opencode/opencodeStore.ts`:
   ```ts
   import type { DatabaseSync } from 'node:sqlite';
   export interface OpenCodeSession { /* move it unchanged from OpenCodeProvider.ts */ }
   export interface OpenCodeMessage { /* move it unchanged, including its comment */ }
   export interface OpenCodeStore {
     sessions(opts: { limit?: number; includeArchived: boolean }): OpenCodeSession[];
     messages(sessionId: string): OpenCodeMessage[];
   }
   export function openCodeStore(db: DatabaseSync): OpenCodeStore;
   export function parseJson(value: string): Record<string, unknown>; // moved unchanged from the provider
   ```
   - `openCodeStore(db)`: query `SELECT name FROM sqlite_master WHERE type = 'table'` once.
     - When a table named `session` exists, return the legacy adapter.
     - Otherwise, or when the query throws, return an empty store whose methods return `[]`.
     - Keep the detection in one small function, because the next task adds a v2 branch before the legacy one.
   - Legacy `sessions(opts)`: the exact SQL and behaviour of today's `loadSessions(db, limit, includeArchived)`. On error, `console.error('Failed to get OpenCode sessions:', error)` and return `[]`.
   - Legacy `messages(sessionId)`: the exact behaviour of today's `getSessionMessages` plus `extractMessageText`, with one change. Instead of one `part` query per message, run one query per call:
     ```sql
     SELECT message_id, data FROM part WHERE session_id = ? ORDER BY time_created ASC, rowid ASC
     ```
     Then group the rows by `message_id` in memory, keeping their order.
     - The text of a message is its parts with `type === 'text'` and a string `text`, each trimmed, empty ones dropped, joined with `'\n'`.
     - Only `user` and `assistant` messages get text. Every other role gets `''`.
     - If the part query throws, every message gets `''`, as today's per-message catch does.
     - If the message query throws, `console.error('Failed to get OpenCode session messages:', error)` and return `[]`.
     - `role`, `timestamp` and `completed` are computed exactly as today.
2. `apps/server/src/providers/opencode/OpenCodeProvider.ts`:
   - Hold a `private store?: OpenCodeStore`, created with `openCodeStore(db)` right after the database is opened in `getDatabase()`.
   - `discover()` uses `store.sessions({ limit: 100, includeArchived: false })`. `getActiveSessions()` uses `store.sessions({ includeArchived: true })`. `getSessionMessages(id)` returns `store.messages(id)`. Each returns `[]` when there is no database.
   - Delete `loadSessions`, `extractMessageText`, the two interfaces and `parseJson` from this file. Import them from `./opencodeStore.js`. `openCodeModelId` keeps using `parseJson`.
   - Change nothing else: binding, cards, the task cache and the process helpers stay as they are.
3. `apps/server/src/providers/opencode/syncHistory.ts`: import `OpenCodeMessage` from `./opencodeStore.js`. Keep `OpenCodeProvider` as a type import from `./OpenCodeProvider.js`. Change nothing else.
4. Create `apps/server/src/providers/opencode/opencodeStore.test.ts` (`node:test`, `node:assert/strict`, `new DatabaseSync(':memory:')` from `node:sqlite`, import from `./opencodeStore.js`).
   - Add a fixture helper in the test file that creates only the legacy columns that are read:
     - `session(id, title, directory, time_created, time_updated, time_archived, tokens_input, tokens_output, model)`
     - `message(id, session_id, time_created, data)`
     - `part(id, message_id, session_id, time_created, data)`
   - Cover at least:
     - A database with no tables gives `[]` from both methods.
     - Sessions are ordered by `time_updated` descending. `limit` is applied. Archived sessions are excluded unless `includeArchived: true`.
     - User and assistant text is joined from parts in `time_created` order. The parts of two messages are interleaved in time, and each message still gets only its own parts in order. Parts with blank text and non-text parts are skipped.
     - Messages of another session are not returned. Messages are ordered by `time_created`.
     - A message with `role: 'tool'` gets content `''`.
     - Malformed message JSON gives role `'unknown'` and content `''` without throwing. Malformed part JSON is skipped.
     - `completed` is set only for an assistant message with a positive, finite `time.completed`. It is undefined for a user message that has `time.completed`, and for an assistant message with `time.completed` set to 0 or a string.
     - When the `part` table is missing (drop it), messages still come back with content `''`.

## Rules

- Only these four files. Do not change `syncHistory.ts` beyond the import line. Do not touch `DiscoveryService.ts`, the process helpers, or anything outside `apps/server/src/providers/opencode/`.
- Do not add dependencies. Use `import type` for type-only imports.
- Keep new code comments short and in English. Existing Chinese comments that move with the code may stay.
- `node_modules` is not in this checkout and there is no npm registry access, so you cannot run tests, typecheck or build. Do not try to install anything. In `result.json`, list `node_modules/.bin/tsx --test apps/server/src/providers/opencode/opencodeStore.test.ts` and `npm run typecheck` with result `not-run`, and never claim they pass.
