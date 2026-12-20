# Task 03: wire the Claude metrics reader into discovery and the state store

Repository: an npm workspace in TypeScript. The server is `apps/server` (Node 22, ESM, relative imports end in `.js`). Plan: `plans/2026-12-19-card-ttft-tokens/plan.md`, step 3 (read Approach 3 and 5 and the Tests for `ClaudeProvider.metrics.test.ts` and `StateStore.metrics.test.ts`). Steps 1 and 2 are merged: `AgentStatus.metrics?: SessionMetrics` exists in `@agent-monitor/shared`, and `apps/server/src/util/claudeMetrics.ts` exports `class ClaudeMetricsReader { read(path, nowMs): SessionMetrics | undefined; retain(paths: Set<string>): void }`.

## Why

`ClaudeProvider.discover()` builds an `AgentStatus` per Claude session every poll. Each row must carry the session's metrics, read incrementally from its transcript. `StateStore.upsertDiscovered` must not blank the metrics on a poll where the reader returned nothing (for example while a large transcript is being caught up).

## What to do

1. `apps/server/src/providers/claude/ClaudeProvider.ts`:
   - Extract `claudeTranscriptPath(row: { sessionId?: string; id?: string; cwd?: string }): string | undefined` from `claudeTask` (the same rule: `row.sessionId ?? row.id`, needs a `cwd`, path `~/.claude/projects/<claudeProjectSlug(cwd)>/<sessionId>.jsonl`). Export it. `claudeTask` calls it and behaves exactly as before.
   - The class owns `private metricsReader = new ClaudeMetricsReader()`.
   - In `discover()`, for each row compute `const transcript = claudeTranscriptPath(row)`, collect the paths of this poll in a `Set<string>`, and set `metrics: transcript ? this.metricsReader.read(transcript, Date.now()) : undefined` on the cache entry (the key `metrics` is present with value `undefined` when there is none). After the loop call `this.metricsReader.retain(paths)`.
   - A row whose transcript is missing gets no metrics (the reader returns `undefined` for a missing file). The `idle` rewrite of rows that disappeared (`{ ...agent, status: 'idle', ... }`) keeps its `...agent` spread unchanged.
   - Change nothing else in the file.
2. `apps/server/src/services/StateStore.ts`, in `upsertDiscovered`, add one line to the `merged` object literal, next to `approval: previous?.approval,`: `metrics: agent.metrics ?? previous?.metrics,`. `comparableAgent` already compares the whole row, so `changed` becomes true when only the metrics differ; do not change it. Change nothing else.

## Tests

Use `node:test` and `node:assert/strict`.

1. `apps/server/src/providers/claude/ClaudeProvider.metrics.test.ts` (provider wiring). Copy the pattern of `apps/server/src/providers/opencode/OpenCodeProvider.adversarial.test.ts`: a temp dir with a throwaway `$HOME`, a `bin` dir first on `PATH` holding a fake `ps` (prints a fixture file in the `pid ppid stat etime args` format) and a fake `claude` shell script that prints a fixed JSON array (what `claude agents --json --all` prints: rows with `id`, `cwd`, `state: 'working'`, `pid`, `sessionId`, `name`, `startedAt`). Set `AGENT_MONITOR_WINDOWS_PS=0` and `AGENT_MONITOR_CLAUDE_AGENTS_CACHE_MS=0` before the dynamic `await import('./ClaudeProvider.js')`, and restore the environment and remove the temp dir in `after`. The `pid` in the fake `claude` output must be a live process whose `ps` fixture line has the command `claude` (spawn a real `sleep 600` child as the OpenCode test does, and kill it in `after`). Write transcripts under `$HOME/.claude/projects/<slug>/<sessionId>.jsonl` with timestamps relative to `Date.now()`. Cases:
   - The card for a session whose transcript holds two finished responses has `metrics` with `responses` 2, the expected `ttftMs` and `outTokensPerSec` (compute by hand), `approximate: true`. Use a `cwd` that contains dots and underscores (for example `<tmp>/my.proj_x`), to check the slug rule.
   - A second `discover()` after appending a third response (and a closing record) to the file gives `responses` 3, and the reader reads only the appended bytes (assert through the result being right after an append, and that the call does not throw when the file is large: write 2 MB of padding records first and check the result is still right).
   - A session without a transcript file has `metrics === undefined`.
   - `claudeTranscriptPath` returns the expected path for a `cwd` with dots, spaces and a unicode letter, returns `undefined` without a `cwd`, and uses `id` when `sessionId` is missing.
2. `apps/server/src/services/StateStore.metrics.test.ts`: copy the setup of `apps/server/src/services/StateStore.discovery.test.ts` (`AGENT_MONITOR_DATA_DIR` set to a `mkdtempSync` dir before a dynamic `import()`, dir removed in `after`). Use a different session id in each test. Cases:
   - `upsertDiscovered` of a row with `metrics`, then of the same agent without `metrics`: the stored agent still has the first `metrics`.
   - A row with different `metrics` replaces them and `changed` is true; a row that differs only in `metrics` (same `updatedAt` apart) gives `changed: true`; the same metrics again gives `changed: false` when nothing else differs.
   - A hook event applied through the store's existing event method for that agent (see how `StateStore.discovery.test.ts` or `StateStore.ts` applies one) keeps `metrics`.

## Rules

- Only these files: `apps/server/src/providers/claude/ClaudeProvider.ts`, `apps/server/src/providers/claude/ClaudeProvider.metrics.test.ts`, `apps/server/src/services/StateStore.ts`, `apps/server/src/services/StateStore.metrics.test.ts`.
- Do not touch `claudeMetrics.ts`, `claudeTranscript.ts`, `apps/web/` or any other provider.
- Tests never use the real `~/.claude`: `$HOME` is a throwaway dir and discovery stays off in the StateStore test. Never start a real Claude session.
- No new dependencies. Use `import type` for type-only imports.

## Verify

```
node_modules/.bin/tsx --test apps/server/src/providers/claude/ClaudeProvider.metrics.test.ts apps/server/src/services/StateStore.metrics.test.ts
npm run typecheck && npm test && npm run test:system && npm run build
```
