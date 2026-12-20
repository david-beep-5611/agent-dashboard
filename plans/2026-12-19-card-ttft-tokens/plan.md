# Mean TTFT and output tokens/s on each agent card

- Date: 2026-12-19
- State: ready for implementation
- Request: Show the mean TTFT and the output tokens per second of each session on its card, for Claude Code and OpenCode.
- Brief: brief.md (confirmed). Research: research.md (2026-12-19)

## Goal
- Each card in the card UI (`apps/web/src/argo/`) has two more rows, "TTFT" and "Out tok/s", with `-` when unknown.
- Values are session-wide: the mean TTFT over all completed responses of the session, and total output tokens divided by total generation time (token-weighted).
- Output tokens are all generated tokens: the visible output plus reasoning tokens. TTFT is the time to the first token of any kind, thinking included. The goal is practical speed.
- A value that the logs only allow us to estimate shows a `~` prefix. A value that cannot be derived shows `-`.
- Claude Code and OpenCode need no change: no config, no hooks, no `npm run hooks:install`. Everything is read from the files they already write.

## Non-goals
- Codex and Grok: dropped by the user. Their cards show `-`. No change to `CodexProvider`, `codexTranscript.ts` or `GrokProvider`.
- The classic UI (`App.tsx`), the task history (`TaskHistory`) and any database column.
- OpenCode's legacy v1 tables (`session`, `message`, `part`): no metrics (they put usage on `step-finish` parts, research [37]).
- Claude sub-agent (sidechain) responses and OpenCode child sessions. Only the session's own responses count.
- OpenTelemetry (`api_request.ttft_ms`), provider HTTP APIs and OpenCode's HTTP API.
- Per-turn or per-response numbers, charts, and metrics for sessions without a card.
- Reusing the new incremental reader inside `codexTranscript.ts` (note under Risks).

## Assumptions
1. **Generation time is end-to-end:** from the request start to the response end, so it includes the TTFT. Reasons: it is the "practical speed" the user asked for, it is the convention of Artificial Analysis and OpenRouter (research [45][50]), and it is the only definition that works for Claude Code, where a one-block response has first record equal to last record. For OpenCode it is `streamed - created`. This is a definition I chose, not one the user stated; it is easy to change in one pure function.
2. **Claude Code values are approximate** (research, Claude TTFT and generation time): no transcript field records dispatch or first-token time [18]. The TTFT is the gap between the triggering user record and the first block record of the response, which is an upper bound. The response end is the last block record's `timestamp`. The `~` prefix is always shown for Claude.
3. **OpenCode values are exact per assistant message** [31][32], if the two unverified facts hold: `step.first-token` fires on the first token of any kind, and one assistant message holds one step (if it holds several, the stored times and tokens both describe the last step, so each sample stays consistent). Step 0 checks both on real data. If step 0 shows first-token fires only on visible text, OpenCode values also get `~`.
4. **Reasoning tokens:** OpenCode `tokens.output` is visible output only and `tokens.reasoning` is separate [30][34], so the sample is `output + reasoning`. Claude's `output_tokens` already includes thinking [3][4][27], so it is used as it is.
5. **Claude token value per response** is the maximum `message.usage.output_tokens` over all records that share one `message.id` (research [13][14][20]). Records with `model` `<synthetic>`, `isApiErrorMessage` true or `isSidechain` true are skipped.
6. Metrics live in memory only, as an optional `metrics` field on `AgentStatus`. They are recomputed from the logs after a restart. `Database.upsertAgent` writes fixed columns plus `metadata_json`, so the extra field is not stored (no migration).
7. Server code is in scope for this plan. The new code goes in new files. The edits to existing files are small and additive, because `plans/2026-12-19-terminal-first-approvals/` edits `packages/shared/src/types.ts`, `StateStore.ts`, `cardModel.ts`, `ArgoApp.tsx`, `argo.css` and `claudeTranscript.ts` too. This plan is built first (user, Q8). That plan has no code yet.
8. The transcript path for Claude is `~/.claude/projects/<slug>/<sessionId>.jsonl`, found the way `ClaudeProvider.claudeTask` does it. A card without a `sessionId` and `cwd` (a bare process row) has no metrics.

