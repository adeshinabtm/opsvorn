import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resetInspectorScroll } from '../src/pages/workflows/builder/scroll';

test('the workflow inspector effect never returns a scroll promise as cleanup', () => {
  let calls = 0;
  const element = { scrollTo: () => { calls++; return Promise.resolve(); } };
  assert.equal(resetInspectorScroll(element), undefined);
  assert.equal(calls, 1);
  assert.equal(resetInspectorScroll(null), undefined);
});
