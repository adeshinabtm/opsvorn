import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { LlmSearchResponse } from '@shared/llm';
import { llmSearchPlaceholder } from '../src/pages/llm/api';

const response = (scope: LlmSearchResponse['scope']): LlmSearchResponse => ({
  scope,
  rows: [],
  total: 0,
  summary: { costUsd: 0, totalTokens: 0, errors: 0, p95DurationMs: null },
});

test('keeps LLM placeholders only for the same result shape', () => {
  const interactions = response('interactions');
  const spans = response('spans');
  assert.equal(llmSearchPlaceholder(interactions), interactions);
  assert.equal(llmSearchPlaceholder(interactions, 'calls'), undefined);
  assert.equal(llmSearchPlaceholder(spans, 'spans'), spans);
  assert.equal(llmSearchPlaceholder(spans, 'interactions'), undefined);
  assert.equal(llmSearchPlaceholder(undefined, 'calls'), undefined);
});
