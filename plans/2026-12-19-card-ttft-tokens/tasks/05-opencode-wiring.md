# Task 05: wire the OpenCode metrics into the session card

Repository: an npm workspace in TypeScript. The server is `apps/server` (Node 22, ESM, relative imports end in `.js`, `node:sqlite`). Plan: `plans/2026-12-19-card-ttft-tokens/plan.md`, step 5 (read Approach 4 and the Tests for `OpenCodeProvider.metrics.test.ts`). Steps 1 to 4 are merged: `AgentStatus.metrics?: SessionMetrics` exists, `OpenCodeMessage` has an optional `response`, and `apps/server/src/providers/opencode/opencodeMetrics.ts` exports `openCodeMetrics(messages: OpenCodeMessage[]): SessionMetrics | undefined`.

## Why

`OpenCodeProvider.buildSessionCard` builds the card of a session bound to a running TUI. The card must carry the session's metrics. The messages are already read once per session change for the task text (`sessionTask`, cached by `time_updated`); the metrics must come from that same single read, so no extra query runs per poll.

## What to do

1. `apps/server/src/providers/opencode/OpenCodeProvider.ts`:
   - Change the `taskCache` value type to `{ task: string | undefined; metrics: SessionMetrics | undefined; timeUpdated: number }` (`import type { SessionMetrics }` from `@agent-monitor/shared`, next to the existing shared type import).
   - Replace `sessionTask(session)` by `sessionDetails(session): { task: string | undefined; metrics: SessionMetrics | undefined }` with the same cache rule (`cached && cached.timeUpdated >= session.time_updated` returns the cached values). On a miss it reads the messages once (`this.getSessionMessages(session.id)`), computes `task` with `latestUserMessageText` and `metrics` with `openCodeMetrics`, stores both and returns them.
   - `buildSessionCard` uses `const details = this.sessionDetails(session)`; `task` is `details.task ?? existing?.task ?? session.title` as before; the card gets `metrics: details.metrics`.
   - `buildPlaceholderCard` is unchanged (a placeholder card has no `metrics` key).
   - Nothing else changes (planning, liveness, `getLiveSessionIds`, history methods).

## Tests

Create `apps/server/src/providers/opencode/OpenCodeProvider.metrics.test.ts`. Copy the setup of `OpenCodeProvider.adversarial.test.ts` in the same folder: a temp dir, a throwaway `$HOME` holding `.local/share/opencode/opencode.db`, a fake `ps` first on `PATH`, `AGENT_MONITOR_WINDOWS_PS=0`, real `sleep` children so `/proc/<pid>/cwd` resolves, the dynamic `import('./OpenCodeProvider.js')`, and cleanup in `after`. Its `seed` helper creates a v2 database (`session_v2`, `session_message`); write your own seed helper in the new test file that can also insert assistant messages with a `data` JSON that has `time` (`created`, `firstToken`, `streamed`, `completed`, ms epoch relative to `Date.now()`), `tokens` (`input`, `output`, `reasoning`, `cache`) and `finish`. Cases:
- A running TUI bound to a v2 session with two assistant messages (for example: created t, firstToken t+2000, streamed t+10000, output 100, reasoning 60; second: created t+20000, firstToken t+21000, streamed t+25000, output 80, reasoning 0) gives a card whose `metrics` equals `{ responses: 2, ttftMs: 1500, outTokensPerSec: <hand-computed>, approximate: false }`.
- After a new assistant message is inserted and the session's `time_updated` is raised, the next `discover()` returns updated metrics (the cache refreshes). With an unchanged `time_updated` the metrics stay the same without a re-read (insert a message without raising `time_updated` and check the card still shows the old numbers).
- A session with no assistant messages has no `metrics` (the key is undefined).
- A subagent (child) session, `parent_id` set, has no card at all.
- A placeholder card (a TUI process with no bound session) has no `metrics`.
- A message without `streamed` and without `firstToken` (an old one) gives no metrics from it, and does not break the others.

## Rules

- Only these files: `apps/server/src/providers/opencode/OpenCodeProvider.ts`, `apps/server/src/providers/opencode/OpenCodeProvider.metrics.test.ts`.
- Do not touch `opencodeStore.ts`, `opencodeMetrics.ts`, `syncHistory.ts` or `apps/web/`. The existing `OpenCodeProvider.adversarial.test.ts` must pass unchanged.
- Tests use a throwaway `$HOME` and never the real OpenCode database. Never run `opencode`.
- No new dependencies. Use `import type` for type-only imports.

## Verify

```
node_modules/.bin/tsx --test apps/server/src/providers/opencode/OpenCodeProvider.metrics.test.ts apps/server/src/providers/opencode/OpenCodeProvider.adversarial.test.ts
npm run typecheck && npm test && npm run test:system && npm run build
```
