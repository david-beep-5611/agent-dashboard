import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addSample, emptyTotals, metricsFromTotals } from './responseMetrics.js';
import type { ResponseSample } from './responseMetrics.js';

function metricsOf(samples: ResponseSample[], approximate = false) {
  const totals = emptyTotals();
  for (const sample of samples) addSample(totals, sample);
  return metricsFromTotals(totals, approximate);
}

test('no sample gives undefined', () => {
  assert.equal(metricsFromTotals(emptyTotals(), false), undefined);
  assert.equal(metricsFromTotals(emptyTotals(), true), undefined);
});

test('one sample with all three fields gives TTFT and speed', () => {
  const metrics = metricsOf([{ ttftMs: 4000, genMs: 9000, outputTokens: 120 }], true);
  assert.deepEqual(metrics, { responses: 1, ttftMs: 4000, outTokensPerSec: 13.3, approximate: true });
  assert.equal(metricsOf([{ ttftMs: 4000, genMs: 9000, outputTokens: 120 }], false)?.approximate, false);
});

test('speed is token-weighted, not the mean of the rates', () => {
  const metrics = metricsOf([
    { genMs: 1000, outputTokens: 100 },
    { genMs: 4000, outputTokens: 100 },
  ]);
  // 200 tokens in 5 s = 40; the mean of 100 and 25 would be 62.5
  assert.equal(metrics?.outTokensPerSec, 40);
  assert.equal(metrics?.responses, 2);
});

test('TTFT is the mean over samples', () => {
  const metrics = metricsOf([{ ttftMs: 1000 }, { ttftMs: 2000 }]);
  assert.equal(metrics?.ttftMs, 1500);
  assert.equal(metrics?.responses, 2);
});

test('a sample with only ttftMs gives no speed key', () => {
  const metrics = metricsOf([{ ttftMs: 800 }]);
  assert.ok(metrics);
  assert.equal(metrics.ttftMs, 800);
  assert.equal('outTokensPerSec' in metrics, false);
  assert.equal(metrics.responses, 1);
});

test('a sample with only genMs and outputTokens gives no ttftMs key', () => {
  const metrics = metricsOf([{ genMs: 2000, outputTokens: 50 }]);
  assert.ok(metrics);
  assert.equal(metrics.outTokensPerSec, 25);
  assert.equal('ttftMs' in metrics, false);
  assert.equal(metrics.responses, 1);
});

test('the TTFT part and the speed part of one sample are independent', () => {
  // valid ttft, unusable speed part: only the TTFT counts
  const metrics = metricsOf([
    { ttftMs: 500, genMs: 0, outputTokens: 10 },
    { ttftMs: -5, genMs: 1000, outputTokens: 10 },
  ]);
  assert.equal(metrics?.ttftMs, 500);
  assert.equal(metrics?.outTokensPerSec, 10);
  assert.equal(metrics?.responses, 2);
});

test('unusable genMs is ignored', () => {
  for (const genMs of [0, -100, NaN, Infinity, -Infinity, '5' as unknown as number]) {
    assert.equal(metricsOf([{ genMs, outputTokens: 10 }]), undefined, `genMs ${String(genMs)}`);
  }
});

test('unusable outputTokens is ignored', () => {
  for (const outputTokens of [0, -10, NaN, Infinity, -Infinity, '10' as unknown as number]) {
    assert.equal(metricsOf([{ genMs: 1000, outputTokens }]), undefined, `tokens ${String(outputTokens)}`);
  }
});

test('unusable ttftMs is ignored', () => {
  for (const ttftMs of [-1, NaN, Infinity, -Infinity, '5' as unknown as number, null as unknown as number]) {
    assert.equal(metricsOf([{ ttftMs }]), undefined, `ttft ${String(ttftMs)}`);
  }
});

test('a sample with nothing usable does not raise responses', () => {
  const metrics = metricsOf([
    { ttftMs: 1000 },
    { ttftMs: NaN, genMs: -1, outputTokens: 0 },
    {},
  ]);
  assert.equal(metrics?.responses, 1);
  const totals = emptyTotals();
  addSample(totals, { ttftMs: -1, genMs: 0, outputTokens: NaN });
  addSample(totals, {});
  assert.equal(totals.samples, 0);
  assert.equal(metricsFromTotals(totals, false), undefined);
});

test('ttftMs 0 counts as a value', () => {
  const metrics = metricsOf([{ ttftMs: 0 }]);
  assert.equal(metrics?.ttftMs, 0);
  assert.equal(metrics?.responses, 1);
  assert.equal(metricsOf([{ ttftMs: 0 }, { ttftMs: 1000 }])?.ttftMs, 500);
});

test('mean TTFT rounds to whole ms', () => {
  assert.equal(metricsOf([{ ttftMs: 1000 }, { ttftMs: 1001 }])?.ttftMs, 1001);
  assert.equal(metricsOf([{ ttftMs: 1000 }, { ttftMs: 1000 }, { ttftMs: 1001 }])?.ttftMs, 1000);
});

test('speed rounds to one decimal', () => {
  // 100 / 3 s = 33.333...
  assert.equal(metricsOf([{ genMs: 3000, outputTokens: 100 }])?.outTokensPerSec, 33.3);
  // 200 / 3 s = 66.666...
  assert.equal(metricsOf([{ genMs: 3000, outputTokens: 200 }])?.outTokensPerSec, 66.7);
});

test('a huge value never gives Infinity or NaN', () => {
  const metrics = metricsOf([{ ttftMs: 10, genMs: 1, outputTokens: Number.MAX_VALUE }]);
  assert.ok(metrics);
  assert.equal('outTokensPerSec' in metrics, false);
  assert.equal(metrics.ttftMs, 10);

  const sums = metricsOf([
    { ttftMs: Number.MAX_VALUE },
    { ttftMs: Number.MAX_VALUE },
  ]);
  if (sums) {
    for (const value of [sums.ttftMs, sums.outTokensPerSec]) {
      assert.ok(value === undefined || Number.isFinite(value));
    }
  }
  for (const m of [metrics, sums]) {
    if (!m) continue;
    for (const key of Object.keys(m) as Array<keyof typeof m>) {
      assert.notEqual(m[key], undefined, `${key} must be absent, not undefined`);
    }
  }
});

test('addSample mutates the given totals', () => {
  const totals = emptyTotals();
  addSample(totals, { ttftMs: 100, genMs: 1000, outputTokens: 20 });
  assert.deepEqual(totals, { samples: 1, ttftCount: 1, ttftSumMs: 100, speedTokens: 20, speedMs: 1000 });
  addSample(totals, { ttftMs: 300 });
  assert.deepEqual(totals, { samples: 2, ttftCount: 2, ttftSumMs: 400, speedTokens: 20, speedMs: 1000 });
});

test('two emptyTotals objects do not share state', () => {
  const a = emptyTotals();
  const b = emptyTotals();
  addSample(a, { ttftMs: 100, genMs: 1000, outputTokens: 20 });
  assert.deepEqual(b, { samples: 0, ttftCount: 0, ttftSumMs: 0, speedTokens: 0, speedMs: 0 });
  assert.deepEqual(emptyTotals(), b);
});
