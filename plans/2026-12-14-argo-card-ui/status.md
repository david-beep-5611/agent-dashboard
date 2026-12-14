# Status: ArgoCD-style card UI

- [x] 1. Shared helpers and tests (`tasks/01-helpers.md`)
- [x] 2. Server: recently finished Claude Code sessions, opt-in (`tasks/02-server-recent-claude.md`)
- [x] 3. Card model and tests (`tasks/03-card-model.md`)
- [x] 4. ArgoApp and CSS (`tasks/04-argo-app.md`)
- [x] 5. Switch in main.tsx and toggle links (`tasks/05-switch.md`)
- [x] 6. Codex compatibility, last (`tasks/06-codex.md`)
- [x] 7. System test (`tasks/07-system-tests.md`)
- [x] 8. E2E test in headless Firefox (`tasks/08-e2e.md`)
- [ ] Adversarial (GLM-5.4) pass on every step

## Notes

- 2026-12-14: Plan written. msb-wiz permissions added to `.claude/settings.json` (read-only commands allowed; `up`, `exec`, `down`, `git apply`, `git am` ask; direct `msb` and registry functions denied).
- 2026-12-14: Probe `scripts/msb-probe/run.sh` passed (run `agent-dashboard-20261214-02`: deepseek-v4-pro, 7 steps, $0.0066, gate passed, patch applies). The builder sandbox has `node` and `npm` but no `node_modules`, so tests, typecheck and build run on the host only.
- 2026-12-14: Decision from the user: code is built only by msb-wiz builders, not Claude Code subagents. Stop after the plan is ready; building starts on the user's go.
- 2026-12-14: Decisions from the user: Claude Code and OpenCode sessions first, Codex compatibility last (step 5). A card is any session; orchestrators are the main use case.
- 2026-12-14: Decision from the user: keep idle sessions visible (filtering comes later), Claude Code only for now. The server drops `finished`/`idle` from every snapshot, so step 2 adds an opt-in `?recent=1` (Claude `finished` within 12 h). OpenCode server work stays in the backlog. `AskUserQuestion` needs no special case: the server already routes it to `waiting_input`.
- 2026-12-14: Building. Steps 1 and 2 run as parallel builders from 88ec065 (task 2 now adds the `test` script if missing). Definition of done (user): unit tests, plus system tests, e2e tests and GLM-5.4 adversarial tests pass. Step 7 (system + e2e) is added for that. Reviews run in the msb-wiz reviewer sandbox.
- 2026-12-14: Step 2 built by agent-dashboard-20261214-04 (success-with-tool-error, 15 steps, $0.05); gate passed; host: `npm test` 7/7, typecheck and build pass.
- 2026-12-14: Step 1 built by agent-dashboard-20261214-03 (23 steps, $0.13); gate passed; applied with `--3way` after step 2, keeping step 2's `test` glob. The move is verbatim (removed App.tsx lines equal agentModel.ts minus `export`). Host: `npm test` 17/17, typecheck and build pass. Step 2 review (reviewer sandbox): approve, no findings.
- 2026-12-14: Step 1 review (reviewer sandbox): approve; minor: result.json says `skipped` not `not-run`; nit about 17 tests (10 web + 7 server, explained). Steps 7 (system) and 8 (e2e) added for the definition of done. E2E driver: headless Firefox 152 over WebDriver BiDi from Node (probe passed: session, navigate, evaluate).
- 2026-12-14: Step 3 try 1 (agent-dashboard-20261214-05, $0.11): gate passed, typecheck passed, but `npm test` 42/43: "an orphan approval yields a card" fails. Root cause is in the task, not the build: `isCurrentApproval` needs the agent for Claude/Grok, so Claude orphan approvals were never current and the orphan-card mitigation could not work. Not applied. Task 3 refined (orphan = newest pending approval per agentId/provider); rerun.
- 2026-12-14: Step 3 try 2 (agent-dashboard-20261214-07, $0.10): gate passed; host `npm test` 35/35, typecheck passes.
- 2026-12-14: Step 7 (agent-dashboard-20261214-06, 28 steps, $0.22): gate passed; host `npm run test:system` 8/9. The failing assertion is a real server defect the builder flagged: a non-JSON hook body gets 500 (want 4xx). Also flagged: discovery polls mark hook-only Claude agents `idle` (no backing process), so the tests only pass while real Claude processes run on the host. Fix task 07b: harness polls once (POLL_MS 1 h), router answers 400 for bad JSON.
- 2026-12-14: Step 6 (agent-dashboard-20261214-08, $0.05): gate passed; host `npm test` 42/42, typecheck passes.
- 2026-12-14: Step 6 review: approve (nits only). Step 4 (agent-dashboard-20261214-09, $0.08): gate passed; host `npm test` 42/42, typecheck and build pass; every argo.css selector starts with `.argo`; no innerHTML.
- 2026-12-14: Step 4 review: approve; nit: `card.task ?? ...` in the title vs `||` in the text (fold into a later fix). Task 8 (e2e) written.
- 2026-12-14: Step 7b (agent-dashboard-20261214-11, $0.05): gate passed; 400 for malformed JSON works; `test:system` 9/10: the new determinism test fails because the startup poll is not awaited (`void this.poll()`), so it completes after hooks are posted and marks them idle. Fix 7c: opt-in `AGENT_MONITOR_DISCOVERY=0` used by the harness.
- 2026-12-14: Step 5 (agent-dashboard-20261214-10, $0.07): gate passed; host `npm test` 48/48, typecheck, build pass; build splits `argo-*.css` and `styles-*.css` into separate chunks. Manual check replaced by the e2e test (step 8).
- 2026-12-14: Step 7c (agent-dashboard-20261214-13, $0.03): gate passed; `AGENT_MONITOR_DISCOVERY=0` opt-in; host `npm run test:system` 10/10 three runs in a row, `npm test` 48/48, typecheck passes. Step 5 review: approve (nit only).
- 2026-12-14: Step 8 (agent-dashboard-20261214-12, 26 steps, $0.25): gate passed; host `npm run test:e2e` 5/8 in headless Firefox (approve, reject, finished card + reload, hostile text, offline badge pass). The 3 failures are in the test client: `waitFor` on an expression that returns a DOM element gets `null` (BiDi node value) or `cyclic object value`; the DOM is correct (debug dump shows Live badge, summary, switch link). Fix 8b.
- 2026-12-15: Step 8b (agent-dashboard-20261214-14, $0.13): gate passed; host `npm run test:e2e` 8/8 on the first run, then 7/8 in 2 of 3 reruns (correction: the commit note said three green runs before the rerun output was read), `npm test` 48/48, typecheck passes. Step 4 nit fixed (Task tooltip uses `||`).
- 2026-12-15: Step 8 review (reviewer sandbox): request_changes — major: the 7/8 reruns; minor: `after` must tolerate a stopped server; minor: diff base (orchestrator staged from e608eb2, which predates step 5, so step 5 files were in the staged diff); nit: waitFor wrapper and trailing comments. Root cause of the flaky test is a real pre-existing app bug in `connectWs`: under StrictMode a cleaned-up socket's late `close` reports offline after the new socket reported live. Fix 8c (pure `wsConnection.ts` + regression test).
- 2026-12-15: Step 8c (agent-dashboard-20261214-15, $0.11): gate passed; pure `wsConnection.ts` ignores events from cleaned-up or replaced sockets; host `npm test` 56/56, typecheck passes, `npm run test:e2e` 8/8 in five consecutive runs.
