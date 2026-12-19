# Task 10: record failed OpenCode v2 turns as `error` in history

Repository: an npm workspace in TypeScript. The server is `apps/server` (Node 22, ESM, relative imports use `.js` extensions, `node:sqlite`). Code: `apps/server/src/providers/opencode/`. Task 8 is already done in this branch. User decision (2026-12-19), resolving plan open question 2: a failed turn becomes `finalStatus: 'error'` in history. Nothing else changes; cards stay as they are.

## Host facts (counts and shapes only)

- Every v2 turn ends with an `idle` message, `data = { outcome, time, error? }`. Real counts: `succeeded` 85, `interrupted` 14, `failed` 6.
- In 3 of the failed messages, `error` is an object `{ type, message, status, response }`.
- On the host, the message before an `idle` (among user/assistant messages) is always an assistant message.
- `TaskHistory.finalStatus` is an `AgentState`, so there is no `interrupted` value. Interrupted turns stay `finished`.

## What to do

1. `opencodeStore.ts`:
   - `OpenCodeMessage` gains optional `outcome?: 'succeeded' | 'failed' | 'interrupted'` and `error?: string`.
   - v2 `messages()`: `idle` messages are still not returned. Their `outcome` (only the three known values) is attached to the last message already kept before them in `seq` order (user or assistant). If there is none, it is dropped.
   - `error` is `data.error.message` when it is a non-empty string, else `data.error` when it is a non-empty string, else undefined. Trim it and cap it at 500 characters.
   - A later `idle` overwrites an earlier attached outcome on the same message.
   - Keep the reason for dropping other types in the existing comment, adding that `idle` contributes its outcome.
   - The legacy adapter is unchanged.
2. `syncHistory.ts`:
   - A completed turn is `'error'` when the last message of its slice has `outcome === 'failed'`, otherwise `'finished'`.
   - A trailing incomplete turn uses the same rule on its last message (user or assistant).
   - Put the status on the turn (`CompletedTurn.status`) and use it for `historyRow.finalStatus`.
   - The `resultSummary` of an `error` turn with no result text (after the keep-stored-result rule) is the `error` text of that last message, when present.
   - The final event is an `AgentEvent` of type `'error'` instead of `'finished'` for `error` turns, with the same payload.
   - Add `finalStatus` to the "existing row unchanged" comparison, so a row recorded earlier as `finished` is updated to `error` on rescan.
   - Everything else stays unchanged.
3. Tests (test-first):
   - `opencodeStore.test.ts`, v2:
     - an `idle` with `failed` and an error object puts `outcome: 'failed'` and the error message on the preceding assistant message;
     - `succeeded` and `interrupted` are attached;
     - an unknown outcome is ignored;
     - an `idle` as the first message is ignored;
     - error text over 500 characters is capped;
     - a string `error` is used;
     - the `idle` message itself is still not returned.
   - `syncHistory.test.ts`:
     - a failed turn gives `finalStatus: 'error'`, and its result is the error text when there is no reply text;
     - a failed turn with reply text keeps the reply text as its result;
     - an interrupted turn gives `finished`;
     - a row first synced as `finished` becomes `error` after the `idle` with `failed` appears and the session is rescanned;
     - the final event type is `error`.
   - Keep every existing and adversarial test passing. If an adversarial test pinned the old "always finished" behaviour, update only that assertion and say so.

## Rules

- Only `opencodeStore.ts`, `syncHistory.ts` and their test files (including the `*.adversarial.test.ts` files if needed). No web, shared-type, `StateStore.ts` or `Database.ts` changes. No dependencies. Use `import type` for type-only imports. Keep comments short and in English.
- Run every opencode test file, then `npm test`, `npm run test:system` and `npm run typecheck`.
