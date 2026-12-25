import zlib from 'node:zlib';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { esDocToLog, esVersion, indexSource, parseBulk } from '../src/telemetry/shippers/elasticsearch';
import { bootIntake, type Harness, type Json } from './intake-helpers';
import { stores } from './intake-stores';
import { captured } from './shippers-helpers';

vi.mock('../src/telemetry/logs/store', async (orig) => ({ ...(await orig<object>()), ...(await import('./intake-stores')).logsStore }));
vi.mock('../src/telemetry/metrics/store', async (orig) => ({ ...(await orig<object>()), ...(await import('./intake-stores')).metricsStore }));

const NOW = Date.parse('2026-12-13T00:00:00Z');
const TRACE = '4bf92f3577b34da6a3ce929d0e0e4736';
const ndjson = (...lines: unknown[]) => `${lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n')}\n`;

describe('Elasticsearch document mapping', () => {
  it.each([
    ['filebeat-8.17.0-2026.12.13', 'filebeat'],
    ['logs-nginx.access-default', 'nginx.access'],
    ['.ds-logs-checkout-default-2026.12.13-000001', 'checkout'],
    ['logstash-2026.12.13', 'logstash'],
    ['logstash-2026.12.13-000002', 'logstash'],
    ['fluentd-2026.12', 'fluentd'],
    ['app-logs-000001', 'app-logs'],
    ['App-Logs', 'app-logs'],
    ['', 'elasticsearch'],
  ])('names the source of index %j as %j', (index, source) => {
    expect(indexSource(index)).toBe(source);
  });

  it('maps ECS documents, labels, tags and Kubernetes metadata', () => {
    const log = esDocToLog(
      {
        '@timestamp': '2026-12-13T00:00:05.250Z',
        '@version': '1',
        message: 'payment declined',
        log: { level: 'WARNING', logger: 'payments' },
        service: { name: 'checkout', environment: 'prod', version: '2.3.1' },
        host: { name: 'web-1', os: { family: 'debian' } },
        trace: { id: TRACE },
        event: { dataset: 'checkout.app' },
        labels: { team: 'payments', tier: 1 },
        tags: ['beats_input_codec_plain_applied', 'region:eu'],
        kubernetes: { namespace: 'shop', pod: { name: 'checkout-7d9' } },
        order: { id: 1042 },
      },
      'logs-checkout-default',
      NOW,
    );
    expect(log).toEqual({
      timestamp: NOW + 5250,
      status: 'warn',
      message: 'payment declined',
      source: 'checkout.app',
      service: 'checkout',
      env: 'prod',
      host: 'web-1',
      traceId: TRACE,
      attributes: { log: { logger: 'payments' }, host: { os: { family: 'debian' } }, event: { dataset: 'checkout.app' }, kubernetes: { namespace: 'shop', pod: { name: 'checkout-7d9' } }, order: { id: 1042 } },
      tags: {
        index: 'logs-checkout-default',
        team: 'payments',
        tier: '1',
        beats_input_codec_plain_applied: '',
        region: 'eu',
        'kubernetes.namespace': 'shop',
        'kubernetes.pod.name': 'checkout-7d9',
        version: '2.3.1',
      },
    });
  });

  it('keeps documents without a message as JSON and falls back to the receive time', () => {
    const log = esDocToLog({ user: 'u-17', action: 'login' }, 'audit', NOW);
    expect([log.timestamp, log.status, log.message, log.source]).toEqual([NOW, 'info', '{"user":"u-17","action":"login"}', 'audit']);
  });

  it('reports the client version to Beats and the compatibility major to clients that ask for one', () => {
    expect(esVersion({})).toBe('8.17.0');
    expect(esVersion({ 'user-agent': 'Elastic-filebeat/8.15.3 (linux; amd64; abc; 2024-10-01)' })).toBe('8.15.3');
    expect(esVersion({ 'user-agent': 'Elastic-Metricbeat/7.17.9 (darwin; arm64)' })).toBe('7.17.9');
    expect(esVersion({ 'user-agent': 'Elastic-filebeat/6.8.0' })).toBe('8.17.0');
    expect(esVersion({ accept: 'application/vnd.elasticsearch+json; compatible-with=7' })).toBe('7.17.25');
    expect(esVersion({ 'content-type': 'application/vnd.elasticsearch+x-ndjson; compatible-with=9' })).toBe('9.1.0');
    expect(esVersion({ 'user-agent': 'Elastic-filebeat/8.15.3' }, '8.11.0')).toBe('8.11.0');
  });
});

