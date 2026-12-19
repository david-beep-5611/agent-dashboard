# Task 05: E2 live harness (build only, never run live)

Repository: an npm workspace in TypeScript. Plan: `plans/2026-12-19-terminal-first-approvals/plan.md`, step 5 (read it fully, and the Machine safety section of `AGENTS.md`). Other steps are built in parallel in other worktrees; one of them also edits `AGENTS.md` (Workflow A). Touch only your files.

## Why

Terminal-first approvals depend on how the real Claude Code behaves: the terminal prompt stays open while the hook is held, a terminal answer is visible in later events, and Esc writes a transcript rejection. Scripted tests (E1) cannot prove that. This task adds an opt-in live test (E2) that drives a real Claude Code session in a scratch project. **You only write it. You never run it.** The orchestrator runs it later, only after the user's explicit go.

## Probe results (orchestrator, 2026-12-19)

- `claude` is 2.1.337.
- `--model`, `--setting-sources <user,project,local>` and `--settings` exist. `--max-budget-usd` exists but works only with `--print`, so there is no enforced cap in interactive mode. Keep every prompt at "hello world" level.
- `tmux` is not installed. `script` is (`/usr/bin/script`). Drive the real terminal through `script`.
- `~/.claude.json` has a top-level `projects` object keyed by absolute project path. Session transcripts for a project are in `~/.claude/projects/<folder>/`, where the folder name is the absolute path with each `/` (and every other non-alphanumeric character) replaced by `-`, for example `/home/x/y` gives `-home-x-y`. Subagent transcripts are in `<folder>/<session_id>/subagents/agent-<agent_id>.jsonl`.
- Isolation: start Claude with `--setting-sources project,local`. Then the user's global settings (and the user's global dashboard hooks) are not loaded.

## What to do

1. `AGENTS.md`, Machine safety: insert this bullet right after the bullet that ends "start a CLI session as a test: both add rows to the real stores." Insert it exactly as written, and change nothing else in the file:
   > - Exception, `npm run test:live` only: it may start real Claude Code sessions, but only in its own scratch project under the OS temp dir, with hooks set only in that project's `.claude/settings.json` (never `~/.claude/settings.json`, never `npm run hooks:install`). After every run it deletes or reverts everything it changed outside the OS temp dir, and only what it created: the scratch project's session folder under `~/.claude/projects/`, and the scratch project's entry in `~/.claude.json`. It removes that one entry and never restores a whole file from a backup, because other Claude sessions write `~/.claude.json` at the same time. An after-run check then fails the run if anything for the scratch path remains. It runs only after the user's explicit go, each time, and is never part of the full check.
