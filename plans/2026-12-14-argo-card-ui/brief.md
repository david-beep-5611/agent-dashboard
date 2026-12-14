# Brief: ArgoCD-style card UI

Date: 2026-12-14. Source: the user's decisions (no grilling or research round; the decisions below were given up front).

## Scope

A second web UI for the dashboard, next to the classic one, built by msb-wiz DeepSeek builders only (no Claude Code builder subagents).

## Decisions (from the user)

1. The new UI is the default at `/`. The classic UI stays reachable at `?ui=classic`, with a toggle link in both UIs.
2. Labels are in English.
3. One card per agent session, with a coloured status border; cards that need attention come first.
4. Each card has a "questions" section: pending approvals with Approve/Reject buttons (Claude and Grok, existing API `POST /api/approvals/:id/approve|reject`), or the waiting-input prompt as read-only text.
5. Filtering is in the backlog (not in this plan).
6. Keep new code minimal: move the pure helpers out of `App.tsx` into a shared module, put the new UI in `apps/web/src/argo/` with its own CSS, add `node:test` tests run through `tsx`.
7. Steps: helpers and tests → card model and tests → ArgoApp and CSS → switch in `main.tsx`.

## Purpose

See at a glance which agent sessions need a human, and answer approvals from the card.

Use case (user, 2026-12-14): a card can be any agent session, but the user mostly interacts with **orchestrators**, so that is the case to design for. Builders run in microsandboxes with everything allowed and never reach the dashboard (no host hooks inside the sandbox); reviews normally ask no questions. Claude Code subagents of an orchestrator report under its session id, so they land on the orchestrator's card. The questions on an orchestrator's card are therefore mostly the orchestrator's permission prompts (`msb-wiz up/exec/down`, `git apply`) and its questions to the user.

## Out of scope

Server changes other than the opt-in snapshot option of step 2, history table, notifications, themes, filtering, translating or restyling the classic UI.
