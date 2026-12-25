import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseLineProtocol, parsePrecision } from '../src/telemetry/shippers/lineprotocol';
import { bootIntake, type Harness, type Json } from './intake-helpers';
import { stores } from './intake-stores';
import { captured } from './shippers-helpers';

vi.mock('../src/telemetry/logs/store', async (orig) => ({ ...(await orig<object>()), ...(await import('./intake-stores')).logsStore }));
vi.mock('../src/telemetry/metrics/store', async (orig) => ({ ...(await orig<object>()), ...(await import('./intake-stores')).metricsStore }));

const NOW = Date.parse('2026-12-13T00:00:00Z');
const at = (precision: 'ns' | 'us' | 'ms' | 's' | 'm' | 'h') => ({ precision, now: NOW - 99_000 });
const values = (body: string, opts = at('ms')) => parseLineProtocol(body, opts).samples.map((s) => [s.name, s.value]);

describe('line protocol parsing', () => {
  it('parses the lines the InfluxDB client writes, escapes included', () => {
    const r = parseLineProtocol(
      [
        'cpu,host=web-1,region=us-east procs=230i,usage_user=12.5 1797120000000',
        'http\\ requests,method=GET,path=/api/v1\\,orders,region=us-east count=42u,healthy=T,last_error="timeout \\"upstream\\"" 1797120000001',
      ].join('\n'),
      { precision: 'ms', tags: { db: 'telegraf' } },
    );
    expect(r).toEqual({
      samples: [
        { name: 'cpu.procs', kind: 'gauge', timestamp: NOW, value: 230, tags: { db: 'telegraf', host: 'web-1', region: 'us-east' }, host: 'web-1' },
        { name: 'cpu.usage_user', kind: 'gauge', timestamp: NOW, value: 12.5, tags: { db: 'telegraf', host: 'web-1', region: 'us-east' }, host: 'web-1' },
        { name: 'http requests.count', kind: 'gauge', timestamp: NOW + 1, value: 42, tags: { db: 'telegraf', method: 'GET', path: '/api/v1,orders', region: 'us-east' } },
        { name: 'http requests.healthy', kind: 'gauge', timestamp: NOW + 1, value: 1, tags: { db: 'telegraf', method: 'GET', path: '/api/v1,orders', region: 'us-east' } },
      ],
      invalid: 0,
      errors: [],
      lines: 2,
      stringFields: 1,
    });
  });

  it('follows the InfluxDB escaping rules for names, tags and strings', () => {
    const r = parseLineProtocol('disk\\,io,mount\\ point=/var\\ lib,path\\=x=C:\\\\temp free\\ space=1,note="a\nb \\\\ c",value=2 1797120000000', at('ms'));
    expect(r.samples.map((s) => [s.name, s.value, s.tags])).toEqual([
      ['disk,io.free space', 1, { 'mount point': '/var lib', 'path=x': 'C:\\\\temp' }],
      ['disk,io', 2, { 'mount point': '/var lib', 'path=x': 'C:\\\\temp' }],
    ]);
    expect([r.lines, r.stringFields, r.invalid]).toEqual([1, 1, 0]);
  });

  it('reads every field type and keeps the last of a repeated field', () => {
    expect(values('m a=1i,b=-7i,c=3u,d=1.5e3,e=-.5,f=t,g=FALSE,h=True,a=2i,big=9223372036854775807i 1797120000000')).toEqual([
      ['m.b', -7],
      ['m.c', 3],
      ['m.d', 1500],
      ['m.e', -0.5],
      ['m.f', 1],
      ['m.g', 0],
      ['m.h', 1],
      ['m.a', 2],
      ['m.big', 9223372036854775807],
    ]);
  });

  it.each([
    ['cpu', 'missing fields'],
    ['cpu,host=a', 'missing fields'],
    ['cpu,host=a ', 'missing fields'],
    [',host=a value=1', 'missing measurement'],
    ['cpu,host value=1', 'missing tag value'],
    ['cpu,host= value=1', 'missing tag value'],
    ['cpu,=a value=1', 'missing tag key'],
    ['cpu,a=1=2 value=1', 'invalid tag format'],
    ['cpu value', 'invalid field format'],
    ['cpu value=', 'missing field value'],
    ['cpu value=1,', 'missing field key'],
    ['cpu value=abc', 'invalid number'],
    ['cpu value=+1', 'invalid number'],
    ['cpu value=1e400', 'invalid number'],
    ['cpu value=0x1F', 'invalid number'],
    ['cpu value=tru', 'invalid boolean'],
    ['cpu value=1.5i', 'invalid number'],
    ['cpu value=-1u', 'invalid number'],
    ['cpu value=9223372036854775808i', 'value out of range'],
    ['cpu value=-9223372036854775809i', 'value out of range'],
    ['cpu value=18446744073709551616u', 'value out of range'],
    ['cpu msg="unterminated', 'unbalanced quotes'],
    ['cpu value=1 12x', 'bad timestamp'],
    ['cpu value=1 1797120000000 extra', 'bad timestamp'],
  ])('rejects %j: %s', (line, reason) => {
    const r = parseLineProtocol(line, at('ms'));
    expect(r.errors).toEqual([`unable to parse '${line}': ${reason}`]);
    expect([r.invalid, r.samples.length]).toEqual([1, 0]);
  });

  it('skips comments and blank lines, accepts CRLF and goes on after a bad line', () => {
    const r = parseLineProtocol('# telegraf\r\n\r\ncpu value=1 1797120000000\r\nbroken\r\n  \tcpu value=2 1797120001000\r\n', at('ms'));
    expect(r.samples.map((s) => [s.value, s.timestamp])).toEqual([
      [1, NOW],
      [2, NOW + 1000],
    ]);
    expect([r.lines, r.invalid, r.errors]).toEqual([3, 1, ["unable to parse 'broken': missing fields"]]);
  });

  it('converts timestamps from every precision without float rounding', () => {
    const ts = (raw: string, p: Parameters<typeof at>[0]) => parseLineProtocol(`m v=1 ${raw}`, at(p)).samples[0]!.timestamp;
    expect(ts('1797120000123456789', 'ns')).toBe(NOW + 123);
    expect(ts('1797120000123456', 'us')).toBe(NOW + 123);
    expect(ts('1797120000123', 'ms')).toBe(NOW + 123);
    expect(ts('1797120000', 's')).toBe(NOW);
    expect(ts('29952000', 'm')).toBe(NOW);
    expect(ts('499200', 'h')).toBe(NOW);
    expect(ts('-1', 'ns')).toBe(-1);
    expect(parseLineProtocol('m v=1', at('s')).samples[0]!.timestamp).toBe(NOW - 99_000);
  });

  it('accepts the precisions of each API version', () => {
    expect([undefined, '', 'ns', 'us', 'ms', 's'].map((p) => parsePrecision(p, true))).toEqual(['ns', 'ns', 'ns', 'us', 'ms', 's']);
    expect(['m', 'h', 'x'].map((p) => parsePrecision(p, true))).toEqual([null, null, null]);
    expect(['n', 'u', 'ms', 's', 'm', 'h'].map((p) => parsePrecision(p, false))).toEqual(['ns', 'us', 'ms', 's', 'm', 'h']);
  });
});