## Context
**Cards.** `apps/web/src/argo/cardModel.ts` `buildSessionCards` makes one `SessionCard` per `AgentStatus`. `ArgoApp.tsx` `SessionCardView` renders a `<dl className="argo-card-meta">` with Task, Tool, Active and Updated rows (css grid, `argo.css:239`). `isAgentRow` (cardModel.ts:194) guards live WebSocket rows and rejects a malformed field.

**Where `AgentStatus` comes from.** `DiscoveryService.poll` (every `AGENT_MONITOR_POLL_MS`, default 2500 ms) calls each provider's `discover()`, then `StateStore.upsertDiscovered(agent)`. That merges with the previous row, sets `changed` by comparing the JSON without `updatedAt` (`comparableAgent`), stores the row and broadcasts a snapshot on a change. Hook events (`reduceAgent`) spread `...current`, so an existing `metrics` survives them.

**Claude.** `apps/server/src/providers/claude/ClaudeProvider.ts` `discover()` builds rows from `claude agents --json --all` plus process rows. `claudeTask(row)` already derives the transcript path (`claudeProjectSlug(cwd)` plus `sessionId`). `util/claudeTranscript.ts` reads whole files and skips `isSidechain` rows, which is fine for one task lookup but not for a 2.5 s poll. `RECENT_FINISHED_MS` is 12 h (`services/recentFinished.ts`): older finished sessions get no card.

**Codex has the pattern to copy.** `util/codexTranscript.ts` `CodexTranscriptReader` reads a JSONL file with a byte-offset cursor per path, keeps an incomplete last line for the next poll, resets when the file shrinks, and has `retain(paths)` to drop cursors. The Claude reader follows this pattern in a new file.

**OpenCode.** `providers/opencode/opencodeStore.ts` is the store seam (`OpenCodeStore.sessions`, `.messages`) with a legacy adapter and a v2 adapter. `v2Store.messages(sessionId)` reads all `session_message` rows (`type`, `time_created`, `data`) plus text parts, and `mapV2Message` keeps `user` and `assistant` messages. It reads `data.time.completed` only. `sessions()` selects `parent_id IS NULL` only, so child sessions never reach a card. `OpenCodeProvider.buildSessionCard` builds the card; `sessionTask` caches by `time_updated` and re-reads the messages when the session changes. Cards exist only for sessions bound to a running TUI process (`opencodeLive.ts`).

**Research findings used** (`research.md`, numbers are its source numbers):
- Claude Code writes one assistant record per content block; all share `message.id` and `requestId` (20,307 records for 11,007 ids) [5][6][14]. `timestamp` is the write time of the record, not a stream time; there is no first-token or dispatch time in the transcript [18]. `parentUuid` links a record to the previous one [5][6].
- The per-record `output_tokens` shape differs by version: growing, identical, or final on every line [2][13][14]. The maximum per `message.id` is right in all three [13][20]. Sub-agent files had a placeholder bug up to 2.1.292 [15], which does not matter here because sub-agent files are not read.
- The transcript format is internal and unversioned [9]. `turn_duration.durationMs` is per turn and unreliable [22], so it is not used.
- OpenCode assistant `data.time` has `created` (request dispatch), optional `firstToken`, `streamed` and `completed`; `data.tokens` has `input`, `output`, `reasoning`, `cache`, replaced on each step end [29][30][31][32][34]. `streamed` is the better end marker than `completed`, which can include tool settlement [31][32]. All of `firstToken`, `streamed`, `completed` and `tokens` are optional [29]. Failed steps may have no tokens [32].
- Conventions: TTFT is to the first token of any kind (reasoning included) [45][47][49]. End-to-end throughput including TTFT is the AA and OpenRouter convention [45][50].
- Still unverified by research: the stored epoch format of OpenCode `time.*`, when `firstToken` fires, whether one message spans several steps, and which 2.x version added `firstToken` and `streamed`. Step 0 answers these locally.

## Approach
Four pieces. Two are pure and shared, one per CLI is an adapter that turns its log into response samples, and the web side formats.

1. **`SessionMetrics` in `packages/shared/src/types.ts`** (the interface that crosses the seam to the web):

   ```ts
   export interface SessionMetrics {
     responses: number;          // samples that contributed to at least one value
     ttftMs?: number;            // mean TTFT, whole ms
     outTokensPerSec?: number;   // total output tokens / total generation time, one decimal
     approximate: boolean;       // true: show with `~` (Claude Code)
   }
   // AgentStatus gains: metrics?: SessionMetrics;
   ```

