import http from 'node:http';
import type { AddressInfo } from 'node:net';
import zlib from 'node:zlib';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CumulativeTracker } from '../src/telemetry/intake/cumulative';
import { convertPromSamples, countFamilies, familyOf, parsePromText, prefixMetric } from '../src/telemetry/intake/promtext';
import { scrapeScheduler } from '../src/telemetry/intake/scrape';
import { maskHeaders, openHeaders, storeHeaders } from '../src/telemetry/intake/secrets';
import { SECRET_MASK } from '../src/shared/intake';
import { bootIntake, type Harness, type Json } from './intake-helpers';
import { stores } from './intake-stores';

vi.mock('../src/telemetry/metrics/store', async (orig) => ({ ...(await orig<object>()), ...(await import('./intake-stores')).metricsStore }));
vi.mock('../src/telemetry/logs/store', async (orig) => ({ ...(await orig<object>()), ...(await import('./intake-stores')).logsStore }));
vi.mock('../src/telemetry/traces/store', async (orig) => ({ ...(await orig<object>()), ...(await import('./intake-stores')).tracesStore }));

describe('Prometheus text parser', () => {
  it('parses families, labels with escapes, special values and timestamps', () => {
    const text = [
      '# HELP http_requests_total Requests served,\\nby code. C:\\\\logs',
      '# TYPE http_requests_total counter',
      'http_requests_total{method="post",code="200"} 1027 1395066363000',
      'http_requests_total{ method = "get" , code="400", } 3',
      '# A plain comment',
      'msdos_file_access_time_seconds{path="C:\\\\DIR\\\\FILE.TXT",error="Cannot find file:\\n\\"FILE.TXT\\""} 1.458255915e9',
      'metric_without_labels 12.47',
      'temperature{room="a"} NaN',
      'temperature{room="b"} +Inf',
      'temperature{room="c"} -inf',
      '{"my.dotted.metric", "service.name"="checkout"} 4',
      '',
    ].join('\n');
    const p = parsePromText(text);
    expect(p.errors).toEqual([]);
    expect(p.families.get('http_requests_total')).toEqual({ name: 'http_requests_total', type: 'counter', help: 'Requests served,\nby code. C:\\logs', unit: null });
    expect(p.samples[0]).toEqual({ name: 'http_requests_total', labels: { method: 'post', code: '200' }, value: 1027, timestampMs: 1395066363000 });
    expect(p.samples[1]).toEqual({ name: 'http_requests_total', labels: { method: 'get', code: '400' }, value: 3, timestampMs: null });
    expect(p.samples[2]!.labels).toEqual({ path: 'C:\\DIR\\FILE.TXT', error: 'Cannot find file:\n"FILE.TXT"' });
    expect(p.samples[2]!.value).toBe(1.458255915e9);
    expect(p.samples[3]).toMatchObject({ name: 'metric_without_labels', labels: {}, value: 12.47 });
    expect(p.samples.slice(4, 7).map((s) => s.value)).toEqual([NaN, Infinity, -Infinity]);
    expect(p.samples[7]).toMatchObject({ name: 'my.dotted.metric', labels: { 'service.name': 'checkout' }, value: 4 });
  });

  it('reports bad lines with line numbers and keeps parsing', () => {
    const p = parsePromText(['ok_metric 1', 'bad metric 2', 'dup{a="1",a="2"} 3', 'unquoted{a=1} 4', 'no_value', 'bad_ts 1 12.5', 'ok_metric2 5', '# TYPE x bogus'].join('\n'));
    expect(p.samples.map((s) => s.name)).toEqual(['ok_metric', 'ok_metric2']);
    expect(p.errorCount).toBe(6);
    expect(p.errors).toHaveLength(5);
    expect(p.errors[0]).toMatch(/^line 2: /);
    expect(p.errors[1]).toBe('line 3: duplicate label "a"');
    expect(p.errors[2]).toBe('line 4: label "a" has an unquoted value');
  });

  it('understands OpenMetrics: seconds timestamps, exemplars, units, _created and # EOF', () => {
    const p = parsePromText(
      [
        '# TYPE jobs counter',
        '# UNIT jobs jobs',
        '# HELP jobs Jobs run.',
        'jobs_total{queue="a"} 17 1700000000.5 # {trace_id="abc"} 1 1700000000',
        'jobs_created{queue="a"} 1699999990',
        '# EOF',
        'ignored_after_eof 1',
      ].join('\n'),
      { openMetrics: true },
    );
    expect(p.errors).toEqual([]);
    expect(p.samples).toHaveLength(2);
    expect(p.samples[0]).toMatchObject({ name: 'jobs_total', value: 17, timestampMs: 1700000000500 });
    expect(p.families.get('jobs')).toMatchObject({ type: 'counter', unit: 'jobs', help: 'Jobs run.' });
    expect(familyOf('jobs_total', p.families)).toMatchObject({ family: { name: 'jobs' }, suffix: '_total' });
    expect(familyOf('jobs_created', p.families)).toMatchObject({ family: { name: 'jobs' }, suffix: '_created' });
    expect(countFamilies(p)).toBe(1);
  });

  it('joins metric prefixes', () => {
    expect(prefixMetric('myapp', 'up')).toBe('myapp.up');
    expect(prefixMetric('myapp_', 'up')).toBe('myapp_up');
    expect(prefixMetric(null, 'up')).toBe('up');
  });
});

