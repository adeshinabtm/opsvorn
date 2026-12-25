import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type GraphiteConfig, graphiteConfig, graphiteListenerSetup } from '../src/telemetry/shippers/config';
import { applyTemplate, matchTemplate, parseGraphite, parseGraphiteLine, parseTemplate, parseTemplates } from '../src/telemetry/shippers/graphite';
import { IntakeBatcher } from '../src/telemetry/shippers/batcher';
import { GraphiteListener } from '../src/telemetry/shippers/graphite-listener';
import { listenerError } from '../src/telemetry/shippers/status';
import { bootIntake, type Harness, type Json } from './intake-helpers';
import { stores } from './intake-stores';
import { fixture, tcpSend, udpSend } from './shippers-helpers';

vi.mock('../src/telemetry/metrics/store', async (orig) => ({ ...(await orig<object>()), ...(await import('./intake-stores')).metricsStore }));

const KEY = `vgi_${'a'.repeat(24)}`;
const TS = 1797120000;

describe('graphite plaintext lines', () => {
  it.each([
    ['a timestamp', 'servers.web1.cpu.load 0.42 1797120000', { path: 'servers.web1.cpu.load', tags: {}, value: 0.42, timestamp: TS * 1000, key: null }],
    ['no timestamp', 'app.queue.depth 7', { path: 'app.queue.depth', tags: {}, value: 7, timestamp: null, key: null }],
    ['tabs, an exponent and fractional seconds', 'app.lag\t-1.5e3\t1797120000.25', { value: -1500, timestamp: TS * 1000 + 250 }],
    ['-1 as the timestamp (now)', 'app.x 1 -1', { timestamp: null }],
    ['tags', 'disk.used_percent;host=db-1;mount=data 71.3 1797120000', { path: 'disk.used_percent', tags: { host: 'db-1', mount: 'data' }, value: 71.3 }],
    ['an ingest key prefix', `${KEY}.app.requests 3`, { path: 'app.requests', key: KEY, value: 3 }],
    ['surrounding whitespace and CR', '  app.x .5 \r', { path: 'app.x', value: 0.5 }],
  ])('parses %s', (_name, line, expected) => {
    expect(parseGraphiteLine(line)).toMatchObject(expected);
  });

  it.each([
    ['app.x', '"app.x": expected <path> <value> [timestamp]'],
    ['app.x 1 2 3', '"app.x 1 2 3": expected <path> <value> [timestamp]'],
    ['app.x abc', 'app.x: invalid value "abc"'],
    ['app.x 0x10', 'app.x: invalid value "0x10"'],
    ['app.x 1e400', 'app.x: invalid value "1e400"'],
    ['app.x NaN', 'app.x: invalid value "NaN"'],
    ['app.x 1 soon', 'app.x: invalid timestamp "soon"'],
    ['app.x;region 1', 'app.x: invalid tag "region"'],
    ['app.x;region=~eu 1', 'app.x: invalid tag "region=~eu"'],
    [';region=eu 1', '";region=eu 1": empty metric path'],
  ])('rejects %j', (line, error) => {
    expect(parseGraphiteLine(line)).toBe(error);
  });

  it('skips blank lines and comments, caps the error list and reports lines refused by the key check', () => {
    expect(parseGraphiteLine('')).toBeNull();
    expect(parseGraphiteLine('# carbon-relay heartbeat')).toBeNull();
    const r = parseGraphite(['a 1', 'b x', 'c', 'd 1 2 3', 'e y', 'f z', 'g w', '# note', ''], { now: 5_000 });
    expect(r.samples).toEqual([{ name: 'a', kind: 'gauge', timestamp: 5_000, value: 1, tags: {} }]);
    expect(r.invalid).toBe(6);
    expect(r.errors).toHaveLength(5);
    const keyed = parseGraphite([`${KEY}.a 1 ${TS}`, 'b 2', `vgi_${'b'.repeat(24)}.c 3`], { now: 5_000 }, (k) => k === KEY);
    expect(keyed).toMatchObject({ samples: [{ name: 'a', value: 1, timestamp: TS * 1000 }], invalid: 0, unauthorized: 2 });
  });
});

