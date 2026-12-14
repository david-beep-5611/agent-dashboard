# Task 9: fixes for the adversarial findings (GLM-5.4 pass on steps 2 to 5)

Repository: an npm workspace in TypeScript. Server `apps/server` (Node 22, ESM, `.js` import extensions, `node:sqlite` via `apps/server/src/db/Database.ts`); web `apps/web`. Read first: `apps/server/src/services/StateStore.ts` (`upsertDiscovered`, `snapshot`), `apps/server/src/providers/claude/ClaudeProvider.ts` (`discover`), `apps/server/src/services/recentFinished.ts`, `apps/server/src/db/Database.ts` (constructor), `apps/web/src/argo/cardModel.ts` and its test. Plan: `plans/2026-12-14-argo-card-ui/plan.md`.

## Findings to fix (all verified on the host by the orchestrator)

### A. Major — discovery re-stamps `finishedAt`, so `?recent=1` never lets an old session go

`ClaudeProvider.discover()` maps every `claude agents --json --all` row in state `done`/`failed`/`stopped` to `finishedAt: now` and `updatedAt: now` **on every poll** (the CLI row has no end time), and `StateStore.upsertDiscovered` spreads the discovered agent over the previous one. A session that finished a month ago but is still listed by the CLI therefore looks finished "just now" on each poll and stays in `/api/snapshot?recent=1` (and as a card) forever.

Fix in `StateStore.upsertDiscovered` only: when `previous` exists, `previous.status` is `finished` or `error`, `previous.finishedAt` is set, and the merged status is still `finished` or `error`, keep `previous.finishedAt`. Change nothing else in the merge. (A session seen for the first time already `done` still gets the first-seen time; that is accepted.)

Test: new `apps/server/src/services/StateStore.discovery.test.ts` (`node:test`; a fresh `AppDatabase` on a temp file under `os.tmpdir()`, removed afterwards; read `Database.ts` for the constructor). Cases: (1) an agent applied via `upsertDiscovered` as Claude `finished` with `finishedAt` T, then upserted again with the same status and `finishedAt` T+7 days → stored `finishedAt` stays T; (2) with `Date.now` stubbed (save/restore it) to T+13 h, `snapshot('', 50, 0, 'all', '', false, true)` does **not** list it, and at T+1 h it does; (3) a `running` → `finished` transition takes the new `finishedAt`; (4) `finished` → `running` → `finished` takes the newer `finishedAt`.

### B. Minor — card order tie-break is not a total order

`buildSessionCards` sorts by tone, then `updatedAt` descending, then `a.id.localeCompare(b.id)`. `localeCompare` treats some distinct ids as equal (for example `ab` and `a\u0001b`), so the order then depends on the input order. Replace the id tie-break (and the `createdAt`/`id` comparisons used to pick the newest orphan approval and to order questions) with a plain code-unit comparison: `x < y ? -1 : x > y ? 1 : 0`. Add a test: two cards with equal tone and `updatedAt`, ids `ab` and `a\u0001b`, give the same order for both input orders.

### C. Minor — one malformed WebSocket frame unmounts the whole card UI

`applyLiveMessage` and `applyResolvedApproval` throw on frames that do not match the types (`{type:'snapshot', payload:null}`, `{type:'snapshot', payload:{}}`, `{type:'agent'}`, `{type:'agent', payload:null}`, `{type:'approval', payload:null}`, a resolved approval `null`); the throw happens inside a React state updater, so the whole card UI disappears. Make both functions return the **same** `snapshot` object unchanged when the payload is not a non-null object, when a `snapshot` payload's `agents` or `approvals` is not an array, when an `agent`/`approval` payload has no string `id`, or when `resolved` is not an object with a string `id`. Tests for each of those inputs (result `===` input), and that a valid frame after a malformed one still applies.

## Not fixed (recorded in status.md by the orchestrator)

A stale `pending` approval frame arriving after a resolve (the server's later `approved` frame on the same WebSocket removes it again); negative or absurd `nowMs`; agents missing type-required fields from the trusted server; server-side `#n` names for finished sessions (the web app renames them).

## Rules

- Only `apps/server/src/services/StateStore.ts` (`upsertDiscovered` only), the new `apps/server/src/services/StateStore.discovery.test.ts`, `apps/web/src/argo/cardModel.ts` and `apps/web/src/argo/cardModel.test.ts`. No new dependencies. Use `import type` for type-only imports.
- `node_modules` is not in this checkout and there is no npm registry access, so you cannot run anything. In `result.json`, list `npm test`, `npm run typecheck`, `npm run test:system` and `npm run test:e2e` with result `not-run`; never claim they pass.
