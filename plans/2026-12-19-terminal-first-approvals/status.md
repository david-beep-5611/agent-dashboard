# Status: Terminal-first approvals for Claude Code

Updated: 2026-12-19 by planner

- [ ] 1. Forwarder and decision semantics (Q3, Q4)
- [ ] 2. Subagent identity and the waiting rule (Q2, closes #4)
- [ ] 3a. Outcome fields (Q7, database and API only)
- [ ] 3b. Transcript rejection reader (probe P1-P4 first)
- [ ] 3c. Terminal-answer detection and release (Q7b, closes #1 part 2)
- [ ] 4. Card UI: subagent labels and stale clicks
- [ ] 5. E2 live harness and acceptance (probe first; live run only after the user's go)
- [ ] 6. Instruction cleanup (Q11)

Legend: [ ] todo, [~] in progress, [x] done and verified, [!] blocked (see Notes)

## Notes
- 2026-12-19: Plan written. Step 3 from the brief is split into 3a, 3b and 3c (see plan.md, Approach). Open questions 1 to 6 are waiting for the user. Steps 3c, 4 and 5 assume the recommended answers.
- 2026-12-19: The user answered open questions 1, 4, 5 and 6; 2 and 3 are still open.
  - Q1: the terminal is master. Expired rows are upgraded by rules 1 and 2, and terminal outcomes are never overwritten. The bound is the same card, retention and the 50 newest per event.
  - Q4: after each live run, remove only the scratch session folder and the scratch entry in `~/.claude.json`, with no whole-file restore, then an after-run check. This is also in the exception wording.
  - Q5: `--setting-sources project,local`, otherwise refuse to start while `:8787` has a listener.
  - Q6: `haiku`, USD 1, at most 4 scenarios. With no interactive `--max-budget-usd`, prompts stay at "hello world" level and there is no usage-summing fallback.
  - Updated in plan.md: Approach 4, steps 3b (P1), 3c and 5, Tests, Risks and Open questions.
- 2026-12-19: More answers and scope changes.
  - Q2: `SessionEnd` closes every open row of the session as `answered_in_terminal` / `terminal`. #2 is added to "Not in this plan".
  - Q3: outcomes go to the database and API only (WebSocket frame, approve/reject response). No UI display, and `recentApprovals` is dropped. Tests read outcomes from WebSocket frames, and unit tests use a new `Database.getApproval`.
  - The classic UI is frozen:
    - Step 4 is card UI only (subagent labels, quiet 404). E1 drives the card UI only.
    - Shared changes are additive: optional fields, a widened union, and a new `resolveApprovalIfPending` next to the unchanged `resolveApproval`.
    - The card-only current-row rule lives in `cardModel.ts`; the shared `agentModel.ts` is not changed.
    - Classic auto-approve is unchanged and is recorded as `dashboard` (Risks).
  - #4 is folded into step 2, with its acceptance test `StateStore.claudeDiscovery.test.ts`. The plan closes #4.
  - #1 part 2 is closed by step 3c. #1 part 1 (`mapClaudeState`) is added to "Not in this plan".
  - Open question 1b (bound late upgrades to the current turn) is pending. Step 3c is planned with the recommended answer (`sinceIso` from `findLatestTaskStart`, pending rows before expired).
- After merge: the user re-runs `npm run hooks:install` to register Claude `SubagentStop`, and the PR says it closes #4 and #1 part 2.
- 2026-12-19: User deferred open question 1b ("leave it for later"). Steps 1 to 3b do not depend on it. Before writing the task file for step 3c, ask the user for 1b and record the answer here.
