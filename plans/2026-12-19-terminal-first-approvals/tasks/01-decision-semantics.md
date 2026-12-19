# Task 01: forwarder and decision semantics

Repository: an npm workspace in TypeScript. The server is `apps/server` (Node 22, ESM, relative imports end in `.js`). Plan: `plans/2026-12-19-terminal-first-approvals/plan.md`, step 1 (read Goal, Approach item 1 and Context). This is the first step; nothing of the plan exists yet.

## Why

The dashboard must be complementary: the terminal works exactly as if the dashboard were not running.

Today two things break that:
- `claudePermissionDecision` in `apps/server/src/http/router.ts` answers both `rejected` and `expired` with `deny` plus `interrupt: true`, which stops Claude.
- `scripts/agent-hook-forwarder.mjs` exits 1 on a 5xx response.

The decisions are:
- **Q3:** any dashboard close or failure leaves no decision (exit 0, empty stdout), never a deny.
- **Q4:** Reject works exactly like Esc in the terminal: a deny of that one call, without `interrupt`.

## What to do

1. `scripts/agent-hook-forwarder.mjs`: when `provider === 'claude'` and the response status is 5xx, exit 0 with nothing on stdout. For `grok` and `codex`, keep `process.exit(1)` on 5xx exactly as today. Change nothing else in the file.
2. Create `apps/server/src/http/claudeDecision.ts`:
   ```ts
   import type { ApprovalRequest } from '@agent-monitor/shared';
   export function claudeHookResponse(approval: ApprovalRequest | undefined): Record<string, unknown>;
   ```
   - `status === 'approved'` returns `{ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } }`.
   - `status === 'rejected'` returns `{ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: 'Rejected in Agent Monitor' } } }`, with no `interrupt` key at all.
   - Every other case (`expired`, `pending`, any unknown status, `undefined`) returns `{ ok: true }`. The forwarder prints only bodies that have `hookSpecificOutput` or `decision`, so this means no decision. Put that reason in a one-line comment.
3. `apps/server/src/http/router.ts`:
   - In the hook endpoint, answer Claude with `claudeHookResponse(approval)`.
   - Delete `claudePermissionDecision`. Keep `grokPermissionDecision` and the Grok path byte for byte as they are.
   - Keep `toDecisionStatus` only if Grok still uses it.
   - Change nothing else (no change to `waitForApproval`, `expireOnClose` or the approvals endpoint).
4. `tests/system/approval-timeout.system.test.ts`:
   - Change the test "a positive Claude timeout still denies with the timeout message". Rename it to say that a positive Claude timeout gives no decision. It now asserts status 200 and that the body has no `hookSpecificOutput` key.
   - In the reject test, also assert that `decision` has no `interrupt` key.
   - Leave the Grok tests unchanged.
5. The E1 harness (new files, all under `tests/e2e/`):
   - `stack.ts`: `export async function startStack(env?: Record<string, string>): Promise<Stack>`. It boots the server (`startServer(env)` from `tests/system/harness.ts`), Vite on a free port with `VITE_API_BASE` pointing at the server, and Firefox (`launchFirefox` from `bidi.ts`). Copy the setup from `tests/e2e/ui.e2e.test.ts`, which stays unchanged.
     - `Stack` exposes `server` (the `RunningServer`), `webBase`, `browser`, `restartServer?` (only if you need it) and `stop()`. `stop()` closes Firefox, Vite and the server, and never throws.
   - `forwarder.ts`: `export function runForwarder(endpoint: string, payload: Record<string, unknown>): { done: Promise<{ code: number | null; stdout: string; stderr: string }>; kill(signal?: NodeJS.Signals): void }`.
     - It spawns `process.execPath` with `[<repo>/scripts/agent-hook-forwarder.mjs, 'claude', endpoint]` and writes `JSON.stringify(payload)` to stdin.
     - The env is `process.env` without `GROK_HOOK_EVENT` and without `AGENT_MONITOR_TOKEN`.
   - `claudeFixtures.ts`: hand-written payload builders with no real content.
     - `permissionRequest({ sessionId, cwd, toolName?, toolInput?, agentId?, agentType? })` returns `hook_event_name: 'PermissionRequest'`, `session_id`, `transcript_path` (a path under the OS temp dir that does not need to exist), `cwd`, `prompt_id`, `permission_mode: 'default'`, `tool_name` (default `Bash`), `tool_input` (default `{ command: 'echo e1', description: 'e1' }`) and `permission_suggestions: []`. It adds `agent_id` and `agent_type` only when given.
     - `userPromptSubmit({ sessionId, cwd, prompt })`, with the same base keys.
6. `tests/e2e/approvals.e2e.test.ts`. Each test uses its own `session_id` and a unique `cwd`, and finds its card by `.argo-card-location[title=<cwd>]`, the way `ui.e2e.test.ts` does. One `startStack()` per file, in `before`/`after`. Cases:
   - (a) A `UserPromptSubmit`, then a held `PermissionRequest` through `runForwarder`. Click Approve on the card. The forwarder exits 0, and its stdout parses to `decision.behavior === 'allow'`.
   - (b) The same, but click Reject. stdout gives `behavior === 'deny'`, `message === 'Rejected in Agent Monitor'`, and no `interrupt` key.
   - (c) The same up to a pending card. Then stop the server (a separate server from the shared stack, or a restart, but the other tests must keep working). The forwarder exits 0 with empty stdout.
   - (d) Point `runForwarder` at a test-local `node:http` stub that answers 503 after about 200 ms. Exit 0, empty stdout.
   - (e) Point it at a free port with nothing listening (`freePort()` from the harness). Exit 0, empty stdout.

## Tests

Seams:
- `claudeHookResponse` (unit).
- The hook HTTP endpoint (system test).
- The forwarder CLI plus the card UI through Firefox (E1).

Unit cases in `apps/server/src/http/claudeDecision.test.ts` (`node:test`, `node:assert/strict`). Expected values come from the decisions above, not from the code:
- approved gives allow;
- rejected gives deny with the exact message and no `interrupt` key;
- expired, pending and `undefined` each give `{ ok: true }` with no `hookSpecificOutput`.

## Rules

- Touch only these files:
  - `scripts/agent-hook-forwarder.mjs`
  - `apps/server/src/http/claudeDecision.ts`
  - `apps/server/src/http/claudeDecision.test.ts`
  - `apps/server/src/http/router.ts`
  - `tests/system/approval-timeout.system.test.ts`
  - `tests/e2e/stack.ts`
  - `tests/e2e/forwarder.ts`
  - `tests/e2e/claudeFixtures.ts`
  - `tests/e2e/approvals.e2e.test.ts`
- Do not touch the classic UI (`apps/web/src/App.tsx`, `apps/web/src/styles.css`), `tests/e2e/ui.e2e.test.ts`, `tests/system/harness.ts`, or any Grok or Codex behaviour.
- No new dependencies. Use `import type` for type-only imports.
- Follow `AGENTS.md`, Machine safety: tests use the harness's temp data dir with discovery off. Never run `npm run hooks:install`, and never touch `~/.claude`.
- Work test-first: write each failing test, see it fail for the expected reason, then change the code.

## Verify

- `node_modules/.bin/tsx --test apps/server/src/http/claudeDecision.test.ts`
- `npm run test:system`
- `npm run test:e2e`
- `npm run typecheck && npm test && npm run test:system && npm run build`
