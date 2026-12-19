# Task 05b2: live harness, trust dialog and whitespace-proof patterns

Repository: an npm workspace in TypeScript. Plan: `plans/2026-12-19-terminal-first-approvals/plan.md`, step 5 and its follow-up steps 05b and 05b2. `tests/live/` is merged, including the failure diagnostics of step 05b.

## Why

Two live runs failed all four scenarios with `Frames seen: []`. The second run's diagnostics show why. Claude Code 2.1.337 opened its trust dialog for the scratch folder, because the folder configures hooks:

```
Accessingworkspace: /tmp/agent-monitor-live-XXXXXX
Quicksafetycheck: Isthisaprojectyoucreatedoroneyoutrust? ...
Thisfolderconfigureshooksthatcanruncommandswithoutasking, declaredin.claude/settings.json
❯No,exit
Yes,Itrustthisfolder
Entertoconfirm·Esctocancel
...
Claude Code didn't start because this folder isn't trusted.
```

Findings:
1. The default option is `No, exit` (marked `❯`), and the harness pressed ENTER, which chose "No". The harness must select "Yes, I trust this folder" (here: Down, then ENTER).
2. The screen text has lost its spaces (`Quicksafetycheck`, `Enterto confirm`): the terminal program moves the cursor instead of printing spaces. Every pattern in the live tests that expects spaces (`/Do you want to proceed/`, `/1\.\s*Yes/`) will fail the same way on the real prompt. Matching must ignore whitespace.

## What to do

All in `tests/live/terminal.ts`, `tests/live/claude.live.test.ts` and `tests/live/terminal.live.test.ts` (the offline tests).

1. `terminal.ts`: add the pure, exported `squash(text: string): string` (removes every whitespace character). `Terminal.waitFor(pattern, timeoutMs)` matches the pattern against the screen, and, if that fails, against `squash(screen)`. `describeFailure` is unchanged. Export a `DOWN = '\u001b[B'` key constant next to `ESC` and `ENTER`.
2. `claude.live.test.ts`:
   - Write the patterns for the squashed form too: `PERMISSION_PROMPT = /Do\s*you\s*want\s*to\s*proceed|permission/i` stays valid for both forms (use `\s*` between words), and the terminal-accept check uses `/1\.\s*Yes/i.test(screen) || /1\.Yes/i.test(squash(screen))`.
   - `waitReady`: when the squashed screen contains `Itrustthisfolder` (the trust dialog):
     - if the squashed screen contains `❯No` (the "No, exit" option is highlighted), send `DOWN` first and wait 300 ms;
     - then send `ENTER`, wait 1 s, then `waitQuiet(2500, 60_000)`;
     - repeat the whole handling at most 3 times while the dialog is still on the screen;
     - if the squashed screen contains `isn'tTrusted`-style failure text (`didn'tstartbecausethisfolderisn'ttrusted`, case-insensitive) or the dialog is still showing after 3 attempts, throw `Error('Claude Code did not accept the trust dialog')`.
     Keep the "Claude printed nothing after start-up" check.
   - Put the decision logic in a pure exported function in `terminal.ts`, `trustDialogKeys(screen: string): string[]`, which returns `[]` when the screen has no trust dialog, `[DOWN, ENTER]` when it shows the dialog with `❯No` highlighted, and `[ENTER]` when `❯Yes` is highlighted (or when neither marker is found). `waitReady` only sends what it returns.
3. `terminal.live.test.ts`: offline tests, written first, for `squash`, for `trustDialogKeys` with the screen text shown above (copy the dialog text from this task as the fixture, with no real paths: use `/tmp/agent-monitor-live-XXXXXX`), for the other two highlight cases, for a screen without the dialog, and for `waitFor` matching a spaced pattern against a squashed screen (use `startTerminal` with `sh -c 'printf ...'` as the existing offline terminal test does; no Claude).

## Tests

The offline tests in item 3. The live tests stay skipped without `AGENT_MONITOR_LIVE=1`. Never set that variable, never run `claude`, never touch `~/.claude` or `~/.claude.json`.

## Rules

- Touch only `tests/live/terminal.ts`, `tests/live/claude.live.test.ts` and `tests/live/terminal.live.test.ts`.
- No new dependencies. Follow `AGENTS.md`, Machine safety. Work test-first.

## Verify

- `node_modules/.bin/tsx --test tests/live/terminal.live.test.ts`
- `npm run test:live` (the 4 live tests report skipped, the offline ones pass)
- `npm run typecheck && npm test && npm run test:system && npm run build`