2. **`apps/server/src/util/responseMetrics.ts`: the shared arithmetic (pure, deep).** A response sample is `{ ttftMs?: number; genMs?: number; outputTokens?: number }`.
   - `addSample(totals, sample)` and `metricsFromTotals(totals, approximate): SessionMetrics | undefined`, on a plain `ResponseTotals` object so a caller can keep running totals without keeping every sample.
   - Rules: a TTFT counts when it is finite and >= 0. A speed sample counts when `genMs > 0` and `outputTokens > 0`. Mean TTFT is the sum over the count. Speed is the sum of tokens over the sum of milliseconds, times 1000. No contributing sample gives `undefined`.
   - Both CLI adapters call it, so the definitions of Q1 live in one place.

3. **Claude adapter: `apps/server/src/util/claudeMetrics.ts`.**
   - Interface: `class ClaudeMetricsReader { read(path: string, nowMs: number): SessionMetrics | undefined; retain(paths: Set<string>): void }`. A shared helper `util/jsonlTail.ts` (`readNewLines(cursor, path, maxBytes)`) does the incremental file reading.
   - One cursor per path: offset, running `ResponseTotals`, the open response group, a set of already counted message ids, and a bounded map (last 256) from record `uuid` to its `timestamp`.
   - Per record, in file order:
     - Skip rows that are `isSidechain: true`, `model: '<synthetic>'` or `isApiErrorMessage`, and rows with no valid `timestamp`.
     - An `assistant` row groups by `message.id` (fall back to `requestId`). The group keeps the first and last record timestamp, the maximum `output_tokens`, the last `stop_reason`, and the start time. The start is the `timestamp` of the record named by the first record's `parentUuid`, looked up in the bounded map.
     - Any other timestamped row (`user`, `system`, `attachment`, ...) closes the open group and is added to the bounded map.
     - A group is closed when a different `message.id` or any non-assistant row follows. A closed group becomes one sample: `ttftMs = firstTs - start`, `genMs = lastTs - start`, `outputTokens = max`, and is added to the totals. Its id goes into the counted set, and later records with that id are ignored.
     - The still-open last group is never counted in the returned value (step 0 P2: the first record of a group already has a non-null `stop_reason` in 99.8% of groups, so `stop_reason` does not show that the group is complete). It is counted once a closing record follows.
     - A sample whose `firstTs - start` is below 0 or above `MAX_CLAUDE_TTFT_MS` (10 minutes, a guard against a wrong parent link) gets no TTFT or speed. Its tokens do not count either. Step 0 tunes this constant.
   - `read` returns `undefined` when the file is missing, older than `RECENT_FINISHED_MS`, or not yet read to its end (at most 8 MiB per call, so a large transcript is caught up over several polls without blocking the poll loop). Malformed lines are skipped. A file that shrinks resets its cursor.
   - `approximate` is always `true`.

4. **OpenCode adapter.**
   - `opencodeStore.ts`: `OpenCodeMessage` gains an optional `response?: { startedAt?: number; firstTokenAt?: number; streamedAt?: number; completedAt?: number; outputTokens?: number; reasoningTokens?: number; failed?: boolean }`. `mapV2Message` fills it for assistant rows from `data.time.*` (a finite number in ms or an ISO string, both converted to ms), `data.tokens.output`, `data.tokens.reasoning` and `data.error`. The legacy adapter leaves it undefined. No existing field changes.
   - New `providers/opencode/opencodeMetrics.ts`: `openCodeMetrics(messages: OpenCodeMessage[]): SessionMetrics | undefined`. For each assistant message with a `response`, not failed, and with `streamedAt` (a message with only `completedAt` gets no speed sample, because `completed` can include tool settlement): `ttftMs = firstTokenAt - startedAt`, `genMs = streamedAt - startedAt`, `outputTokens = outputTokens + reasoningTokens`. It uses `responseMetrics.ts` and returns `approximate: false`.
   - `OpenCodeProvider`: the existing `taskCache` entry (keyed by `time_updated`) also holds the metrics, from the same single `getSessionMessages` read. `buildSessionCard` puts them on the card. Placeholder cards get none.

5. **Merge in `StateStore.upsertDiscovered`:** `metrics: agent.metrics ?? previous?.metrics`, so one poll that cannot read a file (for example while a Claude transcript is being caught up) does not blank the row.