describe('Prometheus sample conversion', () => {
  const base = { seriesPrefix: 't|', targetLabels: { job: 'api', instance: 'api:9100' } };

  it('turns counters into deltas, gauges into gauges and adds target labels', () => {
    const tracker = new CumulativeTracker();
    const expo = (n: number) =>
      parsePromText(
        [
          '# HELP reqs_total Requests.',
          '# TYPE reqs_total counter',
          `reqs_total{code="200"} ${n}`,
          '# TYPE temp gauge',
          'temp{job="exporter"} 21.5',
          'temp{job="exporter",room="x"} NaN',
          'untyped_thing 7',
        ].join('\n'),
      );
    const first = convertPromSamples(expo(100), { ...base, tracker, now: 1_000_000, tags: { env: 'prod' }, metricPrefix: 'node' });
    expect(first.records.map((r) => [r.name, r.kind, r.value])).toEqual([
      ['node.temp', 'gauge', 21.5],
      ['node.untyped_thing', 'gauge', 7],
    ]);
    expect(first.records[0]!.tags).toEqual({ exported_job: 'exporter', job: 'api', instance: 'api:9100', env: 'prod' });

    const second = convertPromSamples(expo(130), { ...base, tracker, now: 1_030_000 });
    expect(second.records[0]).toEqual({
      name: 'reqs_total',
      kind: 'count',
      timestamp: 1_030_000,
      value: 30,
      tags: { code: '200', job: 'api', instance: 'api:9100' },
      host: null,
      description: 'Requests.',
    });
    // A counter reset: the new raw value is the increase since the restart.
    const third = convertPromSamples(expo(4), { ...base, tracker, now: 1_060_000 });
    expect(third.records[0]).toMatchObject({ name: 'reqs_total', value: 4 });
  });

  it('uses OpenMetrics _created as the start time of a fresh counter', () => {
    const now = 1_700_000_100_000;
    const p = parsePromText(['# TYPE jobs counter', 'jobs_total 5', `jobs_created ${(now - 60_000) / 1000}`].join('\n'), { openMetrics: true });
    const out = convertPromSamples(p, { ...base, tracker: new CumulativeTracker(), now });
    expect(out.records.map((r) => [r.name, r.kind, r.value])).toEqual([['jobs_total', 'count', 5]]);
  });

  it('turns histograms and summaries into distributions', () => {
    const tracker = new CumulativeTracker();
    const expo = (scale: number) =>
      parsePromText(
        [
          '# TYPE latency_seconds histogram',
          `latency_seconds_bucket{route="/",le="0.1"} ${10 * scale}`,
          `latency_seconds_bucket{route="/",le="0.5"} ${18 * scale}`,
          `latency_seconds_bucket{route="/",le="+Inf"} ${20 * scale}`,
          `latency_seconds_sum{route="/"} ${3 * scale}`,
          `latency_seconds_count{route="/"} ${20 * scale}`,
          '# TYPE rpc_seconds summary',
          'rpc_seconds{quantile="0.5"} 0.05',
          'rpc_seconds{quantile="0.99"} 0.4',
          `rpc_seconds_sum ${2 * scale}`,
          `rpc_seconds_count ${40 * scale}`,
        ].join('\n'),
      );
    const first = convertPromSamples(expo(1), { ...base, tracker, now: 1_000_000 });
    // Cumulative state is unknown on the first scrape: only the quantile gauges are emitted.
    expect(first.records.map((r) => [r.name, r.kind, r.value, r.tags.quantile])).toEqual([
      ['rpc_seconds.quantile', 'gauge', 0.05, '0.5'],
      ['rpc_seconds.quantile', 'gauge', 0.4, '0.99'],
    ]);
    const second = convertPromSamples(expo(3), { ...base, tracker, now: 1_015_000 });
    const hist = second.records.find((r) => r.name === 'latency_seconds')!;
    expect(hist).toMatchObject({ kind: 'distribution', tags: { route: '/', job: 'api', instance: 'api:9100' } });
    // Increase: 20 → 60 observations, 0 → 0.1 holds 20, (0.1, 0.5] 16, (0.5, +Inf) 4.
    expect(hist.summary).toMatchObject({ count: 40, sum: 6 });
    expect(hist.summary!.min).toBeLessThanOrEqual(0.1);
    expect(hist.summary!.max).toBeGreaterThanOrEqual(0.5);
    const summary = second.records.find((r) => r.name === 'rpc_seconds')!;
    expect(summary).toMatchObject({ kind: 'distribution', value: 0.05, summary: { count: 80, sum: 4 } });
  });
});

