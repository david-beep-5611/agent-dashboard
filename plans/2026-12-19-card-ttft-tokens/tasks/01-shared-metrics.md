# Task 01: shared metrics type and arithmetic

Repository: an npm workspace in TypeScript. The server is `apps/server` (Node 22, ESM, relative imports end in `.js`). Plan: `plans/2026-12-19-card-ttft-tokens/plan.md`, step 1 (read Assumptions 1 and 4 and Approach 1 and 2).

## Why

Each agent card will show the mean TTFT and the output tokens per second of its session. Both CLI adapters (Claude Code, OpenCode) turn their logs into response samples, and one shared pure module must turn samples into the numbers, so the definitions live in one place.

## What to do

1. `packages/shared/src/types.ts`: add, next to `AgentStatus`:
   ```ts
   export interface SessionMetrics {
     responses: number;          // samples that contributed to at least one value
     ttftMs?: number;            // mean TTFT, whole ms
     outTokensPerSec?: number;   // total output tokens / total generation time, one decimal
     approximate: boolean;       // true: the web shows the values with a `~` prefix
   }
   ```
   and add `metrics?: SessionMetrics;` as the last field of `AgentStatus`. Change nothing else in the file.
2. Create `apps/server/src/util/responseMetrics.ts` (pure, no I/O, no imports except `import type { SessionMetrics } from '@agent-monitor/shared'`; copy the import style of another file in `apps/server/src/util/` or `apps/server/src/services/`):
   ```ts
   export interface ResponseSample { ttftMs?: number; genMs?: number; outputTokens?: number }
   export interface ResponseTotals {
     samples: number;        // samples that added to ttft or speed
     ttftCount: number; ttftSumMs: number;
     speedTokens: number; speedMs: number;
   }
   export function emptyTotals(): ResponseTotals;
   export function addSample(totals: ResponseTotals, sample: ResponseSample): void;   // mutates totals
   export function metricsFromTotals(totals: ResponseTotals, approximate: boolean): SessionMetrics | undefined;
   ```
   Rules:
   - A TTFT counts when `ttftMs` is a finite number >= 0: `ttftCount += 1`, `ttftSumMs += ttftMs`.
   - A speed sample counts when `genMs` and `outputTokens` are both finite numbers, `genMs > 0` and `outputTokens > 0`: `speedTokens += outputTokens`, `speedMs += genMs`. The TTFT part and the speed part of one sample are independent (a sample may add to one, both or neither).
   - `samples` increases by 1 when the sample added to at least one of the two.
   - `metricsFromTotals` returns `undefined` when `samples === 0`. Otherwise `{ responses: samples, approximate, ttftMs?: Math.round(ttftSumMs / ttftCount) when ttftCount > 0, outTokensPerSec?: speedTokens / speedMs * 1000 rounded to one decimal when speedMs > 0 }`. A value that does not exist is an absent key (not `undefined`-valued, not `null`).
   - Never return `NaN` or `Infinity`: if the result of a division is not finite, omit that value.

## Tests

Create `apps/server/src/util/responseMetrics.test.ts` with `node:test` and `node:assert/strict` (look at `apps/server/src/util/approvalTimeout.test.ts` for the style). Cover, each as its own test:
- No sample gives `undefined`.
- One sample with all three fields (ttft 4000, genMs 9000, 120 tokens): `ttftMs` 4000, `outTokensPerSec` 13.3, `responses` 1, `approximate` as passed.
- Token-weighted speed: samples (100 tokens, 1000 ms) and (100 tokens, 4000 ms) give 40 tok/s, not the mean of 100 and 25. Mean TTFT of two samples (1000, 2000) is 1500.
- A sample with only `ttftMs` gives a TTFT and no `outTokensPerSec` key; a sample with only `genMs` and `outputTokens` gives the speed and no `ttftMs` key.
- `genMs` 0 or negative, `outputTokens` 0 or negative, `NaN`, `Infinity`, `-Infinity`, a negative `ttftMs` and a non-number (cast with `as unknown as number`) are ignored; a sample with nothing usable does not raise `responses` and a totals object with only such samples gives `undefined`.
- `ttftMs` 0 counts (a zero is a value).
- Rounding: mean TTFT 1000.5 rounds to whole ms; speed rounds to one decimal.
- A huge value (for example `Number.MAX_VALUE` tokens with genMs 1) does not give `Infinity` in the result.
- `addSample` mutates the given totals, and two separate `emptyTotals()` objects do not share state.
Each test must fail if the rule it names is broken.

## Rules

- Only these files: `packages/shared/src/types.ts`, `apps/server/src/util/responseMetrics.ts`, `apps/server/src/util/responseMetrics.test.ts`.
- Do not touch `apps/web/src/App.tsx` or `apps/web/src/styles.css`. The type change is additive so every other file keeps compiling.
- No new dependencies. Use `import type` for type-only imports.

## Verify

```
node_modules/.bin/tsx --test apps/server/src/util/responseMetrics.test.ts
npm run typecheck && npm test && npm run test:system && npm run build
```
