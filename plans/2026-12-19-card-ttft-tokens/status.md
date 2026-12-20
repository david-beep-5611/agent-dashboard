# Status: Mean TTFT and output tokens/s on each agent card

Updated: 2026-12-19 by planner

- [x] 0. Probe of the real Claude transcripts and OpenCode database (orchestrator, read-only, counts only)
- [x] 1. Shared type and arithmetic (`SessionMetrics`, `responseMetrics.ts`)
- [~] 2. Claude incremental reader (`jsonlTail.ts`, `claudeMetrics.ts`)
- [ ] 3. Claude wiring (`ClaudeProvider.ts`, `StateStore.upsertDiscovered`)
- [ ] 4. OpenCode store and metrics function (`opencodeStore.ts`, `opencodeMetrics.ts`)
- [ ] 5. OpenCode wiring (`OpenCodeProvider.ts`)
- [ ] 6. Card UI (`cardModel.ts`, `ArgoApp.tsx`, one e2e assertion)
- [ ] 7. Acceptance run on the real stores (orchestrator, only after the user's go)

Legend: [ ] todo, [~] in progress, [x] done and verified, [!] blocked (see Notes)

## Notes
- 2026-12-19: Plan written against main 91e7aeb. The user allowed the step 0 probe (read-only, key names, record types and counts only, no message text, no other projects' paths). Claude and OpenCode only; Codex and Grok are out of scope. Build this plan before `terminal-first-approvals` (no code on any branch).
- 2026-12-20: Plan approved. The user answered the two open questions: step 7 is allowed on the real stores (read-only, counts and numbers only), and generation time includes the TTFT (Assumption 1 confirmed). Checked against the updated AGENTS.md: no step touches the frozen classic UI (`App.tsx`, `styles.css`). Next: Workflow A, then task files.
- 2026-12-20: Step 0 probe done (read-only, numbers only; scripts in /tmp/ttft-probe). Claude Code 2.1.337, OpenCode 2.6.1.
  - Claude (63 main transcripts in 14 d, 9 in 12 h, largest 17.9 MB, 7,721 assistant records, 3,871 groups by `message.id`, 0 sidechain, 8 synthetic, 0 API errors): records per group min 1, median 2, max 11. `output_tokens` is identical on every record of a group in all 2,627 multi-record groups (growing 0, other 0); group max tokens p10/p50/p90 = 152/444/1661, none <= 2, so no placeholder values. `stop_reason` is non-null on the first record in 3,864 of 3,871 groups, so it does not signal completion: the open-group `stop_reason` rule is dropped (plan.md edited). Timestamps never decrease within a group. First record's `parentUuid` found in the same file for 3,871/3,871 (parent type: user 2,307, attachment 1,563, system 1); 66 groups have first or last timestamp before the parent (the guard drops them). `firstTs - parentTs` p50/p90/p99 = 3.2 s/12.3 s/42 s; `lastTs - parentTs` p50/p90/p99 = 5.0 s/17.9 s/57 s; one group over 10 min (2 h, a resumed session). Token/s with end-to-end time p10/p50/p90 = 53/96/123, plausible. A non-assistant row always follows a group (user 1,876, attachment 945, turn_duration 446, others). Decision: `MAX_CLAUDE_TTFT_MS` stays 10 min; parent lookup works.
  - OpenCode (810 assistant rows in 1,248 total, main sessions only): `data.time` keys created 810, completed 810, streamed 798, firstToken 117, all JSON numbers of 13 digits (ms epoch). `firstToken` exists only in the newest messages (0 in the first 8 deciles, 39/81 and 78/81 in the last two), so older messages give speed but no TTFT. `firstToken >= created` 117/117, `streamed >= firstToken` 117/117, `completed > streamed` 796/798. `tokens` on 788 rows (keys input, output, reasoning, cache), `reasoning > 0` on 209. `error` on 24 rows (7 of them have tokens); 12 rows have no `streamed`. `finish: tool-calls` on 715, `stop` on 66: one message is one step, a turn is a median of 4 messages. First-token and reasoning: for messages with reasoning tokens, `(firstToken - created) / (streamed - created)` has median 0.24 (p90 0.63), against 0.58 for the 8 without reasoning, so first-token fires before the reasoning ends: OpenCode values stay exact, no `~`. OpenCode `tokens` p50 speed (output + reasoning over streamed - created) 35 tok/s.
- 2026-12-20: step 1 done. 17 new tests (`responseMetrics.test.ts`), full check: 425 tests, 422 pass, 0 fail, 3 todo (existing); system 22/22; typecheck and build pass. Reviewer APPROVE; one non-blocking note (the second half of the huge-value test only asserts finite-or-absent) left as is. No deviations. Step 0 decision recorded for step 2: split groups (same `message.id` after a `user` tool_result row, 97 of 3,881 groups) count only the part before the split; later records of a counted id are ignored (slight bias, accepted).
