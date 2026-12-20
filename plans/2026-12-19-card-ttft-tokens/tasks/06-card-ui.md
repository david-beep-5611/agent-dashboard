# Task 06: TTFT and Out tok/s rows on the card

Repository: an npm workspace in TypeScript (Node 22 server, React 19 + Vite web app). Plan: `plans/2026-12-19-card-ttft-tokens/plan.md`, step 6 (read Goal, Approach 6 and the Tests for `cardModel.test.ts` and the E2E). Steps 1 to 5 are merged: `AgentStatus.metrics?: SessionMetrics` (`responses`, optional `ttftMs`, optional `outTokensPerSec`, `approximate`) comes over the snapshot and the WebSocket.

## Why

Each card in the card UI must show the session's mean TTFT and output tokens per second, or `-` when unknown. All logic goes in pure functions in `cardModel.ts` (tested with `node:test`); the React component stays thin. The classic UI (`apps/web/src/App.tsx`, `apps/web/src/styles.css`) is frozen and must not be touched.

## What to do

1. `apps/web/src/argo/cardModel.ts`:
   - Import the type `SessionMetrics` from `@agent-monitor/shared` (`import type`, in the existing import).
   - Add exported pure functions, all taking `metrics: unknown` (a malformed value must never throw) and treating anything that is not a plain object (including `null`, an array, a string) as "no metrics":
     - `formatTtft(metrics)`: uses `metrics.ttftMs` when it is a finite number >= 0. Let `ms = Math.round(ttftMs)`: `ms < 1000` gives `${ms} ms`; otherwise let `s = Math.round(ttftMs / 100) / 10`: `s < 10` gives `${s.toFixed(1)} s`, else `${Math.round(ttftMs / 1000)} s`. Examples: 850 -> `850 ms`, 1200 -> `1.2 s`, 12000 -> `12 s`, 9950 -> `10 s`, 999.6 -> `1.0 s`, 0 -> `0 ms`.
     - `formatOutSpeed(metrics)`: uses `metrics.outTokensPerSec` when it is a finite number > 0. Let `v = Math.round(value * 10) / 10`: `v < 100` gives `v.toFixed(1)`, else `String(Math.round(value))`. Examples: 42.3 -> `42.3`, 5 -> `5.0`, 120 -> `120`, 99.96 -> `100`.
     - Both return `-` for a missing, non-finite, negative (or zero speed) or non-number value, and prefix `~` (no space) when `metrics.approximate === true` and a value was found. A missing value never gets a `~`.
     - `metricsHint(metrics)`: `undefined` when there is no plain-object `metrics` or `responses` is not a finite number >= 1; else `Mean of N response(s)` (`1 response`, `3 responses`), and when `approximate === true` append ` Estimated from the transcript's write times.` (separated by a space).
   - `SessionCard` gains `ttft: string; outSpeed: string; metricsHint?: string;`. `buildSessionCards` fills them from `agent.metrics` for agent cards, and orphan approval cards get `ttft: '-'`, `outSpeed: '-'` and no hint. Find every place that builds a `SessionCard` (agent cards and orphan cards).
   - `isAgentRow` accepts `metrics` only when it is `undefined`, `null` or a plain object (use `isNonEmptyObject`, like `metadata`); any other value (array, string, number) makes the row malformed.
2. `apps/web/src/argo/ArgoApp.tsx`: in the `argo-card-meta` list, after the `Active` row and before `Updated`, add `<dt>TTFT</dt><dd title={card.metricsHint}>{card.ttft}</dd>` and `<dt>Out tok/s</dt><dd title={card.metricsHint}>{card.outSpeed}</dd>`. No CSS change.
3. `tests/e2e/ui.e2e.test.ts`: in the existing hook-driven card test (the one asserting the `Running` pill, around line 169) add assertions, using the file's `cardExpr(cwd, ...)` helper, that the card has a `dt` with text `TTFT` and a `dt` with text `Out tok/s`, and that the `dd` right after each (`nextElementSibling`) has text `-`.

## Tests

`apps/web/src/argo/cardModel.test.ts` additions (`node:test`, pure; follow the file's helpers for building agents; each test must fail if its rule is broken):
- `formatTtft`: `850 ms`, `1.2 s`, `12 s`, `9950 -> 10 s`, `0 ms`, `999.6 -> 1.0 s`; `~` prefix with `approximate: true` (`~1.2 s`); `-` for no `ttftMs`, `NaN`, `Infinity`, negative, a string, and for `undefined`, `null`, `[]`, `'x'`, `42` as `metrics`; no `~` on `-`.
- `formatOutSpeed`: `42.3`, `5.0`, `120`, `99.96 -> 100`, `~42.3` when approximate, `-` for 0, negative, `NaN`, missing, and malformed `metrics`.
- `metricsHint`: `1 response`, `3 responses`, the approximate sentence appended, `undefined` for no metrics, `responses` 0, or malformed `metrics`.
- `buildSessionCards` fills `ttft`, `outSpeed` and `metricsHint` from an agent with metrics, gives `-`/`-`/undefined for an agent without, and gives `-`/`-`/undefined to an orphan approval card.
- `applyLiveMessage` keeps `metrics` on an `agent` frame (the row in the snapshot has it), and leaves the snapshot unchanged (same object) for an `agent` frame and for a snapshot frame whose agent has `metrics` as an array or as a string.

## Rules

- Only these files: `apps/web/src/argo/cardModel.ts`, `apps/web/src/argo/cardModel.test.ts`, `apps/web/src/argo/ArgoApp.tsx`, `tests/e2e/ui.e2e.test.ts`.
- Do NOT touch `apps/web/src/App.tsx`, `apps/web/src/styles.css`, `apps/web/src/argo/argo.css`, `api.ts` or anything on the server.
- No new dependencies. Use `import type` for type-only imports. English labels only.

## Verify

```
node_modules/.bin/tsx --test apps/web/src/argo/cardModel.test.ts
npm run test:e2e
npm run typecheck && npm test && npm run test:system && npm run build
```