describe('graphite templates', () => {
  const apply = (spec: string, path: string) => applyTemplate(parseTemplate(spec), path.split('.'));

  it('maps path nodes to a measurement, fields and tags', () => {
    expect(apply('servers.* .host.measurement.field*', 'servers.web1.cpu.load')).toEqual({ name: 'cpu.load', tags: { host: 'web1' } });
    expect(apply('stats.* .measurement.field env=prod', 'stats.checkout.requests')).toEqual({ name: 'checkout.requests', tags: { env: 'prod' } });
    expect(apply('host.measurement*.field', 'web1.nginx.requests.total')).toEqual({ name: 'nginx.requests.total', tags: { host: 'web1' } });
    expect(apply('host.measurement*.field', 'web1.nginx.active')).toEqual({ name: 'nginx.active', tags: { host: 'web1' } });
    expect(apply('.host.host.measurement*', 'dc.web.eu.cpu.load')).toEqual({ name: 'cpu.load', tags: { host: 'web.eu' } });
    expect(apply('host.measurement* host=unknown,region=eu', 'web1.cpu')).toEqual({ name: 'cpu', tags: { host: 'web1', region: 'eu' } });
    expect(apply('region.host', 'eu.web1')).toEqual({ name: 'eu.web1', tags: { region: 'eu', host: 'web1' } });
  });

  it('picks the most specific matching filter', () => {
    const templates = ['* .measurement', 'servers.* .host', 'servers.web* .host.measurement', 'servers.web1 .host.measurement.field', 'measurement*'].map(parseTemplate);
    const pick = (path: string, ts = templates) => matchTemplate(ts, path.split('.'))?.filterText;
    expect(pick('servers.web1.cpu')).toBe('servers.web1');
    expect(pick('servers.web2.cpu')).toBe('servers.web*');
    expect(pick('servers.db1.cpu')).toBe('servers.*');
    expect(pick('app.cpu')).toBe('*');
    expect(pick('app', templates.slice(1))).toBe('');
    expect(pick('app.cpu', templates.slice(1, 4))).toBeUndefined();
  });

  it('rejects invalid templates with a reason', () => {
    expect(() => parseTemplate('a b c d')).toThrow('invalid template "a b c d": expected [filter] template [tags]');
    expect(() => parseTemplate('servers.* .host.bad!')).toThrow('invalid template part "bad!" in "servers.* .host.bad!"');
    expect(() => parseTemplate('host.region*')).toThrow('only measurement* and field* may end with * (in "host.region*")');
    expect(() => parseTemplate('measurement*.field*')).toThrow('template "measurement*.field*" has more than one greedy part');
    expect(() => parseTemplate('host.measurement region=')).toThrow('invalid template tag "region=" in "host.measurement region="');
    const { templates, errors } = parseTemplates(['host.measurement*', 'bad!', 'servers.* .host.measurement*']);
    expect(templates.map((t) => t.filterText)).toEqual(['', 'servers.*']);
    expect(errors).toEqual(['invalid template part "bad!" in "bad!"']);
  });

  it('applies templates to untagged lines only and copies the host tag to the sample', () => {
    const { templates } = parseTemplates(['servers.* .host.measurement.field*']);
    const r = parseGraphite(['servers.web1.cpu.load 0.42', 'servers.web1.cpu.load;host=other 0.5', 'other.path 1'], { templates, now: 1 });
    expect(r.samples).toEqual([
      { name: 'cpu.load', kind: 'gauge', timestamp: 1, value: 0.42, tags: { host: 'web1' }, host: 'web1' },
      { name: 'servers.web1.cpu.load', kind: 'gauge', timestamp: 1, value: 0.5, tags: { host: 'other' }, host: 'other' },
      { name: 'other.path', kind: 'gauge', timestamp: 1, value: 1, tags: {} },
    ]);
  });
});

