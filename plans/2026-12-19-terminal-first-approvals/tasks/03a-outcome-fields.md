# Task 03a: outcome fields (database and API only)

Repository: an npm workspace in TypeScript. Server: `apps/server` (Node 22, ESM, relative imports end in `.js`). Plan: `plans/2026-12-19-terminal-first-approvals/plan.md`, step 3a (read Goal, Approach items 1 and 5, "Outcome in the API only", and Assumption 9). Steps 1, 2 and 3b are merged: `claudeHookResponse` exists in `apps/server/src/http/claudeDecision.ts`, `ApprovalRequest` has `subagentId?` and `subagentType?`, and `StateStore.resolveApproval` already runs the Claude waiting rule.

## Why

Every resolved request must record its outcome and who answered. The terminal-first rule needs this: a hook answer may only be sent when the dashboard answered. A terminal answer, a close or an expiry leaves the hook with no decision. No UI shows the outcome in this plan; it lives in the database and in the API (the WebSocket `approval` frame and the approve/reject response).

## What to do

1. `packages/shared/src/types.ts`, additive only:
   - `ApprovalRequest.status` becomes `'pending' | 'approved' | 'rejected' | 'expired' | 'answered_in_terminal'`.
   - Add `resolvedBy?: 'dashboard' | 'terminal' | 'auto-approve'` to `ApprovalRequest`.
   - No other type changes. Run `npm run typecheck`. If it fails in `apps/web/src/App.tsx` or `styles.css` because of the wider union, do not edit them: stop and report BLOCKED with the exact error.
2. `apps/server/src/db/Database.ts`:
   - `this.addColumnIfMissing('approval_requests', 'resolved_by', 'TEXT')` next to the other migrations.
   - `upsertApproval` writes `resolved_by` (null when unset) and updates it on conflict, like `status` and `resolved_at`.
   - `rowToApproval` reads it back as `resolvedBy`, and omits the key when the column is null or not one of the three allowed values.
   - New `getApproval(id: string): ApprovalRequest | undefined`, which returns a row of any status.
3. `apps/server/src/services/StateStore.ts`:
   - `resolveApproval(id, status, resolvedBy?)`: the status parameter also accepts `'answered_in_terminal'`. The resolved row has `resolvedBy` only when one was passed. The lookup stays pending-only. Everything else in the function stays as it is (including the Claude waiting rule and the waiter handling).
   - The close handler, the timer and the startup expiry pass no `resolvedBy`. A row resolved as `answered_in_terminal` follows the same card rule as `rejected` (not `approved`) when no other pending rows are left: the card goes to `idle`.
4. `apps/server/src/http/router.ts`, `POST /api/approvals/:id/approve|reject`: `resolvedBy` is `'auto-approve'` when the query has `by=auto-approve`, and `'dashboard'` otherwise (any other value of `by` also gives `'dashboard'`). Pass it to `store.resolveApproval`. The WebSocket `approval` frame and the response body are the resolved row, so they carry `status` and `resolvedBy`. Change nothing else in the router.
5. `apps/server/src/http/claudeDecision.ts`: `claudeHookResponse` now decides by `status` and `resolvedBy`:
   - `approved` with `resolvedBy` `'dashboard'` or `'auto-approve'` gives `allow` (the same body as today).
   - `rejected` with `resolvedBy` `'dashboard'` gives `deny` with `Rejected in Agent Monitor` and no `interrupt` key (the same body as today).
   - Every other case gives `{ ok: true }`: `expired`, `answered_in_terminal`, `pending`, `undefined`, an `approved` or `rejected` row with `resolvedBy` `'terminal'` or missing, and a `rejected` row by `'auto-approve'`. Keep the one-line comment that explains why `{ ok: true }` means no decision.
   - Update `claudeDecision.test.ts` for the new rule. The fixture helper takes `status` and an optional `resolvedBy`.
6. System test `tests/system/approval-outcome.system.test.ts` (use `startServer`, `openWs` and `waitFor` from `tests/system/harness.ts`, a new random session id per case, like `approval-timeout.system.test.ts`): each case holds a Claude PermissionRequest, then checks the next WebSocket `approval` frame for that approval id:
   - a dashboard approve (no query) gives `status: 'approved'`, `resolvedBy: 'dashboard'`, and the held response contains `allow`;
   - `?by=auto-approve` on approve gives `approved` / `auto-approve`, with `allow`;
   - a dashboard reject gives `rejected` / `dashboard`, with `deny` and no `interrupt`;
   - an aborted hold (abort the `fetch`) gives `status: 'expired'` and no `resolvedBy` key;
   - the HTTP response body of the approve call has the same `status` and `resolvedBy` as the frame.
7. E1: in `tests/e2e/approvals.e2e.test.ts`, extend the existing card-UI Approve case (a) so that, after the click, the WebSocket frame for that approval says `approved` / `dashboard`. Open the socket with `openWs(stack.server.baseUrl)` before the click. Follow the existing style of the file.

## Tests

Seams: the pure `claudeHookResponse` (unit), `Database` (unit), `StateStore.resolveApproval` (unit), the HTTP endpoints (system), the card UI with the real forwarder (E1).

- `apps/server/src/http/claudeDecision.test.ts`: the status × `resolvedBy` table from item 5, including `terminal` and a missing `resolvedBy`. Expected values come from item 5, not from the code.
- `apps/server/src/services/StateStore.outcomes.test.ts` (temp `AGENT_MONITOR_DATA_DIR`, dynamic import, a new session id per test; copy the pattern in `StateStore.discovery.test.ts`):
  - A resolved row keeps `resolvedBy` after a reload: `new AppDatabase().getApproval(id)` returns it, for `approved` / `dashboard`, `approved` / `auto-approve` and `answered_in_terminal` / `terminal`.
  - `getApproval` returns a row of any status, and `undefined` for an unknown id.
  - A close or expiry via `resolveApproval(id, 'expired')` leaves `resolvedBy` unset.
  - A held waiter (`waitForApproval`) resolves with the row that carries `resolvedBy`, and `claudeHookResponse` of it matches item 5.
  - After `answered_in_terminal`, a card with no other pending rows is `idle`.
- A DB migration check: a database that already has `approval_requests` without `resolved_by` (create it with the old schema through `node:sqlite` in a temp dir, then open `AppDatabase`) gets the column, and old rows read back with no `resolvedBy`.

Each test must fail without the change. Misses: how Claude reads the hook output (E2).

## Rules

- Touch only these files:
  - `packages/shared/src/types.ts`
  - `apps/server/src/db/Database.ts`
  - `apps/server/src/services/StateStore.ts`
  - `apps/server/src/services/StateStore.outcomes.test.ts`
  - `apps/server/src/http/router.ts`
  - `apps/server/src/http/claudeDecision.ts`
  - `apps/server/src/http/claudeDecision.test.ts`
  - `tests/system/approval-outcome.system.test.ts`
  - `tests/e2e/approvals.e2e.test.ts`
- Do not touch the classic UI (`App.tsx`, `styles.css`), `apps/web/`, or any Grok or Codex behaviour. Shared type changes are additive only. No new dependencies. Use `import type` for type-only imports.
- Follow `AGENTS.md`, Machine safety: tests use a temp `AGENT_MONITOR_DATA_DIR` and discovery off. Never run `npm run hooks:install`, and never touch `~/.claude`.
- Work test-first.

## Verify

- `node_modules/.bin/tsx --test apps/server/src/services/StateStore.outcomes.test.ts apps/server/src/http/claudeDecision.test.ts`
- `npm run test:system`
- `npm run test:e2e`
- `npm run typecheck && npm test && npm run test:system && npm run build`
