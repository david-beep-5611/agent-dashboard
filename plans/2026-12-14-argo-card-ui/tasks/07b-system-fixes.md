# Task 7b: make the system test deterministic, answer 400 for a malformed JSON body

Repository: an npm workspace in TypeScript (Node 22 server in `apps/server`, ESM with `.js` import extensions). Step 7 added `tests/system/harness.ts` and `tests/system/server.system.test.ts` (read both first), which boot the real server. Plan: `plans/2026-12-14-argo-card-ui/plan.md`, step 7. On the host, 8 of 9 tests pass.

## What to do

1. **Deterministic discovery in the harness.** `DiscoveryService` polls every `AGENT_MONITOR_POLL_MS` and `StateStore.markProviderMissing` marks a Claude agent that has no backing process `idle` (and expires its pending approvals). The test's agents come from hooks only, so a poll can turn them idle mid-test; today the tests pass only because real Claude processes happen to run on the host. In `startServer()` set `AGENT_MONITOR_POLL_MS=3600000` (one poll at startup, before any hook is posted) instead of `500`, with a one-line comment saying why. Add one test to `server.system.test.ts` that documents the startup poll does not disturb hook agents: post `UserPromptSubmit`, wait 1.5 s, the agent is still `running`.
2. **400 for malformed JSON.** In `apps/server/src/http/router.ts`, `readJson` calls `JSON.parse` and a `SyntaxError` reaches the generic `catch` that answers 500. Make a body that is not valid JSON, or valid JSON that is not a plain object (e.g. `[]`, `"x"`, `42`, `null`), answer `400` with `{ "error": "invalid JSON body" }` on every route that uses `readJson`. Keep every other error a 500. Smallest change: throw a small exported `BadRequestError` from `readJson` and map it to 400 in the existing `catch`.
3. Add a unit test `apps/server/src/http/readJson.test.ts` only if you export a pure helper for it; otherwise the system test covers it. Extend the hostile-input test in `server.system.test.ts`: non-JSON text, `[]` and `null` bodies each get 400 on `/api/hooks/claude`, and the server still answers `/api/snapshot` afterwards.

## Rules

- Only `tests/system/harness.ts`, `tests/system/server.system.test.ts`, `apps/server/src/http/router.ts` (and the optional unit test). Do not touch other server files, the web app or `package.json`.
- No new dependencies. Use `import type` for type-only imports.
- `node_modules` is not in this checkout and there is no npm registry access, so you cannot run anything. In `result.json`, list `npm run test:system`, `npm test` and `npm run typecheck` with result `not-run`; never claim they pass.
