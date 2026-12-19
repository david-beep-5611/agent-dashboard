# Task 8: follow-ups after the merge (stale busy cap, store re-detection, no cards without a TUI)

Repository: an npm workspace in TypeScript. The server is `apps/server` (Node 22, ESM, relative imports use `.js` extensions, `node:sqlite`). Code is in `apps/server/src/providers/opencode/`. Read `plans/2026-12-19-opencode-v2/plan.md` and `status.md` for context. User decisions from 2026-12-19: A, B and C below.

## A. Stale busy cap (30 minutes)

If OpenCode dies mid-turn, `time_busy > time_idle` stays forever. The session then looks busy for good, keeps a card, and its last turn never reaches history.

- `opencodeStore.ts`:
  - `openCodeStore(db, options?: { now?: () => number })`, with `Date.now` as the default. Pass `now` into the v2 adapter.
  - In v2 `sessions()`, also select the session's last message time: `(SELECT MAX(time_created) FROM session_message m WHERE m.session_id = session_v2.id) AS last_message_at`. The real DB has an index on `(session_id, time_created, id)`.
  - Export `const OPENCODE_STALE_BUSY_MS = 30 * 60_000`.
  - `mapV2Session(row, now)`. When the raw busy rule holds, the session is busy only while `now - max(time_busy, last_message_at ?? 0) < OPENCODE_STALE_BUSY_MS`. Otherwise `busy` is false. Sanitize `last_message_at` like the other time columns. Add an optional `now` default so existing direct callers in tests keep working, or update them.
  - Comment: one short line on why (a crashed service leaves the busy flag set).
- Tests in `opencodeStore.test.ts` (inject `now`):
  - busy with a recent message;
  - busy with `time_busy` 31 min ago and no newer message gives `busy: false`;
  - busy 31 min ago but a message 1 min ago is still busy;
  - exactly 30 min gives `busy: false`.
- Test in `syncHistory.test.ts` (build the store with an injected `now`): a stale-busy session's trailing turn is recorded.

## B. Re-detect the store while it is not v2

The store is chosen once. If the dashboard opens `opencode.db` before OpenCode creates the v2 tables, it stays legacy or empty until a restart.

- `openCodeStore(db, options)` returns a wrapper. While the detected adapter is not v2, each `sessions()`/`messages()` call re-runs detection, at most once per `OPENCODE_REDETECT_MS = 60_000` (using `now`). Once v2 is detected it is kept for good (no more checks). Keep detection in `detectStore`, which returns the adapter and its kind.
- Tests:
  - Convert the `{ todo }` test "FINDING: the store is chosen once ..." in `opencodeStore.adversarial.test.ts` back to a normal test. Inject a clock and advance it past 60 s before the second call; the assertion stays.
  - In `opencodeStore.test.ts`: no re-check within 60 s (tables added at +10 s are not seen yet, but are seen at +61 s); once v2 is found, `sqlite_master` is not queried again (spy by wrapping `db.prepare`, or count with a counter); a legacy store switches to v2 when the v2 tables appear.

## C. No cards for sessions without a TUI

The user resolved plan open question 1: a busy session with no TUI (`opencode run`, web, adversary runs) gets no card, and history only.

- `opencodeLive.ts`:
  - `sessionLiveStatus(session, hasTui)`: without a TUI it always returns `undefined`.
  - Remove `hostAlive` from `planLiveCards` input. Remove the host-card loop, so every session card has a `pid`.
  - Update the comments.
- `OpenCodeProvider.ts`: remove `hostAlive` and `metadata.host`. Keep classifying processes: `host` and `ignore` rows are simply not TUIs.
- `syncHistory.ts` is unchanged. Busy sessions still count as live for the sync (`activity.busy`), so their turns are recorded once they finish.
- Tests:
  - Update `opencodeLive.test.ts`, `opencodeLive.adversarial.test.ts` and `OpenCodeProvider.adversarial.test.ts`. The fuzz invariant becomes "no session card without a TUI pid". Drop the `hostAlive` cases, or turn them into "busy without a TUI gives no card".
  - Keep every other invariant.
- Update `plan.md` "Open questions" item 1 with one line: resolved 2026-12-19, no card, history only.

## Rules

- Only files under `apps/server/src/providers/opencode/`, plus the plan line above. Do not touch `StateStore.ts`, shared types or the web app.
- Do not add dependencies. Use `import type` for type-only imports. Keep comments short and in English.
- Run every opencode test file (`node_modules/.bin/tsx --test apps/server/src/providers/opencode/*.test.ts`), then `npm test`, `npm run test:system` and `npm run typecheck`.
