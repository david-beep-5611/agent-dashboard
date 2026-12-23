# Research & Spikes: Antigravity (`agy`) Dashboard Integration & Approvals

- Date: 2026-12-23
- Target CLI: `agy 1.6.3`
- Status: Research & spikes complete; implementation parked while waiting on upstream `agy` / SDK approval surfaces (or decision between Option A+ and Option B).
- Related: [brief.md](brief.md), [plan.md](plan.md), [status.md](status.md)

## Executive Summary

We evaluated how `agent-dashboard` can monitor Antigravity (`agy`) sessions and provide Accept/Reject approval controls for both main agents and subagents, comparable to Claude Code.

**Bottom line:** True Claude-style **parallel terminal-first** Accept/Reject (where pre-approved actions never double-prompt and the terminal prompt remains usable alongside the dashboard) is **not possible** with `agy 1.6.3`'s documented surfaces:
- `hooks.json` has no `PermissionRequest` hook, no `SubagentStop`, no `SessionEnd`, and no async hook execution. `PreToolUse` runs synchronously *before* `agy` evaluates `Deny > Ask > Allow`.
- `agy server` / `agy --hub` / `agy agentview` expose **no** public approval RPC, deep-link route, or iframe contract (Spike C).
- `agy acp` and the Antigravity Python SDK (`google-antigravity`) both support programmatic approvals (including subagent bubbling / recursive hooks), but **neither can attach** to an existing interactive `agy` terminal TUI (Spike D).

Two practical paths exist today, plus one notable discovery from Spike C:
1. **Option A+ (Monitor-only hooks + `statusLine` telemetry):** Zero terminal blocking and zero double-prompting. Spike C uncovered that `agy`'s documented `statusLine` / window `title` commands receive JSON containing `tool_confirmation_pending` and `subagents[].status` (`"waiting"`), which could let monitor-only cards show an accurate "Waiting for approval" badge while actual approval stays in the terminal / `agy agentview --needs-you` / `agy --hub`.
2. **Option B (Opt-in Grok-style blocking `PreToolUse`):** Uses `agy`'s documented `PreToolUse` decision JSON (`allow`, `deny`, `ask`, `force_ask`) gated by a tool regex, with a "Defer to terminal" (`ask`) button. Works for main agents and subagents (grouped via `ConversationService/GetConversation`), at the cost of pausing the terminal while waiting and firing before `agy`'s allowlist/sandbox.

---

## 1. Baseline: Existing Providers in `agent-dashboard`

Verified against the repository on 2026-12-23:

| Provider | Approval model in `agent-dashboard` | Subagent handling | Key files |
|---|---|---|---|
| **Claude** | **Parallel terminal-first:** Claude fires `PermissionRequest` only when prompting, in parallel with the terminal. Dashboard can Approve/Reject or ignore (terminal answer clears the row via transcript/PostToolUse reconciliation). | Native `agent_id` / `agent_type` on hook payloads; multiple main + subagent approval rows render on one parent card. | `apps/server/src/util/claudeApproval.ts`, `apps/server/src/services/terminalAnswers.ts`, `apps/server/src/http/claudeDecision.ts`, `apps/web/src/argo/cardModel.ts` |
| **Grok** | **Blocking `PreToolUse`:** Server holds `pre_tool_use` (up to `570s`) for tools matching `AGENT_MONITOR_GROK_APPROVAL_TOOLS`, returning `{ decision: 'allow' \| 'deny' }`. | None. | `apps/server/src/http/router.ts`, `apps/server/src/services/StateStore.ts` |
| **Codex** | **Non-blocking monitor:** `timeout: 5`, `isActionableApproval = false` (answer in terminal). | None. | `scripts/install-hooks.mjs`, `apps/server/src/services/StateStore.ts` |
| **OpenCode** | **No approval flow** (`apps/server/src/config.ts:22`). SQLite discovery only. | Subagents explicitly excluded (`WHERE parent_id IS NULL`). | `apps/server/src/providers/opencode/opencodeStore.ts` |

---

## 2. Architecture Options Evaluated

| Option | Normal `agy` TUI | Dashboard Approve/Reject | Parallel TUI | Pre-approved OK | Status |
| --- | --- | --- | --- | --- | --- |
| **A.** Monitor-only hooks + `statusLine` | Yes | No | Yes | Yes | Viable (no buttons) |
| **B.** Opt-in blocking `PreToolUse` | Yes | Yes | No | Partial | Viable (with trade-offs) |
| **C.** `agy server` / `--hub` bridge | — | Blocked | — | — | Ruled out |
| **D1.** `agy acp` client | No | Yes | No | Yes | Replaces native TUI |
| **D2.** Python SDK | No | Yes | No | SDK policy | Ruled out |

---

