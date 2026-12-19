// Node's setTimeout holds a signed 32-bit delay; anything larger (or NaN) becomes a
// 1 ms timer, which for an approval means an instant deny.
export const MAX_TIMER_MS = 2_147_483_647;

// Reads an approval timeout setting in milliseconds. Returns 0 for "no timeout"
// (the value 0 or any negative number), the fallback when unset, blank or not a
// number, and clamps values above the timer limit.
export function parseApprovalTimeoutMs(raw: string | undefined, fallbackMs: number): number {
  if (raw === undefined || raw.trim() === '') return fallbackMs;
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallbackMs;
  if (value <= 0) return 0;
  return Math.min(Math.floor(value), MAX_TIMER_MS);
}