6. **Web.**
   - Pure functions in `cardModel.ts`: `formatTtft(metrics)`, `formatOutSpeed(metrics)` and `metricsHint(metrics)`. TTFT shows `850 ms`, `1.2 s`, or `12 s` from 10 s on. Speed shows `42.3`, or a whole number from 100 on. A `~` prefix when `approximate`. `-` for a missing value, a non-finite number or a non-object `metrics`. The hint (title attribute) reads "Mean of N responses" and, when approximate, adds that the values are estimates from the transcript's write times.
   - `SessionCard` gains `ttft`, `outSpeed` and `metricsHint`. `buildSessionCards` fills them (orphan approval cards get `-`). `isAgentRow` accepts `metrics` only when it is undefined, null or a plain object, like `metadata`.
   - `ArgoApp.tsx` adds the two rows to the meta list, after "Active". No CSS change is needed, because the grid already handles more rows.

**Alternatives considered**
- Putting the metrics in `metadata` (like OpenCode `tokensInput`): rejected, because untyped fields invite drift and the web would read `unknown`.
- A separate `/api/metrics` endpoint and a web fetch per card: rejected; the snapshot and WebSocket already carry the agent, and a new path adds a second loading state.
- Whole-file re-reads of the Claude transcript on every poll: rejected for cost; incremental reading follows the Codex pattern.
- Using `turn_duration.durationMs` for Claude generation time: rejected, it is per turn and unreliable [22].
- Decode-only tokens/s (`streamed - firstToken`): rejected, it is not computable for one-block Claude responses and the user asked for practical speed (Assumption 1).
- Reading OpenCode `session_v2.tokens_*` totals: rejected, they are per session with no timing.

## Steps
Each step follows AGENTS.md Workflow B, in a worktree, and finishes with the full check: `npm run typecheck && npm test && npm run test:system && npm run build`. The steps are sequential. Suggested task files: `01-shared-metrics`, `02-claude-reader`, `03-claude-wiring`, `04-opencode-store-metrics`, `05-opencode-wiring`, `06-card-ui`, then the acceptance check (step 7). Step 0 is done by the orchestrator before it writes task 02 and 04, and may change constants and rules there.

0. **Probe of the real stores (orchestrator, read-only, allowed by the user for this plan).** No builder. Record only counts, key names, record types and numbers in `status.md` Notes. No message text, no prompts, and no paths of other projects. The probe scripts live in a temp dir outside the repo, run with `node` over the real files, and write nothing under `~/.claude`, `~/.local/share/opencode` or `.agent-monitor/`. Open the OpenCode database read-only (`new DatabaseSync(path, { readOnly: true })`), as the provider does. Run `claude --version` and `opencode --version` too.
   - **P1 (Claude, shape).** Over the transcripts modified in the last 14 days, in the main files only (not `subagents/`): the number of files and assistant records; the key set of `message.usage`; how many assistant records have `isSidechain: true`, `model: '<synthetic>'` and `isApiErrorMessage`.
   - **P2 (Claude, grouping and tokens).** Over records grouped by `message.id`: the number of groups, the records per group (min, median, max), the share of groups whose `output_tokens` is growing, identical, or other across the group, and the share whose last record has a non-null `stop_reason` (also the share where the first record has one).
   - **P3 (Claude, timing).** The share of groups whose first record's `parentUuid` is found in the same file, and the `type` of that parent (user, system, attachment, assistant, other). Timestamps within a group: are they non-decreasing? The distribution (p50, p90, p99, max) of `firstTs - parentTs` and `lastTs - parentTs` in ms, and how many groups exceed 10 minutes. Do `system` rows (for example `turn_duration`) follow the last assistant row of a turn?
   - **P4 (OpenCode, schema).** For `session_message` rows of `type = 'assistant'` in sessions with `parent_id IS NULL`: the key set of `data`, `data.time` and `data.tokens`; how many rows have each of `time.created`, `time.firstToken`, `time.streamed`, `time.completed`, `tokens` and `error`; the JSON type of each time (number or string), and one example value's digit count (13 digits means ms epoch); the share with `firstToken >= created`, `streamed >= firstToken`; the share with `tokens.reasoning > 0`.
   - **P5 (OpenCode, steps and first token).** Do assistant messages carry `finish: 'tool-calls'` mid-turn (so a turn is several messages, each its own step)? Is there any message whose `time.created` is later than its `time.firstToken`? For messages with a `reasoning` entry in `data.content` or `session_part` type `reasoning`: is `firstToken - created` shorter than the time to the end of the reasoning (a hint that first-token fires on reasoning)? Report numbers only.
   - **P6 (cost sanity).** The largest main transcript size in bytes, and the number of transcripts within the 12 h window.
   - Decisions this step makes, recorded in `status.md`: the final value of `MAX_CLAUDE_TTFT_MS`; whether the `stop_reason` rule for the open group stays (if the share of non-null `stop_reason` on last records is near zero, drop it and rely on the closing record); whether the parent lookup works (share found); whether OpenCode times are ms numbers, and whether OpenCode values stay exact or get `~` (Assumption 3). If the probe shows that a CLI cannot give a usable value (for example almost no assistant record has a found parent), stop and ask the user before writing that CLI's tasks.

