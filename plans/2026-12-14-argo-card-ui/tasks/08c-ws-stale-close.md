# Task 8c: a closed WebSocket connection must not report "offline" after cleanup (flaky e2e root cause)

Repository: an npm workspace in TypeScript, web app in `apps/web` (React 19, StrictMode in `main.tsx`). Read `apps/web/src/api.ts` (`connectWs`), `apps/web/src/argo/ArgoApp.tsx` (uses `connectWs(onMessage, setConnected)` in an effect and returns its cleanup), `tests/e2e/ui.e2e.test.ts`. Plan: `plans/2026-12-14-argo-card-ui/plan.md`, step 8.

## Root cause (found on the host)

`npm run test:e2e` fails 1 of 8 in 2 of 3 runs: the first test waits for `.argo-live` and the badge stays `Offline` for 10 s although the server is up. In development React StrictMode runs every effect twice: mount → cleanup → mount. `connectWs` call 1 opens socket A; its cleanup sets `closed = true` and calls `A.close()`; call 2 opens socket B, whose `onopen` reports `onStatus(true)`. A's `close` event is delivered **later** and A's `onclose` still calls `onStatus(false)` (it only checks `closed` before scheduling a retry). B stays open, so nothing sets the status back: the UI shows Offline while live. The same applies to A's late `onerror`, `onopen` and `onmessage`. This also affects the classic UI, which uses the same `connectWs`.

## What to do

1. New `apps/web/src/wsConnection.ts` (pure, no `import.meta`, no `window`), exporting:
   ```ts
   export interface WsLike { onopen: ((ev: unknown) => void) | null; onclose: ((ev: unknown) => void) | null; onerror: ((ev: unknown) => void) | null; onmessage: ((ev: { data: unknown }) => void) | null; close(): void }
   export interface WsDeps { create(url: string): WsLike; setTimeout(fn: () => void, ms: number): number; clearTimeout(id: number): void }
   export function openLiveConnection(url: string, deps: WsDeps, onMessage: (message: WsMessage) => void, onStatus: (connected: boolean) => void, retryMs = 1500): () => void
   ```
   Same behaviour as today's `connectWs` (connect, report open/close/error, parse JSON frames and ignore malformed ones, retry after `retryMs` on close), except: once the returned cleanup has run, **no** handler of any socket created by this call may call `onStatus` or `onMessage`, and no retry may be scheduled or fire. Also ignore events from a socket that is no longer the current one. Cleanup clears a pending retry and closes the current socket.
2. `apps/web/src/api.ts`: `connectWs` keeps its signature and builds the URL exactly as now, then delegates to `openLiveConnection` with deps `{ create: (u) => new WebSocket(u), setTimeout: (f, ms) => window.setTimeout(f, ms), clearTimeout: (id) => window.clearTimeout(id) }`.
3. New `apps/web/src/wsConnection.test.ts` (`node:test`, `node:assert/strict`) with a fake socket class and fake timers. Cover: open → `onStatus(true)`; a frame → `onMessage`; a malformed frame is ignored; close → `onStatus(false)` and one retry after `retryMs` creating a new socket; **regression**: connection 1 created, cleanup run, connection 2 opens (`true`), then connection 1's socket fires `close` and `error` late → the recorded statuses end with `true` (no `false` after cleanup) and no retry is scheduled by connection 1; a late `message` on a cleaned-up socket is not delivered; cleanup during a pending retry cancels it.
4. `tests/e2e/ui.e2e.test.ts`: in `after`, call `server.stop()` as `await server.stop().catch(() => {})` (the last test already stops it; review finding).

## Rules

- Only `apps/web/src/wsConnection.ts`, `apps/web/src/wsConnection.test.ts`, `apps/web/src/api.ts` (`connectWs` only) and `tests/e2e/ui.e2e.test.ts` (`after` only). No new dependencies. Use `import type` for type-only imports.
- `node_modules` is not in this checkout and there is no npm registry or browser access, so you cannot run anything. In `result.json`, list `npm test`, `npm run typecheck` and `npm run test:e2e` with result `not-run`; never claim they pass.
