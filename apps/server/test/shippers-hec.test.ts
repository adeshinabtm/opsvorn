import zlib from 'node:zlib';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AckTracker, HEC, parseAckRequest, parseHecEvents, parseHecRaw, splitJsonStream, validChannel } from '../src/telemetry/shippers/hec';
import { bootIntake, type Harness, type Json } from './intake-helpers';
import { stores } from './intake-stores';
import { captured } from './shippers-helpers';

vi.mock('../src/telemetry/logs/store', async (orig) => ({ ...(await orig<object>()), ...(await import('./intake-stores')).logsStore }));
vi.mock('../src/telemetry/metrics/store', async (orig) => ({ ...(await orig<object>()), ...(await import('./intake-stores')).metricsStore }));

const NOW = Date.parse('2026-12-13T00:00:00Z');
const S = NOW / 1000;
const TRACE = '4bf92f3577b34da6a3ce929d0e0e4736';

describe('HEC event parsing', () => {
  it('splits concatenated and newline-separated envelopes, stopping at the first broken one', () => {
    expect(splitJsonStream('{"event":"a"}{"event":"b"}\n {"event":{"x":"}{"}}\r\n')).toEqual({
      values: ['{"event":"a"}', '{"event":"b"}', '{"event":{"x":"}{"}}'],
      bad: false,
    });
    expect(splitJsonStream('{"event":"a\\"}"} {"event":')).toEqual({ values: ['{"event":"a\\"}"}'], bad: true });
    expect(splitJsonStream('{"event":"a"} trailing')).toEqual({ values: ['{"event":"a"}'], bad: true });
  });

  it('maps the envelope, indexed fields and JSON string events to logs', () => {
    const event = JSON.stringify({ msg: 'retrying charge', attempt: 2, level: 'error' });
    const body = JSON.stringify({
      time: `${S}.5`,
      host: 'api-1',
      source: '/var/log/app.log',
      sourcetype: 'app:json',
      index: 'prod',
      fields: { service: 'payments', env: 'prod', version: '1.4.2', trace_id: TRACE, region: ['eu', 'us'], level: 'WARN' },
      event,
    });
    const r = parseHecEvents(body, {}, NOW);
    expect(r.failure).toBeNull();
    expect(r.logs).toEqual([
      {
        timestamp: NOW + 500,
        status: 'error',
        message: 'retrying charge',
        source: 'app:json',
        service: 'payments',
        env: 'prod',
        traceId: TRACE,
        host: 'api-1',
        attributes: { 'splunk.source': '/var/log/app.log', attempt: 2 },
        tags: { index: 'prod', region: 'eu,us', version: '1.4.2' },
      },
    ]);
  });

  it('reads object events, lifting a nested message object, with weaker query defaults and envelope times in any unit', () => {
    const body = [
      { time: NOW + 1, event: { message: { msg: 'payment gateway timeout', order: 1042 }, severity: 'error' } },
      { time: String((NOW + 2) * 1e6), event: { message: 'disk almost full', 'host.name': 'db-1', used: 0.93 } },
      { event: { level: 'debug', note: 'no message field' } },
      { event: 42 },
    ]
      .map((e) => JSON.stringify(e))
      .join('\n');
    const r = parseHecEvents(body, { host: 'default-host', sourcetype: 'winston' }, NOW);
    expect(r.failure).toBeNull();
    expect(r.logs.map((l) => [l.timestamp, l.status, l.message, l.host, l.source])).toEqual([
      [NOW + 1, 'error', 'payment gateway timeout', 'default-host', 'winston'],
      [NOW + 2, 'info', 'disk almost full', 'db-1', 'winston'],
      [NOW, 'debug', '{"level":"debug","note":"no message field"}', 'default-host', 'winston'],
      [NOW, 'info', '42', 'default-host', 'winston'],
    ]);
    expect(r.logs[0]!.attributes).toEqual({ order: 1042 });
    expect(r.logs[1]!.attributes).toEqual({ used: 0.93 });
  });

  it('turns metric events into gauges and counts metric events without values as invalid', () => {
    const body = [
      { time: S, event: 'metric', host: 'web-1', index: 'metrics', fields: { metric_name: 'cpu.idle', _value: 97.5, region: 'eu' } },
      { time: S, event: 'metric', source: 'collectd', fields: { 'metric_name:mem.used': 1024, 'metric_name:mem.free': '2048', dc: 'fra', host: 'db-2' } },
      { event: 'metric', fields: { metric_name: 'broken' } },
    ]
      .map((e) => JSON.stringify(e))
      .join('');
    const r = parseHecEvents(body, {}, NOW);
    expect(r.failure).toBeNull();
    expect(r.logs).toEqual([]);
    expect(r.metrics).toEqual([
      { name: 'cpu.idle', kind: 'gauge', timestamp: NOW, value: 97.5, tags: { region: 'eu', index: 'metrics' }, host: 'web-1' },
      { name: 'mem.used', kind: 'gauge', timestamp: NOW, value: 1024, tags: { dc: 'fra', host: 'db-2' }, host: 'db-2' },
      { name: 'mem.free', kind: 'gauge', timestamp: NOW, value: 2048, tags: { dc: 'fra', host: 'db-2' }, host: 'db-2' },
    ]);
    expect(r.invalid).toBe(1);
    expect(r.errors).toEqual(['event 2: metric event without a numeric _value or metric_name:<name> value']);
  });

  it.each([
    ['an empty body', '  \n', HEC.noData, 0, 0],
    ['a missing event', '{"event":"ok"}{"time":1}', HEC.eventRequired, 1, 1],
    ['a blank event', '{"event":"   "}', HEC.eventBlank, 0, 0],
    ['an empty object event', '{"event":{}}', HEC.eventBlank, 0, 0],
    ['an invalid time', '{"event":"a","time":"yesterday"}', HEC.invalidDataFormat, 0, 0],
    ['a truncated envelope', '{"event":"a"}{"event":"b"', HEC.invalidDataFormat, 1, 1],
    ['text that is not JSON', 'plain text', HEC.invalidDataFormat, 0, 0],
    ['an array of non-objects', '[{"event":"a"}, 2]', HEC.invalidDataFormat, 1, 1],
  ])('reports %s with its Splunk code and keeps the events before it', (_name, body, error, event, kept) => {
    const r = parseHecEvents(body, {}, NOW);
    expect(r.failure).toEqual({ error, event });
    expect(r.logs).toHaveLength(kept);
  });

  it('splits raw bodies into one log per line and merges JSON lines', () => {
    const r = parseHecRaw(
      '10.1.2.3 - - [13/Dec/2026:00:00:00 +0000] "GET / HTTP/1.1" 200 512\n\n{"level":"error","msg":"upstream timed out","service":"edge"}\r\n',
      { host: 'lb-1', sourcetype: 'nginx', source: 'access.log' },
      NOW,
    );
    expect(r.failure).toBeNull();
    expect(r.logs).toEqual([
      expect.objectContaining({ timestamp: NOW, status: 'info', message: '10.1.2.3 - - [13/Dec/2026:00:00:00 +0000] "GET / HTTP/1.1" 200 512', host: 'lb-1', source: 'nginx' }),
      expect.objectContaining({ status: 'error', message: 'upstream timed out', service: 'edge', attributes: { 'splunk.source': 'access.log' } }),
    ]);
    expect(parseHecRaw('\n \n').failure).toEqual({ error: HEC.noData, event: 0 });
  });

  it('validates channels and tracks acknowledgements per channel', () => {
    expect(validChannel('FE0ECFAD-13D5-401B-847D-77833BD77131')).toBe(true);
    expect(validChannel('bad channel!')).toBe(false);
    expect(parseAckRequest('{"acks":[0,1,2]}')).toEqual([0, 1, 2]);
    for (const bad of ['{"acks":[-1]}', '{"acks":[1.5]}', '{"acks":"0"}', '[]', 'nope']) expect(parseAckRequest(bad)).toBeNull();
    const acks = new AckTracker(2);
    expect([acks.issue('a'), acks.issue('a'), acks.issue('a'), acks.issue('b')]).toEqual([0, 1, 2, 0]);
    expect(acks.query('a', [0, 1, 2, 9])).toEqual({ 0: false, 1: true, 2: true, 9: false });
    expect(acks.query('a', [1])).toEqual({ 1: false });
    expect(acks.query('b', [0])).toEqual({ 0: true });
  });
});

