# Antigravity (`agy`) monitor-only dashboard cards

- Date: 2026-12-23
- State: parked (research & spikes complete; awaiting upstream `agy`/SDK changes or Option A+/B go-ahead)
- Request: Enable `agent-dashboard` for `agy` main sessions and subagents while keeping the terminal working in parallel as if the dashboard were not running, without re-evaluating pre-approved actions.
- Brief: [brief.md](brief.md) (confirmed 2026-12-23).
- Research & Spikes: [research.md](research.md) (plan review, Spike C `--hub`/`server`/`agentview`, Spike D `acp`/Python SDK).

## Why this plan is monitor-only

True Claude-style parallel accept/reject is **not possible** with `agy` 1.6.3's supported hooks:

1. **No `PermissionRequest` hook.** `hooks.json` only fires `SessionStart`, `PreToolUse`, `PostToolUse`, `PreInvocation`, `PostInvocation`, and `Stop` (no `PermissionRequest`, `Notification`, or `SubagentStop`).
2. **Hooks block synchronously before permissions.** `PreToolUse` runs *before* the tool executes and *before* `agy` checks `Deny > Ask > Allow`. Holding `PreToolUse` for the dashboard would:
   - re-prompt actions already pre-approved in `agy`'s allowlist/sandbox/session cache, and
   - stall the terminal with no prompt shown in parallel until the hook returns or times out.
3. **No public approval RPC.** `ConversationService` (`CreateConversation`, `ListConversations`, `GetConversation`, `UpdateConversation`, `DeleteConversation`) has no approve/reject or pending-permission methods.

