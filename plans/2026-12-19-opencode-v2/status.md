# Status: OpenCode v2 support in the server's OpenCode provider

Updated: 2026-12-19 by orchestrator

- [x] 0. Host probe (orchestrator, read-only)
- [x] 1. Command classification
- [~] 2. Store seam with the legacy adapter (behaviour-preserving)
- [ ] 3. v2 adapter
- [ ] 4. Live-card planner and status policy B
- [ ] 5. History sync for v2
- [ ] 6. System test with a seeded v2 database
- [ ] 7. Host acceptance (orchestrator)

Legend: [ ] todo, [~] in progress, [x] done and verified, [!] blocked (see Notes)

## Notes
- 2026-12-19: Plan written. Status policy B was decided by the user via the orchestrator. A busy session with no TUI defaults to `running` (open question 1). Research was skipped; the open facts are host probes P1 to P9 in step 0. Record their results here as counts and shapes only, never message text.
- 2026-12-19: Work happens on branch `opencode-v2` in `worktrees/opencode-v2`, branched from 3c630e6 (user's choice). The uncommitted approval-hold work in the main checkout (StateStore.ts, harness.ts `env` param, StateStore.approvals.test.ts, discovery-approval.system.test.ts) is NOT on this branch, so step 6 adds the `env` param itself and step 5 follows `StateStore.discovery.test.ts` for the dynamic-import pattern. Expect a harness.ts conflict when merging. Builders are deployed from the main checkout with `--base opencode-v2`, because `msb-wiz up` refuses a worktree. Template check: `builder-sandbox` (signed, Node 22.22.1, git, OpenCode/DeepSeek) matches.
- 2026-12-19: User: do NOT drop the 「待命题」 placeholder for now ("analyze later"); the plan stays as written (placeholder is `waiting_input`).
- 2026-12-19: Step 0 probes (OpenCode v2.6.1, read-only via `node:sqlite`; counts and shapes only):
  - Counts: 38 `session_v2` (12 parents, 26 subagents), 1574 `session_message`, 57 `session_part`, 1 legacy `session`. Message types: assistant 1247, user 144, idle 104, synthetic 39, system 27, compaction 6, model-switched 4, agent-switched 3.
  - P1: only 23 assistant messages in 1 session have parts; part types are reasoning 22+1, tool 32, text 2. Parts never duplicate inline content (0 text parts on messages that have inline text). Parts are NOT the main text source.
  - P2 (design-relevant): assistant text is inline in `data.content[]`. Entry types: `text` 655, `reasoning` 863, `tool` 1543. 655 of 1247 assistant messages have a non-empty `{type:'text', text}` entry. 1246 of 1247 have `data.time.completed`. `data.finish` is `tool-calls` 1122, `stop` 91, `error` 27, null 7, so one turn is many assistant messages. The adapter reads `content[]` entries with `type === 'text'` (in array order), then appends `text` parts by `ordinal`; reasoning and tool entries are ignored.
  - P3: `session_part.data` for text is `{type, text}`; reasoning parts are `{type, text, time, native}`; tool parts are `{type, id, name, executed, state:{status,input,content[],metadata}, time}`.
  - P4: `synthetic` data is `{text, time, description?, metadata?}`. `metadata.source` is `subagent` 18 or `shell` 3; `metadata.notice` 10; `metadata.instruction` 3; plain `{text,time}` 5. They are injected context (subagent results, shell output, notices), not typed prompts, so the default holds: never a turn boundary. `system` is `{text, time, description?, metadata:{instructionSources, notice}}`. `compaction` is `{summary, recent, reason, status, model, tokens, cost, time}`. `idle` is `{outcome, time, error?}`.
  - P5: user data is `{text, time, files?, agents?}`; 0 user messages have empty `text`.
  - P6: 26 subagent sessions. `path` is relative and never equals `directory`; `directory` is absolute (use `directory`). `time_updated < time_idle` on all 11 parents that have both, so `time_updated` is NOT bumped per turn and the normalization is needed. `time_busy` is null on 10 of 12 parents; no parent is busy now. `time_viewed` is set on 9 (7 later than `time_updated`). `idle_outcome`: succeeded 30, interrupted 4, failed 2, null 2 (so `interrupted` exists too). Every session has at least one user message; none has zero messages.
  - P7 (inferred, live check deferred to step 7): no session row exists without a user message, which matches "row written on the first message"; a fresh TUI therefore has no row (placeholder). Not run live: no TUI was open and there is no tmux, and opening one writes to the real DB.
  - P8: `opencode --help` (2.6.1) subcommands: upgrade/update, uninstall, acp, api, debug, auth, mcp, plugin, models, stats, mini, run, session, service, reload, machine, pair, serve. There is no `attach` or `web` in 2.6.1. Interactive: no subcommand, a positional `<directory>`, and `mini`. Root flags that take a value: `-s/--session`, `-p/--prompt`, `--server`, `--log-level`, `--completions`. Live processes with no TUI open: `~/.opencode/bin/opencode serve --service` (cwd `$HOME`) and its child `~/.cache/opencode/bin/opencode-pty/<ver>/opencode-pty daemon ...` (cwd `$HOME`).
  - P9 (inferred from help, live check deferred to step 7): `opencode run [flags] <message>` uses the background service unless `--standalone` or `--server` is given.
  - Step 1 classification derived from P8: `tui` = no subcommand, positional directory, `mini`, `attach` (older versions); `host` = `serve`, `run`, `acp`, `web` (older versions); `ignore` = every other listed subcommand, `--help/-h/--version/-v/--completions` invocations, `opencode-pty`, and the existing exclusions.
- 2026-12-19: Step 1 built by agent-dashboard-20261219-01 (25 steps, $0.08); gate and Test-AppliedPatch passed. Host: opencodeProcess.test.ts 6/6, typecheck pass. Deviation kept on purpose: the builder changed `sessionIdFromCommand` from `\b(?:-s|--session)` to `(?:^|\s)(?:-s|--session)`. The old regex never matched (`\b` cannot sit between a space and `-`), so explicit `-s` binding was dead code before; it works now. Note for the orchestrator: `Test-AppliedPatch` counts the `node_modules` symlink as untracked, so remove the link for the check and restore it after.
