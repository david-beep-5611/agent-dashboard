# Research brief: OpenCode v2 support in the server's OpenCode provider

- Date: 2026-12-19
- State: assumed
- Research: declined

The caller wrote this brief from the request and said deep research is not needed. The schema and process facts were checked on the user's machine on 2026-12-19, and the caller passed them on. Facts that are still open (see Question) can be checked read-only on the host, which is cheaper and more reliable than public sources for a v2.6.1 install. That host check is step 0 of the plan.

## Scope
- In: OpenCode v2 (the user runs v2.6.1) on Linux. Its SQLite store `~/.local/share/opencode/opencode.db` (tables `session_v2`, `session_message`, `session_part`) and its process model: the TUI, the shared background service `opencode serve --service`, and `opencode-pty daemon`. Server code under `apps/server/src/providers/opencode/`: live cards from `discover()` and history from `syncHistory.ts`.
- In, if cheap: falling back to the legacy tables `session`, `message` and `part` when the v2 tables are missing.
- Out: the OpenCode HTTP API and `~/.local/state/opencode/service.json`. The user rejected them as too intrusive, so they are never read. Also out: subagent sessions (`parent_id` not null), Windows/WSL-specific OpenCode handling, and web UI changes.

## Purpose
Feeds the design of the v2 reader (schema detection, row mapping, how to degrade when part text is missing) and the process matching rules (which `opencode` processes count as a TUI) for `plan.md`.

## Question
How does the dashboard read OpenCode v2 sessions, turns and live state from `opencode.db` and the process list, without the HTTP API?
1. Which v2 columns and message types give a session's busy or idle state and its turns? Answered: `time_busy`, `time_idle` and `idle_outcome`. Message types are user, assistant, idle, synthetic, system, compaction, agent-switched and model-switched.
2. Where does assistant text live, and how often is it missing? Partly answered: in `session_part` (type `text`). There are 57 part rows for 1247 assistant messages. Open: the exact coverage, and whether `data.content` ever carries text. Step 0 checks this.
3. What do `synthetic`, `system` and `compaction` messages contain, and can any of them be a user prompt? Open. Step 0 checks this.
4. Which `opencode` subcommands are non-interactive (serve, run, web, ...) and must not count as a TUI? Open. Step 0 checks this with `opencode --help`.
5. Does v2 write a `session_v2` row, or bump `time_updated` or `time_viewed`, when a TUI opens or switches to a session before the first message? Open. Step 0 checks this.

## Answer format
Facts recorded in `status.md` Notes by step 0, one line per probe item, each with the count or a sample shape and no message text.

## Grilling log
- Round 0 (from the caller), target: v2. Keep legacy as a fallback only if cheap.
- Round 0, subagent sessions: ignore them in live cards and in history.
- Round 0, `opencode serve` and other non-interactive subcommands: never count as a TUI.
- Round 0, HTTP API and `service.json`: rejected.
- Round 1 (user via caller), idle at the prompt: option B. A busy session is `running`. When the reply is done and a live TUI is matched to the session, it is `waiting_input`. When the TUI closes, the card goes away and the turn lands in history.
- Round 1, a busy session with no TUI (`opencode run --attach`, web): not decided. The default is to show it as `running` from the busy flag. It is listed under Open questions in plan.md.
- Research: declined by the caller (facts verified on the host; the remaining gaps are host probes).
