// The Event Hubs forwarder (deploy/azure/forwarder, a plain-JS Azure Function) with a fake Functions
// context: batching into gzipped requests, retries with backoff, Retry-After, 413 splitting, drops,
// configuration errors, no resending after a retried invocation, and delivery into a real Opsvorn.
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import { gunzipSync } from 'node:zlib';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { bootIntake, type Harness } from './intake-helpers';
import { stores } from './intake-stores';

vi.mock('../src/telemetry/logs/store', async (orig) => ({ ...(await orig<object>()), ...(await import('./intake-stores')).logsStore }));
vi.mock('../src/telemetry/traces/store', async (orig) => ({ ...(await orig<object>()), ...(await import('./intake-stores')).tracesStore }));

interface Totals {
  events: number;
  empty: number;
  requests: number;
  accepted: number;
  rejected: number;
  dropped: number;
  skipped: number;
}
type Forward = (context: unknown, events: unknown) => Promise<Totals>;
interface ForwarderModule {
  run(context: unknown, events: unknown): Promise<void>;
  createForwarder(options?: Record<string, unknown>): Forward;
  eventText(event: unknown): string;
  packLines(lines: string[], maxBytes: number): string[][];
  logsUrl(endpoint: string): string;
}
const forwarder = createRequire(import.meta.url)('../../../deploy/azure/forwarder/OpsvornForwarder/index.js') as ForwarderModule;
const functionJson = JSON.parse(readFileSync(new URL('../../../deploy/azure/forwarder/OpsvornForwarder/function.json', import.meta.url), 'utf8'));

const R = JSON.parse(readFileSync(new URL('./fixtures/azure/records.json', import.meta.url), 'utf8')) as Record<string, Record<string, unknown>>;
const ENV = { OPSVORN_ENDPOINT: 'https://opsvorn.example.com/', OPSVORN_INGEST_KEY: 'vgi_forwarder_test' };

/** A Functions v3 context: `context.log` with `.warn`/`.error`, and the batch binding data. */
function fakeContext(events = 0) {
  const lines: { level: string; msg: string }[] = [];
  const at = (level: string) => (msg: string) => lines.push({ level, msg });
  const log = Object.assign(at('info'), { info: at('info'), warn: at('warn'), error: at('error'), verbose: at('verbose') });
  const bindingData = { sequenceNumberArray: Array.from({ length: events }, (_, i) => i), enqueuedTimeUtcArray: Array.from({ length: events }, () => new Date().toISOString()) };
  return { context: { invocationId: 'inv-1', bindingData, log }, lines, at: (level: string) => lines.filter((l) => l.level === level).map((l) => l.msg) };
}

interface Sent {
  url: string;
  headers: Record<string, string>;
  lines: string[];
}
type Answer = { status: number; body?: unknown; headers?: Record<string, string> } | Error;

/** A fetch that records the (gunzipped) requests and answers with `answer(sent, n)`. */
function fakeFetch(answer: (sent: Sent, n: number) => Answer) {
  const sent: Sent[] = [];
  const fetch = async (url: string, init: { headers: Record<string, string>; body: Buffer }) => {
    const request = { url, headers: init.headers, lines: gunzipSync(init.body).toString('utf8').split('\n') };
    sent.push(request);
    const a = answer(request, sent.length);
    if (a instanceof Error) throw a;
    const text = a.body === undefined ? null : typeof a.body === 'string' ? a.body : JSON.stringify(a.body);
    return new Response(text, { status: a.status, headers: a.headers });
  };
  return { fetch, sent };
}

const accepted = (s: Sent): Answer => ({ status: 200, body: { received: s.lines.length, accepted: s.lines.length, rejected: 0, errors: [] } });

/** A clock that sleeps instantly and records the delays. */
function fakeClock() {
  let t = Date.parse('2026-12-11T12:00:00Z');
  const delays: number[] = [];
  return { now: () => t, sleep: async (ms: number) => void (delays.push(ms), (t += ms)), delays };
}

const envelope = (...names: string[]) => JSON.stringify({ records: names.map((n) => R[n]) });

