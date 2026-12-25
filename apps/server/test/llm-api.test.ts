import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {
  LlmFacetsResponse,
  LlmModelPrice,
  LlmModelsResponse,
  LlmOverview,
  LlmSearchResponse,
  LlmSessionDetail,
  LlmSessionRow,
  LlmSettings,
  LlmSpanLookup,
  LlmSpanRow,
  LlmTemplateStat,
  LlmTraceDetail,
  LlmTraceRow,
} from '../src/shared/llm';
import { setTelemetryQueryOverride } from '../src/telemetry/query';
import { bootIntake, type Harness } from './intake-helpers';
import {
  embeddingSpan,
  genAiChat,
  openInferenceChat,
  openLlmetryChat,
  otlpTraces,
  retrievalSpan,
  spanId,
  toolSpan,
  traceId,
  workflowSpan,
  type SpanSpec,
} from './llm-helpers';

let h: Harness;
const NOW = Date.now() - 10 * 60_000;
const range = { from: NOW - 3600_000, to: Date.now() + 60_000 };

const ids = {
  rag: traceId(),
  ragRoot: spanId(),
  retrieval: spanId(),
  chat1: spanId(),
  tool: spanId(),
  chat2: spanId(),
  limited: traceId(),
  limitedSpan: spanId(),
  pii: traceId(),
  piiSpan: spanId(),
  embed: traceId(),
  embedSpan: spanId(),
  followUp: traceId(),
  followUpSpan: spanId(),
};

async function ingest(spans: SpanSpec[], service = 'support-api', resource: Record<string, unknown> = {}) {
  const res = await h.send('POST', '/v1/traces', JSON.stringify(otlpTraces(service, spans, resource)), { headers: { 'content-type': 'application/json' } });
  expect(res.statusCode).toBe(200);
}

beforeAll(async () => {
  h = await bootIntake();
  const t = ids.rag;
  const session = { 'session.id': 'sess-1', 'user.id': 'user-42' };
  await ingest(
    [
      workflowSpan({
        traceId: t,
        spanId: ids.ragRoot,
        start: NOW,
        durationMs: 4000,
        name: 'support-assistant',
        input: 'Where is my order 1234?',
        output: 'Your order 1234 has shipped and arrives tomorrow.',
        extra: session,
      }),
      retrievalSpan({
        traceId: t,
        spanId: ids.retrieval,
        parentSpanId: ids.ragRoot,
        start: NOW + 10,
        durationMs: 120,
        query: 'Where is my order 1234?',
        documents: [{ id: 'kb-7', content: 'Orders ship within 2 days.', score: 0.91 }],
      }),
      genAiChat({
        traceId: t,
        spanId: ids.chat1,
        parentSpanId: ids.ragRoot,
        start: NOW + 200,
        durationMs: 900,
        model: 'gpt-4o-mini',
        system: 'You are the support assistant. Use tools to look up orders.',
        messages: [{ role: 'user', content: 'Where is my order 1234?' }],
        answer: 'Let me look that up.',
        inputTokens: 1200,
        outputTokens: 40,
        extra: { ...session, 'gen_ai.prompt.name': 'support-answer', 'gen_ai.prompt.version': '3' },
      }),
      toolSpan({
        traceId: t,
        spanId: ids.tool,
        parentSpanId: ids.ragRoot,
        start: NOW + 1150,
        durationMs: 300,
        tool: 'lookup_order',
        callId: 'call_1',
        args: { orderId: '1234' },
        result: { status: 'shipped', eta: 'tomorrow' },
      }),
      genAiChat({
        traceId: t,
        spanId: ids.chat2,
        parentSpanId: ids.ragRoot,
        start: NOW + 1500,
        durationMs: 2400,
        model: 'gpt-4o',
        system: 'You are the support assistant. Use tools to look up orders.',
        messages: [{ role: 'user', content: 'Where is my order 1234?' }],
        answer: 'Your order 1234 has shipped and arrives tomorrow.',
        inputTokens: 1500,
        outputTokens: 60,
        extra: { ...session, 'gen_ai.prompt.name': 'support-answer', 'gen_ai.prompt.version': '3' },
      }),
    ],
    'support-api',
    { 'deployment.environment': 'prod' },
  );
  await ingest([
    genAiChat({
      traceId: ids.limited,
      spanId: ids.limitedSpan,
      start: NOW + 60_000,
      durationMs: 150,
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'Summarize my last invoice' }],
      answer: null,
      error: '429 Too Many Requests: rate limit exceeded',
      extra: { 'session.id': 'sess-2' },
    }),
  ]);
  await ingest([
    openLlmetryChat({
      traceId: ids.pii,
      spanId: ids.piiSpan,
      start: NOW + 120_000,
      durationMs: 700,
      provider: 'anthropic',
      model: 'claude-3-5-haiku-20241022',
      messages: [{ role: 'user', content: 'Email me at jane.doe@example.com about the refund' }],
      answer: 'Sure, I will email you.',
      inputTokens: 300,
      outputTokens: 20,
      extra: { 'session.id': 'sess-1', 'user.id': 'user-42', 'traceloop.association.properties.customer_tier': 'gold' },
    }),
  ]);
  await ingest(
    [embeddingSpan({ traceId: ids.embed, spanId: ids.embedSpan, start: NOW + 180_000, durationMs: 80, model: 'text-embedding-3-small', inputTokens: 5000 })],
    'indexer',
  );
  await ingest([
    openInferenceChat({
      traceId: ids.followUp,
      spanId: ids.followUpSpan,
      start: NOW + 240_000,
      durationMs: 600,
      model: 'gpt-4o-mini',
      messages: [{ role: 'user', content: 'Thanks! Can I change the address?' }],
      answer: 'Yes, until it ships.',
      inputTokens: 400,
      outputTokens: 12,
      extra: { 'session.id': 'sess-1', 'user.id': 'user-42', metadata: JSON.stringify({ customer_tier: 'silver', experiment: 'b' }) },
    }),
  ]);
});

