# Task 05b3: live harness, agent-frame diagnostics and explicit permission mode

Repository: an npm workspace in TypeScript. Plan: `plans/2026-12-19-terminal-first-approvals/plan.md`, step 5 and its follow-ups 05b and 05b2. `tests/live/` is merged. This task is built on branch `fix/live-harness-diagnostics`.

## Why

Live run 3 (2026-12-19) got past the trust dialog and Claude ran real turns (hook frames arrived, for example L1: 7 frames, `agent` x4 and a history row), but no `PermissionRequest` approval frame reached the server in any scenario. Two causes are possible and the failure message cannot tell them apart:

1. Claude never asked for permission (it ran `touch` without a prompt, or it runs in another permission mode).
2. Claude asked, but the `PermissionRequest` hook did not fire or did not reach the server.

The Ink TUI redraws the whole screen, so the screen text does not decide it. The `agent` frames do: their `status` and `currentTool` show whether Claude ran `Bash` and whether the card ever went to `waiting_approval`. `hello.txt` existing at failure time shows whether the command ran without any approval.

This task makes the next live run explain itself, and removes one possible cause by starting Claude with `--permission-mode default`. It adds no new live scenario.

## What to do

1. `tests/live/terminal.ts`:
   - Widen the frame parameter of `describeFailure` to `Array<{ type: string; payload?: unknown }>` and add an optional fifth parameter `helloExists?: boolean`. Existing calls and tests keep working.
   - Add the pure, exported function `describeAgentFrames(frames: Array<{ type: string; payload?: unknown }>): string`. It looks at frames with `type === 'agent'` only. Per frame it reads `payload.status` and `payload.currentTool` (strings; read them defensively, `payload` may be missing or a different shape) and makes the token `<status>/<currentTool>`, with `-` for a missing value. Consecutive equal tokens collapse into `<token> x<N>`. Only the last 30 groups are kept. It returns a one-line text `Agent frames (status/currentTool, in order): <groups joined by ", ">`, or `Agent frames (status/currentTool, in order): none` when there are none. It never reads any other payload field, so no prompt or message text can appear.
   - `describeFailure` appends, after the existing lines: the `describeAgentFrames(frames)` line, and, when `helloExists` is defined, the line `hello.txt exists: yes` or `hello.txt exists: no`. The existing lines and their order stay as they are.
2. `tests/live/scratch.ts`: add and export `claudeArgs(): string[]` returning exactly `['--model', 'haiku', '--setting-sources', 'project,local', '--permission-mode', 'default']`.
3. `tests/live/claude.live.test.ts`:
   - In `withClaude`, use `claudeArgs()` for the arguments.
   - In the `catch`, compute `fileExists('hello.txt')` before the `finally` removes it, and pass it as the fifth argument of `describeFailure`.
   - Nothing else changes (no new scenario, no change to patterns, timeouts or waits).
4. Tests, first (see Tests).

## Tests

Offline, never gated, no Claude, no real home. Write them first and see them fail.

`tests/live/terminal.live.test.ts`:
- `describeAgentFrames`: no frames and no `agent` frames give the `none` text; non-`agent` frames are ignored; consecutive equal `status/currentTool` collapse to `x<N>` while a repeat after a different token starts a new group; a missing `currentTool` gives `running/-`; a frame without `payload`, or with a non-object `payload`, or with non-string fields gives `-/-` and does not throw; only the last 30 groups are kept (build 40 alternating tokens); a payload with an extra field such as `lastMessage: 'SECRET'` never shows up in the text.
- `describeFailure`: with `helloExists` true or false the matching line appears; without the fifth argument no `hello.txt` line appears; the agent-frame line appears in the output; the earlier assertions of the existing tests still pass unchanged.

`tests/live/scratch.live.test.ts`:
- `claudeArgs()` returns exactly the six arguments above, and contains `--permission-mode` followed by `default`.

## Rules

- Touch only `tests/live/terminal.ts`, `tests/live/scratch.ts`, `tests/live/claude.live.test.ts`, `tests/live/terminal.live.test.ts` and `tests/live/scratch.live.test.ts`.
- No new dependencies. Follow `AGENTS.md`, Machine safety. Work test-first.
- Never set `AGENT_MONITOR_LIVE`, never run `claude`, never run `npm run hooks:install`, never read or write `~/.claude` or `~/.claude.json`. Do not run `npm run test:e2e` (the diff does not touch `apps/web/`).
- Edit with the Edit and Write tools only. Use Bash only for the Verify commands.

## Verify

- `node_modules/.bin/tsx --test tests/live/terminal.live.test.ts tests/live/scratch.live.test.ts`
- `npm run test:live` (the 4 live tests report skipped, the offline ones pass)
- `npm run typecheck && npm test && npm run test:system && npm run build`
