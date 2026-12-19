# OpenCode v2 support in the server's OpenCode provider

- Date: 2026-12-19
- State: implemented
- Request: Make the server's OpenCode provider show the user's real OpenCode v2.6.1 sessions (live cards and history), not the 「待命题」 placeholder.
- Brief: brief.md (assumed). Research: skipped (declined). Facts were verified on the host by the caller. Step 0 covers the remaining host checks.

## Goal
- Live cards for OpenCode v2 TUI sessions, read from `session_v2`, `session_message` and `session_part`. Status policy B:
  - Busy session: `running`.
  - Reply done and a live TUI is matched to the session: `waiting_input`.
  - TUI closed: no card.
- The background service (`opencode serve --service`) and other non-interactive subcommands never count as a TUI, so they never produce cards or placeholders.
- A busy v2 session with no TUI (for example `opencode run --attach`, or the web UI) shows as `running`. This is the default until the user decides otherwise (see Open questions).
- `syncHistory.ts` records v2 turns again. Assistant text may be missing, so history must keep the turn (task, start, end) and leave the result empty rather than break or produce garbage.
- Subagent sessions (`parent_id` not null) are left out of cards and history.
- Legacy tables stay as a fallback, chosen only when the v2 tables are missing.

## Non-goals
- The OpenCode HTTP API, or reading `~/.local/state/opencode/service.json`. Neither is ever touched.
- Showing or linking subagent sessions.
- Merging legacy and v2 data when both exist.
- Web UI changes (`apps/web`), and changes to `StateStore.ts`, `Database.ts` or the shared types.
- Windows/WSL OpenCode processes. `processCwd` already returns nothing for them, and that stays as it is.
- Recording failed turns (`idle_outcome = 'failed'`) as `error` history rows. History stays `finished`, the same as legacy.

## Assumptions
1. When `session_v2` and `session_message` exist, v2 is the only source, even if legacy `session` has rows. On this machine legacy has 1 row from October, which was synced long ago, so it is ignored.
2. A TUI with no session row yet (the placeholder 「待命题」) is at the prompt, so it gets `waiting_input` under policy B. Today it gets `running`.
3. A session counts as busy when `time_busy` is set and (`time_idle` is null or `time_idle < time_busy`). This was taken from the turns observed on the host.
4. A busy session with no TUI is shown only while an OpenCode host process (the service, `run` or `web`) is alive. Otherwise a session that was busy when the service crashed would keep its card forever.
5. `idle_outcome = 'failed'` with a TUI still maps to `waiting_input`. The outcome goes into card metadata (`idleOutcome`), not into the status.
6. Labels the server sets stay as they are (「待命题」). No new user-facing strings are needed.
7. On the host, `node:sqlite` loads under `tsx --test` with no extra flag, as it does for the server (`apps/server/src/db/Database.ts` and `OpenCodeProvider.ts` already import it).

## Context
**Files.**
- `apps/server/src/providers/opencode/OpenCodeProvider.ts`. Everything is in one class today:
  - `discover()` (line 62) lists processes, filters them with `isOpencodeCliProcess` (line 297), loads sessions with `loadSessions` (line 233, legacy `session` only), and binds processes to sessions. Explicit `-s/--session` binding comes first. The rest are bound by cwd, newest process first, using `sessionActiveSince` with a 5 s grace window. Otherwise the process gets `buildPlaceholderCard` (line 156).
  - Every matched card is `status: 'running'`. Sessions not seen again go to `idle` and are filtered out.
  - `getSessionMessages` (line 201) reads legacy `message`. `extractMessageText` (line 259) reads legacy `part`, running one query per message.
  - `getLiveSessionIds` (line 185) returns only cards with `status === 'running'`. Under policy B, `waiting_input` sessions would drop out of it. That changes history behaviour, so step 4 fixes it.
  - All SQL errors are caught and return `[]`.
