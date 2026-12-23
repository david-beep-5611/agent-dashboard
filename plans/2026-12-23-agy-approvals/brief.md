# Research brief: Antigravity (`agy`) dashboard integration

- Date: 2026-12-23
- State: confirmed
- Research: built-in Antigravity docs (`agy-customizations/docs/hooks.md`, `conversations/SKILL.md`, `antigravity_guide/references/cli.md`), `agy --help` (v1.6.3), `antigravity.google` web search, and direct inspection of this repository.

## Scope
- In:
  - Monitor-only live cards for Antigravity (`agy`) sessions and subagents in the card UI (`apps/web/src/argo/`).
  - Non-blocking lifecycle hook forwarding via `scripts/agent-hook-forwarder.mjs` and `scripts/install-hooks.mjs` (`~/.gemini/config/hooks.json`).
  - New `'agy'` provider type in `packages/shared/src/types.ts` (additive, classic UI untouched).
  - Grouping subagent conversations onto their parent session card via `ConversationService/GetConversation` (gated on Step 0 probe confirming hook env inheritance).
  - Explicit documentation of the upstream `agy` gap blocking true Claude-style parallel accept/reject.
- Out:
  - Blocking `PreToolUse` approval holds (explicitly rejected: they re-evaluate pre-approved actions and block the terminal instead of showing a parallel prompt).
  - Mirroring `agy`'s `Deny > Ask > Allow` config parser inside the hook (fragile: misses runtime sandbox decisions, flags like `--mode`/`--sandbox`, and session "Always Allow" cache).
  - An `agy acp` proxy wrapper (would replace the normal interactive `agy` TUI).
  - Calling undocumented/internal language-server RPCs (`LanguageServerService`, etc.).
  - Changes to the frozen classic UI (`apps/web/src/App.tsx`, `apps/web/src/styles.css`).
  - Changes to Claude, Codex, Grok, or OpenCode approval behaviour.
  - History provider filter changes (`HistoryProviderFilter` stays unchanged so frozen `App.tsx` compiles untouched).

## Purpose
Show live `agy` sessions (main and subagents) in `agent-dashboard` with zero impact on pre-approved actions and zero blocking of the terminal. Actual accept/reject for `Ask` prompts stays in the terminal, `agy agentview`, or `agy --hub` (port 4400) until `agy` exposes a `PermissionRequest`-style hook or public approval API.

## Questions settled with the user (2026-12-23)
1. **A1 — Approval architecture:** Monitor-only `agy` cards + use terminal / `agy agentview` / `agy --hub` for `Ask` prompts (zero double-prompting, zero terminal blocking; record the `PermissionRequest` gap for a future phase).
2. **A2 — Provider identifier:** Add a new `'agy'` provider type to `AgentProviderType` (additive; keeps frozen `App.tsx` untouched). Do not reuse `'gemini'`.
3. **A3 — Subagent card grouping:** Group subagents onto the parent session card via `ConversationService/GetConversation` (`metadata.parentConversationId` / `metadata.rootConversationId`), gated on a Step 0 probe verifying that hook subprocesses inherit `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN`. If not inherited, fall back to one card per `conversationId`.

## Platform facts verified (2026-12-23, `agy` 1.6.3)
- `hooks.json` locations: workspace `.agents/hooks.json`, global `~/.gemini/config/hooks.json`.
- `hooks.json` schema: top-level map of named hooks (`{ "agent-monitor": { "SessionStart": [...], "PreToolUse": [{ "matcher": "...", "hooks": [...] }], ... } }`), **not** `{ "hooks": { ... } }` like Claude/Codex/Grok.
- Supported hook events: `SessionStart`, `PreToolUse`, `PostToolUse`, `PreInvocation`, `PostInvocation`, `Stop`. No `PermissionRequest`, `Notification`, or `SubagentStop`.
- Hook execution: **synchronous and blocking** (`hooks.md`: *"Hooks run synchronously and block the agent loop (no async execution)."*). Only `type: "command"` is supported. Default handler timeout is `30` s.
- `PreToolUse` fires **before** the tool executes and **before** `agy`'s permission engine checks `Deny > Ask > Allow`. It cannot know whether `agy` intends to prompt `"Ask"` or auto-allow. Returning `"allow"` auto-allows (online docs note a possible `allow` vs `auto_approve` nuance; Step 0 verifies); returning `"ask"` / `"force_ask"` shows the prompt only *after* the hook returns.
- Hook stdin payloads use **camelCase** protojson keys:
  - Common: `conversationId`, `workspacePaths`, `transcriptPath`, `artifactDirectoryPath`, `modelName`, `lastUserInput`, `hookEventName`, `cwd`.
  - `PreToolUse`: adds `toolCall: { id, name, args }`, `stepIdx`.
  - `PostToolUse`: adds `toolCall: { id, name, args }`, `stepIdx`, optional `error`.
  - `PreInvocation` / `PostInvocation`: adds `invocationNum`, `initialNumSteps`.
  - `Stop`: adds `executionNum`, `terminationReason`, optional `error`, `fullyIdle`, `continuationActive`.
  - No `agent_id`, `agent_type`, or `parentConversationId` field is documented in `hooks.md`.
- Hook stdout is **strict protojson**; unrecognized keys fail deserialization. For user/workspace hooks, execution errors, timeouts, empty stdout, and non-zero exits log and **fail open**.
- `ConversationService` (`conversations` skill) exposes `CreateConversation`, `ListConversations`, `GetConversation`, `UpdateConversation`, and `DeleteConversation` over Connect HTTP+JSON using `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN`. `GetConversation` returns `metadata.parentConversationId`, `metadata.rootConversationId`, `state.summary`, `state.runState`, and `state.updateTime`. It exposes **no** approve/reject/pending-permission RPC.
- `agy` 1.6.3 ships built-in parallel triage UIs: `agy agentview` (split terminal view, backed by `agy server`) and `agy --hub` (local Web UI, default port 4400).

## Repo facts verified (2026-12-23)
- `packages/shared/src/types.ts`: `AgentProviderType` is `'claude' | 'codex' | 'grok' | 'gemini' | 'opencode'`. `HistoryProviderFilter` is `'all' | 'claude' | 'codex' | 'grok' | 'opencode'`.
- `apps/web/src/App.tsx` (frozen): `HistoryProviderIdentity` falls back to `provider` (`: provider`) and `HistoryProviderIcon` falls back to `<Terminal />`, so widening `AgentProviderType` with `'agy'` keeps `App.tsx` compiling untouched.
- `apps/web/src/argo/cardModel.ts`: `providerIconPath` switches exhaustively on `AgentProviderType` (needs `case 'agy': return undefined;`).
- `apps/web/src/agentModel.ts`: `isActionableApproval` returns `true` only for `'claude'` and `'grok'`. OpenCode currently has **no** approval flow (`OpenCodeProvider.ts` is SQLite discovery only; `config.ts:22`).
- `scripts/agent-hook-forwarder.mjs`: non-blocking timeout is `1500` ms; line 61 exits `0` on 5xx only for `claude` (update to also exit `0` for `agy`). Prints stdout only when response JSON has `hookSpecificOutput` or `decision`.
- `apps/server/src/http/router.ts`: `hookProvider` accepts `'claude' | 'codex' | 'grok'`.
- `apps/server/src/services/StateStore.ts`: `eventFromHook` accepts `'claude' | 'codex' | 'grok'`.
