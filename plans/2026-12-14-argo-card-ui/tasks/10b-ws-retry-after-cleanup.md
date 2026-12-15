# Task 10b: no retry after a cleanup that runs inside onStatus, and missing wsConnection tests

Repository: an npm workspace in TypeScript. Read first: `apps/web/src/wsConnection.ts` (`openLiveConnection`) and `apps/web/src/wsConnection.test.ts` (fake socket and fake timers). Spec of the module: `plans/2026-12-14-argo-card-ui/tasks/08c-ws-stale-close.md`. Plan: `plans/2026-12-14-argo-card-ui/plan.md`, step 10.

## Why (verified on the host by the orchestrator)

1. **Defect.** `socket.onclose` runs `onStatus(false)` and then `retry = deps.setTimeout(connect, retryMs)`. If the consumer's `onStatus(false)` calls the cleanup function synchronously, a retry timer is still scheduled **after** cleanup, which breaks the 08c rule "no retry may be scheduled or fire after cleanup". Repro: an `onStatus` that calls `cleanup()` when it gets `false`; open then close the socket; one timer is pending after cleanup.
2. **Test gaps.** A mutation check left 12 observable mutants alive. No test checks that a replaced socket's late `open`/`close` is ignored, that `error` on the live socket reports offline, the default retry delay, that cleanup calls `close()` on the current socket, or that a timer firing after cleanup creates no socket.

## What to do

1. In `onclose`, after `onStatus(false)`, check again `if (cleanedUp || current !== socket) return;` before scheduling the retry. Change nothing else in the module.
2. Tests in `wsConnection.test.ts` (extend the fakes if needed; for example a fake timer that can still fire an id after it was cleared):
   - cleanup called from inside `onStatus(false)` of a close → no timer pending, and no new socket even after advancing time;
   - an `error` on the current socket calls `onStatus(false)` once and schedules nothing;
   - with `retryMs` omitted, the retry is scheduled with exactly 1500 ms;
   - cleanup calls `close()` on the current socket exactly once; a second cleanup call does nothing more;
   - after a retry replaced socket A by socket B, a late `open` and a late `close` on A produce no `onStatus` call and no timer;
   - a retry timer that fires after cleanup (fire the cleared id) creates no socket.

## Rules

- Only `apps/web/src/wsConnection.ts` and `apps/web/src/wsConnection.test.ts`. No new dependencies. Use `import type` for type-only imports.
- `node_modules` is not in this checkout and there is no npm registry access, so you cannot run anything. In `result.json`, list `npm test` and `npm run typecheck` with result `not-run`; never claim they pass.
