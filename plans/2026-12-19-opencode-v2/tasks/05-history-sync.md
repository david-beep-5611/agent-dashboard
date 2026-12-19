# Task 5: history sync for OpenCode v2

Repository: an npm workspace in TypeScript. The server is `apps/server` (Node 22, ESM, relative imports use `.js` extensions, `node:sqlite`). Plan: `plans/2026-12-19-opencode-v2/plan.md`, step 5. Steps 1 to 3 are done: `opencodeStore.ts` has the `OpenCodeStore` seam with legacy and v2 adapters; v2 sessions carry `activity: { busy, outcome?, lastActiveAt }`, v2 `messages()` returns only `user` and `assistant` roles, and assistant messages without text have `content: ''` but keep `completed`.

## Why

`syncOpenCodeHistory` takes the concrete `OpenCodeProvider`, treats a session as live only when a TUI card is `running`, and can overwrite a stored result with an empty one when v2 text is missing on a rescan. It must work over the store seam and keep open v2 turns from being recorded as interrupted.

## What to do

1. `apps/server/src/providers/opencode/syncHistory.ts`:
   - Export a structural source and use it as the first parameter:
     ```ts
     export interface OpenCodeHistorySource {
       getActiveSessions(): OpenCodeSession[];
       getSessionMessages(sessionId: string): OpenCodeMessage[];
       getLiveSessionIds(): Set<string>;
     }
     export function syncOpenCodeHistory(source: OpenCodeHistorySource, db: AppDatabase): OpenCodeHistorySync;
     ```
     Import `OpenCodeSession` and `OpenCodeMessage` as types from `./opencodeStore.js`, and remove the `OpenCodeProvider` import. `DiscoveryService.ts` passes the provider, which fits the interface, so it needs no edit.
   - `isLive` = `liveIds.has(session.id) || session.activity?.busy === true`.
   - Open turn of a busy session: when `session.activity?.busy === true`, drop the turn that starts at the last user turn boundary from `completedTurns` output. In v2 one turn is many assistant messages and each intermediate one (`finish: tool-calls`) already has `time.completed`, so without this the running turn would be recorded as finished early, with a partial result. Write that reason as a short comment.
   - Keep the stored result: when an `existing` row is found for the turn, has a non-empty `resultSummary`, and the rescan yields no result (`resultSummary` undefined), use the stored `resultSummary` for the comparison, the updated row and the `finished` event. The `assistant_response` event uses the same kept text. When the rescan yields a non-empty result, it wins as today.
   - Change nothing else (turn slicing, completion rule, trailing turn, legacy row reuse, events, cutoff).
2. Create `apps/server/src/providers/opencode/syncHistory.test.ts`:
   - Follow `apps/server/src/services/StateStore.discovery.test.ts`: set `process.env.AGENT_MONITOR_DATA_DIR` to a `mkdtempSync` dir before a dynamic `await import('../../db/Database.js')` and `await import('./syncHistory.js')`; remove the dir in `after`.
   - The source: a small helper in the test file that builds the v2 tables in `new DatabaseSync(':memory:')` (only the columns `opencodeStore.ts` reads; copy the shape from the v2 fixture in `opencodeStore.test.ts`) and returns `{ getActiveSessions: () => store.sessions({ includeArchived: true }), getSessionMessages: (id) => store.messages(id), getLiveSessionIds: () => liveIds }` over `openCodeStore(db)`, with `liveIds` settable by the test.
   - Use timestamps relative to `Date.now()` (within the last day), because history older than `AGENT_MONITOR_HISTORY_DAYS` (default 14) is skipped.
   - Use a different session id in each test, because `syncState` is module-level. Read results with `db.listSessionHistory(sessionId)` or `db.getHistoryByProviderInstance(sessionId)`.
   - Cover at least:
     - A completed v2 turn (user, assistant with inline text and `time.completed`, then an `idle` message) gives one row with the task, the result, `startedAt` = user `time_created`, `endedAt` = `time.completed`, `finalStatus` `finished`.
     - A turn with two assistant messages (first `finish: tool-calls` with no text, second with text) gives one row whose result is the second message's text and `endedAt` is the last `completed`.
     - A turn whose assistant messages have no text gives a row with the task and `resultSummary` undefined.
     - Two turns in one session give two rows.
     - A `system` or `synthetic` message after the last assistant message does not hide the turn.
     - A busy session (`time_busy` set, `time_idle` null) whose last turn has no completed assistant message: no row for that open turn, even when `liveIds` is empty. After the turn completes and the session goes idle, the next sync records it.
     - A busy session whose open turn so far ends with a completed `tool-calls` assistant message: no row for that turn, while an earlier completed turn of the same session is recorded.
     - A session that is neither live nor busy, with a trailing user message and no reply: the trailing turn is recorded.
     - Running the sync twice writes no duplicate rows, and the second run returns no `upserted` rows.
     - Keep stored result: sync a completed turn, then delete its assistant text (update the message `data` so `content` has no text entries), make the session live so it is rescanned, sync again: the row still has the original `resultSummary`.
     - A subagent session (`parent_id` set) gets no rows.

## Rules

- Only `syncHistory.ts` and `syncHistory.test.ts`. Do not touch `OpenCodeProvider.ts`, `opencodeStore.ts`, `DiscoveryService.ts` or anything else.
- Do not add dependencies. Use `import type` for type-only imports.
- Run `node_modules/.bin/tsx --test apps/server/src/providers/opencode/syncHistory.test.ts`, `npm test` and `npm run typecheck`.