- `apps/server/src/providers/opencode/syncHistory.ts`:
  - `syncOpenCodeHistory(provider: OpenCodeProvider, db: AppDatabase)` takes the concrete class but uses only `getActiveSessions`, `getSessionMessages` and `getLiveSessionIds`.
  - `turnSlices` treats each user message that has text as a turn boundary.
  - `completedTurns` needs the last message of a slice to be an assistant message with `completed`. A v2 `idle` message after the assistant message would therefore hide every turn, unless the v2 reader drops `idle`.
  - `trailingIncompleteTurn` runs only for sessions that are not live.
  - Module-level `syncState.processedSessions` skips sessions that are not live and whose `time_updated` has not changed.
  - It uses `session.model`, `directory`, `tokens_input` and `tokens_output`, which exist in v2 too.
- `apps/server/src/services/DiscoveryService.ts:52`. It calls `syncOpenCodeHistory` after each OpenCode `discover()`. It needs no change.
- `apps/server/src/util/ps.ts`. `ProcessRow` has `pid`, `ppid`, `stat`, `command`, `startedAt` and `source`.
- `packages/shared/src/types.ts`. `AgentState` already has `waiting_input`, so no type change is needed. Codex discovery already reports `waiting_input` (`apps/server/src/util/codexTranscript.ts:70`).
- Test style:
  - Unit tests: `apps/server/src/services/StateStore.*.test.ts`. They set `AGENT_MONITOR_DATA_DIR` to a temp dir before a dynamic `import()`, because `Database.ts` reads it at module load.
  - System tests: `tests/system/harness.ts`. It uses a fresh `HOME` (so `~/.local/share/opencode` is empty), runs with discovery off by default, and `env` can override that. `GET /api/snapshot?provider=opencode` returns history.
  - `npm test` runs `tsx --test 'apps/*/src/**/*.test.ts'`. `apps/server/tsconfig.json` excludes `*.test.ts` from the build.
- Facts verified on the host (from the brief): the v2 columns and message JSON shapes listed in the request; 38 `session_v2` rows, 1574 `session_message` rows, 57 `session_part` rows, and 1247 assistant messages. The service is started by the TUI, outlives it, and has cwd `/home/<user>`.

**Constraint from the workflow.** The adversary runs `opencode run -m ...` on this same host (see the orchestration preferences). Under the default for busy sessions with no TUI, those runs show up as `running` OpenCode cards while they work.

## Approach
Three deep modules behind small interfaces, each with its own tests. The provider then shrinks to thin wiring: process listing, `readlink` of the cwd, and the card cache.

1. **`opencodeProcess.ts`: command classification (pure).**
   - Interface: `classifyOpencodeCommand(command: string): 'tui' | 'host' | 'ignore'` and `sessionIdFromCommand(command)`. The second one moves here unchanged.
   - `tui`: no subcommand, a positional project path, or `attach`.
   - `host`: `serve` (with or without `--service`), `run` and `web`. These are processes that can drive a session without a TUI. Discovery uses them only to answer "is an OpenCode host alive".
   - `ignore`: every other known subcommand (auth, models, mcp, upgrade, ... taken from the step 0 `--help` list), `opencode-pty`, and the existing exclusions (agent-monitor, `rg`, `ps`, `which`).
   - The known-subcommand list is the one thing that varies with the OpenCode version, so it is one constant in this file.

