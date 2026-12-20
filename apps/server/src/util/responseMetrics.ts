import type { SessionMetrics } from '@agent-monitor/shared';

export interface ResponseSample {
  ttftMs?: number;
  genMs?: number;
  outputTokens?: number;
}

export interface ResponseTotals {
  samples: number; // samples that added to ttft or speed
  ttftCount: number;
  ttftSumMs: number;
  speedTokens: number;
  speedMs: number;
}

export function emptyTotals(): ResponseTotals {
  return { samples: 0, ttftCount: 0, ttftSumMs: 0, speedTokens: 0, speedMs: 0 };
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

export function addSample(totals: ResponseTotals, sample: ResponseSample): void {
  let counted = false;
  // A part whose addition would overflow a total is ignored, so one huge value never poisons the totals.
  if (isFiniteNumber(sample.ttftMs) && sample.ttftMs >= 0 && Number.isFinite(totals.ttftSumMs + sample.ttftMs)) {
    totals.ttftCount += 1;
    totals.ttftSumMs += sample.ttftMs;
    counted = true;
  }
  if (
    isFiniteNumber(sample.genMs) &&
    isFiniteNumber(sample.outputTokens) &&
    sample.genMs > 0 &&
    sample.outputTokens > 0 &&
    Number.isFinite(totals.speedTokens + sample.outputTokens) &&
    Number.isFinite(totals.speedMs + sample.genMs)
  ) {
    totals.speedTokens += sample.outputTokens;
    totals.speedMs += sample.genMs;
    counted = true;
  }
  if (counted) totals.samples += 1;
}

export function metricsFromTotals(totals: ResponseTotals, approximate: boolean): SessionMetrics | undefined {
  if (totals.samples === 0) return undefined;
  const metrics: SessionMetrics = { responses: totals.samples, approximate };
  if (totals.ttftCount > 0) {
    const ttft = Math.round(totals.ttftSumMs / totals.ttftCount);
    if (Number.isFinite(ttft)) metrics.ttftMs = ttft;
  }
  if (totals.speedMs > 0) {
    const speed = Math.round((totals.speedTokens / totals.speedMs) * 1000 * 10) / 10;
    if (Number.isFinite(speed)) metrics.outTokensPerSec = speed;
  }
  return metrics;
}
