# Task 6: system test with a seeded OpenCode v2 database

Repository: an npm workspace in TypeScript. Plan: `plans/2026-12-19-opencode-v2/plan.md`, step 6. The server reads OpenCode from `$HOME/.local/share/opencode/opencode.db` (`apps/server/src/providers/opencode/OpenCodeProvider.ts`), through the store seam in `opencodeStore.ts` (v2 tables `session_v2`, `session_message`, `session_part`). `DiscoveryService.poll()` runs `syncOpenCodeHistory` after each OpenCode `discover()`.

## Why

Unit tests cover the store, the planner and the history sync separately. This test proves the real wiring: `HOME` resolves the database path, the discovery poll runs the sync, and the HTTP snapshot shows the result.

## What to do

1. `tests/system/harness.ts`:
   - Change the signature to `startServer(options: { env?: Record<string, string>; seedHome?: (homeDir: string) => void | Promise<void> } = {})`.
   - Call `await options.seedHome?.(homeDir)` after the home dir is created and before the server is spawned.
   - Spread `options.env` last into the child env, so it can override `AGENT_MONITOR_DISCOVERY` and `AGENT_MONITOR_POLL_MS`.
   - Existing callers pass nothing and behave exactly as today. Change nothing else.
2. Create `tests/system/opencode-v2.system.test.ts` (`node:test`, `node:assert/strict`, `DatabaseSync` from `node:sqlite`, helpers from `./harness.js`):
   - `seedHome` creates `<home>/.local/share/opencode/opencode.db` (mkdir recursive) and writes the v2 tables with the columns `opencodeStore.ts` reads (copy the v2 fixture schema from `apps/server/src/providers/opencode/opencodeStore.test.ts`). Close the database before returning.
   - Seed, with times within the last hour (relative to `Date.now()`), all sessions idle (`time_busy` < `time_idle`, `idle_outcome` `succeeded`):
     - Parent session A (`directory` a non-existent path such as `/nonexistent/opencode-v2-a`): one turn = user (`data.text` "task A"), assistant with `content: [{type:'reasoning',text:'r'},{type:'text',text:'result A'}]` and `time.completed`, then an `idle` message.
     - Parent session B (another non-existent directory): one turn = user "task B", assistant with only a `tool` entry in `content` and `time.completed` (no text anywhere), then `idle`.
     - Subagent session C (`parent_id` = A's id): one completed turn "task C" / "result C".
   - Start with `env: { AGENT_MONITOR_DISCOVERY: '1', AGENT_MONITOR_POLL_MS: '200' }`. Stop the server in `after`/`finally`.
   - `waitFor` (timeout 15 s) until `snapshot(baseUrl, 'provider=opencode')` has history rows for both A and B (match on `providerInstanceId`). Read the snapshot type in `packages/shared/src/types.ts` to find the history field.
   - Assert: A's row has task "task A", `resultSummary` "result A", `finalStatus` `finished`; B's row has task "task B" and no `resultSummary`; there is exactly one row each for A and B; no row and no agent card has C's id as `providerInstanceId`.
   - Do not assert anything about live agent cards for A or B: discovery lists the host's real processes, so real OpenCode processes on the machine may add cards.
3. Make sure `npm run test:system` still passes (existing system tests included).

## Rules

- Only `tests/system/harness.ts` and `tests/system/opencode-v2.system.test.ts`. No server code changes. If the test fails because of a server bug, stop and report it instead of changing server code.
- Do not add dependencies. Use `import type` for type-only imports.
- Run `npm run test:system` and `npm run typecheck`.
