# Task 05b5: live L3, do not start a new turn; show the hook events

Repository: an npm workspace in TypeScript. Plan: `plans/2026-12-19-terminal-first-approvals/plan.md`, step 5 and its follow-ups. Branch `fix/live-harness-diagnostics`; `tests/live/` is merged there, including tasks 05b3 and 05b4.

## Why

Live run 5 (2026-12-20): L1, L2 and L4 passed; L3 failed again. After Esc the row went `pending`, then `expired`, and stayed `expired`: `no matching approval frame within 60000ms. Frames seen: ["Bash:pending", "Bash:expired", "Bash:expired"]`. Nothing arrived in the 20 s after Esc, so the L3 fallback sent a new prompt (`ok`), and 60 s later the row was still `expired`.

The fallback cannot work. Plan Open question 1b (resolved: yes) lets the terminal path raise an expired row only if it was created at or after the session's last `UserPromptSubmit` (`Database.listExpiredApprovals`, `created_at >= since`, and `StateStore.applyTerminalAnswers`). The new prompt `ok` is a new `UserPromptSubmit`, so the expired row of the old turn is no longer a candidate. The plan (Risks, "After a main-session Esc") says Claude may send nothing more in the same turn until its idle `Notification` (about 60 s). So L3 must not start a new turn. It must wait for a same-turn event.

What the harness does not show yet is which hook events Claude sends after Esc. The `agent` frames carry only a status. This task records the hook event names (names and times only) so that the next result is conclusive either way.

## What to do

1. `tests/live/scratch.ts`:
   - Export `HOOK_LOG_NAME = 'hook-events.log'` and `hookLogCommand(logFile: string): string`. It returns a shell command that runs `node -e "<script>" "<logFile>"`. The script reads all of stdin, parses it as JSON, and appends one line `<Date.now()> <hook_event_name>\n` to the file in `process.argv[1]`. The name is used only if it matches `/^[A-Za-z]+$/`, else `?`. It never throws, prints nothing and exits 0, also on invalid JSON or empty stdin. It writes no other field. Mind the quoting: the command goes into a JSON string in `settings.json` and is run by a shell.
   - In `createScratch`, for every hook event except `PermissionRequest`, add a second hook to the event's group, after the forwarder: `{ type: 'command', command: hookLogCommand(<dir>/hook-events.log), timeout: 5 }`. `PermissionRequest` stays exactly as it is (forwarder only). The forwarder hooks and their timeouts do not change.
2. `tests/live/terminal.ts`:
   - Add the pure, exported `describeHookEvents(logText: string | undefined): string`. Prefix `Hook events (seconds after the first, name): `. `undefined`, empty text or no valid line gives `none`. Valid lines match `^(\d+) (\S+)$`; others are ignored. Each token is `+<seconds, one decimal>s <name>` relative to the first valid line, in file order, joined by `, `. Only the last 40 are kept.
   - `describeFailure` gets an optional sixth parameter `hookLog?: string` (the file text, or undefined when there is none). It always appends the `describeHookEvents(hookLog)` line as its last line. Existing lines and their order do not change, and existing tests keep passing (update an existing assertion only if it counts lines).
3. `tests/live/claude.live.test.ts`:
   - `withClaude`: remove `<dir>/hook-events.log` (force) at the start, next to `hello.txt`. In the `catch`, read the file (`undefined` when missing) and pass it as the sixth argument of `describeFailure`.
   - L3 only: delete the `ok` fallback. After `term.send(ESC)`, do one `waitApproval(from, isTerminal, 100_000)` and no `submit`. Keep `isTerminal`, the two assertions with `describeRowHistory`, and the `hello.txt` check. Replace the comment: a new prompt would start a new turn and, by 1b, stop the expired row from being raised; the idle `Notification` of the same turn is what is awaited. Give the L3 `test` a `timeout` of `200_000` (the others stay as they are).
4. Tests first (below).

## Tests

Offline, never gated, no Claude, no real home. Write them first and see them fail.

`tests/live/scratch.live.test.ts`:
- `hookLogCommand`: run the returned command with `sh -c` (use `child_process.spawnSync('sh', ['-c', cmd], { input })`) in a temp dir, with stdin `{"hook_event_name":"Notification","message":"SECRET"}`: exit 0, empty stdout, and the file has exactly one line matching `^\d+ Notification$` (the `SECRET` text is not in the file). Two runs append two lines. Invalid JSON, empty stdin and a name with other characters (`Bad Name!`) exit 0, print nothing, and write `?` or nothing, never throw.
- `createScratch`: every event except `PermissionRequest` has two hooks (forwarder first, then the logger with timeout 5 and the scratch dir's `hook-events.log`); `PermissionRequest` has the forwarder only (timeout 600). Update the existing test of the settings shape accordingly, without loosening it.

`tests/live/terminal.live.test.ts`:
- `describeHookEvents`: `undefined`, empty text and garbage give `none`; relative seconds with one decimal and file order (for example lines at 1000, 1500 and 61000 ms give `+0.0s A, +0.5s B, +60.0s C`); invalid lines are skipped; only the last 40 are kept (build 50 lines).
- `describeFailure`: the hook-events line is the last line; with the sixth argument given it shows the events, without it shows `none`.

## Rules

- Touch only `tests/live/scratch.ts`, `tests/live/terminal.ts`, `tests/live/claude.live.test.ts`, `tests/live/scratch.live.test.ts` and `tests/live/terminal.live.test.ts`.
- No new dependencies. Follow `AGENTS.md`, Machine safety. Work test-first.
- Never set `AGENT_MONITOR_LIVE`, never run `claude`, never run `npm run hooks:install`, never read or write `~/.claude` or `~/.claude.json`. The logger test runs only the logger command, in a temp dir. Do not run `npm run test:e2e`.
- Edit with the Edit and Write tools only. Use Bash only for the Verify commands.

## Verify

- `node_modules/.bin/tsx --test tests/live/terminal.live.test.ts tests/live/scratch.live.test.ts`
- `npm run test:live` (the 4 live tests report skipped, the offline ones pass)
- `npm run typecheck && npm test && npm run test:system && npm run build`
