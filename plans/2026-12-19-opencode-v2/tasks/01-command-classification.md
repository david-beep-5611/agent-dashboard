# Task 1: classify `opencode` process command lines

Repository: an npm workspace in TypeScript. The server is `apps/server` (Node 22, ESM, relative imports use `.js` extensions). Plan: `plans/2026-12-19-opencode-v2/plan.md`, step 1; host facts are in `plans/2026-12-19-opencode-v2/status.md` Notes (probe P8).

## Why

`OpenCodeProvider.discover()` treats every `opencode` process as an interactive TUI (`isOpencodeCliProcess`). OpenCode 2.6.1 always runs a background service, `~/.opencode/bin/opencode serve --service` (cwd `$HOME`), so the dashboard shows a bogus placeholder card for it. We need a three-way classification. Binding and status stay unchanged in this task.

## What to do

1. Create `apps/server/src/providers/opencode/opencodeProcess.ts` exporting:
   ```ts
   export type OpencodeCommandKind = 'tui' | 'host' | 'ignore';
   // The one place that changes with the OpenCode version (from `opencode --help`, v2.6.1, plus older names).
   export const OPENCODE_SUBCOMMANDS: Readonly<Record<string, OpencodeCommandKind>>;
   export function classifyOpencodeCommand(command: string): OpencodeCommandKind;
   export function sessionIdFromCommand(command: string): string | undefined;
   ```
   - `sessionIdFromCommand`: move it from `OpenCodeProvider.ts` unchanged (same regex).
   - `OPENCODE_SUBCOMMANDS`:
     - `tui`: `mini`, `attach`
     - `host`: `serve`, `run`, `acp`, `web`
     - `ignore`: `upgrade`, `update`, `uninstall`, `api`, `debug`, `auth`, `mcp`, `plugin`, `models`, `stats`, `session`, `service`, `reload`, `machine`, `pair`
   - `classifyOpencodeCommand(command)`, in this order:
     1. If the command matches today's exclusion regex `/agent-monitor|agent-hook-forwarder|rg\s+.*opencode|ps\s+-eo|which\s+opencode/i`, return `'ignore'`.
     2. Trim the command and split it on whitespace. The first token is the executable. It must be exactly `opencode` or end with `/bin/opencode` (today's rule: `/^\S*\/bin\/opencode(\s|$)/` or `/^opencode(\s|$)/`). Otherwise return `'ignore'`. This means `opencode-pty` and `.../bin/opencode-pty/<ver>/opencode-pty daemon` are `'ignore'`.
     3. Walk the remaining tokens from left to right:
        - `--help`, `-h`, `--version`, `-v` or `--completions` (also `--completions=...`): return `'ignore'`.
        - A flag that takes a value, written as a separate token: `-s`, `--session`, `-p`, `--prompt`, `--server`, `--log-level`. Skip the flag and the next token. In the `--flag=value` form, skip only that token.
        - Any other token starting with `-` (for example `--standalone`, `--auto`, `-c`, `--continue`, `--wizard`, `--print-logs`): skip it.
        - The first token that does not start with `-`: if it is a key of `OPENCODE_SUBCOMMANDS`, return that kind. Otherwise it is a project directory: return `'tui'`.
     4. No positional token: return `'tui'`.
2. `apps/server/src/providers/opencode/OpenCodeProvider.ts`:
   - Replace `isOpencodeCliProcess(row.command)` in `discover()` with `classifyOpencodeCommand(row.command) === 'tui'`.
   - Delete the functions `isOpencodeCliProcess` and `sessionIdFromCommand` from this file and import both helpers from `./opencodeProcess.js`.
   - Change nothing else in this file.
3. Create `apps/server/src/providers/opencode/opencodeProcess.test.ts` (`node:test` and `node:assert/strict`; import from `./opencodeProcess.js`). Cover at least:
   - `tui`:
     - `opencode`
     - `/home/user/.opencode/bin/opencode`
     - `opencode -s ses_abc123`
     - `opencode --session ses_abc123 /home/user/proj`
     - `opencode /home/user/proj`
     - `opencode .`
     - `opencode --standalone`
     - `opencode -c`
     - `opencode mini`
     - `opencode attach http://127.0.0.1:4096`
     - `opencode -p run` (the value of `-p` is not a subcommand)
     - `opencode --log-level debug`
     - `opencode --server=http://x serve-dir`
   - `host`:
     - `/home/user/.opencode/bin/opencode serve --service`
     - `opencode serve`
     - `opencode run fix the tests`
     - `opencode run --attach http://127.0.0.1:4096 hi`
     - `opencode --auto run hi`. A boolean flag before the subcommand is skipped.
     - `opencode web`
     - `opencode acp`
   - `ignore`:
     - `/home/user/.cache/opencode/bin/opencode-pty/0.6.1-abc/opencode-pty daemon --runtime-dir /tmp/x`
     - `opencode auth login`
     - `opencode models`
     - `opencode session list`
     - `opencode service stop`
     - `opencode upgrade`
     - `opencode --version`
     - `opencode -h`
     - `opencode --completions bash`
     - `node /x/agent-monitor/opencode`
     - `rg -n opencode src`
     - `ps -eo pid,args`
     - `which opencode`
     - `vim opencode.json`
     - `/usr/bin/opencodex`
     - an empty string
   - Every key of `OPENCODE_SUBCOMMANDS`, run as `opencode <key>`, classifies to its own value.
   - `sessionIdFromCommand`:
     - `opencode -s ses_Ab12 x` gives `ses_Ab12`.
     - `opencode --session ses_Ab12` gives `ses_Ab12`.
     - `opencode` gives `undefined`.
     - `opencode -s notasession` gives `undefined`.

## Rules

- Only these three files. Do not touch `syncHistory.ts`, `DiscoveryService.ts` or anything outside `apps/server/src/providers/opencode/`.
- Do not add dependencies. Use `import type` for type-only imports.
- Keep the code comments short and in English (existing Chinese comments in `OpenCodeProvider.ts` stay as they are).
- `node_modules` is not in this checkout and there is no npm registry access, so you cannot run tests, typecheck or build. Do not try to install anything. In `result.json`, list `node_modules/.bin/tsx --test apps/server/src/providers/opencode/opencodeProcess.test.ts` and `npm run typecheck` with result `not-run`, and never claim they pass.
