# Task 7b: fixes from the adversarial pass

Context: `*.adversarial.test.ts` files in `apps/server/src/providers/opencode/` hold 19 failing `// FINDING:` tests. The real OpenCode 2.6.1 schema declares `session_v2.directory`, `tokens_*`, `time_created` and `time_updated` as `NOT NULL INTEGER`/`TEXT`, so the crash paths only matter if the schema drifts. They are still fixed, because one bad row blanks every card.

## Fix
- F1/F2/F5, `mapV2Session` in `opencodeStore.ts`: a non-string `directory` gives `''`. `tokens_input` and `tokens_output` give a finite number or `0`. `time_created` gives a finite number or `0`. `time_busy`, `time_idle` and `time_archived` give a finite number or `null`. `time_updated` (normalized) is the max of the finite values among updated, busy and idle, or `0`. `busy` uses the sanitized values. Strings holding digits may be converted with `Number()`; anything non-finite counts as missing.
- F11, `mapV2Message`: `completed` only when `data.time.completed` is a `number` that is finite and > 0 (no `Number(true)`).
- F12: v2 messages `ORDER BY seq ASC, time_created ASC, rowid ASC`.
- F3, `syncHistory.ts`: wrap the body of the per-session loop in its own try/catch (log `Failed to sync OpenCode session:` plus the error), so one bad session does not stop the others. Keep the outer try/catch.
- F6, `classifyOpencodeCommand`: a root `-p`/`--prompt` (separate token or `=` form) seen before any positional token returns `'tui'` right away. `ps` drops the quoting, so the words after it cannot be parsed, and only the TUI has a root `--prompt` (2.6.1 `--help`). Keep `--server`, `-s/--session` and `--log-level` as value flags.
- F7: look up subcommands with `Object.hasOwn(OPENCODE_SUBCOMMANDS, token)`.
- F8/F9: remove the exclusion regex (`agent-monitor|agent-hook-forwarder|rg ...|ps -eo|which opencode`). The executable check already returns `'ignore'` for those lines, because their first token is `node`, `rg`, `ps` or `which`. Keep or add tests that they are still `'ignore'`, plus a project path and a `run` prompt that mention `agent-monitor`.
- F10, `sessionIdFromCommand`: also accept `--session=<id>` and `-s=<id>`.

## Do not fix (turn their FINDING tests into `test(..., { todo: '<reason>' }, ...)` with a one-line reason, keep the assertions)
- F4: store detection is cached for the life of the DB handle (until a server restart).
- F13: legacy parts are now joined on `session_id`. Real data is unaffected.
- F14 and F15: history identity and trailing-turn timing come from the legacy design.
- `-m x run` and `--port 4096 serve`: `-m` and `--port` are not root flags in 2.6.1.

## Verify
Every opencode test file, including the adversarial ones, passes (todo tests may fail). `npm test`, `npm run test:system` and `npm run typecheck` pass.
