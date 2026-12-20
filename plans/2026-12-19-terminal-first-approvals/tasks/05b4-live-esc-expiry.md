# Task 05b4: live L3, wait for the terminal outcome, not the first non-pending frame

Repository: an npm workspace in TypeScript. Plan: `plans/2026-12-19-terminal-first-approvals/plan.md`, step 5 and its follow-ups. Branch `fix/live-harness-diagnostics`; `tests/live/` is merged there, including task 05b3.

## Why

Live run 4 (2026-12-19): L1, L2 and L4 passed. L3 failed with `Expected 'rejected', actual 'expired'`, after about 6 s. The cause is a wrong assumption of the harness, not a product defect. When the user presses Esc, Claude kills the held PermissionRequest hook. The server sees the hook connection close and marks the row `expired` (plan.md, step 3c tests: "Killing a held forwarder gives `expired`"). Only a later Claude event lets rule 1 read the transcript rejection and raise the expired row to `rejected` / `terminal` (plan.md Approach: "Expired rows are raised to the terminal outcome by rules 1 and 2"). L3 used the first frame whose status is not `pending`, which is the `expired` frame, so it asserted too early and never reached its "cause a later event" fallback.

## What to do

1. `tests/live/terminal.ts`: add the pure, exported `describeRowHistory(frames: Array<{ id: string; status: string; resolvedBy?: string }>, id: string): string`. It lists the frames with that `id`, in order, as `<status>/<resolvedBy or ->`, joined by `, `, after the prefix `Frames for this approval (status/resolvedBy, in order): `. It ends with `none` when no frame has that id. It reads only those three fields.
2. `tests/live/claude.live.test.ts`, L3 only (and nothing else in the file):
   - The wait target is the terminal outcome: `isTerminal = (a) => a.id === pending.id && a.resolvedBy === 'terminal'`. An `expired` frame without `resolvedBy` does not match.
   - After `term.send(ESC)`: `tryWaitApproval(from, isTerminal, 20_000)`. If it returns nothing, `await submit(term, 'ok')` and then `waitApproval(from, isTerminal, 60_000)`. A later event is what lets the upgrade happen.
   - Then assert `resolved.status === 'rejected'` and `resolved.resolvedBy === 'terminal'`, with an assertion message that includes `describeRowHistory(approvalFrames(from), pending.id)`. `hello.txt` must still not exist.
3. Tests first (below).

## Tests

Offline, never gated, no Claude, no real home. In `tests/live/terminal.live.test.ts`, for `describeRowHistory`: frames of other ids are ignored; the order is kept (for example `pending/-, expired/-, rejected/terminal`); a missing `resolvedBy` shows `-`; no matching frame gives `none`; extra fields on a frame (for example `command: 'SECRET'`) never show up. Write them first and see them fail.

## Rules

- Touch only `tests/live/terminal.ts`, `tests/live/claude.live.test.ts` and `tests/live/terminal.live.test.ts`.
- No new dependencies. Follow `AGENTS.md`, Machine safety. Work test-first.
- Never set `AGENT_MONITOR_LIVE`, never run `claude`, never run `npm run hooks:install`, never read or write `~/.claude` or `~/.claude.json`. Do not run `npm run test:e2e`.
- Edit with the Edit and Write tools only. Use Bash only for the Verify commands.

## Verify

- `node_modules/.bin/tsx --test tests/live/terminal.live.test.ts`
- `npm run test:live` (the 4 live tests report skipped, the offline ones pass)
- `npm run typecheck && npm test && npm run test:system && npm run build`
