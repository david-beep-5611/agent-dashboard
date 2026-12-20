import type { SessionMetrics } from '@agent-monitor/shared';
import { addSample, emptyTotals, metricsFromTotals } from '../../util/responseMetrics.js';
import type { ResponseSample } from '../../util/responseMetrics.js';
import type { OpenCodeMessage } from './opencodeStore.js';

// Mean TTFT and token-weighted output speed over the assistant messages of one OpenCode v2 session.
// Each assistant message is one step: its stored times and tokens describe the same request.
export function openCodeMetrics(messages: OpenCodeMessage[]): SessionMetrics | undefined {
  const totals = emptyTotals();
  for (const message of messages) {
    if (message.role !== 'assistant') continue;
    const response = message.response;
    if (!response || response.failed || response.startedAt === undefined) continue;
    const { startedAt, firstTokenAt, streamedAt, outputTokens, reasoningTokens } = response;
    const sample: ResponseSample = {};
    if (firstTokenAt !== undefined && firstTokenAt >= startedAt) sample.ttftMs = firstTokenAt - startedAt;
    // Only `streamed` ends generation: `completed` can include tool settlement.
    if (streamedAt !== undefined && streamedAt > startedAt && (outputTokens !== undefined || reasoningTokens !== undefined)) {
      sample.genMs = streamedAt - startedAt;
      sample.outputTokens = (outputTokens ?? 0) + (reasoningTokens ?? 0);
    }
    addSample(totals, sample);
  }
  return metricsFromTotals(totals, false);
}
