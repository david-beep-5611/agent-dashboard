import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_TIMER_MS, parseApprovalTimeoutMs } from './approvalTimeout.js';

test('unset or blank uses the fallback', () => {
  assert.equal(parseApprovalTimeoutMs(undefined, 0), 0);
  assert.equal(parseApprovalTimeoutMs(undefined, 570_000), 570_000);
  assert.equal(parseApprovalTimeoutMs('', 570_000), 570_000);
  assert.equal(parseApprovalTimeoutMs('   ', 570_000), 570_000);
});

test('0 and negative values mean no timeout (0)', () => {
  assert.equal(parseApprovalTimeoutMs('0', 570_000), 0);
  assert.equal(parseApprovalTimeoutMs('-1', 570_000), 0);
  assert.equal(parseApprovalTimeoutMs('-570000', 570_000), 0);
});

test('a positive number is used as milliseconds', () => {
  assert.equal(parseApprovalTimeoutMs('1500', 0), 1500);
  assert.equal(parseApprovalTimeoutMs(' 900 ', 0), 900);
  assert.equal(parseApprovalTimeoutMs('2.7', 0), 2);
});

test('a value that is not a number falls back instead of expiring at once', () => {
  // Number('abc') is NaN, and setTimeout(NaN) fires after 1 ms: an instant deny.
  assert.equal(parseApprovalTimeoutMs('abc', 0), 0);
  assert.equal(parseApprovalTimeoutMs('10m', 570_000), 570_000);
  assert.equal(parseApprovalTimeoutMs('Infinity', 570_000), 570_000);
});

test('values above the Node timer limit are clamped, not wrapped to 1 ms', () => {
  assert.equal(MAX_TIMER_MS, 2_147_483_647);
  assert.equal(parseApprovalTimeoutMs('1e12', 0), MAX_TIMER_MS);
  assert.equal(parseApprovalTimeoutMs(String(MAX_TIMER_MS + 1), 0), MAX_TIMER_MS);
  assert.equal(parseApprovalTimeoutMs(String(MAX_TIMER_MS), 0), MAX_TIMER_MS);
});
