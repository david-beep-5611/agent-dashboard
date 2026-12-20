# Adversary report: card-ttft-tokens (git diff main...HEAD)

Baseline: `npm run typecheck` clean, `npm test` 504 tests / 501 pass / 0 fail, `npm run test:system` 22/22, `npm run build` OK. The change did not touch App.tsx or styles.css. All fixtures are in-memory or `mkdtemp` data; no real stores were read.

## Attacks

| # | Axis | What I tried | Result |
|---|------|--------------|--------|
| 1 | Property/fuzz | 300 seeded transcripts (mulberry32), random byte-split appends and tiny `maxBytesPerRead`, compared with a one-shot read; ttft/speed finite and non-negative | PASS |
| 2 | Hostile data | ids `__proto__`, `constructor`, bidi U+202E, NUL, emoji; `message` as string/null; `output_tokens` 1e999/"5"; `__proto__` key; 200k-deep `[`; non-ISO timestamps | PASS (no throw, correct count) |
| 3 | Boundaries | timestamps 1970 vs +275760; MAX_CLAUDE_TTFT_MS edge | PASS |
| 4 | Out-of-order timestamps | later record in a group has an earlier timestamp than the first | FAIL F1 |
| 5 | jsonlTail | multibyte char across 64 KiB chunk, CRLF, 160 KB line | PASS |
| 6 | jsonlTail | file rewritten to a larger size between polls | FAIL F2 (ambiguity) |
| 7 | Performance | one very large line (2, 8, 16, 32, 60 MiB) | FAIL F3 |
| 8 | Performance | 20 transcripts older than 12 h (8 MiB each) | FAIL F4 |
| 9 | responseMetrics extremes | 500 seeded cases with NaN, +-Infinity, -0, 5e-324, 1e308, strings, objects | FAIL F5 (only for absurd input) |
| 10 | responseMetrics | tiny positive genMs | FAIL F1 (same root cause) |
| 11 | mapV2Message hostile | non-object data, arrays, strings as time/tokens, `__proto__`, negative and 1e308 values | PASS (no throw, all times finite numbers) |
| 12 | mapV2Message | `error: false`, `0`, `""` | FAIL F6 |
| 13 | openCodeMetrics | mixed ISO-string and ms times, reasoning added to output | PASS |
| 14 | Web formatters | 30 hostile `metrics` values, boundary table (999.5, 9950, 99.95) | FAIL F7 (cosmetic) |
| 15 | XSS | `<img onerror>` / `<script>` as metrics values through `buildSessionCards` | PASS (output only `-`) |
| 16 | Regression | typecheck, npm test, system test, build against the branch | PASS |
| 17 | Contract | plan.md rules checked against code (ttft guard, sidechain/synthetic skip, counted ids, 8 MiB cap, 12 h cut, `metrics ?? previous`) | PASS except F2/F4 notes |
| 18 | Mutation | 59 mutants over claudeMetrics, jsonlTail, responseMetrics, opencodeMetrics, mapV2Message | 12 survived (list below) |

## Findings

### F1 minor, real defect: out-of-order timestamps give absurd speed
`closeGroup` uses `genMs = lastTs - startTs` where `lastTs` is the last record seen, not the maximum. If a later record of a group has an earlier timestamp (clock skew, out-of-order writes), `genMs` can be smaller than the TTFT, even 1 ms.
Repro (`adversary/claude.adv.test.ts`, test 2): user at t=0, assistant block 1 at t=5000 with 1000 tokens, block 2 (same `message.id`) at t=1. Expected: no absurd value (genMs should be at least firstTs-startTs, or the sample dropped). Actual: `outTokensPerSec = 1000000`.
Same root cause for OpenCode and `addSample`: any `genMs` of 1e-9 with 5 tokens gives 5e12 tok/s (adversary/other.adv.test.ts test 3). No upper plausibility bound exists. Real transcripts are normally monotonic, so this is mostly hostile or skewed data.

### F2 minor, spec ambiguity: a replaced file that is larger than the cursor is not detected
Only `size < cursor.offset` resets. If the transcript is rewritten (compaction, restore) to a longer file, the reader keeps the old totals and continues mid-line.
Repro (claude.adv.test.ts test 7): read a 3-line file, overwrite with a different, longer file. Expected: equals a fresh read (ttft 7000). Actual: stale (ttft 1000). The plan only specifies "file shrinks".

