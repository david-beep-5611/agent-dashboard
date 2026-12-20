# Status: Terminal-first approvals for Claude Code

Updated: 2026-12-19 by planner

- [x] 1. Forwarder and decision semantics (Q3, Q4)
- [x] 2. Subagent identity and the waiting rule (Q2, closes #4)
- [x] 3a. Outcome fields (Q7, database and API only)
- [x] 3b. Transcript rejection reader (probe P1-P4 first)
- [x] 3c. Terminal-answer detection and release (Q7b, closes #1 part 2)
- [x] 4. Card UI: subagent labels and stale clicks
- [~] 5. E2 live harness and acceptance (probe first; live run only after the user's go)
- [x] 6. Instruction cleanup (Q11)
- [x] 5b. Live harness follow-ups (05b diagnostics, 05b2 trust dialog and spacing)
- [x] 7. Adversarial fixes (F1 to F4, surviving mutants)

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
- 2026-12-19: The user asked to run further steps in parallel, with minimal rework accepted. Running now: step 1 (verify), and builders for 2 (without E1; E1 is added after step 1 merges), 3b, 5 and 6. 3a, 3c and 4 wait on step 2. Expected merge conflicts, resolved by the orchestrator: `claudeApproval.ts` and its test (2 and 3b both create them), `AGENTS.md` (5 and 6, different hunks).
- 2026-12-19: Probe P1 to P4 (3b), counts and shapes only:
  - P1: 17 project folders, 66 main transcripts, 305 subagent transcript files. Main: `<projects>/<folder>/<session_id>.jsonl`. Subagent: `<projects>/<folder>/<session_id>/subagents/agent-<agent_id>.jsonl`. The folder name is the project path with each non-alphanumeric character as `-` (for example `/a/b` gives `-a-b`).
  - P2: a rejected call is a row `type: user` with `message.content[]` item `{type: tool_result, tool_use_id, content, is_error}`. `content` is a string with the fixed prefix `The user doesn't want to proceed with this tool use` (86 of 86 rows, none without the prefix). `is_error` is true in 79 and absent in 7. Top-level `toolUseResult` is a string in 52, an object in 4, missing in 30. So the reader relies on the prefix and `tool_use_id` only.
  - P3: subagent `tool_use` rows are in the subagent file (12989), none in the main file as sidechain rows (0). All 41566 subagent rows carry `agentId`. 41 of the rejections are in subagent files, 45 in main files.
  - P4: 55 of 55 subagent approvals have `transcript_path` pointing at the MAIN transcript, none at a subagent file. The reader therefore derives the subagent file from the main path and `agent_id`.
- 2026-12-19: Probe for step 5: `claude` 2.1.337. `--model`, `--setting-sources` and `--settings` exist. `--max-budget-usd` works only with `--print`, so there is no enforced cap (prompts stay minimal, per Q6). `tmux` is not installed; `script` is, so the pty driver uses `script`. `~/.claude.json` has `projects` keyed by absolute path. Isolation: `--setting-sources project,local`.
- 2026-12-19: Step 1 done. Unit 273 (270 pass, 3 todo), system 17/17, e2e 13/13 (5 new), `claudeDecision` unit 6/6, typecheck and build ok. Reviewer: approve. Deviation: E1 case (c) starts its own stack, because Vite's API base is fixed at startup. The router still computes `decisionStatus` for Claude without using it (harmless).
- 2026-12-19: Step 3b done. Unit 297 (294 pass, 3 todo), system 17/17, 24 new tests in `claudeTranscript.test.ts` and `claudeApproval.test.ts`. Reviewer: approve. `isUserRejectedCall` reads only the subagent file for a subagent call (P3/P4) and uses the last matching `tool_use`. Left open: the cache re-parses a growing file in full on each change, as the plan accepts.
- 2026-12-19: Step 6 done. Two line deletions. Unit 267 (264 pass, 3 todo), system 17/17. Reviewer: approve. Note: AGENTS.md A.3 is gone on this branch, but the dashboard port check stays a manual habit until this plan is merged and the user re-runs the hook install.
- 2026-12-19: Step 2 done (E1 added after step 1 merged). Unit 322 (319 pass, 3 todo), system 17/17, e2e 14/14 (1 new: three held approvals on one card). Reviewer: approve. Deviations: the Claude waiting rule is skipped for `finished` and `error` events, so a Stop gives `finished` (rows left behind are closed by step 3c); `agent.approval` is not stored in the database (no column), it lives in the in-memory card only. `claudeApproval.ts` merged with step 3b by hand.
- 2026-12-19: Step 5 built and merged, status stays `[~]` until the live acceptance run. Reviewer: approve. Offline: `test:live` 16 tests, 12 pass, 4 skipped. Deviations: an extra offline test file `tests/live/scratch.live.test.ts`; `Terminal.waitQuiet`; `removeProjectEntry` takes an optional test-hook argument. Open points for the live run: `stop()` signals only the `script` process, so a surviving `claude` child could rewrite `~/.claude.json` after cleanup (wait for the process to exit before cleanup if the run shows it); the temp-file write in `removeProjectEntry` sits outside its try (a write failure could leave one temp file); the UI patterns in L1 to L4 are guesses (fix in step 05b if needed).
- 2026-12-19: Steps 3a and 4 run in parallel (disjoint files except `tests/e2e/approvals.e2e.test.ts`, merged by hand).
- 2026-12-19: Open question 1b answered by the user: yes, bound late upgrades to the current turn (recommended). Task 03c is written with it.
- 2026-12-19: Step 4 done. Unit 327 pass (330 tests, 3 todo), system 17/17, e2e 16/16 (2 new: subagent chips, stale click without banner). Reviewer: approve. Deviation: `api.ts` reads `import.meta.env?.VITE_*` so the module can be imported under `tsx --test` (the build still inlines both values; checked by the reviewer). The stale-click E1 test blocks WebSocket frames with a `script.addPreloadScript` in the page, so it needs no sleep.
- 2026-12-19: Step 3a done. Unit 344 pass (347 tests, 3 todo), system 22/22 (5 new), e2e 16/16. Reviewer: approve. Extra system case: an unknown `?by=` value is recorded as `dashboard`. The migration test lives in `StateStore.outcomes.test.ts` (old-schema table built before the import).
- 2026-12-19: Observation: two e2e runs, each right after a build and while other worktrees ran their own Vite and Firefox, failed the older card-UI cases (6 of 16). Reruns with nothing else running were clean (16/16, three times). The likely cause is the Vite dependency cache in the shared `node_modules` when stacks run in parallel. Not fixed (out of scope); run e2e one at a time.
- 2026-12-19: Step 3c done. Unit 378 pass (381 tests, 3 todo), system 22/22, e2e 23/23 (7 new E1 cases: rules 1 to 4, terminal is master, the 1b turn bound). `terminalAnswers` unit 16 and `StateStore.terminalAnswers` 18. Reviewer: approve. Deviation: after a terminal resolution, if the card is still `waiting_approval` with nothing pending, `applyEvent` sets it to `idle` (a `Notification` or `SessionEnd` reduces to a heartbeat that would keep it waiting, and the router's `agent` frame would show it again). Left open: the Grok/Codex-untouched unit test cannot catch a removed provider guard (different agent ids); after a main `Stop`, still-pending subagent rows keep `pending` until `SubagentStop`/`SessionEnd`/expiry (README does not list `SubagentStop`).
- 2026-12-19: Adversarial pass done (`adversary-report.md`): 38 tests, 66 mutants (48 killed, 18 survive). Findings F1 (transcript re-parse blocks the event loop, 240 ms per event on 41 MB; major), F2 (card `idle` while the main turn runs), F3 (a stale identical rejection can resolve a new request), F4 (a FIFO as `transcript_path` hangs the server). Step 7 fixes them. `test:e2e` and `test:live` were not run by the adversary.
- 2026-12-19: Live acceptance, run 1 (user's go): all 4 scenarios failed with no hook frames; cleanup was complete (nothing left in `~/.claude/projects`, `~/.claude.json` or `/tmp`). Step 05b added the screen to the error text. Run 2 (the user's second go): the same, and the screen showed the cause: Claude's trust dialog for the scratch folder (it configures hooks) defaults to "No, exit", and the harness pressed ENTER; the terminal text also has no spaces, so spaced patterns would not match. Step 05b2 fixes both. A third run needs the user's go again.
- 2026-12-19: Step 05b done (diagnostics, unit and system as before, 5 offline tests). Step 05b2 done: `test:live` 27 pass, 4 skipped; reviewer approve with one round (the `waitReady` fallback no longer re-sends keys when the screen buffer cannot be compared). Deviation: `waitReady` checks only the screen text that arrived after the last keys.
- 2026-12-19: Step 7 done. Unit 405 pass (408 tests, 3 todo), system 22/22, e2e 23/23. Reviewer: approve. F1 to F4 fixed: incremental transcript parse by byte offset, regular files up to 256 MiB only, rejection must be at or after the row's `createdAt` minus 2 s (F3), card `running` instead of `idle` after a terminal answer in an open turn (F2). The tests that found defects are `claudeTranscript.adversarial.test.ts` (9) and `StateStore.adversarial.test.ts` (5). 12 mutant-killing tests added. Left open (reviewer, non-blocking): a transcript rewritten to a larger size is read as an append (real transcripts only append); a last row without a trailing newline is parsed only once a newline arrives; a stale `activeTasks` entry could give `running` after a terminal answer; the F1 timing test uses wall-clock time.
