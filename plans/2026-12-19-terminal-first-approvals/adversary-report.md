# Adversary report: terminal-first-approvals

Change under attack: `git diff main...HEAD` on `feat/terminal-first-approvals` (HEAD ab08d0f), 49 files.
Baseline in this worktree: `npm test` 378 pass / 3 todo / 0 fail; `npm run typecheck` ok; `npm run test:system` 22/22; `npm run build` ok.
Not run by me: `npm run test:e2e` (Firefox stacks flake when other worktrees run; the orchestrator runs it) and `npm run test:live` (real Claude, forbidden).
My own suite: `adversary/*.test.ts`, 38 tests, all pass (they pin behaviour and print measurements; the FAILs below are findings, not failing tests).

## Attacks

| # | Axis | What I tried | Result |
|---|------|--------------|--------|
| 1 | Property/fuzz | `planTerminalAnswers`, 1500 seeded cases (mulberry32): no duplicate ids, only given ids, rule 3 never closes expired, rule 1 wins, rule 2 at most one `approved` and same key only, Stop/SubagentStop/UserPromptSubmit key scoping, SessionEnd closes all pending, PreToolUse/Notification resolve nothing. Includes `__proto__`/`constructor` subagent ids | PASS |
| 2 | Hostile data | `sameToolCall`/`subagentOf`: 50000-deep input, cyclic input, array vs object, null vs undefined, non-string/blank/bidi agent ids | PASS |
| 3 | Hostile data | StateStore: `agent_id` = `__proto__`, `constructor`, ` x `, `../../etc/passwd`, bidi, 5000 chars, non-string types; transcripts with garbage lines, wrong shapes, directory as path, numeric path | PASS |
| 4 | Hostile data (HTTP) | Real server: bodies `null`, `[]`, `"x"`, `5`, `{`, empty; object-valued `hook_event_name`, `agent_id`, `tool_name`, `session_id`, `transcript_path`; PostToolUse/Stop/PermissionRequest with them. No 5xx | PASS |
| 5 | Security | Approve/reject endpoint with ids `__proto__`, `constructor`, `%00`, `..%2f..`, 10 kB; `?by=` variants. Always 404 | PASS |
| 6 | Security | `agent_id` path traversal into `agent-<id>.jsonl` (`../../evil`). Resolves to a non-existent directory component, so no read | PASS |
| 7 | Security | `transcript_path` pointing at a FIFO or `/dev/zero` blocks the event loop (readFileSync hangs, 4 s timeout hit) | FAIL F4 (pre-existing class, wider reach) |
| 8 | Concurrency | 40 rounds of dashboard approve/reject racing a matching PostToolUse over HTTP: outcome, `resolvedBy`, hook body and 404 always consistent (dashboard won all 40; the terminal path is covered by S1/S3) | PASS |
| 9 | Ordering | Terminal outcome is final: dashboard approve/reject, expire and a repeated PostToolUse never change a `terminal` row; dashboard-resolved rows are never relabelled by PostToolUse/Stop | PASS |
| 10 | Ordering/boundary | Expired row upgraded in the same turn; not upgraded after a new `UserPromptSubmit` (HTTP and store); 60 expired rows, only the newest 50 upgradable | PASS |
| 11 | Equivalence | Forwarder status matrix against a stub: Claude 5xx/4xx/non-JSON exit 0 with no stdout; Grok and Codex 5xx exit 1; a real decision body is still printed | PASS |
| 12 | Equivalence | Grok pending approval is not closed by Stop/SessionEnd/UserPromptSubmit/stop; Codex discovery behaviour unchanged. Duplicate `expired` frame exists in base too (router line 209) | PASS |
| 13 | Contract | Subagent rejection read from the derived subagent file when the payload points at the main transcript; event `transcript_path` fallback; `SubagentStop` only closes that subagent | PASS |
| 14 | Performance | 120 pending rows, 20 events: 27 ms total | PASS |
| 15 | Performance | One expired row in the turn plus a growing 41 MB transcript: every PreToolUse/PostToolUse re-parses the whole file synchronously | FAIL F1 |
| 16 | Contract | Card status after a terminal answer when the event itself does not move the card | FAIL F2 |
| 17 | Contract | Rule 1 with an old rejected identical call in the transcript (new `tool_use` not written yet) | FAIL F3 (risk, not provable offline) |
| 18 | Mutation | 66 mutants over `terminalAnswers.ts`, `claudeApproval.ts`, `claudeDecision.ts`, `claudeTranscript.ts`, `StateStore.ts`, `Database.ts`, against the project's own tests | 48 killed, 18 survive (below) |

## FAILs

