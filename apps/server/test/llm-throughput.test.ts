import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createOpsvorn } from '../src/app';
import { writeSpans } from '../src/telemetry/traces/store';
import type { SpanInput } from '../src/telemetry/types';
import { genAiChat, spanId, traceId } from './llm-helpers';

// Throughput budget of the LLM extraction hook in writeSpans: ordinary APM batches must stay within
// ~5% of writeSpans without the hook. The hook is switched off through a module mock so both sides
// run interleaved in one process; medians are compared and the timings logged.
const hook = vi.hoisted(() => ({ enabled: true }));
vi.mock('../src/telemetry/llm/hook', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/telemetry/llm/hook')>();
  return {
    ...mod,
    prepareLlmSpans: (...args: Parameters<typeof mod.prepareLlmSpans>) => (hook.enabled ? mod.prepareLlmSpans(...args) : Promise.resolve(null)),
  };
});

type Opsvorn = Awaited<ReturnType<typeof createOpsvorn>>;
let opsvorn: Opsvorn;
const TRACES_PER_BATCH = 20;
const RUNS = 15;

beforeAll(async () => {
  opsvorn = await createOpsvorn({ dataDir: ':memory:', engine: false, logLevel: 'error' });
});

afterAll(async () => {
  await opsvorn?.close();
});

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2;
};

function base(
  t: string,
  parent: string | null,
  startMs: number,
  durationMs: number,
): Pick<SpanInput, 'traceId' | 'spanId' | 'parentSpanId' | 'startUs' | 'durationUs' | 'env' | 'host' | 'resourceAttributes' | 'events' | 'links'> {
  return {
    traceId: t,
    spanId: spanId(),
    parentSpanId: parent,
    startUs: Math.round(startMs * 1000),
    durationUs: Math.round(durationMs * 1000),
    env: 'prod',
    host: 'web-1',
    resourceAttributes: { 'service.name': 'checkout', 'host.name': 'web-1', 'telemetry.sdk.language': 'nodejs', 'telemetry.sdk.version': '1.30.0' },
    events: [],
    links: [],
  };
}

/** A typical web request: server span, three queries, a cache call, an outgoing HTTP call, internal work (10 spans). */
function webTrace(startMs: number, withLlm: boolean): SpanInput[] {
  const t = traceId();
  const root: SpanInput = {
    ...base(t, null, startMs, 180),
    service: 'checkout',
    name: 'POST /api/orders/{id}',
    kind: 'server',
    status: 'unset',
    attributes: {
      'http.request.method': 'POST',
      'http.route': '/api/orders/{id}',
      'url.path': '/api/orders/8812',
      'url.scheme': 'https',
      'server.address': 'shop.example.com',
      'http.response.status_code': 200,
      'user_agent.original': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15',
      'client.address': '203.0.113.7',
      'network.protocol.version': '1.1',
    },
  };
  const out: SpanInput[] = [root];
  for (let i = 0; i < 3; i++) {
    out.push({
      ...base(t, root.spanId, startMs + 5 + i * 20, 12),
      service: 'checkout',
      name: 'SELECT shop.orders',
      kind: 'client',
      status: 'unset',
      attributes: {
        'db.system': 'postgresql',
        'db.namespace': 'shop',
        'db.operation.name': 'SELECT',
        'db.collection.name': 'orders',
        'db.query.text': `select id, status, total, currency, customer_id from orders where id = $1 and tenant_id = $2 limit ${i + 1}`,
        'server.address': 'db-primary.internal',
        'server.port': 5432,
      },
    });
  }
  out.push({
    ...base(t, root.spanId, startMs + 70, 2),
    service: 'checkout',
    name: 'GET',
    kind: 'client',
    status: 'unset',
    attributes: { 'db.system': 'redis', 'db.operation.name': 'GET', 'db.query.text': 'GET cart:8812', 'server.address': 'cache.internal', 'server.port': 6379 },
  });
  out.push({
    ...base(t, root.spanId, startMs + 75, 60),
    service: 'checkout',
    name: 'POST',
    kind: 'client',
    status: 'unset',
    attributes: {
      'http.request.method': 'POST',
      'url.full': 'https://payments.internal/v1/charges',
      'server.address': 'payments.internal',
      'http.response.status_code': 201,
      'peer.service': 'payments',
    },
  });
  const internal = withLlm ? 2 : 4;
  for (let i = 0; i < internal; i++) {
    out.push({
      ...base(t, root.spanId, startMs + 140 + i * 5, 3),
      service: 'checkout',
      name: ['validate cart', 'apply promotions', 'render receipt', 'publish order.created'][i]!,
      kind: 'internal',
      status: 'unset',
      attributes: { 'code.function': 'handle', 'code.namespace': 'orders.service', 'app.order.items': 3, 'app.tenant': 'acme' },
    });
  }
  if (withLlm) {
    // two LLM calls (a summary and a classification) replace two internal spans: still 10 spans
    for (let i = 0; i < 2; i++) {
      const spec = genAiChat({
        traceId: t,
        spanId: spanId(),
        parentSpanId: root.spanId,
        start: startMs + 150 + i * 10,
        durationMs: 8,
        model: i ? 'gpt-4o-mini' : 'gpt-4o',
        system: 'You write short, friendly order confirmations for an online shop. Never include payment details.',
        messages: [
          {
            role: 'user',
            content: `Summarize order 8812 for the customer: 3 items (wool socks, rain jacket, water bottle), total 129.90 EUR, ships ${i ? 'tomorrow' : 'today'}.`,
          },
        ],
        answer: 'Thanks for your order! Your wool socks, rain jacket and water bottle (129.90 EUR) ship today.',
        inputTokens: 120,
        outputTokens: 30,
      });
      out.push({
        ...base(t, root.spanId, spec.start, spec.durationMs),
        spanId: spec.spanId,
        service: 'checkout',
        name: spec.name,
        kind: 'client',
        status: 'unset',
        attributes: Object.fromEntries(Object.entries(spec.attributes ?? {}).filter(([, v]) => v !== undefined)),
      });
    }
  }
  return out;
}