1. **Shared type and arithmetic.**
   - Add `SessionMetrics` and `AgentStatus.metrics`. Add `util/responseMetrics.ts` with its tests.
   - Files: `packages/shared/src/types.ts`, `apps/server/src/util/responseMetrics.ts`, `apps/server/src/util/responseMetrics.test.ts`.
   - Verify: `node_modules/.bin/tsx --test apps/server/src/util/responseMetrics.test.ts`, then the full check.

2. **Claude incremental reader.**
   - Add `util/jsonlTail.ts` and `util/claudeMetrics.ts` (Approach 3) with fixture-based tests (see Tests). `codexTranscript.ts` is not touched.
   - Files: `apps/server/src/util/jsonlTail.ts`, `apps/server/src/util/jsonlTail.test.ts`, `apps/server/src/util/claudeMetrics.ts`, `apps/server/src/util/claudeMetrics.test.ts`.
   - Verify: `node_modules/.bin/tsx --test apps/server/src/util/jsonlTail.test.ts apps/server/src/util/claudeMetrics.test.ts`, then the full check.

3. **Claude wiring.**
   - In `ClaudeProvider.ts`: extract `claudeTranscriptPath(row)` from `claudeTask` (export it; `claudeTask` calls it), own a `ClaudeMetricsReader`, set `metrics` on each cache row in `discover()`, and call `retain` with this poll's paths.
   - In `StateStore.upsertDiscovered`: `metrics: agent.metrics ?? previous?.metrics`.
   - Tests: a provider wiring test with a fake `ps` and a fake `claude` on `PATH` and a throwaway `$HOME` (pattern of `OpenCodeProvider.adversarial.test.ts`), and a `StateStore` merge test (pattern of `StateStore.discovery.test.ts`).
   - Files: `apps/server/src/providers/claude/ClaudeProvider.ts`, `apps/server/src/providers/claude/ClaudeProvider.metrics.test.ts`, `apps/server/src/services/StateStore.ts`, `apps/server/src/services/StateStore.metrics.test.ts`.
   - Verify: `node_modules/.bin/tsx --test apps/server/src/providers/claude/ClaudeProvider.metrics.test.ts apps/server/src/services/StateStore.metrics.test.ts`, then the full check.

4. **OpenCode store and metrics function.**
   - Extend `OpenCodeMessage` and `mapV2Message` (Approach 4), add `opencodeMetrics.ts`. The existing store and sync tests must still pass unchanged.
   - Files: `apps/server/src/providers/opencode/opencodeStore.ts`, `apps/server/src/providers/opencode/opencodeStore.test.ts`, `apps/server/src/providers/opencode/opencodeMetrics.ts`, `apps/server/src/providers/opencode/opencodeMetrics.test.ts`.
   - Verify: `node_modules/.bin/tsx --test apps/server/src/providers/opencode/opencodeStore.test.ts apps/server/src/providers/opencode/opencodeMetrics.test.ts apps/server/src/providers/opencode/syncHistory.test.ts`, then the full check.

5. **OpenCode wiring.**
   - In `OpenCodeProvider.ts`: the `taskCache` entry also holds the metrics; `buildSessionCard` sets `metrics`. Add a provider wiring test in a new file (fake `ps`, throwaway `$HOME`, seeded v2 messages with times and tokens).
   - Files: `apps/server/src/providers/opencode/OpenCodeProvider.ts`, `apps/server/src/providers/opencode/OpenCodeProvider.metrics.test.ts`.
   - Verify: `node_modules/.bin/tsx --test apps/server/src/providers/opencode/OpenCodeProvider.metrics.test.ts apps/server/src/providers/opencode/OpenCodeProvider.adversarial.test.ts`, then the full check.

