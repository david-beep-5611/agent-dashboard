import test from 'node:test';
import assert from 'node:assert/strict';
import { uiFromSearch } from './uiChoice';

test('uiFromSearch picks argo for an empty search', () => {
  assert.equal(uiFromSearch(''), 'argo');
});

test('uiFromSearch picks classic for ?ui=classic', () => {
  assert.equal(uiFromSearch('?ui=classic'), 'classic');
});

test('uiFromSearch picks classic for ui=classic without a leading question mark', () => {
  assert.equal(uiFromSearch('ui=classic'), 'classic');
});

test('uiFromSearch picks argo for ?ui=argo', () => {
  assert.equal(uiFromSearch('?ui=argo'), 'argo');
});

test('uiFromSearch is case-sensitive: ?ui=CLASSIC is argo', () => {
  assert.equal(uiFromSearch('?ui=CLASSIC'), 'argo');
});

test('uiFromSearch picks classic for ?x=1&ui=classic', () => {
  assert.equal(uiFromSearch('?x=1&ui=classic'), 'classic');
});
