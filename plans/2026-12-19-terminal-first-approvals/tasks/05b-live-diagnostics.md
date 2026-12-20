# Task 05b: live harness diagnostics

Repository: an npm workspace in TypeScript. Plan: `plans/2026-12-19-terminal-first-approvals/plan.md`, step 5 and its follow-up `05b-live-fixes`. Step 5 (`tests/live/`) is merged.

## Why

The first live acceptance run (2026-12-19) failed all four scenarios with `no matching approval frame within 60000ms. Frames seen: []`. No hook event reached the server at all, so either Claude never started a prompt (login, trust or other start-up screen), the prompt was not submitted, or the project hooks did not fire. The failure message shows nothing about the terminal, so the cause cannot be told from it. This task makes the next live run explain itself. It changes no behaviour of the harness.

## What to do

In `tests/live/claude.live.test.ts` only:

1. In `withClaude`, wrap `await waitReady(term); await body(term, from);` in a `try/catch`. On any error, rethrow an `Error` whose message is the original message plus a block:
   - `Terminal screen (last 2000 characters):` and the last 2000 characters of `term.screen()`.
   - `Hook frames since the start of this scenario:` the number of WebSocket frames of any type seen since `from` and the list of distinct `type` values with counts (for example `agent x3, approval x1, snapshot x2`).
   - `Scratch dir:` the scratch project directory path, and whether `<dir>/.claude/settings.json` still exists (yes or no).
   Keep the original error as `cause`. The `finally` stays as it is.
2. In `waitReady`, after the start-up wait and the trust handling, if the screen is empty (after trimming), throw `Error('Claude printed nothing after start-up')`.
3. Add the same screen block to the `waitApproval` failure message only through the `withClaude` wrapper (do not duplicate it elsewhere).
4. Extend `tests/live/scratch.live.test.ts` is NOT allowed. The helper that formats the block must be a small pure function `describeFailure(screen: string, frames: Array<{ type: string }>, dir: string, hasSettings: boolean): string` exported from `tests/live/terminal.ts`, with an offline test in `tests/live/terminal.live.test.ts` (a new file, never gated, no Claude, no real home): it keeps only the last 2000 characters, counts frame types in first-seen order, and states the scratch dir and settings presence.

## Tests

The offline test in item 4, written first. The live tests stay skipped without `AGENT_MONITOR_LIVE=1`. Do not set that variable, do not run `claude`, and never touch `~/.claude` or `~/.claude.json`.

## Rules

- Touch only `tests/live/claude.live.test.ts`, `tests/live/terminal.ts` and `tests/live/terminal.live.test.ts`.
- No new dependencies. Follow `AGENTS.md`, Machine safety. Work test-first.

## Verify

- `node_modules/.bin/tsx --test tests/live/terminal.live.test.ts`
- `npm run test:live` (the 4 live tests report skipped, the offline ones pass)
- `npm run typecheck && npm test && npm run test:system && npm run build`