describe('graphite configuration', () => {
  it('reads OPSVORN_GRAPHITE_* settings', () => {
    expect(graphiteConfig({})).toBeNull();
    expect(
      graphiteConfig({ OPSVORN_GRAPHITE_PORT: '2003', OPSVORN_GRAPHITE_TEMPLATES: 'servers.* .host.measurement*; stats.* .measurement.field env=prod\n  measurement*  ' }),
    ).toEqual({
      host: '127.0.0.1',
      port: 2003,
      templates: ['servers.* .host.measurement*', 'stats.* .measurement.field env=prod', 'measurement*'],
      ingestKey: null,
      allowUnauthenticated: false,
      maxLineBytes: 65_536,
      maxConnections: 1000,
      idleTimeoutMs: 600_000,
    });
    expect(graphiteListenerSetup({ OPSVORN_GRAPHITE_PORT: 'carbon' })).toEqual({
      enabled: false,
      host: '127.0.0.1',
      port: null,
      extra: { udp: null, error: 'OPSVORN_GRAPHITE_PORT must be a port number (1-65535)' },
    });
    expect(graphiteListenerSetup({ OPSVORN_GRAPHITE_PORT: '2003', OPSVORN_GRAPHITE_HOST: '0.0.0.0', OPSVORN_GRAPHITE_TEMPLATES: 'measurement*' })).toEqual({
      enabled: true,
      host: '0.0.0.0',
      port: 2003,
      extra: { udp: 2003, auth: 'message-key', templates: 1, error: null },
    });
  });
});

