# Task 07: adversarial fixes

Repository: an npm workspace in TypeScript. Server: `apps/server` (Node 22, ESM, relative imports end in `.js`). Plan: `plans/2026-12-19-terminal-first-approvals/plan.md`, step 7. The adversary's report is `plans/2026-12-19-terminal-first-approvals/adversary-report.md` (read it fully). Its tests are copied to `/tmp/terminal-first-approvals-adversary/*.test.ts` (read them for repro code; do not import from there, and do not copy them whole).

## Why

The adversarial pass found four defects (F1 to F4) and 18 surviving mutants in the terminal-first approvals. This task fixes the defects and adds tests that kill the surviving mutants that matter. The tests that found defects stay as `*.adversarial.test.ts` next to the source (AGENTS.md, Workflow C.2).

## What to do

1. **F1, the transcript re-parse (major).** In `apps/server/src/util/claudeTranscript.ts`, make the cache incremental:
   - A cache entry also keeps `offset`: the byte offset just after the last complete line (newline-terminated) that was parsed.
   - When the file grew (`size > cached.size`) and the file is a regular file, open it, read only the bytes from `offset` to the end (`fs.openSync`, `fs.readSync` into a buffer, then `fs.closeSync` in a `finally`), parse only the complete lines in that chunk, and append to the cached `toolUses` and `results`. A trailing partial line stays unparsed and is read again next time (so `offset` does not move past it).
   - When the file shrank or `size` is equal but `mtimeMs` changed, parse the whole file again (the file was rewritten).
   - Keep the cache bound of 32 paths and the behaviour of the existing tests (same size and mtime means no read at all).
2. **F4, special files.** In the same function, before any read: `stat.isFile()` must be true and `stat.size` at most 256 MiB, otherwise return `undefined` (so `isUserRejectedCall` is `false`). A FIFO or `/dev/zero` as `transcript_path` must return `false` at once, without blocking.
3. **F3, a stale rejection.** `isUserRejectedCall` gets an optional field `after?: string` (an ISO time) in its `call` argument. A rejection result counts only when its transcript row has a `timestamp` that parses and is at or after `Date.parse(after) - 2000` ms. A row without a parsable `timestamp` is accepted (old shapes keep working). The parser keeps each result's `timestamp` for this. In `StateStore.ts`, the `isUserRejected` callback passes `after: row.createdAt`.
4. **F2, the card after a terminal answer.** In `StateStore.ts`, the unrequested block that sets a card to `idle` after a terminal resolution (the card is still `waiting_approval` and nothing is pending) now sets `running` instead when the card has an open turn (`this.activeTasks.has(agent.id)`) and the event is not `SessionEnd`; otherwise it stays `idle`. For `running`, keep `activeSince` and clear `waitingFor`, `approval` and `currentTool`, as the idle branch clears them. Everything else in that block stays.
5. **Tests that stay** (port the repro of each defect from the adversary's files into short, readable tests, using the harness-free pattern of `StateStore.discovery.test.ts` for the store ones):
   - `apps/server/src/util/claudeTranscript.adversarial.test.ts`: F1 (an appended row to a large generated transcript, about 20 MB, is found, and the second call takes under a third of the time of the first full parse; also an append with a partial last line is parsed on the next call when the line completes, and a shrunk file is parsed again from the start); F4 (a FIFO made with `mkfifo` through `child_process.execFileSync('mkfifo', ...)` and `/dev/zero` return `false` in under 1 s; skip the FIFO case when `mkfifo` is not available); F3 (an older rejected identical call whose result timestamp is before `after` does not count; one at or after `after` counts; a result without a timestamp counts).
   - `apps/server/src/services/StateStore.adversarial.test.ts`: F2 (a subagent PermissionRequest pending while the main turn is open, then `SubagentStop` for it: the card is `running`; a `SessionEnd` that closes the last row gives `idle`; with no open turn, `idle`), F3 end to end (an old rejection in the transcript with a timestamp before the row's `createdAt` does not resolve a new identical request; a rejection written after does).
6. **Mutants to kill.** Add tests (in the existing test files next to each source, or in the adversarial files above) for these, each with expected values from the rule, not from the code:
   - A Grok pending approval and a Codex pending approval are not closed by a Claude-style `Stop`, `SessionEnd` or `UserPromptSubmit` event of the same provider and session (use `eventFromHook('grok', ...)` and `eventFromHook('codex', ...)` with those hook names, so the provider guard is exercised).
   - A Codex card with a pending approval: a discovery merge keeps today's behaviour and is not forced to `waiting_approval` by the Claude rule.
   - 60 expired rows of the current turn: only the newest 50 can be upgraded (via `StateStore` and a matching `PostToolUse`).
   - A Claude `Stop` with pending rows leaves the card `finished`, and an `error` event leaves it `error`.
   - A transcript result starting with `The user doesn't want` but not the full prefix is not a rejection.
   - A subagent rejection is read through `StateStore` from the derived subagent file while the row's `transcript_path` is the main file; and the event's `transcript_path` is used when the row's payload has none.
   - `sameToolCall`: `[1,2]` and `{0:1,1:2}` are different; `undefined` and `null` inputs are different; `subagentOf` trims `agent_type`.
   - A database row stored with a bogus `resolved_by` (for example `'bogus'`) reads back with no `resolvedBy`.
   Do not chase the mutants the adversary calls equivalent or near-equivalent.
7. If any adversary finding cannot be fixed within these files, leave a `test.todo('F<n>: <title>')` in the matching adversarial test file and say so in your report.

## Tests

Test-first for each fix: write the failing test, see it fail for the expected reason, then fix. Mutation-check at least F1 and F3 by temporarily reverting the fix.

## Rules

- Touch only these files:
  - `apps/server/src/util/claudeTranscript.ts`
  - `apps/server/src/util/claudeTranscript.test.ts`
  - `apps/server/src/util/claudeTranscript.adversarial.test.ts`
  - `apps/server/src/util/claudeApproval.test.ts`
  - `apps/server/src/services/StateStore.ts`
  - `apps/server/src/services/StateStore.adversarial.test.ts`
  - `apps/server/src/services/StateStore.terminalAnswers.test.ts`
  - `apps/server/src/services/StateStore.outcomes.test.ts`
  - `apps/server/src/services/StateStore.subagents.test.ts`
- Do not touch the classic UI, `apps/web/`, `packages/shared`, the router, or any Grok or Codex behaviour. No new dependencies. Use `import type` for type-only imports. Relative server imports end in `.js`.
- Tests use a temp `AGENT_MONITOR_DATA_DIR` and temp transcript dirs. Never touch `~/.claude`. Never run `npm run hooks:install`.
- If the code does not match this task, stop and report BLOCKED with numbered questions.

## Verify

- `node_modules/.bin/tsx --test apps/server/src/util/claudeTranscript.adversarial.test.ts apps/server/src/services/StateStore.adversarial.test.ts apps/server/src/util/claudeTranscript.test.ts apps/server/src/services/StateStore.terminalAnswers.test.ts`
- `npm run test:system`
- `npm run test:e2e`
- `npm run typecheck && npm test && npm run test:system && npm run build`