describe('Elasticsearch bulk parsing', () => {
  it('parses all four actions, CRLF lines and per-item document errors', () => {
    const body = [
      '{"index":{"_index":"app","_id":"a1"}}',
      '{"message":"one"}',
      '{"create":{}}',
      '{"message":"two"}',
      '{"delete":{"_index":"app","_id":"gone"}}',
      '{"update":{"_id":"a1"}}',
      '{"doc":{"message":"three"},"doc_as_upsert":true}',
      '{"update":{"_id":"a2"}}',
      '{"script":{"source":"ctx._source.n++"}}',
      '{"update":{"_id":"a3"}}',
      '{"retry_on_conflict":3}',
      '{"index":{}}',
      '{"message":"broken',
      '{"index":{}}',
      '[1,2]',
    ].join('\r\n');
    const r = parseBulk(body, 'default-index', NOW);
    expect(r.failure).toBeNull();
    expect(r.items.map((i) => [i.action, i.index, i.status, i.result ?? i.error?.type])).toEqual([
      ['index', 'app', 201, 'created'],
      ['create', 'default-index', 201, 'created'],
      ['delete', 'app', 404, 'not_found'],
      ['update', 'default-index', 200, 'updated'],
      ['update', 'default-index', 400, 'illegal_argument_exception'],
      ['update', 'default-index', 400, 'action_request_validation_exception'],
      ['index', 'default-index', 400, 'document_parsing_exception'],
      ['index', 'default-index', 400, 'document_parsing_exception'],
    ]);
    expect(r.items[0]!.id).toBe('a1');
    expect(r.items[1]!.id).toMatch(/^[\w-]{20}$/);
    expect(r.logs.map((l) => l.message)).toEqual(['one', 'two', 'three']);
    expect(r.items.map((i) => i.log)).toEqual([0, 1, null, 2, null, null, null, null]);
    expect(r.errors).toHaveLength(4);
    expect(r.errors[3]).toMatch(/^line 15: \[15:1\] failed to parse: the document is not a JSON object/);
  });

  it.each([
    ['a malformed action line', '{"index":\n{}\n', 'x_content_parse_exception', '[1:1] Malformed action/metadata line [1], expected START_OBJECT'],
    ['an unknown action', '{"upsert":{"_index":"a"}}\n{}\n', 'illegal_argument_exception', 'Malformed action/metadata line [1], expected field [create], [delete], [index] or [update] but found [upsert]'],
    ['two actions on one line', '{"index":{},"create":{}}\n{}\n', 'illegal_argument_exception', 'Malformed action/metadata line [1], expected field [create], [delete], [index] or [update] but found [index]'],
    ['a missing index', '{"index":{}}\n{}\n', 'action_request_validation_exception', 'Validation Failed: 1: index is missing for the action on line [1];'],
    ['a missing source', '{"index":{"_index":"a"}}\n{"m":1}\n{"index":{"_index":"a"}}\n', 'illegal_argument_exception', 'The bulk request must be terminated by a newline [\\n]; the source for the action on line [3] is missing'],
  ])('rejects %s', (_name, body, type, reason) => {
    expect(parseBulk(body, null, NOW).failure).toEqual({ type, reason });
  });
});

