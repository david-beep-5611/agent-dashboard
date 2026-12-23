# Status: Antigravity (`agy`) monitor-only dashboard cards

Updated: 2026-12-23

- [ ] 0. Scratch probe of `agy` 1.6.3 hook runtime (orchestrator, user's go required)
- [ ] 1. Shared `'agy'` type and pure `agyHook.ts` parser
- [ ] 2. Forwarder, router, and `StateStore` wiring (monitor-only)
- [ ] 3. Subagent grouping onto parent card (gated on Step 0 P2/P4)
- [ ] 4. Card UI support for `'agy'`
- [ ] 5. `install-hooks.mjs` support for `~/.gemini/config/hooks.json`
- [ ] 6. System and E2E tests (monitor-only, real forwarder)

Legend: [ ] todo, [~] in progress, [x] done and verified, [!] blocked (see Notes)

## Notes
- 2026-12-23: Plan drafted after grilling. User confirmed:
  - A1: monitor-only `agy` cards (zero double-prompting, zero terminal blocking); actual `Ask` approvals stay in terminal / `agy agentview` / `agy --hub` until `agy` adds a `PermissionRequest`-style hook or public approval API.
  - A2: new `'agy'` provider type in `packages/shared/src/types.ts` (additive; frozen `App.tsx` untouched).
  - A3: group subagents onto parent session card via `ConversationService/GetConversation`, gated on Step 0 P2/P4.
- 2026-12-23: Plan reviewed against codebase and local `agy` docs; 6 gaps folded into `plan.md` (notably `Stop` per-turn lifecycle vs `isVisibleAgent`, `workspacePaths[0] -> cwd` normalization, subagent `currentTool` isolation, and `"*"` matcher / sandbox checks in Step 0).
- 2026-12-23: Spikes C (`agy server`/`--hub`/`agentview`) and D (`agy acp`/Python SDK) completed and documented in `research.md`. Both C and D2 are ruled out for passive monitoring/approval of normal interactive `agy` TUI sessions; D1 (`agy acp`) requires replacing the native TUI. Bonus discovery from Spike C: `agy`'s `statusLine` / window `title` telemetry exposes `tool_confirmation_pending` and `subagents[].status`.
- 2026-12-23: Parked for now pending upstream `agy`/SDK approval surface changes (or user decision between Option A+ monitor-only and Option B opt-in blocking `PreToolUse`). Documented via PR on `docs/agy-approvals-research`.
