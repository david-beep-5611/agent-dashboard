# Research brief: Terminal-first approvals

- Date: 2026-12-19
- State: confirmed
- Research: declined

## Scope
- In: Claude Code approvals (PermissionRequest hooks) from the main session and its subagents; the hook forwarder (`scripts/agent-hook-forwarder.mjs`), the server's hold and decision path, terminal-answer detection, outcome recording, and both web UIs (classic and card). Scripted end-to-end tests (E1) and an opt-in live Claude test (E2).
- Out: Grok (no changes at all), Codex (unchanged), issue #9 (msb-wiz-only builds), #10 ("Reject and stop" button), #11 (card-UI auto-approve), #12 (Claude-starts-OpenCode e2e), one card per subagent, showing `BLOCKED:` reports on cards.
## Purpose
Decide how the dashboard can offer accept/reject on Claude permission requests while the terminal behaves exactly as if the dashboard were not running. The plan needs the hook decision semantics, the subagent identity key, the rules for detecting answers given in the terminal, and the test strategy.
## Question
How must the forwarder, server and UIs change so that the dashboard is purely complementary to the terminal for Claude approvals?
1. Which hook output does each dashboard outcome produce (approve, reject, failure, terminal answer)?
2. How are approvals from subagents identified and shown?
3. How does the server detect that the terminal answered, given that Claude sends no event for it?
4. What is recorded per resolved request?
5. Which tests prove the contract end to end?
## Answer format
Decisions only (no research ran). Claude Code facts come from its docs (sub-agents and hooks pages) and from read-only counts in the dashboard's own database, as given by the orchestrator.
## Grilling log
- Round 1, Q1 Contract: the terminal behaves exactly as without the dashboard (same prompts, same timing, main session and subagents). The dashboard can answer the same request in parallel; the first answer applies. When the terminal answers first, the dashboard marks the request resolved and releases its held hook at once with no decision. When the dashboard is not running, nothing changes.
- Round 1, Q2 Subagent identity: approvals are keyed by session_id plus agent_id. Shown on the main session's card as separate rows labelled with the subagent's agent_type. The card shows waiting for approval while any row is pending; resolving one row does not change the others. A card per subagent is out of scope.
- Round 1, Q3 Failures: any dashboard close or failure (server restart, card lost, connection closed, Claude's 600 s hook limit, server 5xx) leaves the terminal fully operational: the hook returns no decision (exit 0, no stdout), never deny, never interrupt. The hold may stay at Claude's 600 s limit.
- Round 1, Q4 Reject: works like Esc in the terminal: deny that one tool call with message "Rejected in Agent Monitor", without interrupt. No "Reject and stop" button (#10).
- Round 1, Q5 Grok and Codex: Grok out of scope, no modifications; Codex unchanged.
- Round 1, Q6 Auto-approve (classic UI): unchanged apart from labels and terminal answers resolving requests. Listed under Risks. Card-UI auto-approve is #11.
- Round 1, Q7 Outcome: record outcome approved | rejected | answered-in-terminal (outcome unknown) | expired, plus resolvedBy dashboard | terminal | auto-approve, in shared types, database and both UIs. A terminal answer leaves the pending rows at once and is never shown as expired; expired is only for real dashboard failures.
- Round 1, Q7b Detection: events are triggers to look, never the signal. (1) Any event from the session: check the transcript for a user-rejected tool_result of that call -> rejected, terminal. (2) PostToolUse or PostToolUseFailure with the same agent_id, tool_name and tool_input -> approved, terminal. (3) Stop, UserPromptSubmit or the subagent ending, from the same agent_id -> close the agent's open requests as answered-in-terminal. (4) Claude's 600 s limit with nothing else -> expired, no decision. Never use PreToolUse as the signal. Every close releases the held hook at once with no decision.
- Round 1, Q8 Tests: e2e required. E1 scripted Claude (real forwarder, real server, both UIs in Firefox, fake transcripts) grows with each step and is part of `npm run test:e2e`. E2 live Claude (opt-in `npm run test:live`, scratch project under the OS temp dir, hooks only in its `.claude/settings.json`, cheap model, cost cap, only at acceptance and only after the user's explicit go each time), with a scratch-only exception to the Machine safety rules.
- Round 1, Q9 Claude-starts-OpenCode e2e: moved to #12.
- Round 1, Q10 Process: local Sonnet builders (Workflow B), adversarial pass at the end (Workflow C). Order: forwarder and decision semantics; subagent identity; terminal-answer detection with the Q7 fields; UI labels and outcome display; E2 harness and acceptance; instruction cleanup. Steps may be split or merged with a reason.
- Round 1, Q11 Instruction cleanup: confirmed by the user. The final step removes only AGENTS.md Workflow A.3 (the `ss -ltn 'sport = :8787'` check) and the CLAUDE.md session rule about checking `:8787`. The `BLOCKED:` and wait-for-sub-agents rules stay.

## Notes
- 2026-12-19: the user may remove the `BLOCKED:` rules later if they do not work well in practice; that is not part of this plan.