describe('graphite listener', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await bootIntake();
  });
  afterAll(async () => h?.close());
  beforeEach(() => stores.reset());

  const config = (over: Partial<GraphiteConfig> = {}): GraphiteConfig => ({
    host: '127.0.0.1',
    port: 0,
    templates: [],
    ingestKey: null,
    allowUnauthenticated: false,
    maxLineBytes: 64 * 1024,
    maxConnections: 100,
    idleTimeoutMs: 60_000,
    ...over,
  });

  it('receives the graphite npm client over TCP and lines over UDP, applying templates and recording usage', async () => {
    const listener = new GraphiteListener(h.opsvorn.ctx, config({ templates: ['servers.* .host.measurement.field*', 'stats.* .measurement.field env=prod'] }));
    await listener.start();
    const before = Date.now();
    try {
      const { tcp, udp } = listener.ports;
      const stream = fixture('graphite/graphite-npm.txt');
      const pieces: Buffer[] = [];
      for (let i = 0; i < stream.length; i += 11) pieces.push(stream.subarray(i, i + 11));
      await tcpSend(tcp!, pieces);
      await udpSend(udp!, [`app.queue.depth 7\napp.queue.lag 1.5 ${TS}\n`, 'bad line here x\n']);
      await vi.waitFor(() => expect(listener.counters.lines).toBe(8));
      await listener.batcher.flush();
    } finally {
      await listener.stop();
    }
    expect(listener.ports).toEqual({ tcp: null, udp: null, tls: null });
    expect(listener.counters).toEqual({ lines: 8, accepted: 7, invalid: 1, unauthorized: 0 });
    expect(listener.sockets.counters).toMatchObject({ connections: 1, datagrams: 2 });
    const byName = Object.fromEntries(stores.metrics.map((m) => [m.name, m]));
    expect(Object.keys(byName).sort()).toEqual(['app.queue.depth', 'app.queue.lag', 'checkout.errors', 'checkout.requests', 'cpu.load', 'cpu.user', 'disk.used_percent']);
    expect(byName['cpu.load']).toEqual({ name: 'cpu.load', kind: 'gauge', timestamp: TS * 1000, value: 0.42, tags: { host: 'web1' }, host: 'web1' });
    expect(byName['checkout.requests']).toMatchObject({ value: 1250, tags: { env: 'prod' } });
    expect(byName['disk.used_percent']).toMatchObject({ value: 71.3, tags: { host: 'db-1', mount: 'data' }, host: 'db-1' });
    expect(byName['app.queue.depth']!.timestamp).toBeGreaterThanOrEqual(before);
    expect(byName['app.queue.lag']).toMatchObject({ value: 1.5, timestamp: TS * 1000, tags: {} });

    const sources = await h.api<Json[]>('GET', '/telemetry/sources');
    expect(sources.find((s) => s.source === 'graphite')).toMatchObject({ signals: ['metrics'], lastDay: 8, rejectedLastDay: 1 });
  });

  it('requires a key prefix on each line on a non-loopback bind', async () => {
    const listener = new GraphiteListener(h.opsvorn.ctx, config({ host: '0.0.0.0' }));
    expect(listener.gate.mode).toBe('message-key');
    await listener.start();
    try {
      await udpSend(listener.ports.udp!, [`${h.key}.app.requests 5\napp.requests 6\n${KEY}.app.requests 7\n`]);
      await vi.waitFor(() => expect(listener.counters.accepted + listener.counters.unauthorized).toBe(3));
      await listener.batcher.flush();
    } finally {
      await listener.stop();
    }
    expect(listener.counters).toEqual({ lines: 3, accepted: 1, invalid: 0, unauthorized: 2 });
    expect(stores.metrics).toEqual([expect.objectContaining({ name: 'app.requests', value: 5, tags: {} })]);
  });

  it('accepts keyless lines under OPSVORN_GRAPHITE_INGEST_KEY and reports template errors', async () => {
    const listener = new GraphiteListener(h.opsvorn.ctx, config({ host: '0.0.0.0', ingestKey: h.key, templates: ['bad!', 'measurement*'] }));
    expect(listener.gate.mode).toBe('listener-key');
    await listener.start();
    try {
      expect(listenerError('graphite')).toBe('templates: invalid template part "bad!" in "bad!"');
      await listener.handle(['app.requests 5', `${h.key}.app.errors 1`], '10.0.0.7', 'tcp', 40);
      await listener.batcher.flush();
    } finally {
      await listener.stop();
    }
    expect(stores.metrics.map((m) => [m.name, m.value])).toEqual([
      ['app.requests', 5],
      ['app.errors', 1],
    ]);

    const bad = new GraphiteListener(h.opsvorn.ctx, config({ ingestKey: `vgi_${'z'.repeat(32)}` }));
    await expect(bad.start()).rejects.toThrow(/^OPSVORN_GRAPHITE_INGEST_KEY: /);
    expect(bad.ports).toEqual({ tcp: null, udp: null, tls: null });
  });

  it('signals back-pressure between the watermarks and keeps the newest records through a storage outage', async () => {
    const batcher = new IntakeBatcher(h.opsvorn.ctx, { label: 'test', flushMs: 60_000, high: 4, low: 2, maxRetry: 3 });
    const drained = vi.fn();
    batcher.onDrain(drained);
    const now = Date.now();
    const points = [1, 2, 3, 4, 5].map((value) => ({ name: 'bp.test', kind: 'gauge' as const, timestamp: now, value, tags: {} }));
    stores.mode = 'throw';
    batcher.add('metrics', 'graphite', points, 100);
    expect(batcher.saturated).toBe(true);
    await batcher.flush();
    expect([batcher.stats.failedWrites, batcher.stats.dropped, batcher.pending, batcher.saturated, drained.mock.calls.length]).toEqual([1, 2, 3, true, 0]);
    stores.mode = 'accept';
    await batcher.close();
    expect([batcher.stats.accepted, batcher.pending, batcher.saturated, drained.mock.calls.length]).toEqual([3, 0, false, 1]);
    expect(stores.metrics.map((m) => m.value)).toEqual([3, 4, 5]);
  });
});
