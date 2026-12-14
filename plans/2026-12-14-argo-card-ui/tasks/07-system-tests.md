# Task 7: black-box system test of the server (HTTP, hooks, WebSocket, approvals)

Repository: an npm workspace in TypeScript. The server is `apps/server` (Node 22, ESM, `.js` import extensions); entry `apps/server/src/index.ts`, config `apps/server/src/config.ts`, routes `apps/server/src/http/router.ts`, state `apps/server/src/services/StateStore.ts`. Shared types: `packages/shared/src/types.ts` (`@agent-monitor/shared`). Plan: `plans/2026-12-14-argo-card-ui/plan.md`; step 2 added `GET /api/snapshot?recent=1` (Claude Code sessions finished in the last 12 h). Read those files before writing the test.

## Why

Unit tests cover pure functions only. This test boots the **real server process** and drives it only through its public interfaces (HTTP and WebSocket), the way Claude Code's hooks and the web UI do.

## What to do

1. Create `tests/system/harness.ts` (reused later by an e2e test), exporting:
   - `freePort(): Promise<number>` — listen on port 0 with `node:net`, read the port, close.
   - `startServer(): Promise<{ port: number; baseUrl: string; stop(): Promise<void> }>` — spawn `node_modules/.bin/tsx apps/server/src/index.ts` (absolute paths from the repo root, found from `import.meta.url`) with:
     - `cwd`: a new temp dir (`fs.mkdtemp(os.tmpdir()/agent-monitor-sys-)`), so the config never loads the repo's `.env` (it loads `.env` from cwd);
     - `env`: only `PATH`, plus `HOME=<temp dir>/home` (created; isolates `~/.claude`, `~/.local/share/opencode`, `~/.grok`), `AGENT_MONITOR_HOST=127.0.0.1`, `AGENT_MONITOR_PORT=<freePort()>`, `AGENT_MONITOR_DATA_DIR=<temp dir>/data`, `AGENT_MONITOR_WINDOWS_PS=0`, `AGENT_MONITOR_POLL_MS=500`. No `AGENT_MONITOR_TOKEN`.
     - Wait until `GET /api/snapshot` answers 200 (poll every 100 ms, fail after 20 s and include the child's captured stdout/stderr in the error).
     - `stop()` kills the child (SIGTERM, then SIGKILL after 3 s), waits for exit, removes the temp dir.
   - `postHook(baseUrl, body: Record<string, unknown>): Promise<Response>` — `POST /api/hooks/claude` with a JSON body.
   - `snapshot(baseUrl, query = ''): Promise<DashboardSnapshot>`.
   - `openWs(baseUrl): Promise<{ messages: WsMessage[]; next(pred, timeoutMs?): Promise<WsMessage>; close(): void }>` using Node 22's global `WebSocket` on `/ws`.
   - `waitFor<T>(fn: () => Promise<T | undefined>, timeoutMs = 5000): Promise<T>` polling every 50 ms.
   - Never assume the snapshot holds only test agents: discovery still scans real processes on the host. Every test uses its own random `session_id` (`crypto.randomUUID()`) and looks agents up by it.
2. Create `tests/system/server.system.test.ts` (`node:test`, `node:assert/strict`). One server for the whole file (`before`/`after`). Claude hook bodies look like Claude Code's hook JSON: `{ session_id, hook_event_name, cwd, transcript_path, ... }` plus event-specific fields (`prompt` for `UserPromptSubmit`; `tool_name`, `tool_input` for `PreToolUse`/`PermissionRequest`; `notification_type`, `message` for `Notification`). Read `StateStore.ts` (the hook-name mapping and how the agent id, `cwd`, task and tool are taken from the body) and make the bodies match it exactly. Find the agent by `providerInstanceId === session_id` (check in `StateStore.ts` which field holds the session id and use that). Cover:
   - **Lifecycle:** `UserPromptSubmit` → agent `running` with the prompt as task; `PreToolUse` (`tool_name: 'Bash'`) → `currentTool` is `Bash`; `Stop` → `finished`.
   - **Recent option (step 2):** after `Stop`, `/api/snapshot` does not list the agent; `/api/snapshot?recent=1` lists it with status `finished`; `?recent=0`, `?recent=true` and `?recent=` do not.
   - **WebSocket:** the first frame after connect is `type: 'snapshot'`; a `UserPromptSubmit` for a new session produces an `agent` frame for it; WebSocket snapshots never contain a `finished` agent (the default rule).
   - **Approve:** a `PermissionRequest` (`tool_name: 'Bash'`, `tool_input: { command: 'ls' }`) is posted *without awaiting* (the server holds that request open); wait until `/api/snapshot` lists a pending approval for the agent and the agent is `waiting_approval`; `POST /api/approvals/<id>/approve` returns the approval with status `approved`; the held hook response then resolves with JSON whose `hookSpecificOutput.decision.behavior` is `allow`; a WebSocket `approval` frame with status `approved` arrives.
   - **Reject:** same, with `/reject` → `behavior: 'deny'`.
   - **Question:** a `PermissionRequest` with `tool_name: 'AskUserQuestion'` → agent `waiting_input` and **no** approval for it (it must not block: await the response with a 5 s limit).
   - **Notification:** `notification_type: 'agent_needs_input'` → `waiting_input`.
   - **Errors and hostile input:** `POST /api/approvals/<random uuid>/approve` → 404; a hook body that is not JSON → a 4xx, and the server still answers `/api/snapshot` afterwards; a request with header `Host: evil.example` to `/api/snapshot` is refused (not 200) — DNS-rebinding guard; a session id and prompt with HTML/script text (`<img src=x onerror=alert(1)>`) round-trip as plain strings in JSON.
   - **Concurrency:** 20 sessions posting `UserPromptSubmit` concurrently all appear, with distinct ids and names.
   - Each test has a timeout (`{ timeout: 20000 }`). Clean up held hook requests (approve/reject them, or abort with an `AbortController`) so the process exits.
3. Root `package.json`: add `"test:system": "tsx --test 'tests/system/**/*.test.ts'"`. Keep `"test"` as it is (unit tests only).
4. Root `tsconfig` handling: the test files are run by `tsx` only; do not add them to any existing tsconfig.

## Rules

- Only these files: `tests/system/harness.ts`, `tests/system/server.system.test.ts`, root `package.json` (one script). Do not change server or web code; if the server behaves differently from this spec, write the test for the spec and say so in `result.json`.
- No new dependencies. Use `import type` for type-only imports.
- `node_modules` is not in this checkout and there is no npm registry access, so you cannot run anything. Do not try to install anything. In `result.json`, list `npm run test:system` and `npm test` with result `not-run`, and never claim they pass.