afterAll(async () => {
  setTelemetryQueryOverride(null);
  await h?.close();
});

const search = (body: Record<string, unknown>) => h.api<LlmSearchResponse>('POST', '/llm/spans/search', { ...range, ...body });

describe('LLM API: overview and search', () => {
  it('summarizes calls, tokens, cost, flags and series', async () => {
    const o = await h.api<LlmOverview>('POST', '/llm/overview', range);
    expect(o.totals).toMatchObject({ interactions: 5, calls: 6, errors: 1, sessions: 2, users: 1 });
    expect(o.totals.inputTokens).toBe(1200 + 1500 + 300 + 5000 + 400);
    expect(o.totals.costUsd).toBeGreaterThan(0);
    expect(o.totals.errorRate).toBeCloseTo(100 / 6, 5);
    expect(o.series.calls.reduce((a, [, v]) => a + (v ?? 0), 0)).toBe(6);
    expect(o.series.callsByModel.map((s) => s.model)).toContain('gpt-4o');
    expect(o.series.costByApp.map((s) => s.mlApp)).toContain('support-assistant');
    expect(o.topModels.map((m) => m.model)).toEqual(expect.arrayContaining(['gpt-4o', 'gpt-4o-mini', 'claude-3-5-haiku-20241022', 'text-embedding-3-small']));
    const flags = Object.fromEntries(o.flags.map((f) => [f.flag, f.count]));
    expect(flags.error).toBe(1);
    expect(flags.pii).toBe(1);
    expect(o.flagged.map((s) => s.spanId)).toEqual(expect.arrayContaining([ids.limitedSpan, ids.piiSpan]));
    expect(o.topTemplates.find((t) => t.name === 'support-answer')).toMatchObject({ version: '3', calls: 2 });
  });

  it('filters by app and compares with the previous window', async () => {
    const o = await h.api<LlmOverview>('POST', '/llm/overview', { ...range, filters: { mlApp: ['indexer'] } });
    expect(o.totals).toMatchObject({ calls: 1, interactions: 1, errors: 0, inputTokens: 5000 });
    expect(o.previous.calls).toBe(0);
  });

  it('searches interactions, calls and spans', async () => {
    const interactions = await search({ scope: 'interactions' });
    expect(interactions.total).toBe(5);
    const rag = interactions.rows.find((r) => r.traceId === ids.rag) as LlmTraceRow;
    expect(rag).toMatchObject({ rootSpanId: ids.ragRoot, mlApp: 'support-assistant', llmCalls: 2, spanCount: 5, sessionId: 'sess-1', env: 'prod' });
    expect(rag.models.sort()).toEqual(['gpt-4o', 'gpt-4o-mini']);

    const errors = await search({ scope: 'interactions', query: 'flag:error' });
    expect(errors.rows.map((r) => r.traceId)).toEqual([ids.limited]);

    const calls = await search({ scope: 'calls', sort: { field: 'cost', dir: 'desc' } });
    expect(calls.total).toBe(6);
    const costs = calls.rows.map((r) => (r as LlmSpanRow).costUsd ?? -1);
    expect([...costs].sort((a, b) => b - a)).toEqual(costs);

    const spans = await search({ scope: 'spans', query: 'kind:(tool OR retrieval)' });
    expect(spans.rows.map((r) => (r as LlmSpanRow).spanId).sort()).toEqual([ids.retrieval, ids.tool].sort());

    const models = await search({ scope: 'calls', query: 'model:gpt-4o* -status:error' });
    expect(models.rows.map((r) => (r as LlmSpanRow).spanId).sort()).toEqual([ids.chat1, ids.chat2, ids.followUpSpan].sort());

    const text = await search({ scope: 'interactions', query: 'refund' });
    expect(text.rows.map((r) => r.traceId)).toEqual([ids.pii]);

    // interaction search on span fields
    const byTool = await search({ scope: 'interactions', query: 'tool:lookup_order' });
    expect(byTool.rows.map((r) => r.traceId)).toEqual([ids.rag]);

    // user metadata (association properties, OpenInference metadata)
    const gold = await search({ scope: 'interactions', query: 'metadata.customer_tier:gold' });
    expect(gold.rows.map((r) => r.traceId)).toEqual([ids.pii]);
    const tiers = await search({ scope: 'calls', query: '@metadata.customer_tier:(gold OR silver)' });
    expect(tiers.rows.map((r) => (r as LlmSpanRow).spanId).sort()).toEqual([ids.piiSpan, ids.followUpSpan].sort());

    // "@" also names the fields, as in the APM search
    const atFields = await search({ scope: 'calls', query: '@cost:>0 @model:gpt-4o*' });
    expect(atFields.total).toBeGreaterThan(0);
    expect(atFields.rows).toEqual((await search({ scope: 'calls', query: 'cost:>0 model:gpt-4o*' })).rows);
    const atTool = await search({ scope: 'interactions', query: '@tool:lookup_order @ml_app:support-assistant' });
    expect(atTool.rows.map((r) => r.traceId)).toEqual([ids.rag]);

    const bad = await h.apiRaw('POST', '/llm/spans/search', { ...range, query: 'model:(' });
    expect(bad.statusCode).toBe(400);
  });

  it('returns facets', async () => {
    const f = await h.api<LlmFacetsResponse>('POST', '/llm/spans/facets', { ...range, scope: 'calls' });
    const models = Object.fromEntries((f.facets.model ?? []).map((v) => [v.value, v.count]));
    expect(models).toMatchObject({ 'gpt-4o': 2, 'gpt-4o-mini': 2 });
    expect((f.facets.provider ?? []).map((v) => v.value)).toEqual(expect.arrayContaining(['openai', 'anthropic']));
  });
});

