# Task 02: incremental Claude Code metrics reader

Repository: an npm workspace in TypeScript. The server is `apps/server` (Node 22, ESM, relative imports end in `.js`). Plan: `plans/2026-12-19-card-ttft-tokens/plan.md`, step 2 (read Assumptions 2 and 5, Approach 3, the Tests section for `claudeMetrics.test.ts`, and the Step 0 notes in `status.md`). Step 1 is merged: `apps/server/src/util/responseMetrics.ts` exports `emptyTotals`, `addSample`, `metricsFromTotals` and the types `ResponseSample`, `ResponseTotals`; `SessionMetrics` is in `@agent-monitor/shared`.

## Why

A Claude Code card must show the mean TTFT and the output tokens per second of its session. Claude Code writes one JSONL transcript per session, with one `assistant` record per content block. The server polls every 2.5 s, so the transcript must be read incrementally (only the new bytes), not parsed whole each time. Copy the idea of `CodexTranscriptReader` in `apps/server/src/util/codexTranscript.ts` (a byte-offset cursor per path, an incomplete last line kept for the next call, a reset when the file shrinks, `retain(paths)`), but in new files. Do not edit `codexTranscript.ts`.

## What to do

1. Create `apps/server/src/util/jsonlTail.ts`:
   ```ts
   export interface TailCursor { offset: number }       // byte offset of the first unread byte; starts at 0
   export interface TailResult {
     lines: string[];       // complete lines (without the trailing "\n"), utf8, empty lines dropped
     reachedEnd: boolean;   // every byte up to the file size seen at the start of the call has been read
     reset: boolean;        // the file was smaller than the cursor: the cursor was set to 0 and the file read from the start
     mtimeMs: number;
   }
   export function readNewLines(cursor: TailCursor, path: string, maxBytes: number): TailResult | undefined; // undefined when the file cannot be opened
   ```
   - Read with `openSync`/`fstatSync`/`readSync` in chunks of 64 KiB from `cursor.offset`, always closing the fd. Split on byte `10`. `cursor.offset` advances only past complete lines: an incomplete last line is not consumed and is read again on the next call.
   - `maxBytes` is a soft limit checked after each chunk: stop reading once at least `maxBytes` bytes were read in this call (then `reachedEnd` is false unless that chunk happened to be the last). A single line longer than `maxBytes` is still read to its end.
   - Decode each complete line separately from its bytes (a multi-byte character split between two chunks must not be corrupted).
2. Create `apps/server/src/util/claudeMetrics.ts`:
   ```ts
   export const MAX_CLAUDE_TTFT_MS = 10 * 60 * 1000;
   export class ClaudeMetricsReader {
     constructor(options?: { maxBytesPerRead?: number });   // default 8 * 1024 * 1024
     read(path: string, nowMs: number): SessionMetrics | undefined;
     retain(paths: Set<string>): void;                      // drop cursors of paths not in the set
   }
   ```
   One state per path: the `TailCursor`, `ResponseTotals`, the open response group, a set of already counted message ids (keep at most the last 1024; drop the oldest first), and a map from record `uuid` to its timestamp in ms (keep at most the last 256; drop the oldest first).
   Process each new line in file order (skip a line that is not valid JSON or not a JSON object):
   - Take `ts = Date.parse(record.timestamp)` when `timestamp` is a string; a record without a finite `ts` is skipped completely (it does not close the open group). A record with `isSidechain === true` is skipped completely.
   - `record.type === 'assistant'`:
     - Skip completely when `record.message?.model === '<synthetic>'` or `record.isApiErrorMessage === true`.
     - `id` = `record.message.id` if it is a non-empty string, else `record.requestId` if it is a non-empty string, else skip completely.
     - When `id` is in the counted set, ignore the record (it still goes into the uuid map; it does not close or change anything else).
     - When the open group has the same `id`: set its `lastTs = ts` and `maxTokens = max(maxTokens, output_tokens)` (`record.message.usage.output_tokens`, used only when a finite number >= 0).
     - Otherwise: close the open group (see below), then open a new one with `id`, `firstTs = lastTs = ts`, `maxTokens` from this record, and `startTs` = the timestamp in the uuid map for `record.parentUuid` (undefined when missing or `parentUuid` is not a string).
     - Put `record.uuid` (when a string) into the uuid map with `ts`.
   - Any other record with a valid `ts` (`user`, `system`, `attachment`, `queue-operation`, ...): close the open group, then put its `uuid` (when a string) into the uuid map with `ts`.
   - Closing a group: add its `id` to the counted set, then build one `ResponseSample`. When `startTs` is undefined the group gives no sample. Otherwise `ttft = firstTs - startTs`; when `ttft < 0` or `ttft > MAX_CLAUDE_TTFT_MS` the group gives no sample (a wrong parent link or a resumed session); else the sample is `{ ttftMs: ttft, genMs: lastTs - startTs, outputTokens: maxTokens }` and goes through `addSample`. The group is then no longer open.
   - The group that is still open at the end of the new lines is not counted in the returned value (step 0: `stop_reason` is set on the first record of nearly every group, so it cannot show that a group is complete). It is counted once a later record closes it.
   `read(path, nowMs)`:
   - Calls `readNewLines` with this path's cursor and `maxBytesPerRead`. When `reset` is true, replace the whole state with a fresh one before processing the lines.
   - Returns `undefined` when the file cannot be opened, when `nowMs - mtimeMs > RECENT_FINISHED_MS` (import it from `../services/recentFinished.js`), when `reachedEnd` is false (the reader catches up over later calls), or when `metricsFromTotals(totals, true)` is `undefined`. Otherwise it returns `metricsFromTotals(totals, true)`, so `approximate` is always `true`.
   - A path that cannot be opened has its state dropped.