Because of this, the user confirmed (A1) a **monitor-only** integration in `agent-dashboard`:
- Hooks return immediately with empty stdout and exit `0` (never blocking, never altering permission decisions).
- Pre-approved actions and terminal prompts behave identically to running without the dashboard.
- Actual accept/reject for `Ask` prompts happens in the terminal, `agy agentview`, or `agy --hub` (port 4400).
- See [Future phase](#future-phase-when-agy-adds-parallel-approval-hooks) for what unlocks in-dashboard Approve/Reject later.

## Goal
- Live `agy` main sessions appear as `Antigravity · <workspace>` cards in the card UI (`apps/web/src/argo/`), showing status, task (`lastUserInput`), current tool, active time, and session updates.
- Subagent conversations group onto their parent session's card (via `ConversationService/GetConversation` metadata, gated on Step 0 probe P2/P4). If the probe shows hook processes do not inherit the LS env vars, fall back cleanly to one card per `conversationId`.
- Zero impact on `agy` when the dashboard is slow, stopped, returning 5xx, or not running: every `agy` hook exits `0` with empty stdout within `1500` ms.
- Zero changes to pre-approved actions, permission evaluation, or terminal prompts.
- Frozen classic UI (`apps/web/src/App.tsx`, `apps/web/src/styles.css`) stays completely untouched and compiles cleanly.
- Grok, Codex, Claude, and OpenCode paths stay completely unchanged.

## Non-goals
- Holding `PreToolUse` to wait for dashboard Approve/Reject clicks.
- Re-implementing `agy`'s `Deny > Ask > Allow` policy parser in the hook.
- Wrapping `agy acp` (replaces the normal interactive `agy` TUI).
- Using undocumented internal language-server RPCs (`LanguageServerService`, etc.).
- Changes to `apps/web/src/App.tsx`, `apps/web/src/styles.css`, or `HistoryProviderFilter`.
- Adding an `AgyProvider` background process poller (optional follow-up only if Step 0 shows hooks alone miss crash/exit cleanup).
- Adding a new `agy.svg` icon (fallback icon-less header works cleanly; an SVG can be added in a later polish step if desired).
- Adding any new dependencies.

## Assumptions
1. `agy` loads global hooks from `~/.gemini/config/hooks.json` using the named-hook map format documented in `agy-customizations/docs/hooks.md`. Step 0 verifies this.
2. User hooks returning exit `0` with empty stdout cause `agy` to proceed identically to having no hook (no warnings, no forced prompt, no permission bypass). Step 0 verifies this.
3. The hook forwarder stays non-blocking (`1500` ms timeout) for all `agy` events and exits `0` with empty stdout on every outcome (200, 5xx, error, timeout).
4. Subagent grouping (A3) depends on whether hook subprocesses inherit `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN`. Step 0 P2 decides whether Step 3 uses `GetConversation` or falls back to per-`conversationId` cards.
5. `agentId` for an `agy` main card is `stableId('agy', rootConversationId)` (or `stableId('agy', conversationId)` when no parent/root is available). Subagent activity is tracked in `metadata.subagents` (or separate card in the fallback).
6. Classic UI (`apps/web/src/App.tsx`) keeps compiling without any edit because `HistoryProviderIdentity` and `HistoryProviderIcon` already have default fallbacks, and `HistoryProviderFilter` is unchanged.

## Context
- **Shared types** (`packages/shared/src/types.ts`):
  - `AgentProviderType = 'claude' | 'codex' | 'grok' | 'gemini' | 'opencode'` -> add `'agy'`.
  - `HistoryProviderFilter` unchanged.
- **Forwarder** (`scripts/agent-hook-forwarder.mjs`):
  - Line 40: `hookEventName = String(payload.hook_event_name ?? payload.hookEventName ?? payload.type ?? '')` (already supports camelCase `hookEventName`).
  - Line 41–43: `isBlockingApproval` matches Claude `PermissionRequest` and Grok `pre_tool_use` only — `agy` naturally stays non-blocking (`1500` ms timeout).
  - Line 61: `if (res.statusCode && res.statusCode >= 500) process.exit(provider === 'claude' ? 0 : 1);` -> update to also exit `0` for `agy`.
  - Lines 68–70: prints stdout only when `responseJson?.hookSpecificOutput || responseJson?.decision`. Router returns `{ ok: true }` for `agy`, so stdout stays empty.
- **Hook installer** (`scripts/install-hooks.mjs`):
  - Manages Claude (`~/.claude/settings.json`), Codex (`~/.codex/hooks.json`), and Grok (`~/.grok/hooks/agent-monitor.json`).
  - Will add `installAgy` / `uninstallAgy` targeting `~/.gemini/config/hooks.json`, preserving all other top-level named hook keys (only owning the `"agent-monitor"` key).
  - **Remember:** Agents never run `npm run hooks:install` or `npm run hooks:uninstall`.
- **Router** (`apps/server/src/http/router.ts`):
  - `hookProvider(pathname)`: add `/api/hooks/agy` -> `'agy'`.
  - `isBlockingApproval`: remains false for `'agy'`. Returns `{ ok: true }`.
- **StateStore** (`apps/server/src/services/StateStore.ts`):
  - `providerLabel`: add `case 'agy': return 'Antigravity';`.
  - `eventFromHook`: widen provider union to `'claude' | 'codex' | 'grok' | 'agy'`.
  - `isCompletableCompletionEvent`: include `'agy'` only if `Stop` should write task history (check in Step 2; note `Stop` carries `lastUserInput` and `terminationReason`).
  - Keep `applyTerminalAnswers`, `applyClaudeWaitingRule`, Codex `keepHookState`, and Grok approval paths untouched.
- **Web card UI** (`apps/web/src/agentModel.ts`, `apps/web/src/argo/cardModel.ts`, `apps/web/src/argo/ArgoApp.tsx`):
  - `agentModel.ts`: `providerLabel` adds `case 'agy': return 'Antigravity';`. `isActionableApproval` stays Claude/Grok only.
  - `cardModel.ts`: `providerIconPath` adds `case 'agy': return undefined;`.
  - If Step 3 tracks active subagents on the parent card (`metadata.subagents`), Step 4 renders a compact read-only subagent count/list in `ArgoApp.tsx` (or keeps `currentTool` updated via pure helpers in `cardModel.ts`).

## Approach
Keep `agy`-specific parsing and LS metadata lookup isolated behind two small pure/narrow modules so existing provider paths remain untouched:

1. **`apps/server/src/util/agyHook.ts` (pure).**
   - `parseAgyHookEvent(input: Record<string, unknown>, ts: string): AgentEvent`
   - Reads camelCase `agy` fields:
     - `conversationId` -> `providerInstanceId` (or `rootConversationId` when `__agent_monitor.agy.rootConversationId` is provided by the forwarder, storing the originating `conversationId` as subagent metadata).
     - `hookEventName` mapping:
       - `SessionStart` -> `heartbeat` (session opened, possibly before user prompt; Step 0 confirms)
       - `PreInvocation` -> `started` when `invocationNum === 0`, else `heartbeat`
       - `PreToolUse` -> `tool_started` (`toolCall.name`, `toolCall.id`, `toolCall.args` summary)
       - `PostToolUse` -> `tool_finished` (`toolCall.name`, `toolCall.id`, optional `error`)
       - `PostInvocation` -> `heartbeat`
       - `Stop` -> `error` when `terminationReason === 'ERROR'`, else `idle` (important: `agy` has no `SessionEnd`, and `Stop` fires at the end of every turn; mapping `Stop` to `finished` would immediately hide the card because `isVisibleAgent` excludes `finished` and `isRecentFinishedClaude` is Claude-only; confirm `USER_CANCELED` vs `NO_TOOL_CALL` nuance in Step 0).
     - `lastUserInput` -> normalized `task` on `event.payload` (cleaned with `cleanTaskText`).
     - `cwd` (falling back to `workspacePaths[0]`) -> normalized `cwd` on `event.payload` (so `StateStore.getCwd` reads it).
     - `toolCall.name` -> normalized `tool_name` on `event.payload` for `reduceAgent` / `currentTool`.
     - `error` -> normalized `error` on `event.payload`.
     - If `parentConversationId` is set and differs from `conversationId`, attaches normalized subagent info in event payload without creating a separate card.
2. **`scripts/agy-conversation-meta.mjs` (or small helper inlined/imported by `agent-hook-forwarder.mjs`).**
   - Only enabled if Step 0 P2 confirms `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN` are present in hook env.
   - Calls `POST http://$ANTIGRAVITY_LS_ADDRESS/product.v1.ConversationService/GetConversation` with `{ conversationId }`, headers `Content-Type: application/json`, `Connect-Protocol-Version: 1`, `x-antigravity-csrf-token: $ANTIGRAVITY_CSRF_TOKEN`, and a **250 ms** timeout.
   - Reads only `metadata.parentConversationId`, `metadata.rootConversationId`, and `state.summary`.
   - Caches result per `conversationId` in memory — wait, each hook invocation is a short-lived process, so to avoid adding 1 RPC per tool call, only query when `hookEventName === 'SessionStart'` or `hookEventName === 'PreInvocation'` (`invocationNum === 0`), OR cache in a small `os.tmpdir()` map keyed by `conversationId` (decide after Step 0 P2/P5 latency measurement).
   - Strictly fail-open: any missing env var, HTTP error, non-JSON body, or timeout returns `undefined` and never writes to stdout/stderr or changes exit code.
3. **Subagent state on the parent card (`StateStore.ts` + `cardModel.ts`).**
   - When an event arrives for a subagent (`conversationId !== rootConversationId`):
     - Do **not** overwrite the parent card's `status` to `finished`/`idle` when the subagent fires `Stop`, and do **not** overwrite the parent card's `currentTool` on subagent `PreToolUse`/`PostToolUse` — update `agent.metadata.subagents[id]` instead.
     - Update a compact map in `agent.metadata.subagents` (keyed by subagent `conversationId`: `{ id, summary?, status, currentTool?, updatedAt }`) so the parent card stays `running` while a subagent is active and can display subagent rows/status in `ArgoApp.tsx`.
     - Clear stale subagents after `Stop` (or mark `finished`) so the card doesn't linger on a dead subagent.
   - Fallback if Step 0 P2 shows hooks do **not** inherit LS env vars: omit Step 3's LS call and show one card per `conversationId` (still monitor-only, still zero terminal impact).

## Steps
Each step follows AGENTS.md Workflow B once the user starts this plan (branch `feat/agy-approvals` from `main`).
- Full check: `npm run typecheck && npm test && npm run test:system && npm run build`.
- Also run `npm run test:e2e` on steps touching `apps/web/`.
- Suggested task files: `01-shared-type-and-parser`, `02-forwarder-router-store`, `03-subagent-grouping`, `04-card-ui`, `05-install-hooks`, `06-system-and-e2e`.

0. **Read-only/scratch probe of `agy` 1.6.3 hook runtime (orchestrator, before Step 1).**
   - Use a temporary workspace `.agents/hooks.json` in a scratch directory under `/tmp` (never `~/.gemini/config/hooks.json`, never run `npm run hooks:install`). Only run with the user's explicit go, because starting an `agy` session writes to `agy`'s session store.
   - Record **shapes, booleans, and timings only** in `status.md` Notes (no user prompt text, no token values, no real project paths):
     - **P1.** Exact JSON keys on stdin for `SessionStart`, `PreInvocation`, `PreToolUse`, `PostToolUse`, `PostInvocation`, `Stop` — for both main session and an `invoke_subagent` call. Verify `toolCall.name` / `toolCall.id` / `toolCall.args` shapes and whether `conversationId` differs for subagents.
     - **P2.** Whether hook subprocesses inherit `ANTIGRAVITY_LS_ADDRESS`, `ANTIGRAVITY_CSRF_TOKEN`, `ANTIGRAVITY_CONVERSATION_ID`, and `ANTIGRAVITY_PROJECT_ID` (yes/no per variable name only; never print values).
     - **P3.** Whether `matcher: "*"` or `""` (documented in `hooks.md`) vs `".*"` fires for all tools, and confirm both empty stdout and `{"decision":"allow"}` log zero errors and leave pre-approved commands, `Ask` prompts, and `Deny` rules completely unchanged.
     - **P4.** If P2 is yes: whether hook subprocesses can reach `ConversationService/GetConversation` without sandbox HTTP 403 blocking, and whether calling it for a subagent `conversationId` returns `metadata.parentConversationId` and `metadata.rootConversationId` (key names & equality booleans only).
     - **P5.** Wall-clock overhead of a no-op Node hook command per `PreToolUse` (median ms) and whether `node` on `PATH` works under `sh -c`.

1. **Shared `'agy'` type and pure `agyHook.ts` parser.**
   - `packages/shared/src/types.ts`: add `'agy'` to `AgentProviderType` (leave `HistoryProviderFilter` untouched).
   - `apps/server/src/util/agyHook.ts`: pure `parseAgyHookEvent`, `extractAgySubagent`, `agyToolName`, `agySummary`.
   - `apps/server/src/util/agyHook.test.ts`: unit tests covering every event type from P1, `PreInvocation` `invocationNum === 0` vs `> 0`, `Stop` `terminationReason` (`NO_TOOL_CALL`, `ERROR`, `USER_CANCELED`), missing/malformed fields, camelCase `toolCall`, and subagent payload routing when `__agent_monitor.agy` carries `rootConversationId` vs absent.
   - Files: `packages/shared/src/types.ts`, `apps/server/src/util/agyHook.ts`, `apps/server/src/util/agyHook.test.ts`.
   - Verify: `node_modules/.bin/tsx --test apps/server/src/util/agyHook.test.ts`, then full check.

2. **Forwarder, router, and `StateStore` wiring (monitor-only).**
   - `scripts/agent-hook-forwarder.mjs`: on 5xx, exit `0` with no stdout for `agy` as well as `claude`. Keep `agy` non-blocking (`1500` ms timeout). Never print stdout unless `hookSpecificOutput` or `decision` is present.
   - `apps/server/src/http/router.ts`: accept `/api/hooks/agy` in `hookProvider`; never call `waitForApproval` for `agy`; return `{ ok: true }`.
   - `apps/server/src/services/StateStore.ts`: widen `eventFromHook` provider union to include `'agy'` and delegate `'agy'` to `parseAgyHookEvent`; add `case 'agy': return 'Antigravity';` in `providerLabel`. Ensure `applyEvent` ignores `agy` for `applyTerminalAnswers`, `applyClaudeWaitingRule`, and Codex/Grok branches.
   - `apps/server/src/services/StateStore.agy.test.ts`: unit tests (temp `AGENT_MONITOR_DATA_DIR`, dynamic import) covering full `SessionStart -> PreInvocation -> PreToolUse -> PostToolUse -> Stop` lifecycle, verifying no `ApprovalRequest` is ever created and Claude/Grok/Codex behaviour is unchanged.
   - Files: `scripts/agent-hook-forwarder.mjs`, `apps/server/src/http/router.ts`, `apps/server/src/services/StateStore.ts`, `apps/server/src/services/StateStore.agy.test.ts`.
   - Verify: `node_modules/.bin/tsx --test apps/server/src/services/StateStore.agy.test.ts`, `npm run test:system`, then full check.

3. **Subagent grouping onto parent card (gated on Step 0 P2/P4).**
   - *If P2 and P4 confirm LS env inheritance and parent/root fields:*
     - Add `scripts/agy-conversation-meta.mjs` (or small pure parser + 250 ms HTTP caller imported by `scripts/agent-hook-forwarder.mjs`) that queries `ConversationService/GetConversation` when env vars exist, strictly fail-open, and attaches `__agent_monitor.agy = { parentConversationId, rootConversationId, summary }` to the forwarded payload.
     - Cache lookup strategy based on P5 latency (e.g. only on `SessionStart` / `PreInvocation(0)` plus server-side `agyConversationParents` map in `StateStore` so subsequent `PreToolUse`/`PostToolUse` events don't even pay the local HTTP call — wait: forwarder attaches `rootConversationId` only when missing, or server caches `conversationId -> rootConversationId` when `SessionStart` arrives, AND forwarder looks up once per `SessionStart` / unknown id).
     - Update `StateStore.ts` so subagent `Stop` updates `agent.metadata.subagents` instead of finishing the parent card, and main `Stop` clears finished subagents.
     - Tests: `apps/server/src/services/StateStore.agySubagents.test.ts` and forwarder unit test using a local stub HTTP server standing in for `ConversationService/GetConversation` (testing 200, parent+root, timeout, 500, missing env vars).
   - *If P2 is no:* mark this step skipped in `status.md` with note "Fallback: one card per `conversationId`", and remove subagent grouping logic from Step 4.
   - Files: `scripts/agy-conversation-meta.mjs`, `scripts/agy-conversation-meta.test.ts`, `scripts/agent-hook-forwarder.mjs`, `apps/server/src/services/StateStore.ts`, `apps/server/src/services/StateStore.agySubagents.test.ts`.
   - Verify: `node_modules/.bin/tsx --test scripts/agy-conversation-meta.test.ts apps/server/src/services/StateStore.agySubagents.test.ts`, then full check.

4. **Card UI support for `'agy'` (and read-only subagent chips if Step 3 ran).**
   - `apps/web/src/agentModel.ts`: add `case 'agy': return 'Antigravity';` in `providerLabel`. Confirm `isActionableApproval` stays `claude` and `grok` only.
   - `apps/web/src/argo/cardModel.ts`: add `case 'agy': return undefined;` in `providerIconPath`. Add pure `agySubagents(agent)` helper (if Step 3 ran) returning validated active subagent entries for display.
   - `apps/web/src/argo/ArgoApp.tsx` & `apps/web/src/argo/argo.css`: thin read-only display for active `agy` subagents (only if Step 3 ran; keep Approve/Reject absent because monitor-only).
   - Notice: frozen `apps/web/src/App.tsx` and `apps/web/src/styles.css` are NOT edited.
   - Files: `apps/web/src/agentModel.ts`, `apps/web/src/argo/cardModel.ts`, `apps/web/src/argo/cardModel.test.ts`, `apps/web/src/agentModel.test.ts`, optionally `apps/web/src/argo/ArgoApp.tsx` and `apps/web/src/argo/argo.css`.
   - Verify: `node_modules/.bin/tsx --test apps/web/src/agentModel.test.ts apps/web/src/argo/cardModel.test.ts`, `npm run test:e2e`, then full check.

5. **`install-hooks.mjs` support for `~/.gemini/config/hooks.json`.**
   - Add `installAgy` / `uninstallAgy` targeting `join(homedir(), '.gemini', 'config', 'hooks.json')`.
   - Merge only the top-level `"agent-monitor"` key using the matcher verified in Step 0 P3 (`"*"` default per `hooks.md`), timeout `5` s, events `SessionStart`, `PreToolUse`, `PostToolUse`, `PreInvocation`, `PostInvocation`, `Stop`.
   - Back up existing file to `.agent-monitor.bak` before writing (matching Claude/Codex).
   - On uninstall, delete only `"agent-monitor"`; leave other named hooks intact (remove file only if no other keys existed? No — safer to write `{}` or match `uninstallCodex` which writes the cleaned object back).
   - Extract the pure JSON transform (`mergeAgyHooks` / `removeAgyHooks`) or test against a temp `HOME` in `scripts/install-hooks.test.ts` (never run `npm run hooks:install` against the real home dir!).
   - Files: `scripts/install-hooks.mjs`, `scripts/install-hooks.test.ts` (or a small pure helper `scripts/agy-hooks-config.mjs` + `.test.ts` so tests never invoke the CLI side effects).
   - Verify: `node_modules/.bin/tsx --test scripts/agy-hooks-config.test.ts`, then full check.

6. **System and E2E tests (monitor-only, real forwarder).**
   - `tests/system/agy-hooks.system.test.ts`:
     - `POST /api/hooks/agy` for `SessionStart`, `PreInvocation`, `PreToolUse`, `PostToolUse`, `Stop` returns `200 { ok: true }` immediately, creates no `ApprovalRequest`, updates card status and task, broadcasts WebSocket `agent` frames.
     - Subagent event (when Step 3 ran) updates the parent card without creating a second card and without finishing the parent on subagent `Stop`.
     - Forwarder invoked against stopped server, 503 stub, and live server: always exits `0` with empty stdout.
   - `tests/e2e/agy.e2e.test.ts` (card UI):
     - Drives `agy` hook fixtures through `runForwarder` (generalize `tests/e2e/forwarder.ts` with a `provider` arg defaulting to `'claude'`).
     - Verifies the `Antigravity · <workspace>` card appears, updates tool name during `PreToolUse`, shows no Approve/Reject buttons, shows subagent summary (if Step 3 ran), and updates on `Stop`.
   - Files: `tests/system/agy-hooks.system.test.ts`, `tests/e2e/forwarder.ts`, `tests/e2e/agyFixtures.ts`, `tests/e2e/agy.e2e.test.ts`.
   - Verify: `npm run test:system`, `npm run test:e2e`, then full check.

## Seams under test
| Seam | Tests |
|---|---|
| `apps/server/src/util/agyHook.ts` | Event mapping for all 6 events, `invocationNum === 0`, `terminationReason`, camelCase `toolCall`, malformed payloads, subagent routing |
| `scripts/agy-conversation-meta.mjs` (if Step 3 runs) | `GetConversation` parsing, missing env vars, 250 ms timeout, 500 error, non-JSON, never throws or writes stdout |
| `scripts/agent-hook-forwarder.mjs` | `agy` exits `0` with empty stdout on 200, 5xx, error, timeout; never blocks past `1500` ms |
| `StateStore` (`agy` branch) | Full lifecycle, no `ApprovalRequest` created, subagent `Stop` leaves parent running, other providers unchanged |
| `scripts/agy-hooks-config.mjs` | Preserves sibling named hooks on install and uninstall, creates valid named-hook schema with regex matcher and 5 s timeout |
| `apps/web/src/agentModel.ts` & `argo/cardModel.ts` | `'agy'` label, icon path `undefined`, not actionable, subagent validation |
| System & E2E (`agy-hooks.system.test.ts`, `agy.e2e.test.ts`) | End-to-end forwarder -> server -> WebSocket -> card UI, zero stdout, zero approval buttons |

## Risks
- **Hook spawn overhead on every tool call.** Every `PreToolUse` / `PostToolUse` spawns Node (`~30-80` ms). Step 0 P5 measures this on the user's machine. If it feels noticeable, the plan can either keep only `SessionStart`/`PreInvocation`/`Stop` (losing live tool name) or use a tiny faster forwarder.
- **No process discovery.** Without an `AgyProvider` polling processes, a crashed or `kill -9`'d `agy` session may stay `running` until server restart (`StateStore` parks pid-less active agents as `idle` on restart). Acceptable for v1; process discovery can be a follow-up if needed.
- **No subagent identity if P2 is negative.** If `agy` strips `ANTIGRAVITY_LS_ADDRESS` / `ANTIGRAVITY_CSRF_TOKEN` from hook subprocesses, Step 3 falls back to one card per `conversationId` — no crash, just separate cards instead of grouped subagents.
- **Per-event `GetConversation` latency.** If Step 3 calls `GetConversation` on every event, it adds local RPC latency. Caching `conversationId -> rootConversationId` on the server (or only querying on `SessionStart` / unknown `conversationId`) keeps steady-state overhead to zero extra RPCs.
- **Classic UI frozen.** In `?ui=classic`, `'agy'` sessions render with generic `<Terminal />` icon and raw `'agy'` label, and `'agy'` is absent from the classic history provider filter dropdown. Accepted per repo conventions.
- **User must run `npm run hooks:install`.** Agents never edit `~/.gemini/config/hooks.json`.
- **Optional `statusLine` waiting telemetry.** Spike C ([research.md](research.md)) found that `agy`'s `statusLine` / window `title` commands receive `tool_confirmation_pending` and `subagents[].status` (`"waiting"`). A future enhancement can ingest this read-only telemetry to show an accurate "Waiting for approval" badge without blocking `PreToolUse`.

## Future phase (when `agy` adds parallel approval hooks)
Enabling true Claude-style Approve/Reject in `agent-dashboard` without breaking pre-approved actions or blocking the terminal requires `agy` upstream support for:
1. A **`PermissionRequest`**-equivalent hook that fires *only* after `agy` evaluates `Deny > Ask > Allow` to `"Ask"`, and runs **in parallel** with the terminal prompt (accepting `allow` / `deny` or empty no-decision).
2. **`agent_id` / `agent_type` / `parentConversationId`** directly on hook stdin payloads (plus a `SubagentStop`-equivalent event).

Once `agy` exposes those, a follow-up plan can reuse the exact terminal-first architecture already built for Claude (`claudeDecision.ts`, `subagentId`/`subagentType`, `applyTerminalAnswers`, card-UI multi-row approvals, and fail-open exit 0 on timeout/5xx/error).

## Open questions
None blocking plan creation. Step 0 P1–P5 (requires user's explicit go before starting a scratch `agy` session) resolves the runtime payload shapes, matcher, env inheritance, and hook latency before Step 1 starts.