- **Option A — Monitor-only hooks (+ optional `statusLine` telemetry):**
  - Keeps normal `agy` TUI untouched with zero blocking and zero double-prompting.
  - No Approve/Reject buttons in `agent-dashboard` (answer prompts in terminal, `agy agentview --needs-you`, or `agy --hub`).
  - Optional `statusLine` telemetry (`tool_confirmation_pending`, `subagents[].status`) can still drive an accurate "Waiting for approval" badge.

---

- **Option B — Opt-in Grok-style blocking `PreToolUse`:**
  - Only documented way to put Approve/Reject buttons in `agent-dashboard` while keeping the normal `agy` TUI.
  - Supports both main agents and subagents (`PreToolUse` fires recursively; group onto parent card via `GetConversation`).
  - Actions map to `allow` / `deny` + a "Defer to terminal" (`ask`) escape hatch.
  - Trade-offs: terminal pauses while the hook waits (not parallel), and `PreToolUse` fires before `agy`'s allowlist/sandbox (requires a tool regex).

---

- **Option C — `agy server` / `agy --hub` / `agy agentview` bridge:**
  - **Ruled out:** `agy server` exposes no public approval RPC, and `agy --hub` has no documented per-conversation deep-link URL or iframe contract.

---

- **Option D1 — `agy acp` client:**
  - Supports native `session/request_permission` (`allow_once`, `allow_always`, `reject_once`, `reject_always`) and inherits CLI auth + `settings.json`.
  - Trade-off: strictly headless; cannot attach to an existing `agy` terminal session. `agent-dashboard` (or a custom ACP wrapper) must launch and host the session, replacing `agy`'s native TUI.

---

- **Option D2 — Antigravity Python SDK (`google-antigravity`):**
  - **Ruled out:** supports `@hooks.pre_tool_call_decide` (including recursive subagent calls), but cannot attach to existing CLI sessions, replaces the native TUI, and introduces a Python runtime + bundled binary + API-key setup.

---

## 3. Spike C: `agy server`, `agy --hub`, and `agy agentview`

**Method:** Read-only inspection of `agy 1.6.3` (`--version`, `--help`, `server --help`, `agentview --help`, `conversations --help`, `remote-control --help`, `changelog`), built-in skill docs (`agy-customizations/docs/hooks.md`, `conversations/SKILL.md`, `antigravity_guide/`), and official `antigravity.google` docs. No live sessions started; no local ports or undocumented RPCs probed.

### Findings
1. **CLI surface (`agy 1.6.3`):**
   - Global flags: `--hub`, `--hub-port <port>` (default `4400`), `--server`, `--no-server`, `--remote-control`, `--mode <accept-edits|auto|plan>`, `--sandbox`, `--dangerously-skip-permissions`, `-r`/`--resume`, `-c`/`--continue`, `-p`/`--print`, `--output-format <text|json|stream-json>`.
   - `agy server <start|status|stop|restart|run>`: manages the shared local CLI server; exposes no API/port/token flags.
   - `agy agentview [search] [--needs-you] [--remote-agent]`: keyboard-driven TUI over the shared local server (`Space` preview, `1` allow, `2` deny).
2. **Public approval API:** **None.**
   - `ConversationService` (`POST http://$ANTIGRAVITY_LS_ADDRESS/product.v1.ConversationService/<Method>`) exposes only 5 CRUD methods: `CreateConversation`, `ListConversations`, `GetConversation`, `UpdateConversation`, `DeleteConversation`.
   - `GetConversation` returns `metadata.parentConversationId`, `metadata.rootConversationId`, `state.summary`, and `state.runState` (`RUN_STATE_IDLE | RUN_STATE_RUNNING | RUN_STATE_CANCELLING`) — no pending-approval state or approve/reject RPC.
   - `agy --hub` uses a private WebSocket (`/connect-websocket`) authenticated via a startup URL fragment (`http://localhost:4400/#t=<token>`) with `Origin` == `Host` checks.
3. **Deep-linking / embedding:** **Not documented.**
   - No per-conversation URL route, CORS allowlist, or iframe embedding contract is published (CSP headers are enabled).
   - `agent-dashboard` cards can at most show a copyable `agy -r <id>` or `agy agentview --needs-you` hint.
4. **Subagents in `agentview` / `--hub`:**
   - Waiting subagents, `/swarm` workers, and `run_workflow` agents bubble approvals to the parent conversation with `type: role` labels and the requesting subagent/resource (hardened across v1.6.1–1.6.3).
5. **Bonus discovery — read-only `statusLine` / window `title` telemetry:**
   - Documented custom `statusLine` / window `title` commands receive JSON payloads including `tool_confirmation_pending` (boolean) and `subagents[].status` (including `"waiting"`).
   - While not an approval control channel, this provides an accurate, non-blocking signal for "Waiting for approval" badges and subagent states on monitor-only cards.

---