### F3 major (performance), real defect: quadratic buffer concatenation on large lines
`readNewLines` does `Buffer.concat([pending, chunk])` for every 64 KiB chunk until a newline appears. A single line of 8 MiB takes 64 ms, 16 MiB 348 ms, 32 MiB 2.8 s, 60 MiB 13.6 s, all synchronous inside `discover()`. For a line with no newline the cursor never advances, so every poll (2.5 s) pays the full cost again and blocks the event loop. The 8 MiB soft limit does not help because it only applies after a line was consumed. Transcript lines with big tool results or base64 images can be large (a few MB is normal; tens of MB is plausible). Fix: collect chunks in an array and concat once per line, or search only the new chunk for `\n`; also cap the pending line size.

### F4 minor, real defect: old transcripts are fully parsed and retained before the 12 h check
`ClaudeMetricsReader.read` reads and parses up to 8 MiB per call and keeps a `PathState`, and only then returns `undefined` for `mtime` older than `RECENT_FINISHED_MS`. 20 old 8 MiB files: 275 ms parse time and 20 retained states. Rows from `claude agents --all` that never get a card still pay this once (per 8 MiB step). The plan says the reader returns `undefined` for such a file but not that it must read it first. Checking mtime (fstat) before reading would avoid this.

### F5 minor (hostile numbers only): overflowed sums give `responses > 0` with no value
`addSample` accepts any finite number. Two samples of 1.7e308 ms make `ttftSumMs = Infinity` forever (poisons the means for later samples), and `metricsFromTotals` returns `{responses: n, approximate}` with neither `ttftMs` nor `outTokensPerSec`. Fuzz seed 23 in other.adv.test.ts test 1. The card then shows `-`/`-` with the hint "Mean of N responses". Not reachable from realistic logs.

### F6 minor, real defect: `error: false` / `0` / `""` marks an OpenCode step failed
`v2Response` sets `failed` when `data.error !== undefined && data.error !== null`. Repro: `mapV2Message({type:'assistant', data: {"error": false, time..., tokens...}})` gives `response.failed === true`, so the step is excluded from the metrics. Expected: falsy non-error values do not count. (`error: 0` and `""` also pass the same check; the test stops at the first, `false`.) Real OpenCode errors are objects, so impact is low.

### F7 minor, cosmetic: formatters on odd values
- `outTokensPerSec` 0.04 (or any value under 0.05) renders `0.0`, i.e. a positive speed shown as zero.
- `ttftMs` 1e300 renders `1e+297 s`; `outTokensPerSec` 1e21 renders `1e+21`; `responses` 1e21 renders "Mean of 1e+21 responses". Only reachable with absurd values.
- `responses` 1.5 renders "Mean of 1.5 responses".

## Surviving mutants (test gaps)
Real gaps in the project's own tests:
1. `claudeMetrics.ts` `ttft < 0 || ttft > MAX` changed to `ttft <= 0 || ...`: a ttft of exactly 0 ms is not tested.
2. Same line changed to `ttft > MAX` (negative gap check removed): survives. `addSample` rejects negative ttft but a speed sample (genMs>0) would still count tokens; the test at line 222 does not catch it.
3. `outputTokens`: `value >= 0` to `value > 0` (zero tokens): not tested.
4. `MAX_COUNTED_IDS = 1024` to `2` and `MAX_UUID_TIMESTAMPS = 256` to `2`: the eviction bounds are never exercised (2,000-response test passes with a bound of 2).
5. Removing `state.cursor.offset = offset;` after a reset: survives.
6. `jsonlTail.ts` soft limit `bytesRead >= maxBytes` to `bytesRead > maxBytes*100`: survives.
7. `opencodeMetrics.ts` `genMs = streamedAt - startedAt` to `(completedAt ?? streamedAt) - startedAt`: survives; no test proves `completed` is ignored for speed.

Equivalent or harmless survivors: `CHUNK_BYTES = 7` (still correct), `if (totals.speedMs > 0)` to `if (true)` (0/0 is NaN and filtered), `streamedAt >= startedAt` (genMs 0 is filtered by addSample), `role !== 'assistant'` to `role === 'user'` (only two roles exist).

## Rerun
```
node_modules/.bin/tsx --test adversary/claude.adv.test.ts     # F1 F2 F3 F4 fail by design
node_modules/.bin/tsx --test adversary/other.adv.test.ts      # F1(addSample) F5 F6 F7 fail by design
node adversary/mutate.mjs                                      # mutation run (about 3 minutes), prints killed/SURVIVED per mutant
npm run typecheck && npm test && npm run test:system && npm run build
```