2. `package.json`: add the script `"test:live": "tsx --test --test-concurrency=1 'tests/live/**/*.live.test.ts'"` next to the other test scripts. Nothing else changes in the file.
3. `tests/live/scratch.ts`: the scratch project and its cleanup. Every function that touches `~/.claude` or `~/.claude.json` takes a `home` parameter that defaults to `os.homedir()`, so the offline tests can pass a temp dir.
   - `createScratch(opts: { forwarderUrl: string; home?: string }): Promise<Scratch>`:
     - Makes a directory with `fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'agent-monitor-live-'))`. The token `agent-monitor-live-<random>` is the scratch id.
     - `<dir>/.claude/settings.json`: a `hooks` object for these Claude events: `PermissionRequest`, `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `Notification`, `UserPromptSubmit`, `Stop`, `StopFailure`, `SessionEnd`, `SubagentStop`. Each is `[{ matcher: '*', hooks: [{ type: 'command', command: 'node "<repo>/scripts/agent-hook-forwarder.mjs" claude "<forwarderUrl>"', timeout: <600 for PermissionRequest, else 5> }] }]`. The repo root comes from `import.meta.url`.
     - `<dir>/.claude/agents/probe.md`: a subagent named `probe`, with front matter `name: probe`, `description: Runs one tiny shell command when asked.`, `tools: Bash`, and a one-line body telling it to run exactly the command it is given and report done.
     - Returns `{ dir, id, cleanup(): Promise<void>, assertNoTraces(): void }`.
   - `encodeProjectPath(p: string): string`: every character that is not `[A-Za-z0-9]` becomes `-`.
   - `removeProjectEntry(claudeJsonPath: string, projectPath: string): boolean`:
     - Reads the file and records its size and mtime. Parses it. Deletes only the key `projectPath` under `projects` (if there is none, it returns false and does not write).
     - Writes the result to a temp file in the same directory, then checks that the original file's size and mtime still equal the recorded ones. If they changed, it removes the temp file and retries from the start, up to 3 attempts. On a match it renames the temp file over the original. It never writes from a backup of the whole file. It keeps the file's other keys exactly as parsed, and keeps the mode of the original. Returns true when it removed the key.
     - It throws a clear error after 3 failed attempts (the caller reports it; it must not hang).
   - `cleanup()` deletes `<home>/.claude/projects/<encodeProjectPath(dir)>` recursively (only that one folder, and only when its name contains the scratch id token), calls `removeProjectEntry(<home>/.claude.json, dir)`, and removes the scratch dir itself. It runs every step even if a previous one threw, then rethrows the first error.
   - `assertNoTraces()`: throws if `<home>/.claude/projects` has any entry whose name contains the scratch id token, or if `<home>/.claude.json` contains the scratch dir path or the scratch id token anywhere in its text, or if the scratch dir still exists.
4. `tests/live/terminal.ts`: a small pty driver on top of `script` (no dependency):
   - `startTerminal(opts: { cwd: string; command: string; args: string[]; env?: NodeJS.ProcessEnv }): Terminal` spawns `script -qfec "<shell-quoted command line>" /dev/null` with `cwd`. The command line is prefixed with `stty cols 200 rows 50;` so output does not wrap.
   - `Terminal` has `send(keys: string): void` (write to the child's stdin; export constants `ESC = '\u001b'`, `ENTER = '\r'`), `screen(): string` (the accumulated output with ANSI escape sequences and carriage returns stripped, last 20000 characters), `waitFor(pattern: RegExp, timeoutMs: number): Promise<string>` (polls `screen()` every 100 ms and throws with the last 400 characters of the screen on timeout), and `stop(): Promise<void>` (SIGTERM, then SIGKILL after 3 s; it never throws).
   - Pure helper `stripAnsi(text: string): string`, exported and tested offline.
5. `tests/live/claude.live.test.ts`:
   - Every test is skipped unless `process.env.AGENT_MONITOR_LIVE === '1'` (`{ skip: ... }` on each `test`, and nothing runs at import time). When skipped, no server, scratch project or terminal is created.
   - `before`: start the server with `startServer()` from `tests/system/harness.ts` (it uses a temp data dir and discovery off), open the WebSocket with `openWs`, and `createScratch({ forwarderUrl: <server base>/api/hooks/claude })`. `after` (runs even when a test failed): stop the terminal and server, `scratch.cleanup()`, then `scratch.assertNoTraces()`.
   - Claude is started as `claude --model haiku --setting-sources project,local` in the scratch dir, inheriting the environment but with `AGENT_MONITOR_TOKEN` and `GROK_HOOK_EVENT` removed. If a trust-folder prompt shows, the driver presses Enter (look for the text `trust` in the screen, then send `ENTER`).
   - At most 4 scenarios, one Claude session each, at most one tiny prompt per scenario. The prompt asks for exactly one tiny shell command that needs permission, for example: `Run this exact command with the Bash tool and nothing else: touch hello.txt`.
   - Outcomes are read from the WebSocket `approval` frames (`status`, `resolvedBy`, `subagentId`, `subagentType`). The held forwarder's output is not visible to the test; the check is on the frame and on the effect (for example `hello.txt` exists or not in the scratch dir).
   - **L1.** The terminal shows a permission prompt (wait for a pattern like `/Do you want to proceed|permission/i`) while a pending `approval` frame exists. Approve through the HTTP approve endpoint of the server. Then the prompt closes, `hello.txt` exists, and the frame says `approved` / `dashboard`.
   - **L2.** Answer in the terminal (press `1` or ENTER to accept, as Claude's prompt shows). Then a later event closes the row. Expect a frame with `approved` / `terminal` (or `answered_in_terminal` / `terminal` if the closing came from a `Stop`, and write the assertion to accept either of the two statuses). `hello.txt` exists.
   - **L3.** Press `ESC` at the permission prompt. Expect a frame with `rejected` / `terminal` (this needs a later event from Claude to be seen). If Claude sends nothing more, send the next prompt `ok` to cause one. `hello.txt` does not exist.
   - **L4.** Ask for the `probe` subagent to run `touch hello.txt` in the background. The pending `approval` frame has `subagentType: 'probe'` and a non-empty `subagentId`. Approve it through the endpoint and expect `hello.txt` to appear.
   - Each scenario has a timeout of 120 s, and the whole file stays well within 10 minutes.
6. `tests/live/scratch.live.test.ts`: offline tests (these are **not** skipped by the gate and never touch the real `~/.claude`). They use a `mkdtempSync` temp dir as `home` and cover `encodeProjectPath`, `createScratch` (settings file shape, the `probe` agent file, the hook command and timeouts), `removeProjectEntry` (removes only the scratch key, leaves the other keys and values identical, returns false when absent, retries when the file changes between read and rename, throws after 3 changes), `cleanup()` (removes the project folder and the entry and the scratch dir), `assertNoTraces()` (throws when a leftover exists, passes when clean), and `stripAnsi`.

## Tests

The offline tests in item 6 are the tests of this task. Write them first and see them fail. The live file must at least load and report all its tests as skipped when `AGENT_MONITOR_LIVE` is not set.

## Rules

- Touch only these files: `AGENTS.md`, `package.json`, `tests/live/scratch.ts`, `tests/live/terminal.ts`, `tests/live/claude.live.test.ts`, `tests/live/scratch.live.test.ts`. (The last file is an addition to the plan's list: the cleanup edits `~/.claude.json`, so it needs offline tests.)
- Never set `AGENT_MONITOR_LIVE`, never run `claude`, never run `npm run hooks:install`, and never read or write `~/.claude` or `~/.claude.json`. Your tests use a temp `home` only.
- No new dependencies. Use `import type` for type-only imports. Do not touch the classic UI or any server code.
- Work test-first.

## Verify

- `npm run test:live` (the live tests report skipped; the offline scratch tests pass)
- `node_modules/.bin/tsx --test tests/live/scratch.live.test.ts`
- `npm run test:e2e`
- `npm run typecheck && npm test && npm run test:system && npm run build`