### F1 (major, real defect): transcript re-parse blocks the event loop on every hook event
- Repro: `node_modules/.bin/tsx --test adversary/perf.adv.test.ts` (and `adversary/transcript.adv.test.ts` T5).
- Setup: a Claude card with one `expired` approval created in the current turn (or one pending row), a 41 MB transcript that grows between events.
- Expected (plan Risks): "a few ms per change".
- Actual: 229 to 255 ms per `PreToolUse` event, against 0.4 ms for a card with no rows. `applyTerminalAnswers` runs for every Claude event while any pending row or any expired row of the current turn exists, `isUserRejectedCall` does `readFileSync` plus a full `JSON.parse` of every line, and the `(size, mtimeMs)` cache is invalidated by every append. Cost scales with file size (cached hit 13 ms). It is synchronous, so it stalls the whole server (WebSocket, other sessions' hooks, the 590 s holds) during active tool use. Transcripts of tens of MB are normal for long sessions.
- Suggested fix direction: parse incrementally from the last byte offset, or only read the tail, or stop re-reading once the row is known not rejected for that (path, size).
- Spec note: ambiguity in the plan's cost estimate, but the behaviour is a defect in practice.

### F2 (minor, real defect): card shows `idle` while the session is still running
- Repro: `adversary/gaps.adv.test.ts`, test G6. Main turn running, a subagent PermissionRequest is pending (card `waiting_approval`), then `SubagentStop` for that subagent.
- Expected: the card goes back to `running` (the main session is still working).
- Actual: `StateStore.applyEvent` forces `status: 'idle'` whenever a terminal resolution leaves nothing pending and the event reduced to a heartbeat. It stays `idle` until the next tool event. Same for a `Notification` that closes the last row.
- This is the deviation noted in status.md for step 3c, but its consequence (wrong `idle` for a running session) was not discussed.

### F3 (minor, risk): Rule 1 can reject a fresh prompt using an older identical call
- Repro: `adversary/store.adv.test.ts` A7. The transcript holds `tool_use t1 "rm x"` plus a user-rejected `tool_result`; a new PermissionRequest for the same `rm x` arrives while the new `tool_use` is not yet in the transcript; the next event (`PreToolUse` of another tool) resolves the new row as `rejected` / `terminal` and releases the hold, so the dashboard row disappears while the terminal prompt is still open.
- Expected: a row resolves only on a rejection of its own call.
- Actual: `isUserRejectedCall` picks the last `tool_use` with the same name and input, with no link to the PermissionRequest (no `tool_use_id` exists). It is only wrong if Claude writes the new `tool_use` after the hook fires; I could not verify the flush order offline (E2/L3 would). The plan's Risks section covers identical parallel calls, not this stale case.
- Related, in the plan's accepted risks: tool output that merely starts with the rejection sentence counts as a rejection (T2 in `transcript.adv.test.ts`).

### F4 (minor, pre-existing class): special file as `transcript_path` hangs the server
- Repro: `adversary/transcript.adv.test.ts` T6: `mkfifo f.jsonl`, then `isUserRejectedCall(f, ...)` never returns (killed after 4 s). A hook payload with `transcript_path` set to a FIFO or `/dev/zero` does the same.
- The base already reads the payload's `transcript_path` synchronously (`taskStartFromTranscriptFile`, `Database.taskFromTranscript`) on prompt events, so this is not new. The change widens the reach: any Claude event while the card has rows now triggers a read. Only a local hook client can do this (loopback/token check). Suggested guard: `statSync(...).isFile()` and a size cap before reading.

## Surviving mutants (project tests do not catch them)
Run: `node adversary/mutants/run.mjs [filter]`. Mutants live as copies under `adversary/mutants/work/`; no real source was edited.
- `terminalAnswers.ts`: UserPromptSubmit with an `agent_id` closes that subagent too (near-equivalent, UserPromptSubmit never carries one).
- `claudeApproval.ts`: no trim on `agent_type`; arrays compared as objects (`[1,2]` equals `{0:1,1:2}`); cycle check removed (stack overflow is caught anyway); `undefined` equals `null` in `sameToolCall`.
- `claudeTranscript.ts`: rejection prefix shortened to `The user doesn't want`; cache keyed by mtime only; name check dropped (equivalent, `sameToolCall` re-checks); sidechain result check dropped; `\r\n` split replaced by `\n` (equivalent for JSON.parse).
- `StateStore.ts`: terminal detection applied to all providers (no test puts a pending Grok/Codex row through a Claude-style event; my G1 test would kill it only if wired in); `TERMINAL_EXPIRED_LIMIT` 50 to 1; waiting rule applied on `finished`/`error`; discovery waiting rule applied to all providers (no Codex regression test for the pending-row case); event `transcript_path` fallback removed; `subagentId` not passed to `isUserRejectedCall` (no StateStore test of a subagent rejection through the derived file; my G3 covers it); pending rows not filtered by provider.
- `Database.ts`: `isResolvedBy` validation replaced by `typeof === 'string'` (no test stores a bogus `resolved_by`).

## Rerun
```
cd /home/david/Tools/Trials/agent-dashboard/worktrees/terminal-first-approvals-adv
node_modules/.bin/tsx --test adversary/*.test.ts            # all 38 pass; prints measurements
node_modules/.bin/tsx --test adversary/planner.fuzz.test.ts
node_modules/.bin/tsx --test adversary/store.adv.test.ts
node_modules/.bin/tsx --test adversary/gaps.adv.test.ts
node_modules/.bin/tsx --test adversary/transcript.adv.test.ts
node_modules/.bin/tsx --test adversary/system.adv.test.ts   # starts the real server on a temp dir
node_modules/.bin/tsx --test adversary/perf.adv.test.ts
node_modules/.bin/tsx --test adversary/card.adv.test.ts
node adversary/mutants/run.mjs                              # all mutants; optional filename filter
```