describe('HEC endpoints', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await bootIntake();
  });
  afterAll(async () => h?.close());
  beforeEach(() => stores.reset());

  const splunk = (key: string) => ({ key: null, headers: { authorization: `Splunk ${key}` } });

  it('accepts the requests of the splunk-logging client', async () => {
    for (const r of captured('hec/splunk-logging.json', h.key)) {
      const res = await h.send(r.method, r.url, r.payload, { key: null, headers: r.headers });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ text: 'Success', code: 0 });
    }
    expect(stores.logs.map((l) => [l.message, l.status, l.host, l.source, l.attributes['splunk.source'], l.tags.index ?? null])).toEqual([
      ['order 1042 placed', 'info', 'web-1', 'nodejs', 'checkout-api', 'main'],
      ['payment gateway timeout', 'error', 'web-1', 'nodejs', 'checkout-api', 'main'],
      ['inventory low sku=SKU-77', 'warn', 'web-1', 'nodejs', 'checkout-api', 'main'],
      ['nightly export finished', 'debug', 'batch-1', 'splunk', 'cron', null],
    ]);
    expect(stores.logs[1]!.attributes).toMatchObject({ order: 1042, ms: 30001 });
    expect(stores.logs[3]!.timestamp).toBe(NOW + 250);
  });

  it('answers with Splunk status codes', async () => {
    const event = '{"event":"hello"}';
    const cases: Array<[string, Awaited<ReturnType<Harness['send']>>, number, Json]> = [
      ['no token', await h.send('POST', '/services/collector/event', event, { key: null }), 401, { text: 'Token is required', code: 2 }],
      ['a bare scheme', await h.send('POST', '/services/collector/event', event, { key: null, headers: { authorization: 'Splunk' } }), 401, { text: 'Invalid authorization', code: 3 }],
      ['an unknown token', await h.send('POST', '/services/collector/event', event, splunk(`vgi_${'q'.repeat(32)}`)), 403, { text: 'Invalid token', code: 4 }],
      ['no data', await h.send('POST', '/services/collector/event', '', splunk(h.key)), 400, { text: 'No data', code: 5 }],
      ['bad JSON', await h.send('POST', '/services/collector', '{"event":"a"}{"event', splunk(h.key)), 400, { text: 'Invalid data format', code: 6, 'invalid-event-number': 1 }],
      ['a missing event', await h.send('POST', '/services/collector/event/1.0', '{"event":"a"}{"fields":{}}', splunk(h.key)), 400, { text: 'Event field is required', code: 12, 'invalid-event-number': 1 }],
      ['a blank event', await h.send('POST', '/services/collector/event', '{"event":""}', splunk(h.key)), 400, { text: 'Event field cannot be blank', code: 13, 'invalid-event-number': 0 }],
      ['a bad channel', await h.send('POST', '/services/collector/event', event, { ...splunk(h.key), headers: { authorization: `Splunk ${h.key}`, 'x-splunk-request-channel': 'not valid!' } }), 400, { text: 'Invalid data channel', code: 11 }],
      ['the health check', await h.send('GET', '/services/collector/health', undefined, { key: null }), 200, { text: 'HEC is healthy', code: 17 }],
      ['an unknown path', await h.send('POST', '/services/collector/nope', event, { key: null }), 404, { text: 'The requested URL was not found on this server.', code: 404 }],
    ];
    for (const [name, res, status, body] of cases) {
      expect([name, res.statusCode, res.json()]).toEqual([name, status, body]);
    }
    // The events before a bad one are kept, like Splunk does.
    expect(stores.logs.map((l) => l.message)).toEqual(['a', 'a']);
  });

  it('takes the token from ?token= and Bearer, and reads gzip bodies and raw text', async () => {
    const ok = { text: 'Success', code: 0 };
    let res = await h.send('POST', `/services/collector/event?token=${h.key}`, '{"event":"query token"}', { key: null });
    expect([res.statusCode, res.json()]).toEqual([200, ok]);
    res = await h.send('POST', '/services/collector/event', zlib.gzipSync('{"event":"gzipped"}'), { headers: { 'content-encoding': 'gzip' } });
    expect([res.statusCode, res.json()]).toEqual([200, ok]);
    res = await h.send('POST', '/services/collector/raw?sourcetype=nginx&host=lb-1', 'line one\nline two\n', splunk(h.key));
    expect([res.statusCode, res.json()]).toEqual([200, ok]);
    expect(stores.logs.map((l) => [l.message, l.source, l.host ?? null])).toEqual([
      ['query token', 'splunk', null],
      ['gzipped', 'splunk', null],
      ['line one', 'nginx', 'lb-1'],
      ['line two', 'nginx', 'lb-1'],
    ]);
  });

  it('issues acknowledgement ids per channel and answers ack queries once', async () => {
    const channel = 'FE0ECFAD-13D5-401B-847D-77833BD77131';
    const opts = { key: null, headers: { authorization: `Splunk ${h.key}`, 'x-splunk-request-channel': channel } };
    const first = await h.send('POST', '/services/collector/event', '{"event":"one"}', opts);
    const second = await h.send('POST', `/services/collector/raw?channel=${channel}`, 'two', splunk(h.key));
    expect([first.json(), second.json()]).toEqual([
      { text: 'Success', code: 0, ackId: 0 },
      { text: 'Success', code: 0, ackId: 1 },
    ]);
    const ack = await h.send('POST', '/services/collector/ack', '{"acks":[0,1,7]}', opts);
    expect([ack.statusCode, ack.json()]).toEqual([200, { acks: { 0: true, 1: true, 7: false } }]);
    expect((await h.send('POST', '/services/collector/ack', '{"acks":[0]}', opts)).json()).toEqual({ acks: { 0: false } });
    const noChannel = await h.send('POST', '/services/collector/ack', '{"acks":[0]}', splunk(h.key));
    expect([noChannel.statusCode, noChannel.json()]).toEqual([400, { text: 'Data channel is missing', code: 10 }]);
    const badBody = await h.send('POST', '/services/collector/ack', '{"acks":"0"}', opts);
    expect([badBody.statusCode, badBody.json()]).toEqual([400, { text: 'Invalid data format', code: 6 }]);
  });

  it('stores metric events and answers 503 "Server is busy" while storage is down', async () => {
    const metric = JSON.stringify({ time: S, event: 'metric', host: 'web-1', fields: { metric_name: 'queue.depth', _value: 12 } });
    const res = await h.send('POST', '/services/collector/event', `${metric}{"event":"metric","fields":{"metric_name":"x"}}`, splunk(h.key));
    expect([res.statusCode, res.json()]).toEqual([200, { text: 'Success', code: 0 }]);
    expect(stores.metrics).toEqual([{ name: 'queue.depth', kind: 'gauge', timestamp: NOW, value: 12, tags: {}, host: 'web-1' }]);

    stores.mode = 'throw';
    const busy = await h.send('POST', '/services/collector/event', '{"event":"lost"}', splunk(h.key));
    expect([busy.statusCode, busy.headers['retry-after'], busy.json()]).toEqual([503, '30', { text: 'Server is busy', code: 9 }]);

    const sources = await h.api<Json[]>('GET', '/telemetry/sources');
    expect(sources.find((s) => s.source === 'splunk')).toMatchObject({ signals: expect.arrayContaining(['logs', 'metrics']) });
  });
});