## 4. Spike D: `agy acp` and Antigravity Python SDK

**Method:** Read-only inspection of `agy acp --help`, built-in SDK docs (`antigravity_guide/references/sdk.md`), official `antigravity.google` docs, Agent Client Protocol docs (`agentclientprotocol.com`), and `github.com/google-antigravity/antigravity-sdk-python`.

### Findings — `agy acp`
- **CLI flags:** `--stdio` (default, JSON-RPC 2.0 over stdin/stdout), `--process-per-session`, `--worker`, `--add-dir`, `--agent`, `--sandbox`, `--dangerously-skip-permissions`, `--include-default-customizations`, `--ide-mcp-port`, `--login`, `--app-data-dir`, `--gemini-dir`, `--log-file`, `--disable-telemetry`. **No flag to attach to a running interactive CLI session.**
- **Permission protocol:** Standard ACP `session/request_permission` with `PermissionOptionKind` (`allow_once`, `allow_always`, `reject_once`, `reject_always`) and `outcome` (`selected` + `optionId`, or `cancelled`). Inherits `~/.gemini/antigravity-cli/settings.json` (`deny`/`ask`/`allow`) and existing CLI auth.
- **Subagents:** ACP defines child `sessionId`s via `subagent_update` notifications; Antigravity docs confirm subagent permissions bubble to the active client session (exact wire shape on `agy 1.6.3` would require a live probe).
- **Trade-off:** Strictly headless. Using `agy acp` means `agent-dashboard` (or a custom dual TUI+WS wrapper) must launch and own the `agy` session, replacing `agy`'s native TUI, `agentview`, and `remote-control`.

### Findings — Antigravity Python SDK (`google-antigravity`)
- **Approval / hook APIs:**
  - `@hooks.pre_tool_call_decide` / `PreToolCallDecideHook` receives `types.ToolCall` (`name`, `args`, `id`) and returns `types.HookResult(allow=True|False, modified_args=...)`.
  - Declarative `google.antigravity.policy` (`confirm_run_command()`, `allow_all()`, allowlists/blocklists, workspace confinement).
  - Subagent spawning appears as `types.BuiltinTools.INVOKE_SUBAGENT` (`invoke_subagent`); `PreToolCallDecideHook` and `PostToolCallHook` cascade recursively into subagent tool calls.
- **Trade-off:** Spawns its own bundled runtime binary via `async with Agent(config)` and cannot attach to an existing interactive `agy` TUI (`conversation_id` + `save_dir` only resume saved trajectories on disk). Introduces a Python runtime, bundled binary, and separate API-key setup (`GEMINI_API_KEY`). Poor fit for `agent-dashboard`.

---

## 5. Workarounds Considered (Keeping Normal `agy` TUI + Card UI)

User evaluated `agy --hub` directly on 2026-12-23 and confirmed it is **not** a substitute for `agent-dashboard`'s card UI; the goal remains staying directly in the normal `agy` TUI with card-based visibility/triage.

| Workaround | Needs CLI restart? | Native `agy` TUI | Parallel TUI + cards | Pre-approved OK | Main cost / risk |
| --- | --- | --- | --- | --- | --- |
| **W1.** PTY wrapper + `statusLine` | Yes (via wrapper) | Yes | Yes | Yes | Brittle TUI keystroke injection |
| **W2.** Dynamic "Away Mode" `PreToolUse` | Once (install hooks) | Yes | No (when ON) | Partial (session cache) | Terminal pauses while ON |
| **W3.** `agy -r <id>` ↔ `agy acp` handoff | Yes (on handoff) | Switched | No (one owner) | Yes | Needs ACP chat UI in dashboard |
| **W4.** `agy server` + `statusLine` badge | Once (`agy server`) | Yes | Yes | Yes | Separate approval UI (`agentview`) |

---

- **W1 — PTY Wrapper (`alias agy=...`) + `statusLine` telemetry:**
  - Launch/reopen `agy` through a thin local PTY wrapper (e.g. Python stdlib `pty`, zero new npm deps) connected to `agent-dashboard`.
  - Keeps 100% native `agy` TUI and real `Deny > Ask > Allow` permission engine (zero double-prompting).
  - `statusLine` (`tool_confirmation_pending`) + `PreToolUse` (tool name/args) drive Approve/Reject buttons on the card; clicking writes the approval keystroke into the PTY while the terminal stays usable in parallel.
  - **Risk:** Keystroke injection into a TUI is fragile (can collide with user typing or break if `agy` changes prompt keybindings/order; only targets the currently focused prompt).

---

