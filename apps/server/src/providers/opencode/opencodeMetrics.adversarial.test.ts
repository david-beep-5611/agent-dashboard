import assert from 'node:assert/strict';
import test from 'node:test';
import { openCodeMetrics } from './opencodeMetrics.js';
import { mapV2Message } from './opencodeStore.js';

function assistantRow(data: Record<string, unknown>): Parameters<typeof mapV2Message>[0] {
  return { type: 'assistant', time_created: 1, data: JSON.stringify(data) } as unknown as Parameters<typeof mapV2Message>[0];
}

const timing = { time: { created: 100, firstToken: 200, streamed: 1100 }, tokens: { output: 10 } };

test('F6: falsy error values do not mark a step failed', () => {
  for (const error of [false, 0, '', null]) {
    const message = mapV2Message(assistantRow({ ...timing, error }), []);
    assert.ok(message, JSON.stringify(error));
    assert.notEqual(message.response?.failed, true, `error=${JSON.stringify(error)}`);
  }
});

test('F6: object, string and true errors, and finish error, mark a step failed', () => {
  for (const error of [{}, { name: 'ApiError' }, 'boom', true]) {
    const message = mapV2Message(assistantRow({ ...timing, error }), []);
    assert.equal(message?.response?.failed, true, `error=${JSON.stringify(error)}`);
  }
  assert.equal(mapV2Message(assistantRow({ ...timing, finish: 'error' }), [])?.response?.failed, true);
});

test('F6: a step with error false is part of the metrics', () => {
  const message = mapV2Message(assistantRow({ ...timing, error: false }), []);
  assert.ok(message);
  assert.deepEqual(openCodeMetrics([message]), { responses: 1, ttftMs: 100, outTokensPerSec: 10, approximate: false });
});

test('the speed uses streamed, not completed', () => {
  const message = mapV2Message(
    assistantRow({ time: { created: 1000, firstToken: 2000, streamed: 11000, completed: 31000 }, tokens: { output: 100 } }),
    []
  );
  assert.ok(message);
  // 100 tokens over 10 s, not 30 s.
  assert.equal(openCodeMetrics([message])?.outTokensPerSec, 10);
});
