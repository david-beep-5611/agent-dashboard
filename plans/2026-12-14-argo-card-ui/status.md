# Status: ArgoCD-style card UI

- [ ] 1. Shared helpers and tests (`tasks/01-helpers.md`)
- [ ] 2. Card model and tests (`tasks/02-card-model.md`)
- [ ] 3. ArgoApp and CSS (`tasks/03-argo-app.md`)
- [ ] 4. Switch in main.tsx and toggle links (`tasks/04-switch.md`)
- [ ] 5. Codex compatibility, last (`tasks/05-codex.md`)

## Notes

- 2026-12-14: Plan written. msb-wiz permissions added to `.claude/settings.json` (read-only commands allowed; `up`, `exec`, `down`, `git apply`, `git am` ask; direct `msb` and registry functions denied).
- 2026-12-14: Probe `scripts/msb-probe/run.sh` passed (run `agent-dashboard-20261214-02`: deepseek-v4-pro, 7 steps, $0.0066, gate passed, patch applies). The builder sandbox has `node` and `npm` but no `node_modules`, so tests, typecheck and build run on the host only.
- 2026-12-14: Decision from the user: code is built only by msb-wiz builders, not Claude Code subagents. Stop after the plan is ready; building starts on the user's go.
- 2026-12-14: Decisions from the user: Claude Code and OpenCode sessions first, Codex compatibility last (step 5). A card is any session; orchestrators are the main use case.