2. **`opencodeStore.ts`: the store seam, with two adapters (legacy and v2).**
   - Interface:

     ```ts
     interface OpenCodeStore {
       sessions(opts: { limit?: number; includeArchived: boolean }): OpenCodeSession[];
       messages(sessionId: string): OpenCodeMessage[];
     }
     function openCodeStore(db: DatabaseSync): OpenCodeStore;
     ```

     `openCodeStore` checks `sqlite_master` and returns the v2 adapter when `session_v2` and `session_message` exist. Otherwise it returns the legacy adapter when `session` exists, and otherwise an empty store.
   - Invariants:
     - `sessions()` never returns subagent sessions and is ordered by `time_updated` descending.
     - `time_updated` is normalized to `max(time_updated, time_busy, time_idle)`, so the history skip check and the task cache see every new turn even if v2 does not bump `time_updated`.
     - `OpenCodeSession` gains an optional `activity: { busy: boolean; outcome?: 'succeeded' | 'failed'; lastActiveAt: number }`. It is v2 only. `lastActiveAt` also takes `time_viewed` if step 0 shows that a TUI sets it on open.
     - `messages()` returns only roles that `syncHistory.ts` understands, in `seq` order:
       - `user`: content is `data.text`.
       - `assistant`: content is the `text` parts by `ordinal`, plus any text entries in `data.content` if step 0 finds them. `completed` is `data.time.completed`.
       - `idle`, `agent-switched` and `model-switched` are dropped, so they cannot hide completion.
       - `synthetic`, `system` and `compaction` keep their type as role with empty content, so they never become turn boundaries. Step 0 may change this for `synthetic`.
     - Missing parts give `content: ''`, never an error.
     - Parts come from one query per session (`WHERE session_id = ?`), grouped by `message_id` in memory, which removes today's N+1 queries.
     - Errors are caught and give `[]`, as today.
   - Why a seam here: there are two real adapters (legacy and v2) behind one interface, and both the provider and the history sync cross it. Row-to-object mapping is kept as exported pure functions inside the module (internal seams) for edge-case tests, but the main tests go through `openCodeStore` on an in-memory `node:sqlite` database. That is a real adapter, not a mock.

3. **`opencodeLive.ts`: live-card planning (pure).**
   - Interface:

     ```ts
     function planLiveCards(input: {
       tuis: Array<{ pid; startedAt?; cwd?; command }>;
       hostAlive: boolean;
       sessions: OpenCodeSession[];
     }): LiveCard[];
     ```

     `LiveCard` is either a session card `{ session, pid?, status }` or a placeholder `{ pid, cwd, status }`.
   - The planner holds today's binding rules unchanged (explicit `-s` first, then cwd with newest process first, plus the grace window), and the status policy in one function:

     | Session state | With a TUI | Without a TUI |
     |---|---|---|
     | Legacy (no activity data) | `running` (as today) | no card |
     | Busy | `running` | `running` if `hostAlive`, else no card |
     | Idle | `waiting_input` | no card |
     | Placeholder (no session yet) | `waiting_input` | n/a |

   - The open question about busy sessions with no TUI is one branch here, with its own test, so the user's answer is a one-line change.
   - Session cards without a TUI have `pid: undefined` and `metadata.host: true`.

**Provider and history wiring.**
- `OpenCodeProvider.discover()` becomes: list processes, classify them, `readlink` the TUI cwds, `planLiveCards`, then write the cache.
- `getLiveSessionIds()` returns the session ids from the last plan, whatever their status.
- `syncOpenCodeHistory` takes a structural `OpenCodeHistorySource` (the three methods it uses) instead of the class, and treats a session as live when it is in `getLiveSessionIds()` or `activity.busy` is true. An open v2 turn is then never recorded as interrupted, even with no TUI.

**Alternatives considered.**
- Read `session_v2` inline in the existing class: no seam, and v2 could not be tested without a real OpenCode database.
- Use the HTTP API or `service.json`: rejected by the user.
- Merge legacy and v2 sessions: not worth the cost, since legacy has 1 stale row.
- Treat `idle` messages as turn completion in `syncHistory.ts`: this would spread v2 knowledge into the history code. Dropping them in the adapter keeps the history logic shared.
- One adapter with `if (v2)` branches in every query: shallower, and the branching would spread across methods.

## Steps
0. **Host probe (done by the orchestrator, read-only, no builder).**
   - Open `~/.local/share/opencode/opencode.db` read-only, with `sqlite3 -readonly` or `node -e` using `DatabaseSync(path, { readOnly: true })`. Record counts and shapes only, never message text, in `status.md` Notes:
     - P1: assistant messages total, and how many have at least one `session_part` with `type = 'text'`, grouped by session. Are the parts only on the newest sessions or turns?
     - P2: assistant messages where `json_array_length(data, '$.content') > 0`, and the key shape of one entry.
     - P3: the key shape of `session_part.data` for `type = 'text'`. Is the text at `$.text`?
     - P4: the key shapes of `synthetic`, `system` and `compaction` message data. Does `synthetic` carry a user-visible prompt?
     - P5: user messages with empty or missing `data.text`.
     - P6: sessions with `parent_id` not null; `directory` versus `path` on two rows; whether `time_updated` changes on a new turn (compare it with `time_idle`).
     - P7: open a new TUI in a scratch directory and do not type anything. Is a `session_v2` row created, and are `time_viewed` or `time_updated` set? Then switch to an old session in the TUI and check again.
     - P8: the `opencode --help` subcommand list for v2.6.1, and `ps -eo pid,ppid,args | grep opencode` with one TUI open (are there child processes with the same binary?).
     - P9: the exact `args` of `opencode run --attach` while it runs.
   - Verify: P1 to P9 are recorded in `status.md` Notes. Steps 1 and 3 use P8, P2 to P5 and P7. If P4 shows that `synthetic` is a user prompt, ask the user before step 3.
