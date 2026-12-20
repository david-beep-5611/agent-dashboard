# Task 08: adversarial fixes

Repository: an npm workspace in TypeScript. The server is `apps/server` (Node 22, ESM, relative imports end in `.js`). Plan: `plans/2026-12-19-card-ttft-tokens/plan.md`, step 8. The adversarial pass is in `plans/2026-12-19-card-ttft-tokens/adversary-report.md` (read it first; finding IDs F1 to F7 and the surviving mutants are named there). The adversary's own test files are copies in `/tmp/ttft-adv-src/claude.adv.test.ts` and `/tmp/ttft-adv-src/other.adv.test.ts` (read-only sources for your tests; do not import from them and do not copy the `adversary/` folder). Steps 1 to 7 are merged.

## Why

The adversary found real defects in the new code. They must be fixed and the tests that found them kept as `*.adversarial.test.ts` next to the source. Defects that stay unfixed become `test.todo` naming the finding.

## What to do

Write each failing test first, then the fix.

1. **F1** `apps/server/src/util/claudeMetrics.ts`: the open group's `lastTs` becomes the maximum timestamp seen in the group (`lastTs = Math.max(lastTs, ts)`), so `genMs` is never smaller than the TTFT of a group whose later record has an earlier timestamp.
2. **F3** `apps/server/src/util/jsonlTail.ts`: remove the quadratic cost. Keep the pending bytes of an incomplete line as an array of chunks, search for byte `10` only in each new chunk, and concatenate once when the newline is found (a single line of 40 MiB must be read in well under 1 s). Add a cap: a line longer than `MAX_LINE_BYTES = 16 * 1024 * 1024` is dropped: its bytes are skipped up to and including its newline and no line is returned for it. If the newline has not been written yet when the cap is hit, the cursor moves to the end of the bytes read and the cursor's new optional field `skipping: true` makes the next call skip bytes up to the first newline (and clear the flag). `TailCursor` becomes `{ offset: number; skipping?: boolean }` (still compatible with `{ offset: 0 }`). All existing `jsonlTail` and `claudeMetrics` tests must pass unchanged, in particular the "line longer than maxBytes is returned whole" test (use a line well below the cap there).
3. **F4** `apps/server/src/util/claudeMetrics.ts`: in `read`, before reading, `statSync(path)`: when it throws, drop the state and return `undefined`; when `nowMs - mtimeMs > RECENT_FINISHED_MS`, drop the state and return `undefined` without reading the file. Keep the rest of the behaviour (the existing tests for old and missing files must pass unchanged).
4. **F5** `apps/server/src/util/responseMetrics.ts`: `addSample` ignores a part (TTFT part or speed part) whose addition would make a total non-finite (`!Number.isFinite(total + value)`), so one overflow never poisons the totals.
5. **F6** `apps/server/src/providers/opencode/opencodeStore.ts`, in `v2Response`: `failed` is true when `data.finish === 'error'` or when `data.error` is anything except `undefined`, `null`, `false`, `0` and `''`.
6. **Unfixed, kept as `test.todo`** (one todo per ID, the name starts with the ID): F2 (a transcript rewritten to a longer file is not detected; the plan specifies only shrink), F7 (a speed under 0.05 shows `0.0`, huge values print in exponent form, a non-integer `responses` prints as is), and the "tiny positive `genMs` gives an astronomic speed" case of F1 for `addSample` (no plausibility cap).

## Tests

New files, `node:test` + `node:assert/strict`, temp dirs under the OS temp dir, no real stores. Port the adversary's tests that found defects or covered gaps, rewritten to the project's style (small, deterministic, no 60 MiB files: use 40 MiB at most, and no more than one such test):
- `apps/server/src/util/claudeMetrics.adversarial.test.ts`: F1 (non-monotonic group gives a sane speed: `outTokensPerSec` at most tokens divided by the TTFT); F4 (a file older than 12 h is not read: assert with a file that contains a line which would count if read, and that after `retain`/read the result is `undefined`; also that a second `read` after `utimes` to a recent time counts it from offset 0); the fuzz test "incremental random byte splits equal a one-shot read" with a fixed seed (a small deterministic PRNG, 60 transcripts); gap mutants: a TTFT of exactly 0 ms counts (`ttftMs` 0); a first record before its parent (negative gap) gives no sample even though its group has tokens; a group with `output_tokens: 0` and a normal group gives a speed from the normal group only and `responses` 2; after a file shrinks and regrows past the old offset in one call the cursor offset is restored (read a file, rewrite it shorter with new content, check the result equals a fresh reader on the same file); the F2 todo.
- `apps/server/src/util/jsonlTail.adversarial.test.ts`: F3 (a 40 MiB single line without newline: `readNewLines` returns within 1 s, returns no lines, and a later call after the newline is appended returns it only when it is under the cap); the cap (a 17 MiB line followed by a normal line: the long line is dropped and the normal line is returned, also when the newline of the long line arrives in a later call, through `skipping`); gap mutant: with `maxBytes` of 1 KiB over a 1 MiB file made of short lines, the first call has `reachedEnd: false` and has read far less than the whole file.
- `apps/server/src/util/responseMetrics.adversarial.test.ts`: F5 (two samples with `ttftMs: 1.7e308` do not poison later samples: after them a normal sample still gives a finite `ttftMs`, and `metricsFromTotals` never returns `responses > 0` with no value when a normal sample was added); the astronomic-speed todo.
- `apps/server/src/providers/opencode/opencodeMetrics.adversarial.test.ts`: F6 (`mapV2Message` with `error: false`, `0`, `''` is not failed; with `error: {}`, a non-empty string and `true` it is failed; `finish: 'error'` is failed); gap mutant: speed uses `streamedAt`, not `completedAt` (a message with `streamedAt` 10 s and `completedAt` 30 s gives the speed over 10 s).
- `apps/web/src/argo/cardModel.adversarial.test.ts`: the F7 todo only (`test.todo`), nothing else.
Each non-todo test must fail on the code before the fix (check this by running the new test files before the fix) and pass after.

## Rules

- Only these files: `apps/server/src/util/claudeMetrics.ts`, `apps/server/src/util/jsonlTail.ts`, `apps/server/src/util/responseMetrics.ts`, `apps/server/src/providers/opencode/opencodeStore.ts`, and the five new `*.adversarial.test.ts` files above. Do not edit existing test files.
- Do not touch `apps/web/src/App.tsx`, `styles.css`, other providers or `plans/`.
- No new dependencies. Use `import type` for type-only imports.

## Verify

```
node_modules/.bin/tsx --test apps/server/src/util/claudeMetrics.adversarial.test.ts apps/server/src/util/jsonlTail.adversarial.test.ts apps/server/src/util/responseMetrics.adversarial.test.ts apps/server/src/providers/opencode/opencodeMetrics.adversarial.test.ts apps/web/src/argo/cardModel.adversarial.test.ts
npm run typecheck && npm test && npm run test:system && npm run build
```
