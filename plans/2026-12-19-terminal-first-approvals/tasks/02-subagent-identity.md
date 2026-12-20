# Task 02: subagent identity and the waiting rule

Repository: an npm workspace in TypeScript. Server: `apps/server` (Node 22, ESM, relative imports end in `.js`). Card UI: `apps/web/src/argo/`. Plan: `plans/2026-12-19-terminal-first-approvals/plan.md`, step 2 (read Goal, Assumptions 2, 5, 6, 8, Approach item 2 and item 5's card rule, and Context). Step 1 (forwarder, router and the E1 harness under `tests/e2e/`) is being built in parallel in another worktree. Do not touch those files or `router.ts`.

## Why

- A Claude subagent shares its parent's `session_id`, so today its permission requests land on the parent's card and hide each other: the card UI keeps only the newest Claude row per card.
- Any tool event, or a discovery poll, flips a waiting card back to `running` while approvals are still pending (issue #4).

This task fixes both. All new behaviour is Claude-only. Grok and Codex paths stay byte for byte as they are.

## What to do

1. `packages/shared/src/types.ts`: `ApprovalRequest` gains two optional fields, `subagentId?: string` and `subagentType?: string`. Nothing else changes in the types.
2. New `apps/server/src/util/claudeApproval.ts` (pure, no imports from the server):
   ```ts
   export function subagentOf(payload: unknown): { id: string; type?: string } | undefined;
   export function approvalKey(approval: { agentId: string; subagentId?: string }): string; // agentId + ':' + (subagentId ?? '')
   ```
   - `subagentOf` reads `agent_id` and `agent_type` from a payload object. It returns `undefined` unless `agent_id` is a non-empty string (after trim). `type` is set only when `agent_type` is a non-empty string.
   - `approvalKey` returns `` `${agentId}:${subagentId ?? ''}` ``.
3. `apps/server/src/services/StateStore.ts`:
   - `createApproval`: for a Claude event, set `subagentId` and `subagentType` from `subagentOf(event.payload)` (leave them out of the object when undefined) and pass `subagentId` as an extra last argument to `stableId`. `stableId` ignores `undefined`, so ids of main-session rows must stay exactly as today. Add a test for that.
   - Add one private method that applies the Claude waiting rule to a card. Call it for Claude cards only.
     - Input: the card, and the card's pending rows from `this.db.listApprovals()` filtered by `agentId`.
     - When there is at least one pending row, the card becomes `status: 'waiting_approval'`, with `approval`, `waitingFor` (the row's `summary`) and `currentTool` (the row's `toolName`) taken from the newest pending row (by `createdAt`, ties broken by `id`). `activeSince` stays if set, otherwise it is the newest row's `createdAt`.
     - When there are none, the card is unchanged.
   - Apply it in these places:
     - `applyEvent`: after the reduction and after a new approval is created and saved, for every Claude event. A sibling or subagent `tool_started` or `tool_finished` therefore no longer flips a waiting card to `running`. Store and save the result the way `applyEvent` does today (`this.agents`, `db.upsertAgent`), and return that agent.
     - `resolveApproval`: after the row is saved, if the approval is Claude and other pending rows of the agent remain, apply the rule (the card stays `waiting_approval`, and `approval` becomes the newest remaining row). If none remain, today's code runs unchanged. The waiter handling stays as it is.
     - `upsertDiscovered` (issue #4): for a Claude discovery row, after the merge, if the agent has pending rows, apply the rule, so the discovery `running` status does not overwrite `waiting_approval`. With no pending rows the discovery status applies, as today. The Codex `keepHookState` branch and the non-Claude paths stay unchanged.
4. `apps/server/src/db/Database.ts`: `rowToApproval` also sets `subagentId` and `subagentType` from `subagentOf(parsed payload)` when the provider is `claude` (omit the keys when undefined). No migration and no new column.
5. `apps/web/src/argo/cardModel.ts` (the shared `apps/web/src/agentModel.ts` stays unchanged, because the classic UI uses it):
   - Add a card-only `isCurrentCardApproval(approval, agents, approvals)`. For Claude it keeps a pending row when it is the newest pending row (by `createdAt`, then `id`) of its key (`provider`, `agentId`, `subagentId ?? ''`) and the agent condition of `isCurrentApproval` holds (`agent.approval?.id === approval.id`, or `agent.status === 'waiting_approval'`, or `waitingFor` contains `permission`). For every other provider it calls the shared `isCurrentApproval`.
   - `buildSessionCards` uses it, and the orphan grouping (the `newest` check for Claude/Grok orphans) uses the same key for Claude. Grok orphans keep their current rule.
   - `applyResolvedApproval`: when the resolved approval is Claude and other pending rows of that agent remain in the snapshot, the agent is not changed to running or idle (it stays as it is, except `updatedAt`). In every other case the function is unchanged.
6. E1 is NOT part of this first pass. Step 1 is still being built in parallel and owns `tests/e2e/approvals.e2e.test.ts` and `claudeFixtures.ts`. The orchestrator will send the E1 part after step 1 is merged. Do not touch `tests/e2e/`.

## Tests

Seams and cases. Expected values come from the rules above, not from the code.

- `apps/server/src/util/claudeApproval.test.ts` (pure): `subagentOf` with a missing, empty, whitespace and non-string `agent_id`, with and without `agent_type`, and with a non-object payload. `approvalKey` separates main from subagent and two subagents.
- `apps/server/src/services/StateStore.subagents.test.ts` (temp data dir, dynamic import, a new session id per test; copy the pattern in `StateStore.discovery.test.ts`):
  - A main and two subagent PermissionRequests from `eventFromHook('claude', ...)` give three distinct pending rows with the right `subagentId` and `subagentType`. The main row has neither key and its id equals `stableId(agentId, toolName, summary, ts)` (the old formula).
  - Two subagent requests with the same tool and input at the same `ts` get different ids.
  - After a `tool_started` and a `tool_finished` event for the same card, the card is still `waiting_approval`, with `approval` set to the newest pending row.
  - Resolving one of two pending rows leaves the card `waiting_approval`. Resolving the last one gives `running` (approved) or `idle` (rejected), as today.
  - `rowToApproval` round trip: a new `AppDatabase` or `listApprovals()` returns `subagentId` and `subagentType` from the stored payload.
  - Grok regression: a Grok approval and a later `tool_started` behave as before (the card does not keep `waiting_approval`).
- `apps/server/src/services/StateStore.claudeDiscovery.test.ts` (issue #4):
  - A Claude PermissionRequest event, then `upsertDiscovered` with a CLI-shaped `running` row for the same id: the card stays `waiting_approval`.
  - After `resolveApproval`, the next discovery merge applies the discovery status.
  - A Codex regression case keeps today's `keepHookState` behaviour (a hook-sourced `running` card is kept over a stale process-sourced row). Write it from the current code's behaviour.
- `apps/web/src/argo/cardModel.test.ts` (extend): two Claude subagent rows plus a main row on one agent all show as questions on one card; two rows of the same key show only the newest; a Grok agent keeps the shared rule (only the newest row); `applyResolvedApproval` keeps `waiting_approval` while another pending row of that agent remains, and gives running or idle when none remain.

Each test must fail without the change. Misses: HTTP and WebSocket wiring (E1 covers it).

## Rules

- Touch only these files:
  - `packages/shared/src/types.ts`
  - `apps/server/src/util/claudeApproval.ts`
  - `apps/server/src/util/claudeApproval.test.ts`
  - `apps/server/src/services/StateStore.ts`
  - `apps/server/src/services/StateStore.subagents.test.ts`
  - `apps/server/src/services/StateStore.claudeDiscovery.test.ts`
  - `apps/server/src/db/Database.ts`
  - `apps/web/src/argo/cardModel.ts`
  - `apps/web/src/argo/cardModel.test.ts`
- Do not touch `apps/web/src/App.tsx`, `apps/web/src/styles.css`, `apps/web/src/agentModel.ts`, the router, or any Grok or Codex behaviour. Shared type changes are additive only.
- No new dependencies. Use `import type` for type-only imports. Relative server imports end in `.js`.
- Follow `AGENTS.md`, Machine safety: tests use a temp `AGENT_MONITOR_DATA_DIR` and discovery off. Never run `npm run hooks:install`, and never touch `~/.claude`.
- Work test-first: see each new test fail for the expected reason before the code changes.

## Verify

- `node_modules/.bin/tsx --test apps/server/src/util/claudeApproval.test.ts apps/server/src/services/StateStore.subagents.test.ts apps/server/src/services/StateStore.claudeDiscovery.test.ts apps/web/src/argo/cardModel.test.ts`
- `npm run typecheck && npm test && npm run test:system && npm run build`
