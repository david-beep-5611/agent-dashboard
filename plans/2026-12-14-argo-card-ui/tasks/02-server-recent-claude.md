# Task 2: snapshot option for recently finished Claude Code sessions

Repository: an npm workspace in TypeScript. The server is `apps/server` (Node 22, ESM, imports with `.js` extensions); the web app is `apps/web`; shared types are in `packages/shared/src/types.ts`, imported as `@agent-monitor/shared`. Plan: `plans/2026-12-14-argo-card-ui/plan.md`, step 2.

## Why

The new card UI must keep showing a Claude Code session after its turn ends (status `finished`, set by the `Stop` hook) while it waits for the user's next prompt. Today `StateStore.snapshot()` drops every `finished` and `idle` agent. The classic UI must keep its current behaviour, so the new behaviour is opt-in.

## What to do

1. Create `apps/server/src/services/recentFinished.ts`:
   ```ts
   import type { AgentStatus } from '@agent-monitor/shared';
   export const RECENT_FINISHED_MS = 12 * 60 * 60 * 1000;
   export function isRecentFinishedClaude(agent: AgentStatus, nowMs: number): boolean
   ```
   True only when `agent.provider === 'claude'`, `agent.status === 'finished'`, and `Date.parse(agent.finishedAt ?? agent.updatedAt)` is a finite number `>= nowMs - RECENT_FINISHED_MS`.
2. Create `apps/server/src/services/recentFinished.test.ts` (`node:test`, `node:assert/strict`, importing `./recentFinished.js`): true for a Claude `finished` agent finished 1 h ago; false at 13 h ago; uses `updatedAt` when `finishedAt` is missing; false for an unparsable date; false for a Claude `idle` or `running` agent; false for an OpenCode `finished` agent.
3. `apps/server/src/services/StateStore.ts`: add a last parameter `includeRecentFinished = false` to `snapshot(...)`. In the agents pipeline, replace the visibility filter with `isVisibleAgent(agent, this.agents) || (includeRecentFinished && isRecentFinishedClaude(agent, now))`, where `const now = Date.now()` is taken once per call. Change nothing else in the file.
4. `apps/server/src/http/router.ts`: in the `GET /api/snapshot` handler, pass `url.searchParams.get('recent') === '1'` as that new last argument. Change nothing else.
5. `apps/web/src/api.ts`: add a last parameter `includeRecentFinished = false` to `fetchSnapshot`; when true, `params.set('recent', '1')`. Existing callers stay unchanged.
6. `apps/server/tsconfig.json`: add `"exclude": ["src/**/*.test.ts"]` so tests are not compiled into `dist`.
7. Root `package.json`: set the `test` script to `tsx --test 'apps/*/src/**/*.test.ts'` so server tests run too (add the script after the existing ones if it is missing; keep the other scripts as they are).

## Rules

- Only these seven files. Do not touch the WebSocket broadcasts (`index.ts`, `DiscoveryService.ts`, the broadcast in `router.ts`): they keep sending the default snapshot.
- Do not add dependencies.
- Use `import type` for type-only imports.
- `node_modules` is not in this checkout and there is no npm registry access, so you cannot run tests, typecheck or build. Do not try to install anything. In `result.json`, list `npm test`, `npm run typecheck` and `npm run build` with result `not-run`, and never claim they pass.