## Tests

Use `node:test` and `node:assert/strict`; build fixtures as JSONL files in a `mkdtempSync` dir under the OS temp dir, removed in `after`. Look at `apps/server/src/util/claudeTranscript.test.ts` for the record shapes. Write small helpers in the test file that build a record: `user(uuid, parentUuid, isoTime)`, `assistant({ uuid, parentUuid, isoTime, messageId, outputTokens, stopReason? })`, etc. Use timestamps relative to `Date.now()` (the file's mtime must be recent: write the file now, do not set old mtimes unless the test is about old files).

`jsonlTail.test.ts`:
- Reads all complete lines; an incomplete last line is returned on the next call after it is completed; an appended file is read once (second call with no change returns no lines and `reachedEnd` true).
- A file that shrinks gives `reset: true` and is read from the start.
- With a small `maxBytes` the first call has `reachedEnd: false`, and repeated calls return every line exactly once, in order.
- A line longer than `maxBytes` is returned whole.
- A multi-byte UTF-8 character (for example `é` and an emoji) in a line is decoded correctly even when the chunk boundary falls inside it (use a line longer than 64 KiB with the character placed on the boundary).
- A missing path returns `undefined`. Empty lines are dropped.

`claudeMetrics.test.ts` (each as its own test, each must fail if the rule it names is broken):
- One response: user at t0, a `thinking` assistant record (messageId M1) at t0+4 s, a `text` assistant record (M1) at t0+9 s, both `output_tokens` 120, then a closing `system` record. Result: `ttftMs` 4000, `outTokensPerSec` 13.3, `responses` 1, `approximate` true.
- Token shapes: growing (10, 60, 120), identical (120, 120, 120) and last-only (1, 1, 120) per record all give 120 tokens.
- A `user` record that carries a tool_result (any `user` record) starts the next response: user, assistant (tool_use, M1), user (tool_result), assistant (text, M2), closing record gives two responses; TTFT and speed are the right averages (compute them by hand in the test, with different rates so a mean of rates would fail).
- Sidechain (`isSidechain: true`), `model: '<synthetic>'` and `isApiErrorMessage: true` assistant records are ignored: a file with only those gives `undefined`; mixed with a normal response they do not change its numbers and do not split its group.
- A group whose first record has no found parent (`parentUuid` missing or unknown) gives no sample.
- The open trailing group is not counted: a file ending in the assistant records of a response gives `undefined` (or the previous responses only); after a closing record is appended, it counts.
- No double counting: after a response is counted, another assistant record with the same message id appended later (after other records) is ignored and the numbers do not change.
- `MAX_CLAUDE_TTFT_MS`: a response whose first record is 11 minutes after its parent gives no sample; a negative gap (first record before its parent) gives no sample.
- Incremental equals full: write a transcript of 4 responses in one go and read it with one reader; then write it in several chunks (including one split in the middle of a line) with another reader, calling `read` after each chunk; the final results are deeply equal. A reader that is given the file only once must also equal a reader that read it in 1-byte-sized `maxBytesPerRead` steps (repeat `read` until it returns a value or 200 calls pass).
- A file whose mtime is older than 12 h (use `utimesSync`) gives `undefined`; a missing file gives `undefined`; malformed JSON lines and JSON lines that are not objects are skipped without changing the numbers.
- A file that shrinks (rewritten shorter) resets the state: the new content alone determines the result.
- `retain` drops the state of paths not in the set (after `retain(new Set())`, the next `read` of the same unchanged file starts again from offset 0 and returns the same result as before, with no double counting).
- The uuid map and counted set are bounded: a file with 2,000 responses is read without error and the result has `responses` equal to the number of counted responses (all of them have a parent that is the immediately preceding record, so none is lost to the bound).

## Rules

- Only these files: `apps/server/src/util/jsonlTail.ts`, `apps/server/src/util/jsonlTail.test.ts`, `apps/server/src/util/claudeMetrics.ts`, `apps/server/src/util/claudeMetrics.test.ts`.
- Do not touch `codexTranscript.ts`, `claudeTranscript.ts`, any provider, `StateStore.ts` or anything under `apps/web/`.
- No new dependencies. Use `import type` for type-only imports. The code is synchronous (like `CodexTranscriptReader`).

## Verify

```
node_modules/.bin/tsx --test apps/server/src/util/jsonlTail.test.ts apps/server/src/util/claudeMetrics.test.ts
npm run typecheck && npm test && npm run test:system && npm run build
```
