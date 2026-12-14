# Task 7c: opt-in switch to turn provider discovery off (for the system and e2e harness)

Repository: an npm workspace in TypeScript (Node 22 server in `apps/server`, ESM with `.js` import extensions). Read `apps/server/src/config.ts`, `apps/server/src/index.ts`, `apps/server/src/services/DiscoveryService.ts`, `tests/system/harness.ts` and `tests/system/server.system.test.ts` first. Plan: `plans/2026-12-14-argo-card-ui/plan.md`, step 7.

## Why

The system test boots the real server and feeds it Claude hooks for sessions with no backing process. `DiscoveryService.start()` runs `void this.poll()` once at startup without awaiting it; that poll shells out (`ps`, `claude agents --json --all`) and often finishes **after** the test has posted its hooks. `StateStore.markProviderMissing` then marks those hook-only agents `idle` and expires their approvals, so the test "startup discovery poll leaves hook-only agents running" fails on the host. Raising `AGENT_MONITOR_POLL_MS` cannot fix this race.

## What to do

1. `apps/server/src/config.ts`: add `discovery: process.env.AGENT_MONITOR_DISCOVERY !== '0'` to `serverConfig` (default on; only the exact value `0` turns it off).
2. `apps/server/src/services/DiscoveryService.ts`: in `start()`, when `serverConfig.discovery` is false, do not run the provider poll (neither the startup call nor the interval). Keep the history cleanup exactly as it is. Change nothing else.
3. `.env.example`: add `AGENT_MONITOR_DISCOVERY=1` with a one-line comment (`0` turns off process/provider discovery; hooks still work; used by the system and e2e tests). Keep the file's style.
4. `tests/system/harness.ts`: in `startServer()` set `AGENT_MONITOR_DISCOVERY: '0'` (keep the poll setting or drop it, your choice) and update the comment to explain the startup race above.
5. `tests/system/server.system.test.ts`: rename the test "startup discovery poll leaves hook-only agents running" to "with discovery off, hook-only agents stay running" and keep its assertion (still `running` after 1.5 s).

## Rules

- Only these five files. No new dependencies. Use `import type` for type-only imports.
- `node_modules` is not in this checkout and there is no npm registry access, so you cannot run anything. In `result.json`, list `npm run test:system`, `npm test` and `npm run typecheck` with result `not-run`; never claim they pass.
