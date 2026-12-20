import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCodeMetrics } from './opencodeMetrics.js';
import type { OpenCodeMessage } from './opencodeStore.js';

type Response = NonNullable<OpenCodeMessage['response']>;

function assistant(response?: Response): OpenCodeMessage {
  const message: OpenCodeMessage = { role: 'assistant', content: '', timestamp: 0 };
  if (response) message.response = response;
  return message;
}

test('TTFT and speed come from startedAt, firstTokenAt and streamedAt, with reasoning added', () => {
  const metrics = openCodeMetrics([
    assistant({ startedAt: 1000, firstTokenAt: 3000, streamedAt: 11000, outputTokens: 100, reasoningTokens: 60 })
  ]);
  // 160 tokens over 10 s
  assert.deepEqual(metrics, { responses: 1, ttftMs: 2000, outTokensPerSec: 16, approximate: false });
});

test('reasoning tokens are added to the output tokens', () => {
  const metrics = openCodeMetrics([
    assistant({ startedAt: 1000, firstTokenAt: 3000, streamedAt: 11000, outputTokens: 100, reasoningTokens: 0 })
  ]);
  assert.equal(metrics?.outTokensPerSec, 10);
});

test('a message with only reasoning tokens still gives a speed', () => {
  const metrics = openCodeMetrics([assistant({ startedAt: 1000, streamedAt: 3000, reasoningTokens: 40 })]);
  assert.equal(metrics?.outTokensPerSec, 20);
  assert.equal(metrics?.ttftMs, undefined);
});

test('two messages give the token-weighted speed and the mean TTFT', () => {
  const metrics = openCodeMetrics([
    assistant({ startedAt: 1000, firstTokenAt: 2000, streamedAt: 11000, outputTokens: 100 }), // 10 s, 100 tokens
    assistant({ startedAt: 20000, firstTokenAt: 24000, streamedAt: 30000, outputTokens: 300 }) // 10 s, 300 tokens
  ]);
  // 400 tokens over 20 s
  assert.equal(metrics?.outTokensPerSec, 20);
  assert.equal(metrics?.ttftMs, 2500);
  assert.equal(metrics?.responses, 2);
});

test('speed is weighted by tokens over total time, not the mean of rates', () => {
  const metrics = openCodeMetrics([
    assistant({ startedAt: 1000, streamedAt: 2000, outputTokens: 10 }), // 10 tok/s over 1 s
    assistant({ startedAt: 10000, streamedAt: 20000, outputTokens: 1000 }) // 100 tok/s over 10 s
  ]);
  // 1010 tokens / 11 s = 91.8; the mean of the two rates would be 55
  assert.equal(metrics?.outTokensPerSec, 91.8);
});

test('a message without streamedAt gives a TTFT but no speed', () => {
  const metrics = openCodeMetrics([
    assistant({ startedAt: 1000, firstTokenAt: 1500, completedAt: 9000, outputTokens: 100 })
  ]);
  assert.deepEqual(metrics, { responses: 1, ttftMs: 500, approximate: false });
});

test('a message without firstTokenAt gives a speed but no TTFT', () => {
  const metrics = openCodeMetrics([assistant({ startedAt: 1000, streamedAt: 6000, outputTokens: 100 })]);
  assert.deepEqual(metrics, { responses: 1, outTokensPerSec: 20, approximate: false });
});

test('a speed needs a token count', () => {
  const metrics = openCodeMetrics([assistant({ startedAt: 1000, firstTokenAt: 1200, streamedAt: 6000 })]);
  assert.deepEqual(metrics, { responses: 1, ttftMs: 200, approximate: false });
});

test('a failed message gives no sample', () => {
  const metrics = openCodeMetrics([
    assistant({ startedAt: 1000, firstTokenAt: 2000, streamedAt: 6000, outputTokens: 100, failed: true })
  ]);
  assert.equal(metrics, undefined);
});

test('a message without startedAt gives no sample', () => {
  const metrics = openCodeMetrics([assistant({ firstTokenAt: 2000, streamedAt: 6000, outputTokens: 100 })]);
  assert.equal(metrics, undefined);
});

test('a message with only startedAt gives no sample', () => {
  assert.equal(openCodeMetrics([assistant({ startedAt: 1000 })]), undefined);
});

test('firstTokenAt before startedAt drops the TTFT only', () => {
  const metrics = openCodeMetrics([
    assistant({ startedAt: 2000, firstTokenAt: 1000, streamedAt: 7000, outputTokens: 100 })
  ]);
  assert.deepEqual(metrics, { responses: 1, outTokensPerSec: 20, approximate: false });
});

test('firstTokenAt equal to startedAt is a TTFT of zero', () => {
  const metrics = openCodeMetrics([assistant({ startedAt: 2000, firstTokenAt: 2000 })]);
  assert.deepEqual(metrics, { responses: 1, ttftMs: 0, approximate: false });
});

test('streamedAt not after startedAt drops the speed only', () => {
  const equal = openCodeMetrics([assistant({ startedAt: 2000, firstTokenAt: 2500, streamedAt: 2000, outputTokens: 100 })]);
  assert.deepEqual(equal, { responses: 1, ttftMs: 500, approximate: false });
  const before = openCodeMetrics([assistant({ startedAt: 2000, firstTokenAt: 2500, streamedAt: 1000, outputTokens: 100 })]);
  assert.deepEqual(before, { responses: 1, ttftMs: 500, approximate: false });
});

test('user messages and assistant messages without response are ignored', () => {
  const user: OpenCodeMessage = {
    role: 'user', content: '', timestamp: 0,
    response: { startedAt: 1000, firstTokenAt: 2000, streamedAt: 6000, outputTokens: 100 }
  };
  assert.equal(openCodeMetrics([user, assistant()]), undefined);
  const metrics = openCodeMetrics([
    user, assistant(), assistant({ startedAt: 1000, firstTokenAt: 1100, streamedAt: 2000, outputTokens: 50 })
  ]);
  assert.deepEqual(metrics, { responses: 1, ttftMs: 100, outTokensPerSec: 50, approximate: false });
});

test('an empty list gives undefined', () => {
  assert.equal(openCodeMetrics([]), undefined);
});
