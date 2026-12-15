# Task 10c: tests for the untested branches of the finishedAt rule

Repository: an npm workspace in TypeScript; server in `apps/server` (ESM, `.js` import extensions). Read first: `apps/server/src/services/StateStore.ts` (`upsertDiscovered`, the block that keeps `previous.finishedAt`, and `applyEvent`) and `apps/server/src/services/StateStore.discovery.test.ts` (its helpers). Plan: `plans/2026-12-14-argo-card-ui/plan.md`, steps 9 and 10.

## Why (verified on the host by the orchestrator)

A mutation check on the rule from steps 9/9b showed that the project's tests do not pin two of its conditions: removing the "previous status is terminal" check survives, and so does narrowing "merged status is `finished` or `error`" to `finished` only.

## What to do

Tests only; do not change `StateStore.ts`. Add to `StateStore.discovery.test.ts`:

1. **Restart path:** an agent finished at T (stored via `upsertDiscovered`), then a Claude `started` event via `applyEvent` (reuse the event shape the existing 9b test uses) so it is `running` again (it may still carry the old `finishedAt`), then `upsertDiscovered` with status `finished` and `finishedAt` T+1 day → the stored `finishedAt` is T+1 day.
2. **Error branch:** previous `finished` with `finishedAt` T, discovered `error` with `finishedAt` T+7 days → the stored `finishedAt` stays T, and the status is `error`.
3. **Previous terminal without a time:** previous `error` without `finishedAt`, discovered `error` with `finishedAt` T → the stored `finishedAt` is T.

Write each test so it passes against the current code. If one does not match the code, leave it out and say so in `result.json`; do not change the code.

## Rules

- Only `apps/server/src/services/StateStore.discovery.test.ts`. No new dependencies.
- `node_modules` is not in this checkout and there is no npm registry access, so you cannot run anything. In `result.json`, list `npm test` with result `not-run`; never claim it passes.