- **W2 — Dynamic "Away Mode" Toggle on `PreToolUse`:**
  - Install hooks once (restart `agy` once). Default **Monitor Mode** exits `0` immediately (zero blocking, zero double-prompting).
  - Flip **"Dashboard Approvals: ON"** in `agent-dashboard` when stepping away or triaging multiple sessions + subagents (no CLI restart needed).
  - While ON, the server holds risky `PreToolUse` calls (tool regex + in-memory session "Always Allow" cache) and exposes **Approve** (`allow`/`auto_approve`), **Reject** (`deny`), and **Defer to terminal** (`ask`).
  - **Risk:** Terminal pauses while toggled ON until clicked or timed out; requires Step 0 verification of `allow` vs `auto_approve` against explicit `Deny` rules.

---

- **W3 — Session Handoff (`agy -r <id>` ↔ `agy acp`):**
  - Work in native `agy` TUI normally; close TUI and click **"Resume in Dashboard"** to spawn `agy acp --stdio` on that `conversationId` with native `session/request_permission`, then `agy -r <id>` to return to the terminal.
  - **Risk:** Not simultaneous (one owner at a time) and requires a lightweight ACP prompt/output view in `agent-dashboard`.

---

- **W4 — Shared `agy server` + Dashboard `statusLine` "Needs You" Badge:**
  - Run `agy server start` before opening `agy` terminals; `agent-dashboard` shows monitor-only cards with an accurate "Waiting for approval" badge from `statusLine` telemetry (`tool_confirmation_pending`, `subagents[].status`), while approvals happen in the terminal or `agy agentview --needs-you`.
  - **Risk:** Zero fragility, but no Approve/Reject buttons inside `agent-dashboard`.

---

## 6. Plan Review Findings (Codebase & Local Docs Audit)

Auditing [plan.md](plan.md) against the repository and local `agy-customizations/docs/hooks.md` surfaced six items that have been folded into `plan.md`:

1. **`Stop` is per-turn, not session-exit:** `agy` has `SessionStart` and `Stop`, with no `SessionEnd`. Because `isVisibleAgent` (`StateStore.ts:555`, `agentModel.ts:67`) hides `finished` agents and `isRecentFinishedClaude` (`cardModel.ts:48`) is Claude-only, mapping `Stop` (`NO_TOOL_CALL`) directly to `finished` would make an `agy` card vanish after its first turn. `Stop` should park the card as `idle` (or use a recent-finished window) until a real exit/timeout signal exists.
2. **`reduceAgent` payload normalization:** `StateStore.ts:728-745` reads `tool_name ?? toolName ?? name`, `prompt ?? task ?? message`, `cwd`, and `error ?? message`. `parseAgyHookEvent` must explicitly map `workspacePaths[0]` → `cwd` in addition to `toolCall.name` → `tool_name`, `lastUserInput` → `task`, and `error`.
3. **Subagent tool overwrite clarity (Step 3):** Specify whether subagent `PreToolUse`/`PostToolUse` updates only `agent.metadata.subagents[id]` or also overwrites the parent card's `currentTool`.
4. **Hook docs nuances (Steps 0 & 5):**
   - Local `hooks.md` documents `"matcher": "*"` or `""` to match all tools (not just `".*"`).
   - Local `hooks.md` documents only `"allow"`, `"deny"`, `"ask"`, `"force_ask"` (no `"auto_approve"`), while online docs distinguish `allow` vs `auto_approve`. Step 0 P3 must test both empty stdout and `{"decision":"allow"}` to confirm zero warnings and zero bypassing of `Ask`/`Deny` rules.
   - `conversations/SKILL.md` notes sandboxed commands may receive HTTP 403 (`Port ... not allowed for HTTP`) when calling `ANTIGRAVITY_LS_ADDRESS`; Step 0 P2/P4 must verify hook subprocesses can reach `ConversationService`.
5. **History completion fallback (Step 2):** Decide explicitly whether `'agy'` joins `isCompletableCompletionEvent` (`StateStore.ts:573`).
6. **Minor drift fixed:** Branch note updated (repo was on `chore/agy-compat`, not `feat/card-idle-status`); `scripts/agent-hook-forwarder.mjs` stdout check is lines 68–70 (was 67–69).

---

## 7. Upstream `agy` / SDK Changes to Watch For

Revisit this plan when Antigravity ships any of the following:

1. **A `PermissionRequest` hook event** in `hooks.json` that fires *only* when `agy`'s permission engine resolves to `"Ask"`, runs in parallel with the terminal prompt, and accepts `allow` / `deny` / empty no-decision.
2. **A public approval RPC on `agy server` / `ConversationService`** (list pending tool confirmations, approve/deny by ID, subscribe to state updates) usable by local tools.
3. **Native subagent identity & session lifecycle hook fields/events:** `parentConversationId` / `rootConversationId` / `agent_id` / `agent_type` on hook stdin payloads, plus `SubagentStop` and `SessionEnd` events.
4. **Documented `--hub` per-conversation deep-link URLs** (or an attachable `agy acp` mode) so external dashboards can link directly to a pending approval.
