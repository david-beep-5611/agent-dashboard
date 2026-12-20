# Task 06: instruction cleanup

Repository: an npm workspace in TypeScript with agent instructions in `AGENTS.md` and `CLAUDE.md`. Plan: `plans/2026-12-19-terminal-first-approvals/plan.md`, step 6. Other steps run in parallel in other worktrees; one of them also edits `AGENTS.md` (the Machine safety section). Touch only the hunks named here.

## Why

The dashboard no longer interrupts agent tool calls: terminal-first approvals make a running dashboard harmless for subagents (a dashboard failure leaves no decision). So the rule "stop the running dashboard before building" is obsolete.

## What to do

Load the `writing-for-agents` skill first and follow it.

1. `AGENTS.md`, Workflow A: remove step `3.` ("Run `ss -ltn 'sport = :8787'`. ..."). Steps 1 and 2 stay. If anything in `AGENTS.md` refers to A.3 or to checking `:8787` for a running dashboard, remove or reword that reference. Do not touch the Commands table row that mentions the dev server ports.
2. `CLAUDE.md`, Session rules: remove the bullet "If an agent stops mid-task without a report, check `ss -ltn 'sport = :8787'` first (see Workflow A.3) before starting it again."
3. Keep everything else unchanged: the `BLOCKED:` rules, the wait-for-sub-agents rules, `.claude/agents/builder.md` and `.claude/agents/deep-researcher.md`.

## Tests

No code. Check by commands:
- `grep -n "ss -ltn" AGENTS.md CLAUDE.md` prints nothing.
- `grep -n "A\.3" AGENTS.md CLAUDE.md` prints nothing.
- `grep -c "BLOCKED:" AGENTS.md CLAUDE.md` prints `AGENTS.md:1` and `CLAUDE.md:2`, as before.
- `git diff --stat` lists only `AGENTS.md` and `CLAUDE.md`, with only deletions of these lines (plus a reworded reference, if one was needed).

## Rules

- Touch only `AGENTS.md` and `CLAUDE.md`, and only the lines above.
- No new dependencies. Do not edit `.claude/`.

## Verify

- The three grep commands above.
- `npm run typecheck && npm test && npm run test:system && npm run build`