describe('scrape header secrets', () => {
  it('encrypts sensitive values, masks them and keeps them when the mask is sent back', () => {
    const stored = storeHeaders('s3cret', { Authorization: 'Bearer abc', 'X-Tenant': 'acme' });
    expect(stored['X-Tenant']).toBe('acme');
    expect(stored.Authorization).toMatch(/^enc:v1:/);
    expect(JSON.stringify(stored)).not.toContain('abc');
    expect(maskHeaders(stored)).toEqual({ Authorization: SECRET_MASK, 'X-Tenant': 'acme' });
    expect(openHeaders('s3cret', stored)).toEqual({ Authorization: 'Bearer abc', 'X-Tenant': 'acme' });
    const again = storeHeaders('s3cret', { authorization: SECRET_MASK, 'X-Tenant': 'umbrella' }, stored);
    expect(openHeaders('s3cret', again)).toEqual({ authorization: 'Bearer abc', 'X-Tenant': 'umbrella' });
    expect(() => openHeaders('other', stored)).toThrow(/could not be decrypted/);
  });
});

// ---------------------------------------------------------------- API + real HTTP scrapes

let h: Harness;
let server: http.Server;
let base: string;
const seen: Array<{ url: string; headers: http.IncomingHttpHeaders }> = [];
let counter = 0;

const EXPOSITION = () =>
  [
    '# HELP app_requests_total Requests.',
    '# TYPE app_requests_total counter',
    `app_requests_total{code="200"} ${counter}`,
    '# TYPE app_queue_depth gauge',
    'app_queue_depth 3',
    '# TYPE app_latency_seconds histogram',
    `app_latency_seconds_bucket{le="0.25"} ${counter}`,
    `app_latency_seconds_bucket{le="+Inf"} ${counter * 2}`,
    `app_latency_seconds_sum ${counter / 2}`,
    `app_latency_seconds_count ${counter * 2}`,
    '',
  ].join('\n');