describe('LLM API: interactions, sessions, templates and models', () => {
  it('returns the interaction tree with content', async () => {
    const d = await h.api<LlmTraceDetail>('GET', `/llm/traces/${ids.rag}`);
    expect(d.spans.map((s) => [s.spanId, s.depth])).toEqual([
      [ids.ragRoot, 0],
      [ids.retrieval, 1],
      [ids.chat1, 1],
      [ids.tool, 1],
      [ids.chat2, 1],
    ]);
    expect(d.apmSpans).toBe(5);
    expect(d.content[ids.retrieval]?.extra.documents?.[0]).toMatchObject({ id: 'kb-7', score: 0.91 });
    expect(d.content[ids.tool]?.output?.[0]?.parts[0]).toMatchObject({ type: 'tool_result' });
    expect(d.content[ids.chat2]?.output?.[0]?.parts[0]).toMatchObject({ type: 'text', text: 'Your order 1234 has shipped and arrives tomorrow.' });
    expect(d.trace.outputPreview).toBe('Your order 1234 has shipped and arrives tomorrow.');
    // OpenLLMetry's JSON-encoded entity input ({"args": [...]}) and string output ("...") read as plain text
    expect(d.content[ids.ragRoot]?.input?.[0]?.parts[0]).toEqual({ type: 'text', text: 'Where is my order 1234?' });
    expect(d.content[ids.ragRoot]?.output?.[0]?.parts[0]).toEqual({ type: 'text', text: 'Your order 1234 has shipped and arrives tomorrow.' });

    expect((await h.apiRaw('GET', `/llm/traces/${traceId()}`)).statusCode).toBe(404);
    expect((await h.apiRaw('GET', '/llm/traces/not-a-trace')).statusCode).toBe(400);
  });

  it('returns a single span with checks and content', async () => {
    const s = await h.api<LlmSpanLookup>('GET', `/llm/spans/${ids.pii}/${ids.piiSpan}`);
    expect(s.span.flags).toContain('pii');
    expect(s.span.checks.pii?.message).toMatch(/email/i);
    expect(s.content?.input?.[0]?.parts[0]).toMatchObject({ type: 'text' });
  });

  it('lists sessions and returns the conversation', async () => {
    const list = await h.api<{ rows: LlmSessionRow[]; total: number }>('POST', '/llm/sessions/search', range);
    expect(list.total).toBe(2);
    const s1 = list.rows.find((r) => r.sessionId === 'sess-1')!;
    expect(s1).toMatchObject({ interactions: 3, userId: 'user-42' });

    const d = await h.api<LlmSessionDetail>('GET', '/llm/sessions/sess-1');
    expect(d.turns.map((t) => t.traceId)).toEqual([ids.rag, ids.pii, ids.followUp]);
    expect(d.turns[0]).toMatchObject({ user: 'Where is my order 1234?', assistant: 'Your order 1234 has shipped and arrives tomorrow.' });
    expect(d.turns[2]!.assistant).toBe('Yes, until it ships.');
    expect((await h.apiRaw('GET', '/llm/sessions/nope')).statusCode).toBe(404);
  });

  it('groups prompt templates and models', async () => {
    const t = await h.api<{ step: number; templates: LlmTemplateStat[] }>('POST', '/llm/templates', range);
    const support = t.templates.find((x) => x.name === 'support-answer')!;
    expect(support).toMatchObject({ version: '3', calls: 2, mlApp: 'support-assistant' });
    expect(support.models.sort()).toEqual(['gpt-4o', 'gpt-4o-mini']);

    const m = await h.api<LlmModelsResponse>('POST', '/llm/models', range);
    const gpt4o = m.models.find((x) => x.model === 'gpt-4o')!;
    expect(gpt4o).toMatchObject({ calls: 2, errors: 1, provider: 'openai' });
    expect(gpt4o.price?.pattern).toBeTruthy();
    expect(m.models.find((x) => x.model === 'text-embedding-3-small')?.costUsd).toBeCloseTo((5000 * 0.02) / 1e6, 12);
  });
});