describe('Elasticsearch endpoints', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await bootIntake();
  });
  afterAll(async () => h?.close());
  beforeEach(() => stores.reset());

  const es = (method: string, path: string, payload?: unknown, headers: Record<string, string> = {}) =>
    h.send(method, `/elasticsearch${path}`, typeof payload === 'object' && !Buffer.isBuffer(payload) ? JSON.stringify(payload) : payload, {
      key: null,
      headers: { authorization: `ApiKey ${h.key}`, 'content-type': 'application/json', ...headers },
    });

  it('accepts the requests of the official JavaScript client', async () => {
    const responses: Json[] = [];
    for (const r of captured('elasticsearch/es-client-8.json', h.key)) {
      const res = await h.send(r.method, `/elasticsearch${r.url}`, r.payload, { key: null, headers: r.headers });
      expect(res.headers['x-elastic-product']).toBe('Elasticsearch');
      expect(res.headers['content-type']).toBe('application/vnd.elasticsearch+json;compatible-with=8');
      responses.push({ status: res.statusCode, body: res.json() });
    }
    const [first, doc, second] = responses as [Json, Json, Json];
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({
      errors: false,
      items: [
        { create: { _index: 'logs-checkout-default', status: 201, result: 'created', _version: 1, _seq_no: 0 } },
        { create: { _index: 'logs-checkout-default', status: 201, result: 'created', _version: 1, _seq_no: 1 } },
      ],
    });
    expect(doc).toMatchObject({ status: 201, body: { _index: 'app-logs', result: 'created', _shards: { total: 1, successful: 1, failed: 0 } } });
    expect(second.body).toMatchObject({
      errors: false,
      items: [
        { index: { _index: 'app-logs', _id: 'evt-1', status: 201, result: 'created' } },
        { delete: { _index: 'app-logs', _id: 'evt-0', status: 404, result: 'not_found' } },
        { update: { _index: 'app-logs', _id: 'evt-1', status: 200, result: 'updated' } },
      ],
    });
    expect(stores.logs.map((l) => [l.message, l.status, l.source, l.service ?? null, l.host ?? null, l.traceId ?? null])).toEqual([
      ['GET /api/orders 200', 'info', 'checkout', 'checkout', 'web-1', null],
      ['POST /api/pay 502', 'error', 'checkout', 'checkout', 'web-2', TRACE],
      ['cache miss ratio high', 'warn', 'app-logs', null, null, null],
      ['user signed in', 'info', 'app-logs', null, null, null],
      ['ignored update', 'info', 'app-logs', null, null, null],
    ]);
    expect(stores.logs.slice(0, 4).map((l) => l.timestamp)).toEqual([NOW, NOW + 1000, NOW + 2000, NOW + 3000]);
    expect(stores.logs[0]!.attributes).toEqual({ http: { response: { status_code: 200 } } });
    expect(stores.logs[2]!.attributes).toEqual({ ratio: 0.42 });
  });

  it('answers the product check and the calls shippers make at startup', async () => {
    const info = await es('GET', '/');
    expect([info.statusCode, info.json().version.number, info.json().tagline]).toEqual([200, '8.17.0', 'You Know, for Search']);
    expect((await es('GET', '/', undefined, { 'user-agent': 'Elastic-filebeat/8.15.3 (linux; amd64)' })).json().version.number).toBe('8.15.3');
    expect((await es('HEAD', '/')).statusCode).toBe(200);
    expect((await es('GET', '/_license')).json().license.status).toBe('active');
    expect((await es('GET', '/_xpack')).statusCode).toBe(200);
    expect((await es('GET', '/_cluster/health')).json().status).toBe('green');
    expect((await es('GET', '/_nodes/http')).json().nodes).toEqual({});
    expect((await es('POST', '/logs-*/_search', { size: 0 })).json().hits.hits).toEqual([]);
    expect((await es('GET', '/_alias/filebeat')).statusCode).toBe(404);
  });

  it('keeps the templates, policies and pipelines it is sent until they are deleted', async () => {
    const template = { index_patterns: ['opsvorn-*'], data_stream: {}, priority: 200 };
    const missing = await es('GET', '/_index_template/opsvorn');
    expect([missing.statusCode, missing.json().error.type]).toEqual([404, 'resource_not_found_exception']);
    expect((await es('PUT', '/_index_template/opsvorn', template)).json()).toEqual({ acknowledged: true });
    expect((await es('GET', '/_index_template/opsvorn')).json()).toEqual({ index_templates: [{ name: 'opsvorn', index_template: template }] });
    expect((await es('DELETE', '/_index_template/opsvorn')).json()).toEqual({ acknowledged: true });
    expect((await es('GET', '/_index_template/opsvorn')).statusCode).toBe(404);

    expect((await es('GET', '/_ilm/policy/filebeat')).json().error.reason).toBe('Lifecycle policy not found: filebeat');
    await es('PUT', '/_ilm/policy/filebeat', { policy: { phases: { hot: { actions: {} } } } });
    expect((await es('GET', '/_ilm/policy/filebeat')).json().filebeat).toMatchObject({ version: 1, policy: { phases: { hot: { actions: {} } } } });

    expect((await es('GET', '/_ingest/pipeline/geoip')).statusCode).toBe(404);
    expect((await es('PUT', '/_ingest/pipeline/geoip', { processors: [] })).statusCode).toBe(200);
    expect((await es('GET', '/_ingest/pipeline/geoip')).json()).toEqual({ geoip: { processors: [] } });

    expect((await es('GET', '/_data_stream/logs-app-default')).json().error.type).toBe('index_not_found_exception');
    await es('PUT', '/_data_stream/logs-app-default');
    expect((await es('GET', '/_data_stream/logs-app-default')).json().data_streams[0]).toMatchObject({ name: 'logs-app-default', status: 'GREEN' });

    const bad = await es('PUT', '/_index_template/broken', '{"index_patterns":');
    expect([bad.statusCode, bad.json().error.type]).toEqual([400, 'parse_exception']);
  });

  it('knows the indices it has written to and acknowledges index management calls', async () => {
    expect((await es('GET', '/orders')).json().error).toMatchObject({ type: 'index_not_found_exception', reason: 'no such index [orders]' });
    await es('POST', '/orders/_bulk', ndjson({ index: {} }, { message: 'order placed' }), { 'content-type': 'application/x-ndjson' });
    expect((await es('GET', '/orders')).json().orders.settings.index.provided_name).toBe('orders');
    expect((await es('GET', '/orders/_mapping')).json()).toEqual({ orders: { mappings: {} } });
    expect((await es('PUT', '/orders/_mapping', { properties: {} })).json()).toEqual({ acknowledged: true });
    expect((await es('PUT', '/archive', { settings: {} })).json()).toEqual({ acknowledged: true, shards_acknowledged: true, index: 'archive' });
    expect((await es('DELETE', '/orders')).json()).toEqual({ acknowledged: true });
    expect((await es('GET', '/orders/_settings')).statusCode).toBe(404);
  });

  it('writes single documents with _doc, _create and _update', async () => {
    const put = await es('PUT', '/audit/_doc/a-1', { message: 'role changed', level: 'notice' });
    expect([put.statusCode, put.json()._id, put.json().result]).toEqual([201, 'a-1', 'created']);
    expect((await es('PUT', '/audit/_create/a-2', { message: 'key created' })).statusCode).toBe(201);
    const update = await es('POST', '/audit/_update/a-1', { doc: { message: 'role changed again' } });
    expect([update.statusCode, update.json().result]).toEqual([200, 'updated']);
    expect((await es('POST', '/audit/_update/a-3', { upsert: { message: 'upserted' } })).statusCode).toBe(200);
    expect(stores.logs.map((l) => [l.message, l.source])).toEqual([
      ['role changed', 'audit'],
      ['key created', 'audit'],
      ['role changed again', 'audit'],
      ['upserted', 'audit'],
    ]);

    const script = await es('POST', '/audit/_update/a-1', { script: { source: 'ctx._source.n++' } });
    expect([script.statusCode, script.json().error.type]).toEqual([400, 'illegal_argument_exception']);
    const noDoc = await es('POST', '/audit/_update/a-1', { retry_on_conflict: 1 });
    expect([noDoc.statusCode, noDoc.json().error.reason]).toEqual([400, 'Validation Failed: 1: script or doc is missing;']);
    const broken = await es('POST', '/audit/_doc', '{"message":');
    expect([broken.statusCode, broken.json().error.type]).toEqual([400, 'document_parsing_exception']);
    expect((await es('POST', '/audit/_doc', '')).json().error.reason).toBe('request body is required');
  });

  it('rejects malformed bulk bodies like Elasticsearch and counts bad documents as rejected', async () => {
    const malformed = await es('POST', '/_bulk', '{"index":\n{}\n');
    expect([malformed.statusCode, malformed.json()]).toEqual([
      400,
      {
        error: {
          root_cause: [{ type: 'x_content_parse_exception', reason: '[1:1] Malformed action/metadata line [1], expected START_OBJECT' }],
          type: 'x_content_parse_exception',
          reason: '[1:1] Malformed action/metadata line [1], expected START_OBJECT',
        },
        status: 400,
      },
    ]);
    const empty = await es('POST', '/_bulk', '\n');
    expect([empty.statusCode, empty.json().error.reason]).toEqual([400, 'Validation Failed: 1: no requests added;']);

    const mixed = await es('POST', '/metrics-app/_bulk', zlib.gzipSync(ndjson({ index: {} }, { message: 'fine' }, { index: {} }, '{"message":')), {
      'content-encoding': 'gzip',
    });
    expect(mixed.statusCode).toBe(200);
    expect(mixed.json()).toMatchObject({
      errors: true,
      items: [{ index: { status: 201 } }, { index: { status: 400, error: { type: 'document_parsing_exception', index: 'metrics-app' } } }],
    });
    expect(stores.logs.map((l) => l.message)).toEqual(['fine']);
    const sources = await h.api<Json[]>('GET', '/telemetry/sources');
    expect(sources.find((s) => s.source === 'elasticsearch')).toMatchObject({ rejectedLastDay: 1 });
  });

  it('answers with security exceptions and challenges for bad credentials', async () => {
    const missing = await h.send('POST', '/elasticsearch/_bulk', ndjson({ index: { _index: 'a' } }, {}), { key: null });
    expect(missing.statusCode).toBe(401);
    expect(missing.headers['www-authenticate']).toEqual(['Basic realm="security", charset="UTF-8"', 'Bearer realm="security"', 'ApiKey']);
    expect(missing.json().error).toMatchObject({ type: 'security_exception', reason: 'missing authentication credentials for REST request [/_bulk]' });

    const invalid = await es('GET', '/', undefined, { authorization: `ApiKey vgi_${'z'.repeat(32)}` });
    expect([invalid.statusCode, invalid.json().error.reason]).toEqual([401, 'unable to authenticate with provided credentials and anonymous access is not allowed for this request']);

    const viewer = await h.api<{ token: string }>('POST', '/api-keys', { name: 'Read only', role: 'viewer' });
    const forbidden = await es('GET', '/', undefined, { authorization: `ApiKey ${viewer.token}` });
    expect([forbidden.statusCode, forbidden.json().error.type]).toEqual([403, 'security_exception']);

    // Beats and Logstash send `ApiKey base64(id:key)` or basic auth with the key as the password.
    const pair = Buffer.from(`opsvorn:${h.key}`).toString('base64');
    expect((await es('GET', '/', undefined, { authorization: `ApiKey ${pair}` })).statusCode).toBe(200);
    expect((await es('GET', '/', undefined, { authorization: `Basic ${pair}` })).statusCode).toBe(200);
  });

  it('answers unknown endpoints like Elasticsearch does', async () => {
    const res = await es('GET', '/_cat/indices?v');
    expect([res.statusCode, res.json()]).toEqual([400, { error: 'no handler found for uri [/_cat/indices] and method [GET]', status: 400 }]);
    expect((await es('PATCH', '/_bulk', '')).statusCode).toBe(400);
  });

  it('answers 503 with a retry hint while storage is down', async () => {
    stores.mode = 'throw';
    const res = await es('POST', '/_bulk', ndjson({ index: { _index: 'a' } }, { message: 'lost' }));
    expect([res.statusCode, res.headers['retry-after'], res.json().error.type]).toEqual([503, '30', 'unavailable_shards_exception']);
  });
});