describe('forwarder logic', () => {
  it('declares a batched Event Hub trigger whose entry point exists', () => {
    expect(functionJson.bindings[0]).toMatchObject({ type: 'eventHubTrigger', direction: 'in', cardinality: 'many', dataType: 'string', connection: 'EventHubConnection' });
    expect(typeof (forwarder as unknown as Record<string, unknown>)[functionJson.entryPoint]).toBe('function');
    expect(functionJson.retry).toMatchObject({ strategy: 'exponentialBackoff', maxRetryCount: -1 });
  });

  it('ships the current function in the compiled ARM template (rebuild main.json with bicep build otherwise)', () => {
    const read = (path: string) => readFileSync(new URL(`../../../deploy/azure/${path}`, import.meta.url), 'utf8');
    const variables = JSON.parse(read('bicep/main.json')).variables as Record<string, unknown>;
    const embedded = Object.keys(variables).filter((k) => k.startsWith('$fxv#')).map((k) => variables[k]);
    expect(embedded).toEqual([functionJson, read('forwarder/OpsvornForwarder/index.js')]);
  });

  it('turns events into lines and packs them into requests of at most maxRequestBytes', () => {
    const obj = { records: [{ time: 't' }] };
    expect(forwarder.eventText(' {"records":[]} \n')).toBe('{"records":[]}');
    expect(forwarder.eventText(Buffer.from('{"a":1}'))).toBe('{"a":1}');
    expect(forwarder.eventText(new TextEncoder().encode('{"b":2}'))).toBe('{"b":2}');
    expect(forwarder.eventText(obj)).toBe(JSON.stringify(obj));
    expect([null, undefined, '', '  ', 42].map((e) => forwarder.eventText(e))).toEqual(['', '', '', '', '']);
    const line = (n: number) => 'x'.repeat(n);
    expect(forwarder.packLines([line(40), line(40), line(40), line(200), line(10)], 100).map((c) => c.map((l) => l.length))).toEqual([[40, 40], [40], [200], [10]]);
    expect(forwarder.packLines([], 100)).toEqual([]);
  });

  it('normalizes OPSVORN_ENDPOINT', () => {
    expect(forwarder.logsUrl('https://opsvorn.example.com')).toBe('https://opsvorn.example.com/azure/logs');
    expect(forwarder.logsUrl(' https://example.com/opsvorn/ ')).toBe('https://example.com/opsvorn/azure/logs');
    expect(forwarder.logsUrl('http://10.0.0.4:3000/azure/logs')).toBe('http://10.0.0.4:3000/azure/logs');
    expect(() => forwarder.logsUrl('opsvorn.example.com')).toThrow(/not a URL/);
    expect(() => forwarder.logsUrl('ftp://opsvorn.example.com')).toThrow(/http\(s\)/);
  });

  it('posts gzipped batches with the key and logs what Opsvorn accepted', async () => {
    const { fetch, sent } = fakeFetch((s) => (s.lines.some((l) => l.includes('Bad')) ? { status: 200, body: { received: 2, accepted: 1, rejected: 1, errors: ['record 2: no time'] } } : accepted(s)));
    const clock = fakeClock();
    const forward = forwarder.createForwarder({ fetch, ...clock, env: ENV, maxRequestBytes: 2 * envelope('app_service_http').length + 10 });
    const events = [envelope('app_service_http'), Buffer.from(envelope('app_service_http')), JSON.parse(envelope('key_vault')), '', null, envelope('kube_audit'), '{"records":[{"Bad":1},{}]}'];
    const { context, at } = fakeContext(events.length);
    const totals = await forward(context, events);

    // 612 + 612 bytes fit in 1232; key_vault (889) and kube_audit (1035) don't fit together, the 27-byte line does.
    expect(sent.map((s) => s.lines.length)).toEqual([2, 1, 2]);
    for (const s of sent) {
      expect(s.url).toBe('https://opsvorn.example.com/azure/logs');
      expect(s.headers).toMatchObject({ authorization: 'Bearer vgi_forwarder_test', 'content-encoding': 'gzip', 'content-type': 'application/json' });
      expect(s.headers['user-agent']).toMatch(/^opsvorn-azure-forwarder\//);
    }
    expect(sent.flatMap((s) => s.lines)).toEqual([envelope('app_service_http'), envelope('app_service_http'), envelope('key_vault'), envelope('kube_audit'), '{"records":[{"Bad":1},{}]}']);
    expect(totals).toEqual({ events: 5, empty: 2, requests: 3, accepted: 4, rejected: 1, dropped: 0, skipped: 0 });
    expect(at('warn')).toEqual(['Opsvorn forwarder: Opsvorn rejected 1 record: record 2: no time']);
    expect(at('info')).toEqual(['Opsvorn forwarder: 5 events in 3 requests, 4 records accepted, 1 rejected']);
    expect(clock.delays).toEqual([]);
  });

  it('retries 503, 429, 408 and network errors with backoff and Retry-After, then gives up', async () => {
    const script: Answer[] = [
      { status: 503, body: { error: 'The log store is busy' } },
      { status: 429, body: 'slow down', headers: { 'retry-after': '7' } },
      { status: 408 },
      new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED 10.0.0.4:443') }),
    ];
    const { fetch, sent } = fakeFetch((s, n) => script[n - 1] ?? accepted(s));
    const clock = fakeClock();
    const forward = forwarder.createForwarder({ fetch, ...clock, env: ENV, random: () => 0.5 });
    const { context, at } = fakeContext(1);
    expect(await forward(context, [envelope('app_service_console')])).toMatchObject({ requests: 1, accepted: 1 });
    expect(sent).toHaveLength(5);
    // Backoff 1, 2, 4, 8 s with ±25% jitter (0.75 × at random 0.5); Retry-After wins.
    expect(clock.delays).toEqual([750, 7000, 3000, 6000]);
    expect(at('warn')).toEqual([
      'Opsvorn forwarder: Opsvorn answered 503 (The log store is busy); retrying in 0.8 s',
      'Opsvorn forwarder: Opsvorn answered 429 (slow down); retrying in 7.0 s',
      'Opsvorn forwarder: Opsvorn answered 408; retrying in 3.0 s',
      'Opsvorn forwarder: Opsvorn is unreachable (connect ECONNREFUSED 10.0.0.4:443); retrying in 6.0 s',
    ]);

    // Every attempt fails: the invocation fails so the trigger's retry policy redelivers the batch.
    const down = fakeFetch(() => ({ status: 502 }));
    const failing = forwarder.createForwarder({ fetch: down.fetch, ...fakeClock(), env: ENV, maxAttempts: 3 });
    await expect(failing(fakeContext().context, [envelope('app_service_console')])).rejects.toThrow('Opsvorn answered 502; gave up after 3 attempts');
    expect(down.sent).toHaveLength(3);

    // A Retry-After beyond the invocation's time budget fails at once.
    const busy = fakeFetch(() => ({ status: 503, headers: { 'retry-after': '60' } }));
    const budget = forwarder.createForwarder({ fetch: busy.fetch, ...fakeClock(), env: ENV, budgetMs: 30_000 });
    await expect(budget(fakeContext().context, [envelope('app_service_console')])).rejects.toThrow(/gave up after 1 attempt \(/);
    expect(busy.sent).toHaveLength(1);
  });

  it('splits requests Opsvorn finds too large, drops what it rejects and stops on configuration errors', async () => {
    const big = fakeFetch((s) => (s.lines.length > 2 ? { status: 413, body: { error: 'Decompressed body exceeds 64 MB' } } : s.lines[0]!.includes('nsg') ? { status: 413 } : accepted(s)));
    const forward = forwarder.createForwarder({ fetch: big.fetch, ...fakeClock(), env: ENV });
    const { context, at } = fakeContext();
    const events = ['{"a":1}', '{"b":2}', '{"c":3}', '{"d":4}', '{"e":5}'];
    expect(await forward(context, events)).toMatchObject({ requests: 3, accepted: 5, dropped: 0 });
    expect(big.sent.map((s) => s.lines.length)).toEqual([5, 3, 2, 1, 2]);

    const single = fakeContext();
    expect(await forward(single.context, ['{"nsg":"a flow log larger than the server accepts"}'])).toMatchObject({ requests: 0, dropped: 1 });
    expect(single.at('error')[0]).toMatch(/^Opsvorn forwarder: dropped an event of \d+ bytes: Opsvorn answered 413$/);

    const bad = fakeFetch((s, n) => (n === 1 ? { status: 400, body: { error: 'Invalid JSON body: Unexpected token' } } : accepted(s)));
    const rejecting = forwarder.createForwarder({ fetch: bad.fetch, ...fakeClock(), env: ENV, maxRequestBytes: 10 });
    const r = fakeContext();
    expect(await rejecting(r.context, ['{"x":1', '{"y":2}'])).toMatchObject({ requests: 1, accepted: 1, dropped: 1 });
    expect(r.at('error')).toEqual(['Opsvorn forwarder: dropped 1 event: Opsvorn answered 400 (Invalid JSON body: Unexpected token)']);

    for (const [status, hint] of [
      [401, /Opsvorn answered 401 \(Invalid ingest key\): check OPSVORN_INGEST_KEY/],
      [404, /Opsvorn answered 404: check OPSVORN_ENDPOINT/],
    ] as const) {
      const denied = fakeFetch(() => (status === 401 ? { status, body: { error: 'Invalid ingest key' } } : { status }));
      const f = forwarder.createForwarder({ fetch: denied.fetch, ...fakeClock(), env: ENV });
      await expect(f(fakeContext().context, ['{"a":1}'])).rejects.toThrow(hint);
      expect(denied.sent).toHaveLength(1);
    }

    const unset = forwarder.createForwarder({ fetch: big.fetch, env: { OPSVORN_INGEST_KEY: 'k' } });
    await expect(unset(fakeContext().context, ['{}'])).rejects.toThrow(/OPSVORN_ENDPOINT is not set/);
    const noKey = forwarder.createForwarder({ fetch: big.fetch, env: { OPSVORN_ENDPOINT: 'https://v.example.com' } });
    await expect(noKey(fakeContext().context, ['{}'])).rejects.toThrow(/OPSVORN_INGEST_KEY is not set/);
  });

  it('does not resend the requests that got through when the trigger retries a failed batch', async () => {
    let down = true;
    const { fetch, sent } = fakeFetch((s) => (down && s.lines[0] === '{"n":2}' ? { status: 500 } : accepted(s)));
    const forward = forwarder.createForwarder({ fetch, ...fakeClock(), env: ENV, maxRequestBytes: 10, maxAttempts: 2 });
    const events = ['{"n":1}', '{"n":2}', '{"n":3}'];
    await expect(forward(fakeContext().context, events)).rejects.toThrow(/500; gave up after 2 attempts/);
    expect(sent.map((s) => s.lines[0])).toEqual(['{"n":1}', '{"n":2}', '{"n":2}']);

    down = false;
    const retry = fakeContext();
    expect(await forward(retry.context, events)).toMatchObject({ requests: 2, skipped: 1 });
    expect(sent.slice(3).map((s) => s.lines[0])).toEqual(['{"n":2}', '{"n":3}']);
    expect(retry.at('info')).toEqual(['Opsvorn forwarder: 3 events in 2 requests, 2 records accepted, 0 rejected, 1 events already delivered']);
  });
});

describe('forwarder → Opsvorn', () => {
  let h: Harness;
  const saved = { ...process.env };

  beforeAll(async () => {
    h = await bootIntake();
    await h.opsvorn.app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = h.opsvorn.app.server.address() as AddressInfo;
    process.env.OPSVORN_ENDPOINT = `http://127.0.0.1:${port}`;
    process.env.OPSVORN_INGEST_KEY = h.key;
  });

  afterAll(async () => {
    process.env = saved;
    await h?.close();
  });

  beforeEach(() => stores.reset());

  it('delivers an Event Hubs batch through the function entry point', async () => {
    const now = new Date().toISOString();
    const fresh = (name: string) => ({ ...R[name], ...('TimeGenerated' in R[name]! ? { TimeGenerated: now } : { time: now }) });
    const events = [
      JSON.stringify({ records: [fresh('app_service_http'), fresh('app_requests'), fresh('app_dependencies_sql')] }),
      Buffer.from(JSON.stringify({ records: [fresh('container_log_v2'), fresh('key_vault')] })),
      { records: [fresh('function_app')] },
    ];
    const { context, at } = fakeContext(events.length);
    await forwarder.run(context, events);
    expect(at('error')).toEqual([]);
    expect(at('info')).toEqual(['Opsvorn forwarder: 3 events in 1 request, 6 records accepted, 0 rejected']);
    expect(stores.logs.map((l) => l.source).sort()).toEqual(['azure.containerservice', 'azure.keyvault', 'azure.web', 'azure.web']);
    expect(stores.spans).toHaveLength(2);
  });

  it('fails the invocation with a hint when the key is wrong', async () => {
    process.env.OPSVORN_INGEST_KEY = 'vgi_not_a_key';
    try {
      await expect(forwarder.run(fakeContext().context, [JSON.stringify({ records: [R.app_service_console] })])).rejects.toThrow(/Opsvorn answered 401 .*check OPSVORN_INGEST_KEY/);
    } finally {
      process.env.OPSVORN_INGEST_KEY = h.key;
    }
    expect(stores.logs).toHaveLength(0);
  });
});