describe('LLM API: prices, settings and permissions', () => {
  it('manages prices', async () => {
    const { prices } = await h.api<{ prices: LlmModelPrice[] }>('GET', '/llm/prices');
    expect(prices.length).toBeGreaterThan(20);
    expect(prices.every((p) => p.isDefault)).toBe(true);

    const created = await h.api<LlmModelPrice>('POST', '/llm/prices', {
      provider: 'acme',
      pattern: 'acme-large*',
      inputPerMtok: 2,
      outputPerMtok: 8,
      notes: 'contract',
    });
    expect(created).toMatchObject({ provider: 'acme', pattern: 'acme-large*', isDefault: false });
    expect((await h.apiRaw('POST', '/llm/prices', { provider: 'acme', pattern: 'acme-large*', inputPerMtok: 1 })).statusCode).toBe(409);
    expect((await h.apiRaw('POST', '/llm/prices', { pattern: 'x', inputPerMtok: -1 })).statusCode).toBe(400);

    const match = await h.api<{ price: LlmModelPrice | null }>('POST', '/llm/prices/match', { model: 'acme-large-2', provider: 'acme' });
    expect(match.price?.id).toBe(created.id);
    const none = await h.api<{ price: LlmModelPrice | null }>('POST', '/llm/prices/match', { model: 'totally-unknown-model' });
    expect(none.price).toBeNull();

    const updated = await h.api<LlmModelPrice>('PUT', `/llm/prices/${created.id}`, {
      provider: 'acme',
      pattern: 'acme-large*',
      inputPerMtok: 3,
      outputPerMtok: 9,
    });
    expect(updated.inputPerMtok).toBe(3);
    expect((await h.apiRaw('DELETE', `/llm/prices/${created.id}`)).statusCode).toBe(204);
    expect((await h.apiRaw('DELETE', `/llm/prices/${created.id}`)).statusCode).toBe(404);

    const gpt = prices.find((p) => p.pattern === 'gpt-4o' && p.provider === null)!;
    await h.api('PUT', `/llm/prices/${gpt.id}`, { ...gpt, inputPerMtok: 100 });
    const restored = await h.api<{ restored: number; prices: LlmModelPrice[] }>('POST', '/llm/prices/restore-defaults', {});
    expect(restored.restored).toBeGreaterThan(20);
    expect(restored.prices.find((p) => p.id === gpt.id)).toMatchObject({ inputPerMtok: gpt.inputPerMtok, isDefault: true });
  });

  it('updates settings', async () => {
    const before = await h.api<LlmSettings>('GET', '/llm/settings');
    expect(before).toMatchObject({ captureContent: true, redactionMode: 'redact_secrets' });
    const after = await h.api<LlmSettings>('PUT', '/llm/settings', { redactionMode: 'redact_all', disabledChecks: ['slow'], maxContentBytes: 8192 });
    expect(after).toMatchObject({ captureContent: true, redactionMode: 'redact_all', disabledChecks: ['slow'], maxContentBytes: 8192 });
    expect((await h.apiRaw('PUT', '/llm/settings', { redactionMode: 'nope' })).statusCode).toBe(400);
    expect((await h.apiRaw('PUT', '/llm/settings', { maxContentBytes: 10 })).statusCode).toBe(400);
    await h.api('PUT', '/llm/settings', before);
  });

  it('enforces roles', async () => {
    const viewer = await h.addUser('Vera', 'viewer');
    expect((await h.apiRaw('POST', '/llm/overview', range, viewer.cookie)).statusCode).toBe(200);
    expect((await h.apiRaw('GET', `/llm/traces/${ids.rag}`, undefined, viewer.cookie)).statusCode).toBe(200);
    expect((await h.apiRaw('PUT', '/llm/settings', { captureContent: false }, viewer.cookie)).statusCode).toBe(403);
    expect((await h.apiRaw('POST', '/llm/prices', { pattern: 'x', inputPerMtok: 1 }, viewer.cookie)).statusCode).toBe(403);
    expect((await h.apiRaw('POST', '/llm/prices/restore-defaults', {}, viewer.cookie)).statusCode).toBe(403);
    expect((await h.apiRaw('POST', '/llm/overview', range, '')).statusCode).toBe(401);
    expect((await h.apiRaw('GET', '/llm/setup', undefined, '')).statusCode).toBe(401);
  });

  it('reports setup state', async () => {
    const s = await h.api<{ hasData: boolean; spans24h: number; otlpTracesUrl: string }>('GET', '/llm/setup');
    expect(s).toMatchObject({ hasData: true, otlpTracesUrl: 'http://opsvorn.test/v1/traces' });
    expect(s.spans24h).toBe(9);
  });
});

