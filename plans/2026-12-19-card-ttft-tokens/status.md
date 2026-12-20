# Status: Mean TTFT and output tokens/s on each agent card

Updated: 2026-12-19 by planner

- [ ] 0. Probe of the real Claude transcripts and OpenCode database (orchestrator, read-only, counts only)
- [ ] 1. Shared type and arithmetic (`SessionMetrics`, `responseMetrics.ts`)
- [ ] 2. Claude incremental reader (`jsonlTail.ts`, `claudeMetrics.ts`)
- [ ] 3. Claude wiring (`ClaudeProvider.ts`, `StateStore.upsertDiscovered`)
- [ ] 4. OpenCode store and metrics function (`opencodeStore.ts`, `opencodeMetrics.ts`)
- [ ] 5. OpenCode wiring (`OpenCodeProvider.ts`)
- [ ] 6. Card UI (`cardModel.ts`, `ArgoApp.tsx`, one e2e assertion)
- [ ] 7. Acceptance run on the real stores (orchestrator, only after the user's go)

Legend: [ ] todo, [~] in progress, [x] done and verified, [!] blocked (see Notes)

## Notes
- 2026-12-19: Plan written against main 91e7aeb. The user allowed the step 0 probe (read-only, key names, record types and counts only, no message text, no other projects' paths). Claude and OpenCode only; Codex and Grok are out of scope. Build this plan before `terminal-first-approvals` (no code on any branch).
- 2026-12-20: Plan approved. The user answered the two open questions: step 7 is allowed on the real stores (read-only, counts and numbers only), and generation time includes the TTFT (Assumption 1 confirmed). Checked against the updated AGENTS.md: no step touches the frozen classic UI (`App.tsx`, `styles.css`). Next: Workflow A, then task files.