beforeAll(async () => {
  h = await bootIntake();
  server = http.createServer((req, res) => {
    seen.push({ url: req.url ?? '', headers: req.headers });
    if (req.url === '/metrics') {
      res.setHeader('content-type', 'text/plain; version=0.0.4');
      return res.end(EXPOSITION());
    }
    if (req.url === '/gz') {
      res.setHeader('content-type', 'text/plain; version=0.0.4');
      res.setHeader('content-encoding', 'gzip');
      return res.end(zlib.gzipSync(EXPOSITION()));
    }
    if (req.url === '/redirect') {
      res.statusCode = 302;
      res.setHeader('location', '/metrics');
      return res.end();
    }
    if (req.url === '/html') {
      res.setHeader('content-type', 'text/html');
      return res.end('<!doctype html><html><body>Hello</body></html>');
    }
    if (req.url === '/slow') return void setTimeout(() => res.end('slow 1\n'), 2_000);
    res.statusCode = 404;
    res.end('not found');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await h?.close();
  await new Promise((resolve) => server?.close(resolve));
});

beforeEach(() => {
  stores.reset();
  seen.length = 0;
});

describe('scrape targets API', () => {
  it('creates, masks, updates and deletes targets with audit entries', async () => {
    const created = await h.api<Json>('POST', '/telemetry/scrape-targets', {
      name: 'Billing API',
      url: 'http://scraper:pa%3Ass@billing.internal:9100/metrics',
      intervalSeconds: 15,
      timeoutMs: 30_000,
      tags: { team: 'payments' },
      headers: { 'X-Scope-OrgID': 'acme' },
      metricPrefix: '',
    });
    expect(created).toMatchObject({
      name: 'Billing API',
      url: 'http://billing.internal:9100/metrics',
      enabled: true,
      intervalSeconds: 15,
      // The timeout is clamped to the interval.
      timeoutMs: 15_000,
      tags: { team: 'payments' },
      headers: { 'X-Scope-OrgID': 'acme', Authorization: SECRET_MASK },
      metricPrefix: null,
      lastStatus: null,
    });
    expect(created.nextScrapeAt).toBeTruthy();

    const viewer = await h.addUser('Vera', 'viewer');
    expect((await h.api<Json[]>('GET', '/telemetry/scrape-targets', undefined, viewer.cookie)).map((t) => t.name)).toEqual(['Billing API']);
    expect((await h.apiRaw('POST', '/telemetry/scrape-targets', { name: 'x', url: 'http://x/metrics' }, viewer.cookie)).statusCode).toBe(403);

    const bad = await h.apiRaw('POST', '/telemetry/scrape-targets', { name: 'x', url: 'ftp://x/metrics' });
    expect(bad.statusCode).toBe(400);
    expect(bad.body).toContain('http://');
    expect((await h.apiRaw('POST', '/telemetry/scrape-targets', { name: 'x', url: 'http://x', intervalSeconds: 1 })).statusCode).toBe(400);
    expect((await h.apiRaw('POST', '/telemetry/scrape-targets', { name: 'x', url: 'http://x', headers: { 'Content-Length': '1' } })).statusCode).toBe(400);
    expect((await h.apiRaw('POST', '/telemetry/scrape-targets', { name: 'x', url: 'http://x', metricPrefix: '9bad' })).statusCode).toBe(400);

    const updated = await h.api<Json>('PATCH', `/telemetry/scrape-targets/${created.id}`, {
      enabled: false,
      headers: { Authorization: SECRET_MASK, 'X-Scope-OrgID': 'umbrella' },
      metricPrefix: 'billing',
    });
    expect(updated).toMatchObject({ enabled: false, headers: { Authorization: SECRET_MASK, 'X-Scope-OrgID': 'umbrella' }, metricPrefix: 'billing', timeoutMs: 15_000 });

    expect(await h.api('DELETE', `/telemetry/scrape-targets/${created.id}`)).toEqual({ ok: true });
    expect((await h.apiRaw('GET', `/telemetry/scrape-targets/${created.id}`)).statusCode).toBe(404);
    const { entries } = await h.api<{ entries: Json[] }>('GET', '/audit?entityType=scrape_target');
    expect(entries.map((e) => e.action)).toEqual(['delete', 'update', 'create']);
    expect(entries[1]!.meta.changed).toEqual(['enabled', 'headers', 'metricPrefix']);
    expect(JSON.stringify(entries)).not.toContain('pa:ss');
  });

  it('test-scrapes an endpoint without storing anything', async () => {
    counter = 10;
    const preview = await h.api<Json>('POST', '/telemetry/scrape-targets/test', { url: `${base}/gz`, headers: { Authorization: 'Bearer t0k' } });
    expect(preview).toMatchObject({ ok: true, statusCode: 200, sampleCount: 6, familyCount: 3, error: null, warnings: [] });
    expect(preview.samples[0]).toEqual({ name: 'app_requests_total', type: 'counter', labels: { code: '200' }, value: '10' });
    expect(preview.samples[2]).toMatchObject({ name: 'app_latency_seconds_bucket', type: 'histogram', labels: { le: '0.25' } });
    expect(seen[0]!.headers).toMatchObject({ authorization: 'Bearer t0k', 'accept-encoding': 'gzip, deflate', 'user-agent': 'Opsvorn-Scraper/0.1' });
    expect(seen[0]!.headers.accept).toContain('text/plain;version=0.0.4');
    expect(stores.metrics).toHaveLength(0);

    const redirected = await h.api<Json>('POST', '/telemetry/scrape-targets/test', { url: `${base}/redirect` });
    expect(redirected).toMatchObject({ ok: true, sampleCount: 6 });
    expect(await h.api<Json>('POST', '/telemetry/scrape-targets/test', { url: `${base}/missing` })).toMatchObject({ ok: false, statusCode: 404, error: 'HTTP 404 Not Found' });
    const html = await h.api<Json>('POST', '/telemetry/scrape-targets/test', { url: `${base}/html` });
    expect(html).toMatchObject({ ok: false, sampleCount: 0 });
    expect(html.error).toMatch(/HTML/);
    const slow = await h.api<Json>('POST', '/telemetry/scrape-targets/test', { url: `${base}/slow`, timeoutMs: 500 });
    expect(slow).toMatchObject({ ok: false, error: 'Timed out after 500 ms' });
    const refused = await h.api<Json>('POST', '/telemetry/scrape-targets/test', { url: 'http://127.0.0.1:1/metrics' });
    expect(refused.error).toMatch(/Connection refused/);
  });

  it('scrapes on demand: gauges first, counter and histogram deltas on the next scrape', async () => {
    const target = await h.api<Json>('POST', '/telemetry/scrape-targets', {
      name: 'app',
      url: `${base}/metrics`,
      tags: { env: 'test' },
      headers: { Authorization: 'Bearer s3cret' },
    });
    counter = 100;
    const after1 = await h.api<Json>('POST', `/telemetry/scrape-targets/${target.id}/scrape`);
    expect(after1).toMatchObject({ lastStatus: 'ok', lastError: null, lastSampleCount: 6 });
    expect(seen.at(-1)!.headers.authorization).toBe('Bearer s3cret');
    const instance = base.replace('http://', '');
    expect(stores.metrics.map((m) => [m.name, m.kind, m.value])).toEqual([
      ['app_queue_depth', 'gauge', 3],
      ['up', 'gauge', 1],
      ['scrape_duration_seconds', 'gauge', expect.any(Number)],
      ['scrape_samples_scraped', 'gauge', 6],
    ]);
    expect(stores.metrics[0]!.tags).toEqual({ job: 'app', instance, env: 'test' });

    stores.reset();
    counter = 160;
    await new Promise((r) => setTimeout(r, 5));
    await h.api<Json>('POST', `/telemetry/scrape-targets/${target.id}/scrape`);
    const byName = Object.fromEntries(stores.metrics.map((m) => [m.name, m]));
    expect(byName.app_requests_total).toMatchObject({ kind: 'count', value: 60, tags: { code: '200', job: 'app', instance, env: 'test' } });
    expect(byName.app_latency_seconds).toMatchObject({ kind: 'distribution', summary: { count: 120, sum: 30 } });

    const usage = await h.api<Json>('GET', '/telemetry/sources');
    expect(JSON.stringify(usage)).toContain('scrape');
  });

  it('records failures with up=0 and storage problems', async () => {
    const target = await h.api<Json>('POST', '/telemetry/scrape-targets', { name: 'broken', url: `${base}/missing` });
    const after = await h.api<Json>('POST', `/telemetry/scrape-targets/${target.id}/scrape`);
    expect(after).toMatchObject({ lastStatus: 'error', lastError: 'HTTP 404 Not Found', lastSampleCount: 0 });
    expect(stores.metrics.find((m) => m.name === 'up')).toMatchObject({ value: 0, tags: { job: 'broken' } });

    stores.reset();
    stores.mode = 'throw';
    const ok = await h.api<Json>('PATCH', `/telemetry/scrape-targets/${target.id}`, { url: `${base}/metrics` });
    expect(ok.url).toBe(`${base}/metrics`);
    const failed = await h.api<Json>('POST', `/telemetry/scrape-targets/${target.id}/scrape`);
    expect(failed).toMatchObject({ lastStatus: 'error', lastSampleCount: 6 });
    expect(failed.lastError).toMatch(/temporarily unavailable/);
  });

  it('runs due targets from the scheduler and advances nextScrapeAt', async () => {
    const target = await h.api<Json>('POST', '/telemetry/scrape-targets', { name: 'scheduled', url: `${base}/metrics`, intervalSeconds: 60 });
    const scheduler = scrapeScheduler(h.opsvorn.ctx);
    const before = Date.now();
    expect(await scheduler.tick()).toBeGreaterThanOrEqual(1);
    for (let i = 0; i < 100 && scheduler.running; i++) await new Promise((r) => setTimeout(r, 20));
    const after = await h.api<Json>('GET', `/telemetry/scrape-targets/${target.id}`);
    expect(after.lastStatus).toBe('ok');
    expect(Date.parse(after.nextScrapeAt)).toBeGreaterThanOrEqual(before + 59_000);
    expect(stores.metrics.some((m) => m.name === 'up' && m.tags.job === 'scheduled')).toBe(true);
    // Nothing is due again until an interval has passed.
    expect(await scheduler.tick()).toBe(0);
    await h.api('PATCH', `/telemetry/scrape-targets/${target.id}`, { intervalSeconds: 30 });
    expect(await scheduler.tick()).toBe(1);
    await scheduler.stop();
    expect(scheduler.running).toBe(0);
  });
});
