# Task 04: OpenCode response timing in the store, and the metrics function

Repository: an npm workspace in TypeScript. The server is `apps/server` (Node 22, ESM, relative imports end in `.js`, `node:sqlite`). Plan: `plans/2026-12-19-card-ttft-tokens/plan.md`, step 4 (read Assumptions 3 and 4, Approach 4, the Tests for `opencodeStore.test.ts` additions and `opencodeMetrics.test.ts`, and the Step 0 notes in `status.md`). Steps 1 to 3 are merged: `apps/server/src/util/responseMetrics.ts` exports `emptyTotals`, `addSample`, `metricsFromTotals`, and `SessionMetrics` is in `@agent-monitor/shared`.

## Why

An OpenCode v2 assistant message stores `data.time.created` (request dispatch), optionally `firstToken`, `streamed` and `completed` (13-digit ms epoch numbers, verified on the real database), and `data.tokens` with `output` and `reasoning` (separate counts). Step 0 showed: one assistant message is one step (`finish: 'tool-calls'` on most), `firstToken` exists only in the newest messages, `streamed` is missing on a few, and `data.error` marks failed steps. The store must expose these times and tokens, and a pure function must turn the messages of a session into `SessionMetrics`.

## What to do

1. `apps/server/src/providers/opencode/opencodeStore.ts`:
   - Add to `OpenCodeMessage` an optional field (no existing field changes):
     ```ts
     // v2 assistant messages only: request timing (ms epoch) and token counts of the step.
     response?: {
       startedAt?: number; firstTokenAt?: number; streamedAt?: number; completedAt?: number;
       outputTokens?: number; reasoningTokens?: number; failed?: boolean;
     };
     ```
   - In `mapV2Message`, for `assistant` rows only, fill `response` from `data.time.created`, `.firstToken`, `.streamed`, `.completed` and `data.tokens.output`, `.reasoning`, and `data.error`:
     - a time is taken when it is a finite number > 0 (ms, as is) or a string that `Date.parse` turns into a finite number (ISO date, converted to ms); anything else leaves it undefined;
     - a token count is taken when it is a finite number >= 0;
     - `failed` is `true` when `data.error` is neither `undefined` nor `null`, or `data.finish === 'error'`; otherwise leave it undefined.
     - Set `response` only when at least one of its fields is defined (otherwise the message has no `response` key at all). Leave the existing `completed` field exactly as it is.
   - Do not change the legacy adapter, `mapV2Message` for `user` rows, or anything else.
2. Create `apps/server/src/providers/opencode/opencodeMetrics.ts`:
   ```ts
   export function openCodeMetrics(messages: OpenCodeMessage[]): SessionMetrics | undefined;
   ```
   (`import type { OpenCodeMessage }` from `./opencodeStore.js`; use `emptyTotals`, `addSample`, `metricsFromTotals` from `../../util/responseMetrics.js`.) For each message with `role === 'assistant'` and a `response` that is not `failed` and has a `startedAt`:
   - `ttftMs = firstTokenAt - startedAt` when `firstTokenAt` is defined and `>= startedAt`, else no TTFT.
   - A speed sample only when `streamedAt` is defined and `> startedAt` and at least one of `outputTokens` or `reasoningTokens` is defined: `genMs = streamedAt - startedAt`, `outputTokens = (outputTokens ?? 0) + (reasoningTokens ?? 0)`. A message with only `completedAt` gets no speed sample (`completed` can include tool settlement).
   - Pass `{ ttftMs, genMs, outputTokens }` (omitting what is not available) to `addSample`.
   Return `metricsFromTotals(totals, false)`.

## Tests

Use `node:test` and `node:assert/strict`.

- `opencodeStore.test.ts` (add tests; keep the existing ones unchanged; use the file's own v2 helpers `inMemoryDb`, `createV2Schema`, `insertV2Message`):
  - `response` is filled from `data.time` and `data.tokens` for numeric ms times, and for ISO string times converted to ms.
  - Missing fields stay undefined; an assistant row with none of the fields has no `response` key; `response.failed` is true for `data.error` set and for `finish: 'error'`, undefined otherwise.
  - A negative, zero, `NaN`-like string, boolean or object time and a negative or non-number token count are ignored.
  - The legacy adapter's messages have no `response`; a v2 `user` message has no `response`.
  - The existing `completed` value and `content` of the same messages are unchanged.
- `opencodeMetrics.test.ts` (pure, hand-built `OpenCodeMessage` arrays). Each test must fail if the rule it names is broken:
  - TTFT and speed from `firstTokenAt`, `streamedAt`, `startedAt`: startedAt 1000, firstTokenAt 3000, streamedAt 11000, output 100, reasoning 60 gives `ttftMs` 2000 and `outTokensPerSec` 20 (160 tokens over 10 s), `responses` 1, `approximate` false.
  - Reasoning tokens are added: the same message with reasoning 0 gives 10.
  - Two messages with different rates give the token-weighted speed, and the mean TTFT.
  - A message without `streamedAt` (only `completedAt`) gives a TTFT but no `outTokensPerSec`; a message without `firstTokenAt` gives a speed but no `ttftMs`.
  - A `failed` message, a message without `startedAt`, and a message with only a `startedAt` give no sample; `firstTokenAt` before `startedAt` drops the TTFT only; `streamedAt` not after `startedAt` drops the speed only.
  - User messages and assistant messages without `response` are ignored; an empty list gives `undefined`.
- The existing `opencodeStore.test.ts`, `opencodeStore.adversarial.test.ts` and `syncHistory.test.ts` must pass unchanged.

## Rules

- Only these files: `apps/server/src/providers/opencode/opencodeStore.ts`, `apps/server/src/providers/opencode/opencodeStore.test.ts`, `apps/server/src/providers/opencode/opencodeMetrics.ts`, `apps/server/src/providers/opencode/opencodeMetrics.test.ts`.
- Do not touch `OpenCodeProvider.ts`, `syncHistory.ts`, `responseMetrics.ts` or anything under `apps/web/`.
- No new dependencies. Use `import type` for type-only imports. Never read the real OpenCode database: tests use in-memory fixtures.

## Verify

```
node_modules/.bin/tsx --test apps/server/src/providers/opencode/opencodeStore.test.ts apps/server/src/providers/opencode/opencodeMetrics.test.ts apps/server/src/providers/opencode/syncHistory.test.ts
npm run typecheck && npm test && npm run test:system && npm run build
```
