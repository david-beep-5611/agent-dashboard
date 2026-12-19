# Terminal-first approvals for Claude Code

- Date: 2026-12-19
- State: draft
- Request: Make the dashboard purely complementary for Claude approvals: the terminal works exactly as if the dashboard were not running (main session and subagents), and the dashboard also offers accept/reject on the same requests.
- Brief: brief.md (confirmed). Research: skipped (declined). The Claude Code facts come from its docs and from read-only counts in the dashboard database, as given by the orchestrator.
- Closes: #4, and #1 part 2.

## Goal
- With the dashboard running, the terminal shows the same prompts at the same time as without it. The first answer wins, from the terminal or the dashboard.
- Dashboard Approve gives `allow`. Dashboard Reject gives `deny` with message `Rejected in Agent Monitor` and no `interrupt`.
- Any dashboard failure leaves the hook with no decision: exit 0 and no stdout. This covers a stopped or restarted server, a closed connection, Claude's 600 s hook limit and a 5xx response.
- Approvals are keyed by `session_id` plus Claude's `agent_id`.
  - In the card UI they show as separate rows on the session's card, labelled with `agent_type`.
  - The card says it needs approval while any row is pending. Discovery polls no longer overwrite that (#4).
- A terminal answer is detected from later events (Q7b rules 1 to 3, plus `SessionEnd`). It leaves the pending rows at once and releases the held hook with no decision (#1 part 2).
- Every resolved request records its outcome (`approved | rejected | answered_in_terminal | expired`) and who answered (`resolvedBy: dashboard | terminal | auto-approve`).
  - These are kept in the database and exposed in the API: the WebSocket `approval` frame, and the approve/reject response.
  - No UI shows them in this plan.
- E1 (scripted Claude, card UI) is part of `npm run test:e2e` and grows with each step. E2 (live Claude) runs through `npm run test:live`, is opt-in, and runs only at acceptance.

## Non-goals
Not in this plan:
- Grok: no change to any Grok code path or behaviour, including its deny-on-expiry and the forwarder's exit 1 on 5xx for Grok.
- Codex: unchanged.
- The classic UI is frozen (a project rule from a separate PR). `apps/web/src/App.tsx`, `apps/web/src/styles.css` and the classic components are not changed. The one exception is a compile-only edit, if a shared type change cannot avoid breaking the typecheck; it must then be named in that step's Rules.
- Classic auto-approve (`自动授令`) stays as it is.
- Outcome display in any UI, a "Recent answers" list, and a card-UI history view. The history view will be a new feature issue.
- #1 part 1: prompts the dashboard never received (`mapClaudeState` in `apps/server/src/providers/claude/ClaudeProvider.ts:169`). That issue stays open.
- #2: a Clear button in the card UI, which removes cards of sessions that are gone.
- #9 msb-wiz-only builds.
- #10 a "Reject and stop" button.
- #11 card-UI auto-approve.
- #12 the "Claude starts OpenCode" e2e scenario.
- One card per subagent.
- Showing `BLOCKED:` reports on cards.
- Answering `AskUserQuestion` from the dashboard (it stays `input_requested` with no hold).
- Changing the 590 s forwarder timeout or the 600 s hook timeout.

## Assumptions
1. Claude keeps the terminal prompt open while the PermissionRequest hook runs. It applies the hook's `allow`/`deny` if the hook answers first. It does not kill the hook when the terminal answers first. Sources: the user's observation, and the database medians (approved 4.2 s, expired 570 s, close to the 590 s forwarder timeout). E2 (step 5) proves it.
2. Main-session payloads carry no `agent_id`. Subagent payloads carry `agent_id` and `agent_type` and share the parent's `session_id` (from the database counts).
3. Hooks that fire inside a subagent (PreToolUse, PostToolUse, PostToolUseFailure, SubagentStop) carry the same `agent_id`. A PostToolUse carries the same `tool_name` and `tool_input` as the PermissionRequest for that call.
4. A subagent ending arrives as `SubagentStop` with `agent_id`.
   - `scripts/install-hooks.mjs` does not register `SubagentStop` for Claude today, so step 3c adds it.
   - The user then re-runs `npm run hooks:install`. Agents never run it.
5. All new behaviour is Claude-only: the forwarder's 5xx change, the "waiting while any row is pending" card rule (in events, resolutions and discovery), terminal detection and the new decision rules. Grok and Codex paths stay unchanged (Q5).
6. Naming: the dashboard's `agentId` is the card, one per session (`stableId('claude', session_id)`, the same id `ClaudeProvider.ts:44` builds). Claude's `agent_id` becomes `subagentId` and `agent_type` becomes `subagentType` in the shared types.
7. A positive `AGENT_MONITOR_CLAUDE_APPROVAL_TIMEOUT_MS` stays supported. When it fires, the request is `expired` and the hook gets no decision (today it gets a deny).
8. Shared type and API changes are additive. The new fields are optional, the status union only widens, and `resolveApproval` in `api.ts` keeps its signature (the card UI gets a new function instead). The classic UI therefore keeps compiling untouched.
9. Classic auto-approve calls the approve endpoint without `?by=auto-approve`, so it is recorded as `resolvedBy: dashboard`. The server already accepts `?by=auto-approve`, ready for #11.

## Context
**Forwarder** (`scripts/agent-hook-forwarder.mjs`)
- Line 33: exits early when `GROK_HOOK_EVENT` is set.
- Lines 41-43: the blocking case is Claude `PermissionRequest` or Grok `pre_tool_use`.
- Line 56: 590 s request timeout for blocking calls.
- Line 61: exits 1 on any 5xx.
- Lines 63-74: prints the response only when it has `hookSpecificOutput` or `decision`.
- Lines 80-88: a request error or timeout exits 0 with no stdout (one stderr line on error).

**Router** (`apps/server/src/http/router.ts`)
- Lines 170-219, the hook endpoint:
  - `store.applyEvent(eventFromHook(...))`, then `waitForApproval` for blocking requests (182-188).
  - `expireOnClose` marks the request `expired` when the hook connection closes (199-205).
  - Then it answers with `claudePermissionDecision` or `grokPermissionDecision` (211-214).
- Lines 323-336, `claudePermissionDecision`: sends `deny` with `interrupt: true` for both `rejected` and `expired`. This breaks Q3 and Q4.
- Lines 221-242, `POST /api/approvals/:id/approve|reject`: returns 404 when the request is no longer pending, because `listApprovals` is pending-only. It broadcasts the resolved row as a WebSocket `approval` frame and returns it.

**Store** (`apps/server/src/services/StateStore.ts`)
- Line 20: the constructor expires every pending Claude approval at startup.
- Lines 47-87, `upsertDiscovered`:
  - `keepHookState` exists only for Codex.
  - For Claude, a discovery row from the CLI (`mapClaudeState`, `ClaudeProvider.ts:169`) overwrites `waiting_approval` with `running`. This is issue #4.
- Lines 105-112: approvals are created on `approval_requested`. Matching on `tool_finished` exists only for Codex and Grok (`resolveMatchingProviderApproval`, 302-312).
- Lines 241-256, `waitForApproval`: sets a timer only when the timeout is above 0. The Claude default is 0 (`apps/server/src/config.ts:21`).
- Lines 258-285, `resolveApproval`: sets the card to `running` (approved) or `idle`, then resolves the waiter.
- Lines 525-544, `reduceAgent`: `tool_started` and `tool_finished` set the card to `running` and clear `approval`. Today a sibling or subagent tool event therefore flips a waiting card to running.
- Lines 587-601, `createApproval`: the id is `stableId(agent.id, toolName, summary, ts)`, with no subagent in it.
- Lines 660-688, `eventFromHook`:
  - The agent id comes from `session_id` only.
  - `AskUserQuestion` becomes `input_requested`.
  - `SubagentStop` and `SessionEnd` fall through to `heartbeat`.
  - A `Stop` becomes `finished`.

**Database** (`apps/server/src/db/Database.ts`)
- Lines 44-54: the `approval_requests` columns.
- Lines 156-176, `upsertApproval`: on conflict it updates `status`, `resolved_at` and `payload_json`.
- Line 301, `findLatestTaskStart(agentId, beforeTs)`: the latest `started` (`UserPromptSubmit`) event of a card. Step 3c uses it for the turn bound.
- Lines 327-333: `listApprovals` returns pending rows only.
- Line 562: `cleanupResolvedApprovals` deletes resolved rows after `AGENT_MONITOR_HISTORY_DAYS`, via `DiscoveryService.ts:76`.
- Line 569: `addColumnIfMissing` is the migration pattern.

**Transcripts** (`apps/server/src/util/claudeTranscript.ts`)
- It reads whole JSONL files and skips `isSidechain` rows.
- Nothing reads `tool_use` or `tool_result` yet.

**Hook install** (`scripts/install-hooks.mjs:37`)
- The Claude event list has no `SubagentStop`.
- PermissionRequest has timeout 600. The other events have 5.

**Card UI**
- `apps/web/src/argo/cardModel.ts`:
  - `buildSessionCards` (99-181) uses the shared `isCurrentApproval` (`apps/web/src/agentModel.ts:46-56`), which keeps only the newest Claude approval per `agentId`. Two subagent rows would therefore hide each other.
  - It groups orphan approvals per `agentId`.
  - `applyResolvedApproval` (270-286) sets the card to running or idle even when other rows are still pending.
- `apps/web/src/argo/ArgoApp.tsx:54-68`, `onResolve`: shows the error banner on any failure. `apps/web/src/api.ts:86-90`, `resolveApproval`, throws on 404.
- `apps/web/src/agentModel.ts` is shared with the classic UI. Because the classic UI is frozen, this plan does not change its behaviour. Card-only rules go into `cardModel.ts`.

**Tests**
- `tests/system/harness.ts`:
  - `startServer(env)` uses a temp data dir and discovery off.
  - `openWs` collects WebSocket frames.
  - `stop()` sends SIGTERM. The server has no SIGTERM handler (`apps/server/src/index.ts:47` handles SIGINT only), so held connections reset.
- `tests/e2e/ui.e2e.test.ts` starts the server, Vite and Firefox (`tests/e2e/bidi.ts`). It holds hooks with `fetch`, not through the forwarder.
- `tests/system/approval-timeout.system.test.ts:87-93` asserts a deny on a positive Claude timeout. Step 1 changes that test, because Q3 decided otherwise.
- `npm test` covers `apps/*/src/**/*.test.ts`, and `npm run test:e2e` covers `tests/e2e/**/*.test.ts`. A new `tests/live/` glob is outside both.

**Facts from the orchestrator (docs and database)**
- Subagent PermissionRequest keys: `session_id`, `transcript_path`, `cwd`, `prompt_id`, `permission_mode`, `agent_id`, `agent_type`, `effort`, `hook_event_name`, `tool_name`, `tool_input`, `permission_suggestions`, plus `__agent_monitor`. There is no `tool_use_id`.
- Decision fields: `behavior`, `message`, `interrupt`, `updatedInput`, `updatedPermissions`. Exit 2 is not a decision. A timed-out hook renders no decision.
- In the database, 55 of 280 Claude approvals come from subagents, with up to 11 subagents in one session.

## Approach
Five modules. Four are small and pure or file-local behind narrow interfaces. The fifth is `StateStore`, which wires them and owns the card status.

1. **`apps/server/src/http/claudeDecision.ts`: the only place that decides the Claude hook output.**
   - `claudeHookResponse(approval: ApprovalRequest | undefined): Record<string, unknown>`.
   - It returns `allow` only for `approved` by `dashboard` or `auto-approve`.
   - It returns `deny` with `Rejected in Agent Monitor` and no `interrupt` only for `rejected` by `dashboard`.
   - Every other case returns `{ ok: true }`, which the forwarder never prints, so there is no decision. That covers `expired`, `answered_in_terminal`, every `terminal` outcome and `undefined`.
   - The router uses it for Claude only. `grokPermissionDecision` stays as it is.
2. **`apps/server/src/util/claudeApproval.ts`: identity and call matching (pure).**
   - `subagentOf(payload): { id: string; type?: string } | undefined` reads `agent_id`/`agent_type`.
   - `approvalKey(approval)` is `agentId` plus `subagentId ?? ''`.
   - `sameToolCall(a, b)` compares `tool_name` and a key-order-independent JSON of `tool_input`.
   - The card UI applies the same key rule in `cardModel.ts`, because `apps/web` cannot import server code.
3. **`isUserRejectedCall` in `apps/server/src/util/claudeTranscript.ts`: the transcript seam.**
   - `isUserRejectedCall(transcriptPath, call: { sessionId; subagentId?; toolName; toolInput }): boolean`.
   - It finds the `tool_use` with that name and input, in the subagent's transcript or in sidechain rows of the main one (the location comes from probe P1/P3). Then it finds a later `tool_result` for that `tool_use` id that is a user rejection (the shape comes from probe P2).
   - It caches per `(path, size, mtimeMs)` and never throws.
4. **`apps/server/src/services/terminalAnswers.ts`: the detection policy (pure).**

   ```ts
   planTerminalAnswers(input: {
     hookEvent: string; subagentId?: string; toolName?: string; toolInput?: unknown;
     pending: ApprovalRequest[];                     // the session's open Claude rows
     expired: ApprovalRequest[];                     // upgrade candidates, already bounded by the caller
     isUserRejected: (approval: ApprovalRequest) => boolean;
   }): Array<{ id: string; status: 'approved' | 'rejected' | 'answered_in_terminal' }>
   ```

   The rules, in order:
   - **Rule 1.** Any pending or expired row that `isUserRejected` is `rejected`.
   - **Rule 2.** On `PostToolUse` or `PostToolUseFailure`, rows with the same subagent key and `sameToolCall` are matched, pending rows first and then expired ones, oldest first. The first match is `approved`.
   - **Rule 3.** These close every remaining pending row of their key as `answered_in_terminal`:
     - `Stop` or `UserPromptSubmit` with no `agent_id`: the main key.
     - `SubagentStop`: that `agent_id`.
     - A `Stop` with `agent_id`: that `agent_id`.
     - `SessionEnd` (decided 2026-12-19): every pending row of the session, main and subagents.
   - `PreToolUse` never resolves anything.
   - **The terminal is master** (decided 2026-12-19). Expired rows are raised to the terminal outcome by rules 1 and 2: `rejected` or `approved`, with `resolvedBy: terminal`. Rule 3 leaves them `expired`.
   - A terminal outcome is final. No dashboard approve or reject, close handler, timer, startup expiry or later rule ever overwrites a row whose `resolvedBy` is `terminal`.
   - The bound on the expired candidates is set by the caller (Approach 5). It depends on Open question 1b.

   There are two adapters for `isUserRejected`: the real transcript reader, and a fake in the unit tests. That makes it a real seam.
5. **`StateStore` wiring.**
   - `resolveApproval(id, status, resolvedBy?)`.
   - For every Claude event, `applyEvent` builds `pending` and `expired`, then runs the planner before it creates a new approval. It resolves each result with `resolvedBy: 'terminal'` and returns `resolved: ApprovalRequest[]`, which the router broadcasts.
   - Resolving a row releases its waiter. Because the outcome is `terminal`, `claudeHookResponse` sends no decision.
   - Expired candidates, if Open question 1b is accepted: the card's expired Claude rows created after the session's last `UserPromptSubmit` before this event (`findLatestTaskStart`), at most 50. If 1b is declined, the turn condition is dropped, and the bound is the technical one (rows still retained, 50 newest per card).
   - One Claude-only card rule applies after every event, every resolution and every discovery merge (`upsertDiscovered`, #4): while the card has pending rows, it is `waiting_approval`, and `waitingFor` and `approval` come from the newest pending row. When no rows are left:
     - On a terminal resolution, the status comes from the event's own reduction (so a `Stop` still gives `finished`).
     - On a dashboard resolution, today's rule applies.
     - On a discovery merge, the discovery status applies.

**Outcome in the API only (Q3, decided 2026-12-19).**
- `status` and `resolvedBy` are stored in `approval_requests` and travel in the WebSocket `approval` frame and the approve/reject response.
- No snapshot field is added. `recentApprovals` was dropped: the tests read outcomes from WebSocket frames (`openWs`) and, in unit tests, from a new `Database.getApproval(id)`, which also serves the terminal path's lookup of expired rows.

**Alternatives considered**
- Polling transcripts on a timer: rejected by Q7b (events are the triggers).
- Using PreToolUse as the resolution signal: rejected by Q7b, because parallel calls make it wrong.
- One card per subagent: out of scope (Q2).
- Storing `subagent_id` columns: not needed, because `payload_json` already has `agent_id`. Deriving the fields in `rowToApproval` avoids a migration.
- A new `outcome` field next to `status`: rejected. `status` already holds the outcome, so it gains `answered_in_terminal` and only `resolvedBy` is new.
- Killing the hold early (a short server timeout) for terminal answers: rejected. Q3 allows the 600 s hold, and detection releases it sooner.
- Changing `isCurrentApproval` in the shared `agentModel.ts`: rejected. It would change the frozen classic UI.
- A `GET /api/approvals/:id` endpoint for tests: not needed, because WebSocket frames carry the outcome.

**Why step 3 is split (Q10).** Terminal detection needs three independently testable parts: the outcome fields (3a), the transcript reader with its host probe (3b), and the policy plus wiring (3c). Each one builds and ships on its own, and 3b needs a probe before its task can be written. #4 is folded into step 2, because step 2's card rule cannot hold without it.

## Steps
Each step follows AGENTS.md Workflow B.
- "Full check" means `npm run typecheck && npm test && npm run test:system && npm run build`.
- Every step also runs `npm run test:e2e`, because E1 grows with each one. E1 drives the card UI only.
- The steps are sequential: each one depends on the one before it.
- No step may touch `apps/web/src/App.tsx` or `apps/web/src/styles.css`. The only exception is a compile-only edit that a step names in its Rules.
- Suggested task files: `01-decision-semantics`, `02-subagent-identity`, `03a-outcome-fields`, `03b-transcript-reader`, `03c-terminal-detection`, `04-card-labels`, `05-live-harness`, `06-instruction-cleanup`.
- The orchestrator runs step 3b's probe and step 5's probe before it writes those task files.

1. **Forwarder and decision semantics (Q3, Q4).**
   - Forwarder: for provider `claude` only, a 5xx response exits 0 with no stdout. Grok and Codex keep exit 1. Nothing else changes.
   - Add `claudeDecision.ts` (`claudeHookResponse`, working on `status` in this step). In `router.ts`, use it for Claude and delete `claudePermissionDecision`. Grok is unchanged.
   - Change the positive-timeout test in `approval-timeout.system.test.ts`: it now expects 200 with no `hookSpecificOutput`. The reject test also asserts that there is no `interrupt` key.
   - E1 harness:
     - `tests/e2e/stack.ts`: `startStack(env?)` boots server, Vite and Firefox, copying the `ui.e2e.test.ts` setup. That file stays as it is.
     - `tests/e2e/forwarder.ts`: `runForwarder(endpoint, payload)` spawns `process.execPath scripts/agent-hook-forwarder.mjs claude <endpoint>` with a clean env (no `GROK_HOOK_EVENT`, no token). It returns `{ done: Promise<{ code, stdout, stderr }>, kill(signal) }`.
     - `tests/e2e/claudeFixtures.ts`: hand-written payload builders using the keys listed in Context, with no real content.
   - E1 cases in `tests/e2e/approvals.e2e.test.ts`, all on the card UI:
     - (a) Approve: the forwarder prints `allow` and exits 0.
     - (b) Reject: it prints `deny` with the message and no `interrupt`.
     - (c) The server is stopped mid-hold: exit 0, empty stdout.
     - (d) A test-local stub HTTP server answers 503 after a delay: exit 0, empty stdout.
     - (e) No server listening: exit 0, empty stdout.
   - Files: `scripts/agent-hook-forwarder.mjs`, `apps/server/src/http/claudeDecision.ts`, `apps/server/src/http/claudeDecision.test.ts`, `apps/server/src/http/router.ts`, `tests/system/approval-timeout.system.test.ts`, `tests/e2e/stack.ts`, `tests/e2e/forwarder.ts`, `tests/e2e/claudeFixtures.ts`, `tests/e2e/approvals.e2e.test.ts`.
   - Verify: `node_modules/.bin/tsx --test apps/server/src/http/claudeDecision.test.ts`, `npm run test:system`, `npm run test:e2e`, then the full check.
2. **Subagent identity and the waiting rule (Q2, closes #4).**
   - Types: `ApprovalRequest` gains optional `subagentId?: string` and `subagentType?: string` (additive).
   - Add `claudeApproval.ts` with `subagentOf` and `approvalKey`.
   - `createApproval` sets both fields and adds `subagentId` to the `stableId` inputs. `rowToApproval` derives them from `payload_json` with `subagentOf`.
   - Add the Claude-only card rule from Approach 5 to `applyEvent` and `resolveApproval`, and to `upsertDiscovered` (#4).
   - #4 acceptance test, a `node:test` in `apps/server/src/services/StateStore.claudeDiscovery.test.ts`:
     - A PermissionRequest event comes in, then `upsertDiscovered` gets a CLI-shaped `running` row with the same id. The card stays `waiting_approval`.
     - After `resolveApproval`, the next discovery merge applies the discovery status.
     - A Codex regression case keeps today's `keepHookState` behaviour.
   - Card UI (`cardModel.ts` only; the shared `agentModel.ts` is unchanged):
     - `buildSessionCards` uses a card-only current-row rule: the newest pending row per `(provider, agentId, subagentId ?? '')` for Claude. Grok and the other providers keep the shared `isCurrentApproval`.
     - The orphan grouping uses the same key.
     - `applyResolvedApproval` keeps `waiting_approval` while other pending rows of that agent remain.
   - E1: one main request and two subagent requests (different `agent_id`, same `session_id`, held through three forwarders) show as 3 questions on one card.
     - Approving subagent A's row prints `allow` on A only. B and main stay held, and the card still reads `Needs approval`.
     - Rejecting B prints `deny` on B.
     - Approving main leaves the card `Running`.
   - Files: `packages/shared/src/types.ts`, `apps/server/src/util/claudeApproval.ts`, `apps/server/src/util/claudeApproval.test.ts`, `apps/server/src/services/StateStore.ts`, `apps/server/src/services/StateStore.subagents.test.ts`, `apps/server/src/services/StateStore.claudeDiscovery.test.ts`, `apps/server/src/db/Database.ts`, `apps/web/src/argo/cardModel.ts`, `apps/web/src/argo/cardModel.test.ts`, `tests/e2e/claudeFixtures.ts`, `tests/e2e/approvals.e2e.test.ts`.
   - Verify: `node_modules/.bin/tsx --test apps/server/src/util/claudeApproval.test.ts apps/server/src/services/StateStore.subagents.test.ts apps/server/src/services/StateStore.claudeDiscovery.test.ts apps/web/src/argo/cardModel.test.ts`, `npm run test:e2e`, then the full check.

3a. **Outcome fields (Q7, database and API only).**
   - Types, additive:
     - `ApprovalRequest.status` gains `'answered_in_terminal'`.
     - Add `resolvedBy?: 'dashboard' | 'terminal' | 'auto-approve'`.
     - No snapshot field.
   - Database:
     - `addColumnIfMissing('approval_requests', 'resolved_by', 'TEXT')`.
     - `upsertApproval` writes it, and updates it on conflict. `rowToApproval` reads it.
     - Add `getApproval(id)`, which returns a row of any status.
   - `StateStore`:
     - `resolveApproval(id, status, resolvedBy?)`.
     - Close, timer and startup expiry leave `resolvedBy` unset.
   - Router: `POST /api/approvals/:id/approve|reject` sets `resolvedBy` to `auto-approve` when `?by=auto-approve`, otherwise to `dashboard`. The broadcast frame and the response carry it.
   - `claudeHookResponse` now takes the approval and decides by `status` plus `resolvedBy`, as in Approach 1.
   - If `npm run typecheck` fails in `App.tsx` because of the widened union, the task's Rules name the one compile-only edit. None is expected.
   - System test `tests/system/approval-outcome.system.test.ts`: a dashboard approve, `?by=auto-approve` and a closed hook each produce a WebSocket `approval` frame with the right `status` and `resolvedBy`.
   - E1: after a card-UI approve, the WebSocket frame says `approved` / `dashboard`.
   - Files: `packages/shared/src/types.ts`, `apps/server/src/db/Database.ts`, `apps/server/src/services/StateStore.ts`, `apps/server/src/services/StateStore.outcomes.test.ts`, `apps/server/src/http/router.ts`, `apps/server/src/http/claudeDecision.ts`, `apps/server/src/http/claudeDecision.test.ts`, `tests/system/approval-outcome.system.test.ts`, `tests/e2e/approvals.e2e.test.ts`.
   - Verify: `node_modules/.bin/tsx --test apps/server/src/services/StateStore.outcomes.test.ts apps/server/src/http/claudeDecision.test.ts`, `npm run test:system`, `npm run test:e2e`, then the full check.

3b. **Transcript rejection reader.**
   - Orchestrator probe first (read-only, no builder). Record counts and shapes only in `status.md` Notes. No message text, no paths of other projects.
     - **P1.** Under `~/.claude/projects/`: the number of main transcripts, and the number of per-session subagent transcript files. Record the directory and file-name pattern, for example `<session>/subagents/agent-<id>.jsonl`, and the rule that turns a project path into its folder name (the rule only, no real paths). Step 5's cleanup uses it.
     - **P2.** The key shape of a transcript row that holds a user-rejected `tool_result`: top-level keys, `toolUseResult` type, the content item keys and `is_error`. Record whether its content starts with Claude Code's fixed prefix `The user doesn't want to proceed with this tool use` (yes/no counts only).
     - **P3.** Whether subagent `tool_use` / `tool_result` rows are in the subagent file, in the main file with `isSidechain: true`, or both. Also whether rows carry `agentId`.
     - **P4.** In `.agent-monitor/agent-monitor.sqlite` (read-only), for subagent approvals: whether `transcript_path` points at the main transcript or a subagent file (counts only).
   - Then add `isUserRejectedCall` (Approach 3) and `sameToolCall` (in `claudeApproval.ts`). Write the tests against hand-written fixture files in a `mkdtempSync` dir, shaped like P2 and P3.
   - Files: `apps/server/src/util/claudeTranscript.ts`, `apps/server/src/util/claudeTranscript.test.ts`, `apps/server/src/util/claudeApproval.ts`, `apps/server/src/util/claudeApproval.test.ts`.
   - Verify: `node_modules/.bin/tsx --test apps/server/src/util/claudeTranscript.test.ts apps/server/src/util/claudeApproval.test.ts`, then the full check.

3c. **Terminal-answer detection and release (Q7b, closes #1 part 2).**
   - Add `terminalAnswers.ts` (`planTerminalAnswers`, Approach 4), including `SessionEnd`.
   - `StateStore.applyEvent`, for Claude only:
     - `pending` is the card's pending rows.
     - `expired` comes from a new `Database.listExpiredApprovals(agentId, sinceIso, limit)`. `sinceIso` is the session's last `UserPromptSubmit` before this event (`findLatestTaskStart`), and `limit` is 50. This follows Open question 1b. If the user declines 1b, `sinceIso` is dropped and only the retention and the limit bound it.
     - Call the planner with `isUserRejectedCall` before creating a new approval.
     - Resolve each result as `terminal` and return `resolved`. For an expired row this is an upgrade, and `resolvedAt` is set to now.
     - `resolveApproval` keeps its pending-only lookup for the dashboard, close, timer and startup paths. Only the terminal path may also take an `expired` row (via `getApproval`). No path changes a row that is already `terminal`.
   - `router.ts` broadcasts every resolved row and a snapshot.
   - Add `SubagentStop` to the Claude event list in `install-hooks.mjs`, with timeout 5. `eventFromHook` is unchanged.
   - E1, with fake transcripts written to a temp dir (`tests/e2e/transcripts.ts`). Outcomes are read from WebSocket frames, and the card UI is checked for rows leaving:
     - **Rule 1.** Write a rejection for the held call, then send a `Notification` through a second forwarder. The held forwarder exits 0 with empty stdout. The row leaves the card, and the frame says `rejected` / `terminal`.
     - **Rule 2.** A matching `PostToolUse` gives `approved` / `terminal` and no stdout. A sibling `PreToolUse` and a `PostToolUse` with a different input or a different `agent_id` leave the row pending.
     - **Rule 3.**
       - A main `Stop` closes only the main rows, and `SubagentStop` closes only that subagent's rows (`answered_in_terminal`). The other subagent's row is still actionable.
       - `SessionEnd` closes all remaining rows of the session.
     - **Rule 4.**
       - Killing a held forwarder with SIGTERM (as Claude does at 600 s) gives `expired` with no `resolvedBy`.
       - A second stack with `AGENT_MONITOR_CLAUDE_APPROVAL_TIMEOUT_MS=1500` makes the forwarder exit 0 with empty stdout, and the row is `expired`.
     - **Terminal is master.**
       - After a SIGTERM expiry in the same turn, a matching `PostToolUse` upgrades the row to `approved` / `terminal`, and a fake transcript rejection upgrades another row to `rejected` / `terminal`.
       - A dashboard approve on an upgraded row then returns 404, and the row stays `terminal`.
       - After a new `UserPromptSubmit`, an identical `PostToolUse` does not upgrade the old expired row (1b).
   - Files: `apps/server/src/db/Database.ts`, `apps/server/src/services/terminalAnswers.ts`, `apps/server/src/services/terminalAnswers.test.ts`, `apps/server/src/services/StateStore.ts`, `apps/server/src/services/StateStore.terminalAnswers.test.ts`, `apps/server/src/http/router.ts`, `scripts/install-hooks.mjs`, `tests/e2e/claudeFixtures.ts`, `tests/e2e/transcripts.ts`, `tests/e2e/approvals.e2e.test.ts`.
   - Verify: `node_modules/.bin/tsx --test apps/server/src/services/terminalAnswers.test.ts apps/server/src/services/StateStore.terminalAnswers.test.ts`, `npm run test:system`, `npm run test:e2e`, then the full check.
4. **Card UI: subagent labels and stale clicks.**
   - `cardModel.ts`: a pure `approvalRowLabel(approval)` returns `subagentType`, else `subagent` when only `subagentId` is set, else none. It is exposed on the approval question.
   - `ArgoApp.tsx` and `argo.css`: an `.argo-question-agent` chip on each subagent row.
   - `api.ts`: add `resolveApprovalIfPending(id, action): Promise<ApprovalRequest | undefined>`, which returns `undefined` on 404. `resolveApproval` stays unchanged for the classic UI. `ArgoApp` uses the new function and, on `undefined`, removes the row quietly (it was answered elsewhere) with no error banner.
   - E1:
     - Subagent rows show `builder` (and a second `agent_type`) on the card.
     - Clicking Approve on a row that the server has already closed (send `Stop` first, then click before the frame arrives, or click the stale row from a second tab) shows no error banner.
   - Files: `apps/web/src/argo/cardModel.ts`, `apps/web/src/argo/cardModel.test.ts`, `apps/web/src/argo/ArgoApp.tsx`, `apps/web/src/argo/argo.css`, `apps/web/src/api.ts`, `tests/e2e/approvals.e2e.test.ts`.
   - Verify: `node_modules/.bin/tsx --test apps/web/src/argo/cardModel.test.ts`, `npm run test:e2e`, then the full check.
5. **E2 live harness and acceptance (Q8).**
   - Orchestrator probe first:
     - `claude --version`.
     - `claude --help`: look for `--model`, `--setting-sources`, `--settings` and `--max-budget-usd`.
     - `command -v tmux script`.
     - The key shape of `~/.claude.json`: is `projects` keyed by absolute path? Shape only, no values.

     Record the results in `status.md` Notes. They pick between the options decided on 2026-12-19:
     - Isolation: `--setting-sources project,local` if listed. Otherwise the test refuses to start while `ss -ltn 'sport = :8787'` shows a listener.
     - Cost cap: `--max-budget-usd 1` if it works in interactive mode. Otherwise there is no enforced cap, and every prompt stays minimal (see below).
   - Builder work:
     - Add the Machine safety exception to `AGENTS.md`. Insert it after the bullet that ends "start a CLI session as a test: both add rows to the real stores.":
       > - Exception, `npm run test:live` only: it may start real Claude Code sessions, but only in its own scratch project under the OS temp dir, with hooks set only in that project's `.claude/settings.json` (never `~/.claude/settings.json`, never `npm run hooks:install`). After every run it deletes or reverts everything it changed outside the OS temp dir, and only what it created: the scratch project's session folder under `~/.claude/projects/`, and the scratch project's entry in `~/.claude.json`. It removes that one entry and never restores a whole file from a backup, because other Claude sessions write `~/.claude.json` at the same time. An after-run check then fails the run if anything for the scratch path remains. It runs only after the user's explicit go, each time, and is never part of the full check.
     - Add `"test:live": "tsx --test --test-concurrency=1 'tests/live/**/*.live.test.ts'"` to `package.json`. Every live test is skipped unless `AGENT_MONITOR_LIVE=1`.
     - `tests/live/scratch.ts`: creates the scratch project under `os.tmpdir()`:
       - `.claude/settings.json` with every Claude event from `install-hooks.mjs`, including `SubagentStop`, pointing the real forwarder at the test server.
       - A `.claude/agents/probe.md` subagent with `agent_type` `probe`.
       - Cleanup, as worded in the exception, in an `after` hook that runs even when a test fails:
         - Delete `~/.claude/projects/<scratch path encoded the way Claude encodes it>/`, using the encoding P1 recorded.
         - Remove only the scratch path's key under `projects` in `~/.claude.json`. Read the file, delete that key, and write it back through a temp file plus rename, but only if the file's size and mtime have not changed since the read. Otherwise retry, up to 3 times. Never restore the whole file from a backup.
         - `assertNoScratchTraces()` runs last. It fails the run if the folder still exists or `~/.claude.json` still mentions the scratch path.
     - `tests/live/terminal.ts`: a pty driver (tmux or `script`, per the probe) with `send(keys)` and `screen()`.
     - `tests/live/claude.live.test.ts`:
       - Model `haiku`, a USD 1 cap per run, at most 4 scenarios.
       - Every prompt is at "hello world" level: one tiny Bash command that needs permission, for example `touch hello.txt`. If `--max-budget-usd` does not work in interactive mode, this is the only cost control. There is no usage-summing fallback.
       - Outcomes are read from WebSocket frames.
       - The scenarios:
         - **L1.** The terminal prompt shows while the hook is held. A dashboard approve closes it and the tool runs.
         - **L2.** A terminal answer first gives `approved` / `terminal`, and the forwarder prints nothing.
         - **L3.** Esc writes the rejection that `isUserRejectedCall` detects: `rejected` / `terminal`.
         - **L4.** A background `probe` subagent's request carries `agent_id` and `agent_type` and shows a `probe` row on the card. A dashboard approve lets it continue.
   - Builder verify: `npm run test:live` (every test reports skipped), `npm run test:e2e`, then the full check.
   - Acceptance, by the orchestrator, only after the user's explicit go: `AGENT_MONITOR_LIVE=1 npm run test:live`. Record the cost and the results in `status.md`. If L3 or L4 show other shapes than P1 to P4, add step `05b-live-fixes` through Workflow B.
   - Files: `AGENTS.md`, `package.json`, `tests/live/scratch.ts`, `tests/live/terminal.ts`, `tests/live/claude.live.test.ts`.
6. **Instruction cleanup (Q11).**
   - Remove AGENTS.md Workflow A.3 and renumber A.
   - Remove the CLAUDE.md session rule "If an agent stops mid-task without a report, check `ss -ltn 'sport = :8787'` first ...".
   - Keep the `BLOCKED:` rules, the wait-for-sub-agents rules, `.claude/agents/builder.md` and `.claude/agents/deep-researcher.md` unchanged. Use the `writing-for-agents` skill.
   - Files: `AGENTS.md`, `CLAUDE.md`.
   - Verify:
     - `grep -n "ss -ltn" AGENTS.md CLAUDE.md` prints nothing.
     - `grep -c "BLOCKED:" AGENTS.md CLAUDE.md` gives the same counts as on `feat/terminal-first-approvals` before the step.
     - Then the full check.

6b. **Live harness follow-ups (added 2026-12-19 after the first two live runs).**
   - 05b: failure diagnostics for the live scenarios (the terminal screen in the error). Done.
   - 05b2: the trust dialog of the scratch project defaults to "No, exit" and the terminal text has no spaces. Select "Yes" and match patterns without whitespace (task `05b2-live-trust-prompt.md`).
7. **Adversarial fixes (added 2026-12-19, Workflow C.2).** Fix F1 (incremental transcript parsing), F2 (card after a terminal answer), F3 (stale rejection guard by timestamp) and F4 (regular files only), and kill the surviving mutants that matter (task `07-adversarial-fixes.md`, report `adversary-report.md`).

After step 6, run Workflow C (adversary). The PR body should:
- tell the user to re-run `npm run hooks:install` to get `SubagentStop`;
- say that the plan closes #4 and #1 part 2;
- say that #1 part 1 stays open.

## Tests
- **`claudeDecision.test.ts` (pure).**
  - Catches:
    - The exact output for every `status` × `resolvedBy` pair.
    - No `interrupt` anywhere.
    - No decision for `expired`, `answered_in_terminal` or any `terminal` outcome.
  - Misses: how Claude reads the output (E2 L1/L2).
- **`claudeApproval.test.ts` (pure).**
  - Catches:
    - `subagentOf` with missing, empty and non-string `agent_id`.
    - The key separates main from subagents.
    - `sameToolCall` ignores key order, and tells apart a different tool and different nested input.
  - Misses: inputs that other hooks change between PermissionRequest and PostToolUse.
- **`claudeTranscript.test.ts` (temp files).**
  - Catches:
    - A main rejection.
    - A subagent rejection in its own file and in sidechain rows.
    - An approved call is not a rejection.
    - The same tool with other input is not matched.
    - Malformed lines, a missing file, and a re-read after an append (cache).
  - Misses: real format drift. P2/P3 and E2 L3 cover that.
- **`terminalAnswers.test.ts` (pure, fake `isUserRejected`).**
  - Catches:
    - A sibling `PreToolUse` resolves nothing.
    - Rule 2 matches only the same key and the same call, pending before expired, and the oldest first.
    - Rule 3 per key (main `Stop` and `UserPromptSubmit`, `SubagentStop`, `Stop` with `agent_id`).
    - `SessionEnd` closes every pending key.
    - Rule 1 wins over rule 3.
    - An expired row is raised only by rules 1 and 2.
  - Misses: which events Claude really sends (E2). The turn bound is the caller's job, so the StateStore tests cover it.
- **`StateStore.subagents.test.ts`, `StateStore.claudeDiscovery.test.ts`, `StateStore.outcomes.test.ts`, `StateStore.terminalAnswers.test.ts`** (temp `AGENT_MONITOR_DATA_DIR`, dynamic import, a new session id per test).
  - Catches:
    - The card stays `waiting_approval` while any row is pending: after a subagent tool event, and after a discovery merge with a CLI-shaped `running` row (#4).
    - Ids are unique for parallel subagents.
    - `resolved_by` survives a store reload (`getApproval`).
    - A held waiter resolves with `terminal`, and the router contract yields no decision.
    - A `Stop` that closes rows leaves the card `finished`.
    - Expired-row upgrades by rules 1 and 2 happen within the turn, and not across a new `UserPromptSubmit` (1b). A `terminal` row is never overwritten, whether by a dashboard resolve, the close handler, the timer, startup expiry or a later event.
    - `listExpiredApprovals` respects `sinceIso` and the limit of 50.
    - Grok and Codex approvals and Codex `keepHookState` are unaffected (regression tests).
  - Misses: HTTP and WebSocket wiring.
- **System tests (`tests/system/approval-timeout.system.test.ts`, `tests/system/approval-outcome.system.test.ts`).**
  - Catch: the HTTP contract of the hold, the timeout and the approve/reject endpoints, plus `status` and `resolvedBy` in WebSocket frames.
  - Miss: the forwarder and the browser.
- **E1 (`tests/e2e/approvals.e2e.test.ts`, card UI only).**
  - Catches: the real forwarder's stdout and exit code against the real server, failures mid-hold, detection rules 1 to 4 and `SessionEnd`, upgrades within a turn, parallel subagent rows, labels, and stale clicks.
  - Misses:
    - Real Claude behaviour: prompt timing, whether Claude kills the hook, real payload and transcript shapes.
    - The classic UI, which is frozen and has no new tests.
    - The 590 s forwarder timeout path. The SIGTERM case stands in for Claude's 600 s kill.
    - `install-hooks.mjs`, which is only reviewed, never run.
- **E2 (`tests/live/claude.live.test.ts`).**
  - Catches: Assumptions 1 to 4, and the transcript shape after Esc.
  - Misses: everything it does not script (other tools, other models). It runs once at acceptance, not in CI.

## Risks
- **Auto-approve (classic UI, Q6)** wins every race while a classic-UI tab with `自动授令` on is open. The terminal prompt then closes almost at once. This is accepted, and classic auto-approve stays unchanged. Its answers are recorded as `resolvedBy: dashboard`, because the classic UI does not send `?by=auto-approve` and is frozen. Card-UI auto-approve is #11.
- **The frozen classic UI lags behind.**
  - It still keeps only the newest Claude row per card, so parallel subagent rows hide each other there.
  - After a click it sets the card to running or idle locally, until the next WebSocket `agent` frame corrects it.
  - It shows no subagent labels, and a stale click still shows its error.
- **Detection latency.** A terminal answer is seen only at the session's next event.
  - After a main-session Esc, Claude may send nothing until the idle `Notification` (about 60 s) or the next prompt. Until then the row stays actionable on the dashboard, and a click there is ignored by Claude.
  - Subagent answers are seen at the subagent's next tool event.
- **Undocumented transcript format.** If P2/P3 or a later Claude version differ, rule 1 returns false. The request then closes by rule 3 as `answered_in_terminal`, or as `expired`. It degrades; it does not deny.
- **Transcript read cost.** The reader runs on every Claude event while the session has pending rows or expired rows in the current turn. The `(path, size, mtimeMs)` cache limits it to one read per transcript change. Very large transcripts could still cost a few ms per change.
- **Call matching without `tool_use_id`.**
  - Two identical parallel calls from one agent can be matched to each other's PostToolUse. A hook that rewrites `tool_input` breaks rule 2 (rule 3 still closes pending rows).
  - Upgrades of expired rows: with 1b, an identical call repeated later in the same turn can still relabel an expired row of that turn. Without 1b, this reaches back across turns, up to the retention.
  - The effect is limited to the recorded outcome. The hook was already released with no decision.
- **The turn bound depends on `UserPromptSubmit` being recorded.** If it was never received (for example, the server started mid-turn), `findLatestTaskStart` finds an older turn or none. The bound is then wider, limited by the cap of 50.
- **Several open prompts in one agent.** Only the newest row per key is shown on the card. Older rows stay answerable in the terminal and close by rules 1 to 3.
- **`SubagentStop` needs the user to re-run `npm run hooks:install`.** Until then, subagent rows close only by rules 1 and 2, by `SessionEnd`, or by expiry.
- **Cards of ended sessions** stay until #2 (Clear button). This plan only closes their rows.
- **E2 touches the real Claude store and costs money.**
  - It is limited by the exception wording, the `AGENT_MONITOR_LIVE=1` gate, the user's go each time, the `haiku` model and minimal prompts.
  - If `--max-budget-usd` does not work in interactive mode, nothing enforces the USD 1 cap. The cost is kept negligible only by the "hello world" prompts and the 4-scenario limit.
  - Cleanup edits `~/.claude.json` while other Claude sessions may write it. The guarded read-modify-write narrows the race but cannot remove it: a write that lands between the check and the rename can be lost.
  - Cleanup and the after-run check cover only the session folder and the `~/.claude.json` entry. The acceptance notes should list any other trace seen.
  - Global hooks: if `--setting-sources` is missing, the live test needs the real dashboard stopped, and refuses to start otherwise.
- **Nearby, not planned.**
  - A subagent `Stop` that carries `agent_id` is mapped to `finished` on the main card by `eventFromHook`. That is existing behaviour; only rule 3 handles it here.
  - `tests/e2e/stack.ts` duplicates the setup in `ui.e2e.test.ts`.
  - The server has no SIGTERM handler.
- **Grok and Codex.** They keep the exit 1 on 5xx and Grok's deny on expiry. The shared router path and `upsertDiscovered` must keep their branches unchanged. The regression tests guard this.

## Open questions
1. **A terminal answer after the hold ended.** Resolved 2026-12-19: "the terminal is master". A transcript rejection or a matching PostToolUse upgrades an expired row to the terminal outcome, and a terminal outcome is never overwritten. The bound is set by 1b.
   - **1b (resolved 2026-12-19: yes). Bound late upgrades to the current turn?** Recommended: yes. Only expired rows created after the session's last `UserPromptSubmit` can be upgraded, and pending rows are matched before expired ones. Without a tool-call id, a later identical call (for example `npm test` run again) would otherwise relabel an old expired row.
     - Step 3c is planned with this answer: `sinceIso` from `findLatestTaskStart`, plus one E1 case and a StateStore test.
     - If the user declines, drop `sinceIso`. The bound is then the retention plus the 50 newest per card, and that E1 case is removed.
2. **SessionEnd.** Resolved 2026-12-19: on `SessionEnd`, close every open row of that session as `answered_in_terminal` (`resolvedBy: terminal`). Removing cards of ended sessions is #2.
3. **Where outcomes show.** Resolved 2026-12-19: in the database and the API only (WebSocket frame, approve/reject response). No UI display and no `recentApprovals`. A card-UI history view will be a new feature issue.
4. **E2 and `~/.claude.json`.** Resolved 2026-12-19: after every run, delete or revert only what the test created: the scratch session folder under `~/.claude/projects/`, and the scratch entry in `~/.claude.json`. Never restore whole files from a backup. An after-run check confirms nothing remains. This is in the exception wording and in step 5.
5. **E2 and the global dashboard hooks.** Resolved 2026-12-19: `--setting-sources project,local` if the step-5 probe finds it. Otherwise the live test refuses to start while `:8787` has a listener. This check lives only in the live test, so step 6 still removes it from the instructions.
6. **E2 model and cost cap.** Resolved 2026-12-19: `haiku`, a USD 1 cap per run, at most 4 scenarios. If `--max-budget-usd` does not work in interactive mode, there is no usage-summing fallback; every prompt stays at "hello world" level instead.