1. **Command classification.**
   - Add `opencodeProcess.ts` (`classifyOpencodeCommand`, and move `sessionIdFromCommand` from the provider) with tests.
   - The provider uses `classify(...) === 'tui'` where it now calls `isOpencodeCliProcess`, and the old function is removed. Binding and status stay unchanged in this step.
   - Files: `apps/server/src/providers/opencode/opencodeProcess.ts`, `apps/server/src/providers/opencode/opencodeProcess.test.ts`, `apps/server/src/providers/opencode/OpenCodeProvider.ts`.
   - Verify: `node_modules/.bin/tsx --test apps/server/src/providers/opencode/opencodeProcess.test.ts` and `npm run typecheck`.
2. **Store seam with the legacy adapter (behaviour-preserving).**
   - Add `opencodeStore.ts`. Move `OpenCodeSession` and `OpenCodeMessage` into it, along with the legacy SQL from `loadSessions`, `getSessionMessages` and `extractMessageText` (parts loaded per session instead of per message, same order and output).
   - Add `openCodeStore(db)`. Its detection returns legacy or empty in this step.
   - `OpenCodeProvider` delegates to the store. `syncHistory.ts` imports `OpenCodeMessage` from the new module.
   - The test builds the legacy schema (only the columns that are read) in a `:memory:` database.
   - Files: `apps/server/src/providers/opencode/opencodeStore.ts`, `apps/server/src/providers/opencode/opencodeStore.test.ts`, `apps/server/src/providers/opencode/OpenCodeProvider.ts`, `apps/server/src/providers/opencode/syncHistory.ts`.
   - Verify: `node_modules/.bin/tsx --test apps/server/src/providers/opencode/opencodeStore.test.ts` and `npm run typecheck`.
3. **v2 adapter.**
   - Detection picks v2 when `session_v2` and `session_message` exist. A missing `session_part` table means there are no parts.
   - Session mapping:
     - Filter on `parent_id IS NULL`, plus `time_archived IS NULL` unless `includeArchived` is set.
     - Normalize `time_updated` and add `activity`.
     - Keep `model` as raw JSON text, as legacy does.
   - Message mapping follows the invariants in Approach 2, using the step 0 findings. Malformed JSON falls back to empty defaults.
   - The test fixture is a helper in the test file that creates the v2 tables (only the columns that are read) in `:memory:` and inserts rows.
   - Files: `apps/server/src/providers/opencode/opencodeStore.ts`, `apps/server/src/providers/opencode/opencodeStore.test.ts`.
   - Verify: `node_modules/.bin/tsx --test apps/server/src/providers/opencode/opencodeStore.test.ts` and `npm run typecheck`.
4. **Live-card planner and status policy B.**
   - Add `opencodeLive.ts` (`planLiveCards`) with tests.
   - `discover()` does the following:
     - Classify processes. `hostAlive` is true when any row is `host` and not stopped.
     - Build the TUI inputs (with the `processCwd` result).
     - Call the planner, write each card (`status` from the plan; `pid` only for TUI cards; `metadata.idleOutcome` and `metadata.host` where they apply), and keep today's "unseen means idle" sweep.
   - `getLiveSessionIds()` returns the session ids of the last plan.
   - Files: `apps/server/src/providers/opencode/opencodeLive.ts`, `apps/server/src/providers/opencode/opencodeLive.test.ts`, `apps/server/src/providers/opencode/OpenCodeProvider.ts`.
   - Verify: `node_modules/.bin/tsx --test apps/server/src/providers/opencode/opencodeLive.test.ts` and `npm run typecheck`.
