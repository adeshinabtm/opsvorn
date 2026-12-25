import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setTelemetryQueryOverride } from '../src/telemetry/query';
import { bootIntake, type Harness } from './intake-helpers';
import { genAiChat, openInferenceChat, openLlmetryChat, otlpTraces, spanId, traceId, type SpanSpec } from './llm-helpers';
import type { LlmModelPrice } from '../src/shared/llm';

let h: Harness;

beforeAll(async () => {
  h = await bootIntake();
});

afterAll(async () => {
  setTelemetryQueryOverride(null);
  await h?.close();
});

const NOW = Date.now() - 120_000;

async function ingest(spans: SpanSpec[], service = 'support-bot', resource: Record<string, unknown> = {}) {
  const res = await h.send('POST', '/v1/traces', JSON.stringify(otlpTraces(service, spans, resource)), { headers: { 'content-type': 'application/json' } });
  expect(res.statusCode).toBe(200);
  return res;
}

async function q<T = Record<string, any>>(statement: ReturnType<typeof sql>): Promise<T[]> {
  const res = (await h.opsvorn.ctx.db.execute(statement)) as unknown as { rows: T[] };
  return res.rows;
}

describe('LLM ingest', () => {
  it('extracts an OpenTelemetry GenAI chat span', async () => {
    const t = traceId();
    const s = spanId();
    await ingest([
      genAiChat({
        traceId: t,
        spanId: s,
        start: NOW,
        durationMs: 1200,
        model: 'gpt-4o-mini',
        responseModel: 'gpt-4o-mini-2024-07-18',
        system: 'You are a helpful support assistant.',
        messages: [{ role: 'user', content: 'How do I reset my password?' }],
        answer: 'Open Settings → Security and click "Reset password".',
        inputTokens: 1000,
        outputTokens: 200,
      }),
    ]);
    const [row] = await q(sql`select * from llm_spans where trace_id = ${t}`);
    expect(row).toMatchObject({
      span_id: s,
      kind: 'llm',
      convention: 'otel',
      provider: 'openai',
      model: 'gpt-4o-mini-2024-07-18',
      input_tokens: 1000,
      output_tokens: 200,
      total_tokens: 1200,
      cost_source: 'price',
      status: 'ok',
      ml_app: 'support-bot',
      input_preview: 'How do I reset my password?',
      output_preview: 'Open Settings → Security and click "Reset password".',
    });
    expect(row.cost_usd).toBeCloseTo((1000 * 0.15 + 200 * 0.6) / 1e6, 10);
    const [trace] = await q(sql`select * from llm_traces where trace_id = ${t}`);
    expect(trace).toMatchObject({ root_span_id: s, llm_calls: 1, span_count: 1, error_count: 0, models: ['gpt-4o-mini-2024-07-18'] });
    const [content] = await q(sql`select * from llm_span_content where trace_id = ${t}`);
    expect(content.input).toEqual([
      { role: 'system', parts: [{ type: 'text', text: 'You are a helpful support assistant.' }] },
      { role: 'user', parts: [{ type: 'text', text: 'How do I reset my password?' }] },
    ]);
  });

  it('stores text with an emoji cut by the preview and NUL characters', async () => {
    const t = traceId();
    const answer = `${'a'.repeat(298)}😀 done`;
    await ingest([
      genAiChat({
        traceId: t,
        spanId: spanId(),
        start: NOW,
        durationMs: 100,
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'nul\u0000here' }],
        answer,
        inputTokens: 1,
        outputTokens: 1,
      }),
    ]);
    const [row] = await q(
      sql`select s.input_preview, s.output_preview, c.input, c.output from llm_spans s join llm_span_content c using (trace_id, span_id) where s.trace_id = ${t}`,
    );
    expect(row.output_preview).toBe(`${'a'.repeat(298)}\ufffd…`);
    expect(row.output[0].parts[0].text).toBe(answer);
    expect(row.input_preview).toBe('nulhere');
    const [trace] = await q(sql`select output_preview from llm_traces where trace_id = ${t}`);
    expect(trace.output_preview).toBe(row.output_preview);
  });

  it('extracts OpenLLMetry and OpenInference spans', async () => {
    const t = traceId();
    const a = spanId();
    const b = spanId();
    await ingest([
      openLlmetryChat({
        traceId: t,
        spanId: a,
        start: NOW,
        durationMs: 800,
        provider: 'anthropic',
        model: 'claude-3-5-haiku-20241022',
        messages: [{ role: 'user', content: 'hi' }],
        answer: 'hello',
        inputTokens: 10,
        outputTokens: 5,
      }),
      openInferenceChat({
        traceId: t,
        spanId: b,
        start: NOW + 900,
        durationMs: 300,
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'again' }],
        answer: 'sure',
        inputTokens: 20,
        outputTokens: 4,
      }),
    ]);
    const rows = await q(
      sql`select span_id, convention, provider, model, input_tokens, output_tokens from llm_spans where trace_id = ${t} order by start_time`,
    );
    expect(rows).toEqual([
      { span_id: a, convention: 'openllmetry', provider: 'anthropic', model: 'claude-3-5-haiku-20241022', input_tokens: 10, output_tokens: 5 },
      { span_id: b, convention: 'openinference', provider: 'openai', model: 'gpt-4o', input_tokens: 20, output_tokens: 4 },
    ]);
    const [trace] = await q(sql`select llm_calls, span_count, input_preview, output_preview from llm_traces where trace_id = ${t}`);
    expect(trace).toEqual({ llm_calls: 2, span_count: 2, input_preview: 'hi', output_preview: 'sure' });
  });

  it('reads older GenAI events and the Vercel AI SDK', async () => {
    const t = traceId();
    const [a, b, c] = [spanId(), spanId(), spanId()];
    await ingest([
      {
        traceId: t,
        spanId: a,
        name: 'chat gpt-4o-mini',
        kind: 3,
        start: NOW,
        durationMs: 500,
        attributes: {
          'gen_ai.system': 'openai',
          'gen_ai.operation.name': 'chat',
          'gen_ai.request.model': 'gpt-4o-mini',
          'gen_ai.usage.prompt_tokens': 50,
          'gen_ai.usage.completion_tokens': 10,
          'gen_ai.request.temperature': 0.3,
          'gen_ai.request.max_tokens': 256,
        },
        events: [
          {
            name: 'gen_ai.content.prompt',
            attributes: {
              'gen_ai.prompt': JSON.stringify([
                { role: 'system', content: 'Be brief.' },
                { role: 'user', content: 'Capital of France?' },
              ]),
            },
          },
          { name: 'gen_ai.content.completion', attributes: { 'gen_ai.completion': JSON.stringify([{ role: 'assistant', content: 'Paris.' }]) } },
        ],
      },
      {
        traceId: t,
        spanId: b,
        name: 'chat gpt-4o-mini',
        kind: 3,
        start: NOW + 600,
        durationMs: 400,
        attributes: {
          'gen_ai.provider.name': 'azure.ai.openai',
          'gen_ai.operation.name': 'chat',
          'gen_ai.request.model': 'gpt-4o-mini',
          'gen_ai.usage.input_tokens': 30,
          'gen_ai.usage.output_tokens': 8,
        },
        events: [
          { name: 'gen_ai.user.message', attributes: { 'gen_ai.event.content': JSON.stringify({ role: 'user', content: 'And of Italy?' }) } },
          { name: 'gen_ai.choice', attributes: { index: 0, finish_reason: 'stop', message: JSON.stringify({ content: 'Rome.' }) } },
        ],
      },
      {
        traceId: t,
        spanId: c,
        name: 'ai.generateText.doGenerate',
        kind: 3,
        start: NOW + 1100,
        durationMs: 700,
        attributes: {
          'operation.name': 'ai.generateText.doGenerate',
          'ai.operationId': 'ai.generateText.doGenerate',
          'ai.model.id': 'claude-3-5-haiku-20241022',
          'ai.model.provider': 'anthropic.messages',
          'gen_ai.system': 'anthropic.messages',
          'gen_ai.request.model': 'claude-3-5-haiku-20241022',
          'ai.prompt.messages': JSON.stringify([{ role: 'user', content: [{ type: 'text', text: 'And of Spain?' }] }]),
          'ai.response.text': 'Madrid.',
          'ai.response.finishReason': 'stop',
          'ai.usage.promptTokens': 12,
          'ai.usage.completionTokens': 3,
          'ai.response.msToFirstChunk': 120,
          'ai.telemetry.metadata.sessionId': 'geo-1',
          'ai.telemetry.metadata.plan': 'pro',
        },
      },
    ]);
    const rows = await q(
      sql`select provider, model, input_tokens, output_tokens, input_preview, output_preview, params, ttft_ms, session_id, finish_reason from llm_spans where trace_id = ${t} order by start_time`,
    );
    expect(rows[0]).toMatchObject({
      provider: 'openai',
      model: 'gpt-4o-mini',
      input_tokens: 50,
      output_tokens: 10,
      input_preview: 'Capital of France?',
      output_preview: 'Paris.',
    });
    expect(rows[0].params).toMatchObject({ temperature: 0.3, max_tokens: 256 });
    expect(rows[1]).toMatchObject({ provider: 'azure.ai.openai', input_preview: 'And of Italy?', output_preview: 'Rome.', finish_reason: 'stop' });
    // the session id is already the span's session, so only the rest is metadata
    expect(rows[2].params.metadata).toEqual({ plan: 'pro' });
    expect(rows[2]).toMatchObject({
      provider: 'anthropic',
      model: 'claude-3-5-haiku-20241022',
      input_tokens: 12,
      output_tokens: 3,
      input_preview: 'And of Spain?',
      output_preview: 'Madrid.',
      ttft_ms: 120,
      session_id: 'geo-1',
    });
  });

  it('extracts agents, tools, embeddings and rerankers', async () => {
    const t = traceId();
    const [agent, chat, embed, rerank] = [spanId(), spanId(), spanId(), spanId()];
    await ingest([
      {
        traceId: t,
        spanId: agent,
        name: 'invoke_agent travel',
        start: NOW,
        durationMs: 3000,
        attributes: { 'gen_ai.operation.name': 'invoke_agent', 'gen_ai.agent.name': 'travel', 'gen_ai.agent.id': 'ag-1' },
      },
      {
        traceId: t,
        spanId: chat,
        parentSpanId: agent,
        name: 'chat gpt-4o',
        kind: 3,
        start: NOW + 100,
        durationMs: 900,
        attributes: {
          'gen_ai.operation.name': 'chat',
          'gen_ai.provider.name': 'openai',
          'gen_ai.request.model': 'gpt-4o',
          'gen_ai.usage.input_tokens': 400,
          'gen_ai.usage.output_tokens': 30,
          'gen_ai.tool.definitions': JSON.stringify([{ type: 'function', name: 'book_flight', description: 'Books a flight', parameters: { type: 'object' } }]),
          'gen_ai.input.messages': JSON.stringify([{ role: 'user', parts: [{ type: 'text', content: 'Book me a flight to Lisbon' }] }]),
          'gen_ai.output.messages': JSON.stringify([
            { role: 'assistant', parts: [{ type: 'tool_call', id: 'call_9', name: 'book_flight', arguments: { to: 'LIS' } }], finish_reason: 'tool_call' },
          ]),
        },
      },
      {
        traceId: t,
        spanId: embed,
        parentSpanId: agent,
        name: 'embed',
        start: NOW + 1100,
        durationMs: 50,
        attributes: {
          'openinference.span.kind': 'EMBEDDING',
          'embedding.model_name': 'text-embedding-3-large',
          'embedding.embeddings.0.embedding.text': 'Lisbon hotels',
          'llm.token_count.total': 3,
        },
      },
      {
        traceId: t,
        spanId: rerank,
        parentSpanId: agent,
        name: 'rerank',
        start: NOW + 1200,
        durationMs: 80,
        attributes: {
          'openinference.span.kind': 'RERANKER',
          'reranker.model_name': 'rerank-english-v3.0',
          'reranker.query': 'Lisbon hotels',
          'reranker.top_k': 1,
          'reranker.input_documents.0.document.content': 'Hotel A',
          'reranker.input_documents.1.document.content': 'Hotel B',
          'reranker.output_documents.0.document.content': 'Hotel B',
          'reranker.output_documents.0.document.score': 0.8,
        },
      },
    ]);
    const rows = await q(sql`select span_id, kind, model, input_tokens, params from llm_spans where trace_id = ${t} order by start_time`);
    expect(rows.map((r) => [r.span_id, r.kind])).toEqual([
      [agent, 'agent'],
      [chat, 'llm'],
      [embed, 'embedding'],
      [rerank, 'reranker'],
    ]);
    expect(rows[0].params).toMatchObject({ agent: 'travel', agent_id: 'ag-1' });
    expect(rows[2]).toMatchObject({ model: 'text-embedding-3-large', input_tokens: 3 });
    expect(rows[3].params).toMatchObject({ top_k: 1, input_documents: 2 });
    const content = await q(sql`select span_id, output, extra from llm_span_content where trace_id = ${t}`);
    const byId = Object.fromEntries(content.map((r) => [r.span_id, r]));
    expect(byId[chat].output[0].parts[0]).toMatchObject({ type: 'tool_call', id: 'call_9', name: 'book_flight' });
    expect(byId[chat].extra.tools[0]).toMatchObject({ name: 'book_flight', description: 'Books a flight' });
    expect(byId[rerank].extra.documents).toEqual([expect.objectContaining({ content: 'Hotel B', score: 0.8 })]);
    const [trace] = await q(sql`select root_span_id, name, kind, llm_calls, span_count from llm_traces where trace_id = ${t}`);
    expect(trace).toEqual({ root_span_id: agent, name: 'travel', kind: 'agent', llm_calls: 2, span_count: 4 });
  });

  it('prices calls: custom prices, then reported cost, then defaults; cached tokens at the cached rate', async () => {
    const t = traceId();
    const ids = [spanId(), spanId(), spanId(), spanId()];
    const call = (i: number, model: string, extra: Record<string, unknown> = {}, cacheReadTokens?: number) =>
      genAiChat({
        traceId: t,
        spanId: ids[i],
        start: NOW + i * 1000,
        durationMs: 100,
        model,
        messages: [{ role: 'user', content: `q${i}` }],
        answer: 'a',
        inputTokens: 1000,
        outputTokens: 100,
        cacheReadTokens,
        extra,
      });
    await ingest([
      call(0, 'gpt-4o-mini', {}, 800),
      call(1, 'my-finetune-v1', { 'gen_ai.usage.cost': 0.0123 }),
      call(2, 'gpt-4o', { 'gen_ai.usage.cost': 0.5 }),
      call(3, 'mystery-model'),
      // a failed call without usage has no cost, but it is not missing a price either
      genAiChat({
        traceId: t,
        spanId: spanId(),
        start: NOW + 5000,
        durationMs: 100,
        model: 'mystery-model',
        messages: [{ role: 'user', content: 'q' }],
        error: 'RateLimitError',
      }),
    ]);
    const rows = await q(sql`select span_id, cost_usd, cost_source, price_id from llm_spans where trace_id = ${t} order by start_time`);
    expect(rows[0].cost_usd).toBeCloseTo((200 * 0.15 + 800 * 0.075 + 100 * 0.6) / 1e6, 12);
    expect(rows[1]).toMatchObject({ cost_usd: 0.0123, cost_source: 'reported', price_id: null });
    // a reported cost beats the editable defaults
    expect(rows[2]).toMatchObject({ cost_usd: 0.5, cost_source: 'reported' });
    expect(rows[3]).toMatchObject({ cost_usd: null, cost_source: null });

    // a custom price beats the reported cost
    const custom = await h.api<LlmModelPrice>('POST', '/llm/prices', { provider: 'openai', pattern: 'gpt-4o', inputPerMtok: 1, outputPerMtok: 2 });
    const t2 = traceId();
    const s2 = spanId();
    await ingest([
      genAiChat({
        traceId: t2,
        spanId: s2,
        start: NOW,
        durationMs: 100,
        model: 'gpt-4o-2024-08-06',
        messages: [{ role: 'user', content: 'x' }],
        answer: 'y',
        inputTokens: 1000,
        outputTokens: 1000,
        extra: { 'gen_ai.usage.cost': 0.5 },
      }),
    ]);
    const [row] = await q(sql`select cost_usd, cost_source, price_id from llm_spans where trace_id = ${t2}`);
    expect(row).toMatchObject({ cost_source: 'price', price_id: custom.id });
    expect(row.cost_usd).toBeCloseTo(0.003, 12);
    const [trace] = await q(sql`select cost_usd, unpriced_calls from llm_traces where trace_id = ${t}`);
    expect(trace.unpriced_calls).toBe(1);
  });

  it('adds Anthropic-style cache counts to the input tokens and to a reported total', async () => {
    const t = traceId();
    // the reported total (input + output = 70) leaves out the 1000 cached tokens
    await ingest([
      openInferenceChat({
        traceId: t,
        spanId: spanId(),
        start: NOW,
        durationMs: 300,
        provider: 'anthropic',
        model: 'claude-haiku-4-5-20251001',
        messages: [{ role: 'user', content: 'hi' }],
        answer: 'hello',
        inputTokens: 50,
        outputTokens: 20,
        cacheReadTokens: 1000,
      }),
    ]);
    const [row] = await q(sql`select input_tokens, output_tokens, cache_read_tokens, total_tokens from llm_spans where trace_id = ${t}`);
    expect(row).toEqual({ input_tokens: 1050, output_tokens: 20, cache_read_tokens: 1000, total_tokens: 1070 });
    const [trace] = await q(sql`select input_tokens::int as input_tokens, total_tokens::int as total_tokens from llm_traces where trace_id = ${t}`);
    expect(trace).toEqual({ input_tokens: 1050, total_tokens: 1070 });
  });
});
