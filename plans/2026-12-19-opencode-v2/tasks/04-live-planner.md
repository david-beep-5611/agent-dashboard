# Task 4: live-card planner and status policy B

Repository: an npm workspace in TypeScript. The server is `apps/server` (Node 22, ESM, relative imports use `.js` extensions). Plan: `plans/2026-12-19-opencode-v2/plan.md`, step 4 and "Approach 3". Steps 1 to 3 are done: `opencodeProcess.ts` classifies commands, and `opencodeStore.ts` returns `OpenCodeSession` objects with an optional v2-only `activity: { busy, outcome?, lastActiveAt }`.

## Why

`OpenCodeProvider.discover()` binds TUI processes to sessions and marks every card `running`. Under policy B, an idle session with a TUI must be `waiting_input`, a busy one `running`, and a busy session with no TUI is shown as `running` only while an OpenCode host process (`serve`, `run`, `acp`, `web`) is alive. The binding rules and the policy move into one pure, tested module; the provider becomes thin wiring.

## What to do

1. Create `apps/server/src/providers/opencode/opencodeLive.ts`:
   ```ts
   import type { OpenCodeSession } from './opencodeStore.js';
   export interface TuiProcess { pid: number; startedAt?: number; cwd?: string; command: string }
   export type LiveStatus = 'running' | 'waiting_input';
   export type LiveCard =
     | { kind: 'session'; session: OpenCodeSession; pid?: number; status: LiveStatus }
     | { kind: 'placeholder'; pid: number; cwd: string; status: LiveStatus };
   export const OPENCODE_SESSION_START_GRACE_MS = 5_000;
   export function sessionLiveStatus(session: OpenCodeSession, hasTui: boolean, hostAlive: boolean): LiveStatus | undefined;
   export function planLiveCards(input: { tuis: TuiProcess[]; hostAlive: boolean; sessions: OpenCodeSession[] }): LiveCard[];
   ```
   - `sessionLiveStatus` is the policy table, and the only place it lives:

     | Session | `hasTui` true | `hasTui` false |
     |---|---|---|
     | no `activity` (legacy) | `running` | `undefined` (no card) |
     | `activity.busy` | `running` | `running` if `hostAlive`, else `undefined` |
     | not busy | `waiting_input` | `undefined` |

     Put a one-line comment on the "busy, no TUI" branch: it is the default chosen for plan open question 1 and may change.
   - `planLiveCards` moves today's binding from `discover()` unchanged (same order of operations):
     1. Explicit binding: for each TUI (in input order) whose `sessionIdFromCommand(command)` (import from `./opencodeProcess.js`) names a session present in `sessions` and not yet assigned, bind them. A TUI whose `-s` id is not found falls through to step 2, as today.
     2. The remaining TUIs that have a `cwd` are grouped by cwd. TUIs without a `cwd` get no card. For each group: the candidate sessions are the unassigned sessions whose `normalizePath(directory)` equals `normalizePath(cwd)`, sorted by `time_updated` descending. TUIs are walked newest first (`startedAt` descending, missing = 0). Each takes the first unassigned candidate with `sessionActiveSince(startedAt, session)` (move that function and `normalizePath` here unchanged, using the grace constant). Otherwise it gets a placeholder card `{ kind: 'placeholder', pid, cwd, status: 'waiting_input' }` (the raw cwd, not normalized).
     3. Every bound session gets `{ kind: 'session', session, pid, status: sessionLiveStatus(session, true, hostAlive)! }` (with a TUI the status is never undefined).
     4. Then every session in `sessions` (input order) that was not bound gets a host card `{ kind: 'session', session, pid: undefined, status }` when `sessionLiveStatus(session, false, hostAlive)` is defined.
   - Output order: TUI cards in the order they were bound or placed (explicit first, then by cwd group), then host cards. Pure: no I/O, no `Date.now()`, inputs are not mutated (sort copies).
2. `apps/server/src/providers/opencode/OpenCodeProvider.ts`:
   - In `discover()`: drop stopped rows (`isStoppedProcess`), classify each remaining row once. `hostAlive` = any row is `'host'`. `tuis` = the `'tui'` rows mapped to `{ pid, startedAt, cwd: processCwd(row), command }`. Sessions as today (`[]` with no database). Call `planLiveCards`, then for each card:
     - session card: `buildSessionCard(session, pid, status, now)`. Card `status` and `pid` come from the plan. Metadata gets `host: true` when `pid` is undefined, and `idleOutcome: session.activity.outcome` when the status is `waiting_input` and an outcome is defined. Everything else in the card stays as today.
     - placeholder: `buildPlaceholderCard(pid, cwd, now)` with the status from the plan (`waiting_input`). Label 「待命题」 and `metadata.pendingSession` stay.
   - Keep the "unseen means idle" sweep and the final filter unchanged.
   - Store the plan's session ids in a private field (`[]` when the plan is empty). `getLiveSessionIds()` returns a new `Set` of those ids, whatever their status. Update its comment.
   - Delete the moved functions and constant from this file. Keep comments short; existing Chinese comments that still apply may stay.
3. Create `apps/server/src/providers/opencode/opencodeLive.test.ts` (`node:test`, `node:assert/strict`, import from `./opencodeLive.js`; build sessions with a small helper, all times as fixed numbers). Cover at least:
   - Policy table: every cell of the table above (legacy with/without TUI, busy with TUI, busy without TUI with `hostAlive` true and false, idle with/without TUI, idle with `hostAlive` true still gives no card).
   - Explicit `-s ses_x` binds that session even when another session in the same cwd is newer; a TUI with `-s` of an unknown id falls back to cwd matching.
   - Two TUIs in one directory get two different sessions (newest process gets the newest session).
   - Grace window: a TUI started more than 5 s after a session's last activity gets a placeholder, not that session; within 5 s it binds.
   - Path normalization: trailing slash and backslashes in `directory` still match.
   - A TUI with no `cwd` and no `-s` gives no card.
   - Placeholder status is `waiting_input`.
   - A session bound to a TUI never also appears as a host card; a busy session bound to a TUI has `pid` set.
   - Host cards have `pid` undefined, and with `hostAlive` false there are none.
   - Inputs are not mutated.

## Rules

- Only the three files above. Do not touch `opencodeStore.ts`, `syncHistory.ts`, `StateStore.ts`, shared types or the web app.
- Do not add dependencies. Use `import type` for type-only imports.
- Run `node_modules/.bin/tsx --test apps/server/src/providers/opencode/opencodeLive.test.ts`, `npm test` and `npm run typecheck`.