6. **Card UI.**
   - Add `formatTtft`, `formatOutSpeed`, `metricsHint`, the three `SessionCard` fields and the `isAgentRow` guard (Approach 6) in `cardModel.ts`; add the two rows in `ArgoApp.tsx`. One e2e assertion in `tests/e2e/ui.e2e.test.ts`: the existing hook-driven card test (around the `Running` pill check) also asserts that the card has a `TTFT` row and an `Out tok/s` row, both `-`.
   - Files: `apps/web/src/argo/cardModel.ts`, `apps/web/src/argo/cardModel.test.ts`, `apps/web/src/argo/ArgoApp.tsx`, `tests/e2e/ui.e2e.test.ts`.
   - Verify: `node_modules/.bin/tsx --test apps/web/src/argo/cardModel.test.ts`, `npm run test:e2e`, then the full check.

7. **Acceptance run on the real stores (orchestrator, only after the user's go).**
   - Run Workflow A.3 (`ss -ltn 'sport = :8787'`) first. Then start the server from the `feat/<topic>` checkout with a temp `AGENT_MONITOR_DATA_DIR`, a free `AGENT_MONITOR_PORT` and discovery on. This reads the real Claude transcripts and OpenCode database read-only, as the dashboard normally does. `GET /api/snapshot` and report only: how many Claude and OpenCode cards have `metrics`, and the `responses`, `ttftMs`, `outTokensPerSec` and `approximate` values (numbers only).
   - Compare one Claude and one OpenCode card with step 0's own numbers for the same session (same order of magnitude). Stop the server and delete the temp dir.
   - Verify: the counts and values in `status.md` Notes. No repo file changes.

8. **Adversarial fixes** (added after the adversary pass, see `adversary-report.md`).
   - Fix F1, F3, F4, F5, F6; keep the tests that found defects as `*.adversarial.test.ts`; F2, F7 and the astronomic-speed case stay `test.todo`.
   - Files: see `tasks/08-adversarial-fixes.md`.
   - Verify: the task's Verify, then the full check.

After step 7, run Workflow C (adversary). The adversary should attack `claudeMetrics.ts` with hostile transcripts and `responseMetrics.ts` with extreme numbers.

## Tests
- **`responseMetrics.test.ts` (pure).** Catches: the mean of TTFT versus the token-weighted speed (two samples with different rates give the weighted value, not the mean of rates); samples with only some fields; zero or negative `genMs`; `NaN`, `Infinity` and negative tokens; no usable sample gives `undefined`; rounding. Misses: whether the inputs are right (the adapters' job).
- **`jsonlTail.test.ts` (temp files).** Catches: a partial last line is kept for the next call; appended data is read once; a shrunk file resets; the `maxBytes` limit resumes on the next call; a missing file. Misses: very large files.
- **`claudeMetrics.test.ts` (hand-written fixture files in a `mkdtempSync` dir, shaped like the step 0 probe).**
  - Catches: a thinking block plus a text block with one `message.id` give one response with the right TTFT, generation time and tokens (for example prompt at t0, first block at t0+4 s, last block at t0+9 s, 120 tokens: TTFT 4000 ms, 13.3 tok/s); the maximum `output_tokens` wins for growing, identical and final-on-every-line shapes; a tool_result user record starts the next response; two responses are averaged correctly; sidechain, `<synthetic>` and API-error rows are ignored; a group with no found parent is ignored; the open trailing group is not counted until a closing record follows; a group does not double count when more records arrive after a fold (counted-ids set); `MAX_CLAUDE_TTFT_MS`; incremental reads equal a full read (append in several chunks, including a split line); a file older than the 12 h window gives `undefined`; malformed JSON lines are skipped; `approximate` is true.
  - Misses: real format drift (step 0 and step 7 cover that) and the order of records written by parallel tool calls.
- **`ClaudeProvider.metrics.test.ts` (provider wiring, fake `ps` and `claude`).** Catches: the right transcript path from `cwd` and `sessionId` (including a cwd with dots), `metrics` on the card, a second poll reads only the appended bytes, a row without a transcript has no `metrics`. Misses: a real `claude agents --json` output shape.
- **`StateStore.metrics.test.ts` (temp `AGENT_MONITOR_DATA_DIR`, dynamic import, a new session id per test).** Catches: `upsertDiscovered` keeps the previous `metrics` when the new row has none, replaces them when it has some, and reports `changed` when only the metrics differ; a hook event keeps them. Misses: the WebSocket broadcast.
- **`opencodeStore.test.ts` additions (in-memory v2 fixtures).** Catches: `response` is filled from `data.time` and `data.tokens` for numbers and ISO strings; missing fields stay undefined; the legacy adapter has no `response`; existing message fields are unchanged. Misses: schema drift beyond the fixtures.
- **`opencodeMetrics.test.ts` (pure).** Catches: TTFT and speed from `firstToken`, `streamed`, `created`; reasoning added to output tokens; a message without `streamed` gives a TTFT but no speed; a failed or unfinished message is skipped; `firstToken` before `created` is dropped; `approximate` is false. Misses: first-token timing on reasoning (step 0 checked it).
- **`OpenCodeProvider.metrics.test.ts` (provider wiring).** Catches: the card carries `metrics` from seeded messages; a child session has no card; a refresh after a new message changes the metrics; a placeholder card has none. Misses: real `ps` quirks.
- **`cardModel.test.ts` additions (pure).** Catches: the formats (`850 ms`, `1.2 s`, `12 s`, `42.3`, `120`), the `~` prefix, `-` for missing, non-finite or malformed `metrics`; `buildSessionCards` fills the three fields and gives `-` to an orphan card; `applyLiveMessage` keeps `metrics` on an `agent` frame and rejects a frame whose `metrics` is an array or a string. Misses: layout.
- **E2E (`tests/e2e/ui.e2e.test.ts`).** Catches: the two rows render in the real card UI and show `-` for a hook-only card. Misses: real values (discovery is off in e2e). Real values are checked by step 7.
- **System tests.** No new one: discovery needs a live TUI or CLI process, which the throwaway-`$HOME` provider tests already fake. The existing `npm run test:system` must still pass.

## Risks
- **Claude TTFT is an upper bound.** The `~` prefix says so. If a long thinking block comes first, the real TTFT is much shorter than the shown one. Generation time includes the TTFT, so the speed is also a lower bound of the decode speed.
- **The transcript format is internal and changes between versions** [9]. A wrong parent link or a changed field gives `-`, or a few dropped samples, not an error. Step 0 checks the shape on the installed version; step 7 checks the result.
- **The `message_start` placeholder.** If every record of a response holds the placeholder `output_tokens` (research, Conflicts), the speed is far too low. P2 measures this. If P2 finds it, the plan changes before step 2.
- **Read cost.** The first read of a big transcript is capped at 8 MiB per poll and the reader is incremental afterwards. Many sessions in the 12 h window times large files still cost some milliseconds per poll in the server's event loop (synchronous reads, as the Codex reader does today).
- **Trailing response.** A finished last response is counted only once something follows it in the file (step 0 P3: a `user`, `attachment`, `system` or bookkeeping row always follows). Until then it is left out. This delays one sample, it does not lose it.
- **OpenCode first-token semantics and steps per message** are unverified by research [31][32]. P4 and P5 give numbers. If they show first-token fires on text only, the TTFT would be too high for reasoning models, and OpenCode values get `~`.
- **OpenCode schema churn.** `firstToken` and `streamed` were added in some 2.x version that research did not find. Older messages without them give no sample (fine). The v1-to-v2 migration drops step records, so migrated history has none.
- **Overlap with `terminal-first-approvals`.** Both plans edit `packages/shared/src/types.ts`, `StateStore.ts`, `cardModel.ts`, `ArgoApp.tsx`. The edits here are additive and small; the plan that merges second rebases.
- **Broadcast churn.** `metrics` is part of `comparableAgent`, so every new response changes the row, writes it to the database (the metrics are not stored, the other columns are rewritten) and broadcasts a snapshot. A running session already changes `updatedAt` often; this adds at most one extra write per response.
- **Nearby, not planned.** `codexTranscript.ts` has its own copy of the incremental reader and could use `jsonlTail.ts`. `claudeTranscript.ts` re-reads whole files on each hook event.

## Open questions
None. Answered by the user on 2026-12-19:
1. Step 7 (acceptance run on the real stores, read-only, counts and numbers only): yes, allowed. The orchestrator still runs it only at the end of the plan.
2. Generation time runs from request start to response end and includes the TTFT (Assumption 1): confirmed.
