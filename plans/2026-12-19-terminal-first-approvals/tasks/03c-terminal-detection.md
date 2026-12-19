# Task 03c: terminal-answer detection and release

Repository: an npm workspace in TypeScript. Server: `apps/server` (Node 22, ESM, relative imports end in `.js`). Plan: `plans/2026-12-19-terminal-first-approvals/plan.md`, step 3c (read Goal, Assumptions 1 to 5, Approach items 4 and 5, Tests and Open question 1). Steps 1, 2, 3a, 3b and 4 are merged. You use these:
- `claudeHookResponse` (`apps/server/src/http/claudeDecision.ts`): sends a decision only for `approved` or `rejected` rows answered by the dashboard. A `terminal` outcome, `expired` and `answered_in_terminal` give no decision.
- `ApprovalRequest` has `subagentId?`, `subagentType?`, `resolvedBy?` and the status `answered_in_terminal`. `Database.getApproval(id)` returns a row of any status. `StateStore.resolveApproval(id, status, resolvedBy?)` is pending-only.
- `subagentOf`, `approvalKey` and `sameToolCall` in `apps/server/src/util/claudeApproval.ts`, and `isUserRejectedCall(transcriptPath, { sessionId, subagentId?, toolName, toolInput })` in `apps/server/src/util/claudeTranscript.ts`.
- `StateStore.applyClaudeWaitingRule` keeps a card `waiting_approval` while it has pending rows. It is skipped for Claude `finished` and `error` events.

## Why