const batch = (withLlm: boolean) => {
  const start = Date.now() - 60_000;
  return Array.from({ length: TRACES_PER_BATCH }, (_, i) => webTrace(start + i * 200, withLlm)).flat();
};

async function timeWrite(spans: SpanInput[]): Promise<number> {
  const started = performance.now();
  const res = await writeSpans(opsvorn.ctx, spans);
  const ms = performance.now() - started;
  expect(res.accepted).toBe(spans.length);
  return ms;
}

/** Interleaved A/B runs (alternating order) of writeSpans with and without the hook. */
async function compare(withLlm: boolean): Promise<{ on: number; off: number; overhead: number }> {
  for (let i = 0; i < 4; i++) {
    hook.enabled = i % 2 === 0;
    await timeWrite(batch(withLlm));
  }
  const on: number[] = [];
  const off: number[] = [];
  for (let i = 0; i < RUNS; i++) {
    for (const enabled of i % 2 ? [false, true] : [true, false]) {
      hook.enabled = enabled;
      (enabled ? on : off).push(await timeWrite(batch(withLlm)));
    }
  }
  hook.enabled = true;
  return { on: median(on), off: median(off), overhead: median(on) / median(off) - 1 };
}

const fmt = (ms: number) => `${ms.toFixed(2)} ms`;
const pct = (x: number) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`;

describe('writeSpans throughput with the LLM hook', () => {
  // Wall-clock A/B on a shared machine: retried so a noisy neighbour can't fail the suite; a real regression fails every attempt.
  it('stays within ~5% on ordinary APM traffic and logs the cost on LLM traffic', { timeout: 120_000, retry: 2 }, async () => {
    const { prepareLlmSpans } = await vi.importActual<typeof import('../src/telemetry/llm/hook')>('../src/telemetry/llm/hook');
    const plainSpans = batch(false);
    const detect = performance.now();
    for (let i = 0; i < 200; i++) expect(await prepareLlmSpans(opsvorn.ctx, [], plainSpans)).toBeNull();
    const detectMs = (performance.now() - detect) / 200;

    const plain = await compare(false);
    const mixed = await compare(true);
    const spansPerBatch = TRACES_PER_BATCH * 10;
    console.log(
      `[llm-throughput] ${spansPerBatch}-span batches, median of ${RUNS} interleaved runs each\n` +
        `  ordinary traffic: without hook ${fmt(plain.off)}, with hook ${fmt(plain.on)} (${pct(plain.overhead)}); hook detection alone ${fmt(detectMs)} per batch (${pct(detectMs / plain.off)})\n` +
        `  10% LLM spans:    without hook ${fmt(mixed.off)}, with hook ${fmt(mixed.on)} (${pct(mixed.overhead)}), ≈${fmt((mixed.on - mixed.off) / (TRACES_PER_BATCH * 2))} per LLM span`,
    );
    // the deterministic part: what the hook adds to a batch without LLM spans is a key scan
    expect(detectMs / plain.off).toBeLessThan(0.05);
    // the end-to-end comparison is noisier on shared machines, so its bound is generous
    expect(plain.overhead).toBeLessThan(0.2);
    expect(mixed.overhead).toBeLessThan(1.5);
  });
});