5. **History sync for v2.**
   - Change the parameter of `syncOpenCodeHistory` to a structural `OpenCodeHistorySource`. `DiscoveryService.ts` still passes the provider, so it needs no edit.
   - `isLive` becomes `liveIds.has(id) || session.activity?.busy === true`.
   - When an existing row for the same turn has a non-empty `resultSummary` and the rescan yields an empty one (because parts were pruned), keep the stored result.
   - The test uses a temp `AGENT_MONITOR_DATA_DIR` with a real `AppDatabase` (dynamic import, as in `StateStore.approvals.test.ts`), and a source made from `openCodeStore` over an in-memory v2 database.
   - Use a different session id in each test, because `syncState` is module-level.
   - Files: `apps/server/src/providers/opencode/syncHistory.ts`, `apps/server/src/providers/opencode/syncHistory.test.ts`.
   - Verify: `node_modules/.bin/tsx --test apps/server/src/providers/opencode/syncHistory.test.ts`, then `npm test` and `npm run typecheck`.
6. **System test with a seeded v2 database.**
   - Add an optional `seedHome(homeDir)` hook to `startServer`.
   - The new test writes a v2 `opencode.db` into `<home>/.local/share/opencode/` with `node:sqlite`, holding one completed turn, one turn with no parts and one subagent session. It starts the server with `AGENT_MONITOR_DISCOVERY: '1'` and a short `AGENT_MONITOR_POLL_MS`, then waits until `GET /api/snapshot?provider=opencode` lists the two parent turns in its history and nothing from the subagent.
   - Existing system tests do not pass `seedHome`, so they are unchanged.
   - Files: `tests/system/harness.ts`, `tests/system/opencode-v2.system.test.ts`.
   - Verify: `npm run test:system`.
7. **Host acceptance (done by the orchestrator).**
   - Run `npm test`, `npm run test:system`, `npm run test:e2e`, `npm run typecheck` and `npm run build`.
   - Then `npm run dev` with the real OpenCode 2.6.1:
     - A TUI idle at the prompt shows the real task as `waiting_input`.
     - Sending a prompt turns it `running`. When the reply is done it is back to `waiting_input`.
     - Closing the terminal removes the card, and the turn appears in history.
     - The `opencode serve` process yields no card and no placeholder at the home directory.
   - Then the GLM-5.4 adversarial pass on steps 1 to 5 (definition of done).
   - Verify: the commands pass and the manual checks are recorded in `status.md` Notes.

Order and parallelism: step 0 comes first. Steps 1 and 2 are independent and can run in parallel, but both edit `OpenCodeProvider.ts`, so apply them one after the other and use `--3way`. Step 3 needs step 2. Step 4 needs steps 1 and 3. Step 5 needs step 3 (and step 4 for `getLiveSessionIds`). Step 6 needs step 5.

## Tests
- **`opencodeProcess.test.ts` (pure).**
  - Catches:
    - `/home/user/.opencode/bin/opencode serve --service` is `host`, never `tui`.
    - `opencode`, `opencode -s ses_x`, `opencode /path` and `opencode attach <url>` are `tui`.
    - `opencode run ...` and `opencode web` are `host`.
    - `opencode-pty daemon`, `opencode auth login` and the existing exclusions are `ignore`.
    - A bare `opencode` on PATH versus an absolute path.
  - Misses: real `ps` output quirks (truncated args) and subcommands added after 2.6.1.
- **`opencodeStore.test.ts` (through `openCodeStore` on `:memory:`).**
  - Catches:
    - Detection: v2 wins over legacy; legacy is used alone; neither gives `[]`.
    - Subagent sessions are excluded.
    - The archived filter.
    - `time_updated` is normalized and `activity.busy` is derived (including `time_idle` equal to, before and after `time_busy`).
    - User text is inline. Assistant text is joined from parts by `ordinal`.
    - An assistant message with no parts gives empty content and keeps `completed`.
    - `idle`, `agent-switched` and `model-switched` are dropped, and `synthetic` never shows up as a `user` turn.
    - Malformed `data` JSON does not throw.
    - Legacy output is unchanged after the move.
  - Misses: schema drift in later OpenCode versions, and WAL or locking behaviour on a live file.