describe('InfluxDB endpoints', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await bootIntake();
  });
  afterAll(async () => h?.close());
  beforeEach(() => stores.reset());

  const token = () => ({ key: null, headers: { authorization: `Token ${h.key}` } });

  it('accepts the writes of the official JavaScript client, gzip included', async () => {
    const statuses: Array<[number, string | undefined]> = [];
    for (const r of captured('influx/influxdb-client.json', h.key)) {
      const res = await h.send(r.method, r.url, r.payload, { key: null, headers: r.headers });
      statuses.push([res.statusCode, res.headers['x-opsvorn-dropped-string-fields'] as string | undefined]);
      expect(res.headers['x-influxdb-version']).toBe('v2.7.11');
    }
    expect(statuses).toEqual([
      [204, '1'],
      [204, undefined],
    ]);
    expect(stores.metrics).toHaveLength(44);
    expect(stores.metrics.slice(0, 4).map((s) => [s.name, s.value, s.timestamp])).toEqual([
      ['cpu.procs', 230, NOW],
      ['cpu.usage_user', 12.5, NOW],
      ['http requests.count', 42, NOW + 1],
      ['http requests.healthy', 1, NOW + 1],
    ]);
    const mem = stores.metrics.slice(4);
    expect(new Set(mem.map((s) => s.name))).toEqual(new Set(['mem.used_percent']));
    expect(mem[39]).toMatchObject({ value: 59.75, timestamp: NOW + 390_000, host: 'web-3', tags: { db: 'telegraf', host: 'web-3', region: 'us-east' } });
  });

  it('serves the 1.x write API with ?u=&p= and basic credentials, at the root and under /influxdb', async () => {
    const line = 'swap,host=db-1 used=12i 1797120000';
    expect((await h.send('POST', `/write?db=telegraf&precision=s&u=telegraf&p=${h.key}`, line, { key: null })).statusCode).toBe(204);
    const basic = Buffer.from(`telegraf:${h.key}`).toString('base64');
    expect((await h.send('POST', '/influxdb/write?db=metrics&precision=s', line, { key: null, headers: { authorization: `Basic ${basic}` } })).statusCode).toBe(204);
    expect((await h.send('POST', '/influxdb/api/v2/write?bucket=prod&precision=s', line, token())).statusCode).toBe(204);
    expect(stores.metrics.map((s) => [s.name, s.value, s.timestamp, s.tags.db])).toEqual([
      ['swap.used', 12, NOW, 'telegraf'],
      ['swap.used', 12, NOW, 'metrics'],
      ['swap.used', 12, NOW, 'prod'],
    ]);
  });

  it('answers pings, health checks and the CREATE DATABASE query', async () => {
    const ping = await h.send('GET', '/ping', undefined, { key: null });
    expect([ping.statusCode, ping.headers['x-influxdb-version'], ping.headers['x-influxdb-build']]).toEqual([204, 'v2.7.11', 'OSS']);
    expect((await h.send('GET', '/influxdb/ping?verbose=true', undefined, { key: null })).json()).toEqual({ version: 'v2.7.11' });
    expect((await h.send('GET', '/influxdb/health', undefined, { key: null })).json()).toMatchObject({ name: 'influxdb', status: 'pass' });
    const query = await h.send('POST', '/query?q=CREATE+DATABASE+%22telegraf%22', '', token());
    expect([query.statusCode, query.json()]).toEqual([200, { results: [{ statement_id: 0 }] }]);
    expect((await h.send('POST', '/query?q=SHOW+DATABASES', '', { key: null })).statusCode).toBe(401);
    expect((await h.send('GET', '/influxdb/api/v2/buckets', undefined, { key: null })).json()).toEqual({ code: 'not found', message: 'path not found' });
  });

  it('answers errors in the format of each API version', async () => {
    const v2NoKey = await h.send('POST', '/api/v2/write?bucket=b', 'cpu value=1', { key: null });
    expect([v2NoKey.statusCode, v2NoKey.headers['x-platform-error-code'], v2NoKey.json()]).toEqual([401, 'unauthorized', { code: 'unauthorized', message: 'unauthorized access' }]);
    const v1NoKey = await h.send('POST', '/write?db=b', 'cpu value=1', { key: null });
    expect([v1NoKey.statusCode, v1NoKey.headers['www-authenticate'], v1NoKey.json()]).toEqual([401, 'Basic realm="InfluxDB"', { error: 'unable to parse authentication credentials' }]);
    const v1BadKey = await h.send('POST', `/write?db=b&u=x&p=vgi_${'n'.repeat(32)}`, 'cpu value=1', { key: null });
    expect([v1BadKey.statusCode, v1BadKey.json()]).toEqual([401, { error: 'authorization failed' }]);

    const v2Precision = await h.send('POST', '/api/v2/write?bucket=b&precision=h', 'cpu value=1', token());
    expect([v2Precision.statusCode, v2Precision.json()]).toEqual([400, { code: 'invalid', message: 'invalid precision "h" (use ns, us, ms or s)' }]);
    const v1Precision = await h.send('POST', '/write?db=b&precision=d', 'cpu value=1', token());
    expect([v1Precision.statusCode, v1Precision.headers['x-influxdb-error'], v1Precision.json()]).toEqual([
      400,
      'invalid precision "d" (use n, u, ms, s, m or h)',
      { error: 'invalid precision "d" (use n, u, ms, s, m or h)' },
    ]);
    expect(stores.calls).toBe(0);
  });

  it('reports unparsable lines and partial writes the way Telegraf expects', async () => {
    const allBad = await h.send('POST', '/api/v2/write?bucket=b', 'cpu\nmem value=x', token());
    expect([allBad.statusCode, allBad.json()]).toEqual([400, { code: 'invalid', message: "unable to parse 'cpu': missing fields\nunable to parse 'mem value=x': invalid number" }]);

    const partial = await h.send('POST', '/write?db=b&precision=s', 'cpu value=1 1797120000\ncpu value=oops 1797120000', token());
    expect([partial.statusCode, partial.json()]).toEqual([400, { error: "partial write: unable to parse 'cpu value=oops 1797120000': invalid number dropped=1" }]);
    expect(partial.headers['x-influxdb-error']).toBe("partial write: unable to parse 'cpu value=oops 1797120000': invalid number dropped=1");
    expect(stores.metrics.map((s) => s.value)).toEqual([1]);

    stores.mode = { reject: 1, error: 'timestamp too far in the past' };
    const rejected = await h.send('POST', '/api/v2/write?bucket=b', 'cpu value=1\ncpu value=2', token());
    expect([rejected.statusCode, rejected.json().message]).toEqual([400, 'partial write: timestamp too far in the past dropped=1']);

    stores.mode = 'throw';
    const down = await h.send('POST', '/api/v2/write?bucket=b', 'cpu value=1', token());
    expect([down.statusCode, down.headers['retry-after'], down.json().code]).toEqual([503, '30', 'unavailable']);

    stores.mode = 'accept';
    const empty = await h.send('POST', '/api/v2/write?bucket=b', '# nothing\n\n', token());
    expect([empty.statusCode, stores.calls]).toEqual([204, 3]);

    const sources = await h.api<Json[]>('GET', '/telemetry/sources');
    expect(sources.find((s) => s.source === 'influxdb')).toMatchObject({ signals: ['metrics'], rejectedLastDay: 4 });
  });
});