With the dashboard running, the terminal prompt stays open and the hook is held. When the user answers in the terminal, the dashboard row must leave the card at once and the held hook must be released with no decision, instead of waiting for a click that Claude would ignore (issue #1 part 2). The terminal is master: its answer is never overwritten.

## What to do

Decisions (the orchestrator has settled them):
- Open question 1b: **yes, bound to the current turn.** Only expired rows created at or after the session's last `UserPromptSubmit` (`findLatestTaskStart(agentId, event.ts)`, which already includes the event being applied) can be upgraded. If there is no such event, there is no time bound, and only the limit of 50 applies.
- `SessionEnd` closes every pending row of the session (main and subagents) as `answered_in_terminal`.

1. New `apps/server/src/services/terminalAnswers.ts` (pure, no store or database access):
   ```ts
   import type { ApprovalRequest } from '@agent-monitor/shared';
   export function planTerminalAnswers(input: {
     hookEvent: string; subagentId?: string; toolName?: string; toolInput?: unknown;
     pending: ApprovalRequest[];      // the session's open Claude rows
     expired: ApprovalRequest[];      // upgrade candidates, already bounded by the caller
     isUserRejected: (approval: ApprovalRequest) => boolean;
   }): Array<{ id: string; status: 'approved' | 'rejected' | 'answered_in_terminal' }>;
   ```
   Rules, applied in this order. Each row id appears at most once in the result. A row taken by an earlier rule is skipped by the later ones.
   - **Rule 1.** Every pending or expired row for which `isUserRejected` is true gives `rejected`.
   - **Rule 2.** When `hookEvent` is `PostToolUse` or `PostToolUseFailure`: find the rows with the same key as the event (`approvalKey` with `subagentId`; the main session has none) whose call equals the event's call (`sameToolCall({ toolName: row.toolName, toolInput: row payload's tool_input }, { toolName, toolInput })`). Pending rows are considered before expired ones, oldest `createdAt` first inside each group (ties by `id`). Only the first match gives `approved`.
   - **Rule 3.** These close every pending row (never an expired one) of their key as `answered_in_terminal`:
     - `Stop` or `UserPromptSubmit` with no `subagentId`: the main key.
     - `SubagentStop`: the event's `subagentId` (nothing when there is none).
     - `Stop` with a `subagentId`: that subagent's key.
     - `SessionEnd`: every pending row, of every key.
   - `PreToolUse`, `Notification` and every other event resolve nothing by rules 2 and 3 (rule 1 still runs for every event).
   - Expired rows are changed only by rules 1 and 2.
2. `apps/server/src/db/Database.ts`: `listExpiredApprovals(agentId: string, sinceIso: string | undefined, limit: number): ApprovalRequest[]`. It returns Claude rows of that agent with `status = 'expired'` (and `created_at >= sinceIso` when given), the `limit` newest by `created_at`, returned oldest first.
3. `apps/server/src/services/StateStore.ts`, `applyEvent`, for Claude events only, after the event is stored and the card reduced, and before a new approval is created:
   - Read `hook_event_name`, `agent_id` (through `subagentOf`), `tool_name` and `tool_input` from the event payload.
   - `pending` is `this.db.listApprovals()` filtered to the card. `expired` is `this.db.listExpiredApprovals(agent.id, this.db.findLatestTaskStart(agent.id, event.ts)?.startedAt, 50)`. Skip the expired query when the event type cannot upgrade anything and the event is not one the planner needs (it may always run; keep it cheap: no transcript reads when there are no pending and no expired rows).
   - `isUserRejected(row)` calls `isUserRejectedCall(<transcript path>, { sessionId: <the card's providerInstanceId>, subagentId: row.subagentId, toolName: row.toolName, toolInput: <row payload's tool_input> })`, where the transcript path is `transcript_path` from the row's own payload, else from the event's payload; no path gives false.
   - Resolve each planned result through one new private method that only handles `pending` and `expired` rows: it loads the row with `db.getApproval(id)`, ignores it unless its status is `pending` or `expired` and its `resolvedBy` is not `terminal`, stores `{ ...row, status, resolvedBy: 'terminal', resolvedAt: now }`, and resolves and clears any waiter for the id (so a held hook is released and gets no decision). It does not change the card status. It returns the stored row.
   - After resolution, run the existing Claude waiting rule for the card as today (still skipped for `finished` and `error`). With no pending rows left, the card keeps the status of the event's own reduction, so a `Stop` gives `finished` and a `PostToolUse` gives `running`.
   - `applyEvent` returns the resolved rows as `resolved: ApprovalRequest[]` (an empty array when none).
   - A terminal outcome is final. `resolveApproval` keeps its pending-only lookup, so the dashboard approve or reject, the close handler and the timer cannot change a `terminal` row. Startup expiry only touches pending rows.
4. `apps/server/src/http/router.ts`, in the hook endpoint: after `store.applyEvent(...)`, broadcast each `result.resolved` row as a WebSocket `approval` frame, and broadcast a `snapshot` when there is at least one. Keep everything else as it is.
5. `scripts/install-hooks.mjs`: add `'SubagentStop'` to the Claude event list (`installClaude`), with the same timeout 5. Do not change anything else and never run the script.
6. E1: new `tests/e2e/transcripts.ts` (helpers that write fake transcript JSONL files into a temp dir: a `tool_use` row for a call, a rejection row `{ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id, content: "The user doesn't want to proceed with this tool use. ...", is_error: true }] } }`, and an approved `tool_result` row; for a subagent call, the file is `<main path minus .jsonl>/subagents/agent-<id>.jsonl`). Extend `tests/e2e/claudeFixtures.ts`: `permissionRequest` takes an optional `transcriptPath`; add `notification`, `stop`, `subagentStop` and `sessionEnd` builders (same base keys, `agent_id` and `agent_type` optional where it makes sense). Cases in `tests/e2e/approvals.e2e.test.ts`, on the card UI, with outcomes read from WebSocket frames (`openWs`):
   - **Rule 1.** Hold a request. Write a rejection for that call into its transcript. Send a `Notification` through a second forwarder. The held forwarder exits 0 with empty stdout. The row leaves the card, and the frame says `rejected` / `terminal`.
   - **Rule 2.** A matching `PostToolUse` gives `approved` / `terminal`, empty stdout, and the row leaves. A sibling `PreToolUse`, a `PostToolUse` with a different input, and a `PostToolUse` with a different `agent_id` leave the row pending (the forwarder is still held).
   - **Rule 3.** A main `Stop` closes only the main rows (`answered_in_terminal` / `terminal`). `SubagentStop` closes only that subagent's rows, and the other subagent's row is still actionable. `SessionEnd` closes all remaining rows of the session.
   - **Rule 4.** Killing a held forwarder with SIGTERM gives a frame with `expired` and no `resolvedBy`. A second stack started with `AGENT_MONITOR_CLAUDE_APPROVAL_TIMEOUT_MS=1500` makes the forwarder exit 0 with empty stdout, and the row is `expired`.
   - **Terminal is master.** After a SIGTERM expiry in the same turn, a matching `PostToolUse` upgrades the row to `approved` / `terminal`, and a fake transcript rejection upgrades another expired row to `rejected` / `terminal`. A dashboard approve on an upgraded row then returns 404, and the row stays `terminal`. After a new `UserPromptSubmit`, an identical `PostToolUse` does not upgrade the old expired row (1b).
   Each case uses its own `session_id` and a unique `cwd`. Several cases may share one stack.

## Tests

Seams: `planTerminalAnswers` (pure), `StateStore.applyEvent` with real temp transcript files (the real `isUserRejectedCall` seam), the router wiring and the forwarder (E1).

- `apps/server/src/services/terminalAnswers.test.ts` (pure, fake `isUserRejected`): a sibling `PreToolUse` resolves nothing; rule 2 matches only the same key and the same call, pending before expired, oldest first, and only the first match; rule 3 per key (main `Stop` and `UserPromptSubmit`, `SubagentStop`, `Stop` with `agent_id`); `SessionEnd` closes every pending key; rule 1 wins over rule 3 for the same row; an expired row is raised only by rules 1 and 2 (never closed by rule 3); no id appears twice.
- `apps/server/src/services/StateStore.terminalAnswers.test.ts` (temp `AGENT_MONITOR_DATA_DIR`, dynamic import, a new session id per test, transcripts written to a temp dir; copy the pattern in `StateStore.discovery.test.ts`):
  - A held waiter (`waitForApproval`) resolves with a `terminal` row when a matching `PostToolUse` event is applied, and `claudeHookResponse` of it is `{ ok: true }`.
  - A `Stop` that closes the last pending row leaves the card `finished`. A `PostToolUse` that closes the last row leaves it `running`. Rows left pending keep the card `waiting_approval`.
  - Expired-row upgrades happen within the turn, and not across a new `UserPromptSubmit` (1b). With no `UserPromptSubmit` recorded, the bound is only the limit.
  - A `terminal` row is never overwritten, whether by a dashboard `resolveApproval`, the close handler path (`resolveApproval(id, 'expired')`), the timer, a new `StateStore` (startup expiry) or a later event.
  - `Database.listExpiredApprovals` respects `sinceIso`, the limit of 50 (the newest 50, returned oldest first) and only returns `expired` rows of that agent.
  - Grok and Codex approvals and the Codex `keepHookState` behaviour are unaffected (a Grok approval is not touched by a Claude-looking `Stop`).
- E1 as in item 6.

Each test must fail without the change. Misses: HTTP and WebSocket wiring beyond E1, and real Claude behaviour (the live harness covers it).

## Rules

- Touch only these files:
  - `apps/server/src/db/Database.ts`
  - `apps/server/src/services/terminalAnswers.ts`
  - `apps/server/src/services/terminalAnswers.test.ts`
  - `apps/server/src/services/StateStore.ts`
  - `apps/server/src/services/StateStore.terminalAnswers.test.ts`
  - `apps/server/src/http/router.ts`
  - `scripts/install-hooks.mjs`
  - `tests/e2e/claudeFixtures.ts`
  - `tests/e2e/transcripts.ts`
  - `tests/e2e/approvals.e2e.test.ts`
- Do not touch the classic UI (`App.tsx`, `styles.css`), `apps/web/`, `packages/shared`, or any Grok or Codex behaviour. No new dependencies. Use `import type` for type-only imports. Relative server imports end in `.js`.
- Follow `AGENTS.md`, Machine safety: tests use a temp `AGENT_MONITOR_DATA_DIR` and discovery off, with fake transcripts in a temp dir. Never run `npm run hooks:install`, never read or write `~/.claude`.
- If the code does not match this task (for example `applyEvent` is structured differently than described), stop and report BLOCKED with numbered questions.
- Work test-first.

## Verify

- `node_modules/.bin/tsx --test apps/server/src/services/terminalAnswers.test.ts apps/server/src/services/StateStore.terminalAnswers.test.ts`
- `npm run test:system`
- `npm run test:e2e`
- `npm run typecheck && npm test && npm run test:system && npm run build`