- **`opencodeLive.test.ts` (pure).**
  - Catches:
    - Explicit `-s` binding.
    - Two TUIs in one directory get different sessions.
    - The grace window keeps the placeholder off old sessions.
    - The policy table (busy with a TUI, idle with a TUI, busy with no TUI with and without `hostAlive`, a legacy session with no activity data).
    - The placeholder is `waiting_input`.
  - Misses: `readlink` and `ps` themselves. Those stay in the provider and are covered by step 7.
- **`syncHistory.test.ts` (source over in-memory v2 plus a real `AppDatabase`).**
  - Catches:
    - A completed v2 turn gives a history row with task and result.
    - A turn with no parts gives a row with the task, `resultSummary` undefined and `endedAt = time.completed`.
    - An `idle` message after the reply does not hide the turn.
    - The open turn of a busy session is not recorded as interrupted.
    - The trailing turn of a session that is neither live nor busy is recorded.
    - A second sync writes no duplicates.
    - A rescan after the parts are deleted keeps the stored result.
    - The subagent session has no rows.
  - Misses: the broadcast in `DiscoveryService`. Step 6 covers that.
- **`opencode-v2.system.test.ts`.**
  - Catches: the real wiring. `HOME` resolves the database path, the discovery poll runs the sync, and the HTTP snapshot shows the result.
  - Misses: live process matching, because the fresh `HOME` has no TUI. Step 7 covers it manually.

## Risks
- **Assistant text is missing or pruned in v2** (57 parts for 1247 assistant messages). Many history rows will have a task but no result. This is accepted: the design degrades to rows without a result, and step 0 P1 measures how many. If P1 shows that parts are deleted after completion, a live session may show a result briefly and then lose it. The history update path compares `resultSummary`, so a later rescan of a live session could overwrite a result with empty text. Step 5 keeps the stored result in that case, and a test covers it.
- **Stale busy flag.** If the service is killed mid-turn, `time_busy > time_idle` stays forever. That session is rescanned on every poll (a cost, not a bug). It shows a card only while some host process is alive, which is usually the case because the TUI restarts the service. Possible later fix: an age cap on `time_busy`.
- **Adversary runs create cards.** The orchestrator's `opencode run` adversary sessions show as `running` cards and enter history under the default for busy sessions with no TUI.
- **Matching by cwd.** When the TUI is started with a project path argument, the process cwd can differ from `session_v2.directory`. Matching then fails and gives a placeholder, as today.
- **The schema is undocumented and may change.** Any OpenCode upgrade can rename columns. SQL errors are caught and return `[]`, so the effect is no cards and no history, not a crash.
- **Server restart.** `StateStore` parks agents that have no pid and are `running` or `waiting_input` as `idle` on restart. Cards without a TUI come back on the next poll, so this is fine. It is noted because those cards have no pid.
- Nearby, not planned: `syncState` is module-level and never pruned, and `DiscoveryService` creates providers with no injection point. Neither blocks this plan.

## Open questions
1. **Busy session with no TUI** (`opencode run --attach`, web, adversary runs): the default is to show it as `running` while an OpenCode host process is alive. Does the user want this, or "no card, history only"? The change is one branch in `opencodeLive.ts` plus its test.
   - Resolved 2026-12-19: no card, history only (task 8, part C).
2. **Failed turns:** `idle_outcome = 'failed'` with a TUI gives `waiting_input`, with `metadata.idleOutcome`, and history records the turn as `finished`. Should a failed turn be `error` instead, on the card and/or in history?
3. **`synthetic` messages:** if step 0 P4 shows they carry user-visible prompts (for example auto-continue), should they start a turn? The default is no.
4. **Legacy fallback:** it is kept only when the v2 tables are missing. Is that enough, or should the one legacy session also be read on machines that have both?
