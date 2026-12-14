# Task 9b: narrow the finishedAt rule in upsertDiscovered

Repository: npm workspace in TypeScript; server in `apps/server` (ESM, `.js` import extensions). Read `apps/server/src/services/StateStore.ts` (`upsertDiscovered`, and the block added by step 9 that keeps `previous.finishedAt`) and `apps/server/src/services/StateStore.discovery.test.ts`. Plan: `plans/2026-12-14-argo-card-ui/plan.md`, step 9.

## Problem (found by the adversary's differential test on the host)

Step 9 keeps `previous.finishedAt` whenever the previous and merged statuses are both terminal. That also fires when the **discovered** agent carries no `finishedAt` at all: before step 9 the merge then cleared it, now an old `finishedAt` survives, and after the agent restarts (`running`) the default snapshot shows a stale `finishedAt` that the base commit did not. The default snapshot must stay as before step 9 except in the re-stamp case.

## What to do

1. In that block, additionally require `agent.finishedAt` (the discovered value) to be set: keep `previous.finishedAt` only when `previous` is terminal with a `finishedAt`, the discovered `agent` has a `finishedAt`, and the merged status is terminal (`finished` or `error`). Otherwise leave the merged value untouched.
2. Add tests to `StateStore.discovery.test.ts`: (a) previous `error` with `finishedAt` T, discovered `error` **without** `finishedAt` → stored `finishedAt` is `undefined` (pre-step-9 behaviour); (b) then an `applyEvent` that starts the agent again (read `applyEvent` and `AgentEvent` for the shape; a Claude `started` event) → the agent is `running` and has no stale `finishedAt` from T; (c) the existing re-stamp test still holds.

## Rules

- Only `apps/server/src/services/StateStore.ts` (that block) and `apps/server/src/services/StateStore.discovery.test.ts`. No new dependencies.
- `node_modules` is not in this checkout and there is no npm registry access, so you cannot run anything. In `result.json`, list `npm test` and `npm run typecheck` with result `not-run`; never claim they pass.
