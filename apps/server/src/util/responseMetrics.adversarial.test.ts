import assert from 'node:assert/strict';
import test from 'node:test';
import { addSample, emptyTotals, metricsFromTotals } from './responseMetrics.js';

test('F5: overflowing TTFT samples do not poison later samples', () => {
  const totals = emptyTotals();
  addSample(totals, { ttftMs: 1.7e308 });
  addSample(totals, { ttftMs: 1.7e308 });
  addSample(totals, { ttftMs: 100 });
  const metrics = metricsFromTotals(totals, false);
  assert.ok(metrics);
  assert.ok(metrics.ttftMs !== undefined && Number.isFinite(metrics.ttftMs), JSON.stringify(metrics));
  assert.ok(metrics.ttftMs !== undefined || metrics.outTokensPerSec !== undefined);
});

test('F5: overflowing speed samples do not poison later samples', () => {
  const totals = emptyTotals();
  addSample(totals, { genMs: 1.7e308, outputTokens: 10 });
  addSample(totals, { genMs: 1.7e308, outputTokens: 10 });
  addSample(totals, { genMs: 2000, outputTokens: 100 });
  assert.ok(Number.isFinite(totals.speedMs) && Number.isFinite(totals.speedTokens), JSON.stringify(totals));
  const metrics = metricsFromTotals(totals, false);
  assert.ok(metrics);
  assert.ok(metrics.outTokensPerSec !== undefined && Number.isFinite(metrics.outTokensPerSec), JSON.stringify(metrics));
});

test('F5: a sample whose only parts overflow is not counted', () => {
  const totals = emptyTotals();
  addSample(totals, { ttftMs: 1.7e308 });
  addSample(totals, { ttftMs: 1.7e308 });
  assert.equal(totals.samples, 1);
  addSample(totals, { ttftMs: 100 });
  assert.equal(metricsFromTotals(totals, false)?.responses, 2);
});

test.todo('F1: a tiny positive genMs gives an astronomic speed in addSample (no plausibility cap)');