describe('LLM API: custom evaluations', () => {
  const post = (body: unknown, key?: string | null) =>
    h.send('POST', '/api/v1/llm/evaluations', JSON.stringify(body), { key, headers: { 'content-type': 'application/json' } });

  it('accepts evaluations with an ingest key and shows them with the interaction', async () => {
    const one = await post({ traceId: ids.rag, spanId: ids.chat2, label: 'faithfulness', metricType: 'score', value: 0.4 });
    expect(one.statusCode).toBe(200);
    expect(one.json()).toEqual({ accepted: 1, matched: 1 });

    const batch = await post({
      evaluations: [
        { traceId: ids.rag, spanId: ids.chat2, label: 'faithfulness', metricType: 'score', value: 0.9, timestamp: Date.now() + 1000 },
        { traceId: ids.rag, spanId: ids.chat2, label: 'helpful', metricType: 'boolean', value: true, tags: { judge: 'gpt-4o' } },
        { traceId: ids.pii, spanId: ids.piiSpan, label: 'tone', metricType: 'categorical', value: 'friendly' },
        { traceId: traceId(), spanId: spanId(), label: 'tone', metricType: 'categorical', value: 'curt' },
      ],
    });
    expect(batch.json()).toEqual({ accepted: 4, matched: 3 });

    const d = await h.api<LlmTraceDetail>('GET', `/llm/traces/${ids.rag}`);
    const evals = Object.fromEntries(d.evaluations.map((e) => [e.label, e]));
    expect(evals.faithfulness).toMatchObject({ spanId: ids.chat2, metricType: 'score', value: 0.9, source: 'Test key' });
    expect(evals.helpful).toMatchObject({ value: true, tags: { judge: 'gpt-4o' } });

    // an older value does not replace a newer one
    await post({ traceId: ids.rag, spanId: ids.chat2, label: 'faithfulness', metricType: 'score', value: 0.1, timestamp: Date.now() - 60_000 });
    const again = await h.api<LlmTraceDetail>('GET', `/llm/traces/${ids.rag}`);
    expect(again.evaluations.find((e) => e.label === 'faithfulness')?.value).toBe(0.9);

    const o = await h.api<LlmOverview>('POST', '/llm/overview', range);
    expect(o.evaluations.find((e) => e.label === 'faithfulness')).toMatchObject({ metricType: 'score', count: 1, avg: 0.9 });
    // evaluations of spans that were never ingested still count in the unfiltered summary
    expect(o.evaluations.find((e) => e.label === 'tone')?.top).toEqual([
      { value: 'curt', count: 1 },
      { value: 'friendly', count: 1 },
    ]);
    const filtered = await h.api<LlmOverview>('POST', '/llm/overview', { ...range, query: 'provider:anthropic' });
    expect(filtered.evaluations).toEqual([{ label: 'tone', metricType: 'categorical', count: 1, avg: null, top: [{ value: 'friendly', count: 1 }] }]);
  });

  it('validates evaluations and requires credentials', async () => {
    const base = { traceId: ids.rag, spanId: ids.chat2, label: 'x' };
    expect((await post({ ...base, metricType: 'score', value: 'high' })).statusCode).toBe(400);
    expect((await post({ ...base, metricType: 'boolean', value: 1 })).statusCode).toBe(400);
    expect((await post({ ...base, metricType: 'categorical', value: '' })).statusCode).toBe(400);
    expect((await post({ ...base, spanId: 'xyz', metricType: 'score', value: 1 })).statusCode).toBe(400);
    expect((await post({ ...base, metricType: 'score', value: 1, timestamp: 1000 })).statusCode).toBe(400);
    expect((await post({ evaluations: [] })).statusCode).toBe(400);
    expect((await post({ ...base, metricType: 'score', value: 1 }, null)).statusCode).toBe(401);
    expect((await post({ ...base, metricType: 'score', value: 1 }, 'vgi_wrong')).statusCode).toBe(401);
    // a signed-in responder may submit from the UI
    const res = await h.apiRaw('POST', '/llm/evaluations', { ...base, metricType: 'score', value: 1 });
    expect(res.statusCode).toBe(200);
  });
});
