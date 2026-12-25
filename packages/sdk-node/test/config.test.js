'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { loadConfig, instrumentationEnabled, parseColonTags, parseEqualsList } = require('../lib/config');

const appRoot = path.join(__dirname, 'fixtures', 'app-root');

test('defaults', () => {
  const c = loadConfig({ appRoot }, {});
  assert.equal(c.enabled, true);
  assert.equal(c.debug, false);
  assert.equal(c.startupLogs, true);
  assert.equal(c.endpoint, 'http://localhost:3000');
  assert.deepEqual(c.endpoints, {
    traces: 'http://localhost:3000/v1/traces',
    logs: 'http://localhost:3000/v1/logs',
    metrics: 'http://localhost:3000/v1/metrics',
  });
  assert.equal(c.ingestKey, undefined);
  assert.equal(c.sampleRate, 1);
  assert.deepEqual(c.propagation, ['tracecontext', 'datadog']);
  assert.equal(c.remoteSampling, true);
  assert.equal(c.logsInjection, true);
  assert.equal(c.logsCapture, true);
  assert.equal(c.consoleCapture, false);
  assert.equal(c.runtimeMetrics, true);
  assert.equal(c.middlewareSpans, false);
  assert.equal(c.flushInterval, 5000);
  assert.equal(c.exportTimeout, 10_000);
  assert.equal(c.profiling, false);
  // service and version come from the application's package.json
  assert.equal(c.service, 'acme-checkout');
  assert.equal(c.version, '3.4.5');
  assert.equal(c.env, undefined);
  assert.equal(c.appRoot, appRoot);
  assert.equal(c.appRootExplicit, true);
});

test('the OPSVORN_* names win over the former VIGIL_* names, which still work', () => {
  const c = loadConfig(
    { appRoot },
    { OPSVORN_SERVICE: 'new', VIGIL_SERVICE: 'old', VIGIL_ENV: 'prod', OPSVORN_INGEST_KEY: 'vgi_new', VIGIL_INGEST_KEY: 'vgi_old' },
  );
  assert.deepEqual([c.service, c.env, c.ingestKey], ['new', 'prod', 'vgi_new']);
});

test('service, env and version: init > OPSVORN_* > OTEL_* > DD_*', () => {
  const env = {
    OPSVORN_SERVICE: 'opsvorn-svc',
    OTEL_SERVICE_NAME: 'otel-svc',
    DD_SERVICE: 'dd-svc',
    OPSVORN_ENV: 'opsvorn-env',
    DD_ENV: 'dd-env',
    OPSVORN_VERSION: 'opsvorn-ver',
    DD_VERSION: 'dd-ver',
    OTEL_RESOURCE_ATTRIBUTES: 'deployment.environment.name=otel-env,service.version=otel-ver',
  };
  const all = loadConfig({ appRoot, service: 'init-svc', env: 'init-env', version: 'init-ver' }, env);
  assert.deepEqual([all.service, all.env, all.version], ['init-svc', 'init-env', 'init-ver']);

  const opsvorn = loadConfig({ appRoot }, env);
  assert.deepEqual([opsvorn.service, opsvorn.env, opsvorn.version], ['opsvorn-svc', 'opsvorn-env', 'opsvorn-ver']);

  const otel = loadConfig({ appRoot }, { ...env, OPSVORN_SERVICE: '', OPSVORN_ENV: ' ', OPSVORN_VERSION: undefined });
  assert.deepEqual([otel.service, otel.env, otel.version], ['otel-svc', 'otel-env', 'otel-ver']);

  const dd = loadConfig({ appRoot }, { DD_SERVICE: 'dd-svc', DD_ENV: 'dd-env', DD_VERSION: 'dd-ver' });
  assert.deepEqual([dd.service, dd.env, dd.version], ['dd-svc', 'dd-env', 'dd-ver']);

  // OTEL_RESOURCE_ATTRIBUTES service.name and the older deployment.environment are understood
  const res = loadConfig({ appRoot }, { OTEL_RESOURCE_ATTRIBUTES: 'service.name=res-svc,deployment.environment=staging', DD_SERVICE: 'dd-svc' });
  assert.equal(res.service, 'res-svc');
  assert.equal(res.env, 'staging');

  // DD_TAGS / OPSVORN_TAGS service:, env:, version: are the last resort
  const tagged = loadConfig({ appRoot }, { OPSVORN_TAGS: 'env:qa,version:9', DD_TAGS: 'service:tagged' });
  assert.deepEqual([tagged.service, tagged.env, tagged.version], ['tagged', 'qa', '9']);
});

test('tags merge with later sources winning; service/env/version are not tags', () => {
  const c = loadConfig(
    { appRoot, tags: { owner: 'init', build: 42 } },
    {
      DD_TAGS: 'team:dd region:eu owner:dd',
      OTEL_RESOURCE_ATTRIBUTES: 'team=otel,cloud.region=eu-west-1,service.name=x',
      OPSVORN_TAGS: 'team:opsvorn, tier : web ,env:prod',
    },
  );
  assert.deepEqual(c.tags, { team: 'opsvorn', region: 'eu', owner: 'init', 'cloud.region': 'eu-west-1', tier: 'web', build: '42' });
  assert.equal(c.env, 'prod');
  const s = loadConfig({ appRoot, tags: 'a:1,b:2' }, {});
  assert.deepEqual(s.tags, { a: '1', b: '2' });
});

test('endpoint: init > OPSVORN_ENDPOINT > OTEL_EXPORTER_OTLP_ENDPOINT, per-signal OTLP endpoints', () => {
  const env = { OPSVORN_ENDPOINT: 'https://opsvorn.example.com/', OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318' };
  assert.equal(loadConfig({ appRoot, endpoint: 'http://init:1234/base' }, env).endpoint, 'http://init:1234/base');
  assert.equal(loadConfig({ appRoot }, env).endpoint, 'https://opsvorn.example.com');
  const otel = loadConfig({ appRoot }, { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318/', OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: 'http://logs:9000/custom' });
  assert.equal(otel.endpoints.traces, 'http://collector:4318/v1/traces');
  assert.equal(otel.endpoints.logs, 'http://logs:9000/custom');
  // An Opsvorn endpoint is used as is for every signal.
  const opsvorn = loadConfig({ appRoot }, { OPSVORN_ENDPOINT: 'http://opsvorn:3000/v1/traces', OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: 'http://logs:9000/custom' });
  assert.equal(opsvorn.endpoint, 'http://opsvorn:3000');
  assert.equal(opsvorn.endpoints.logs, 'http://opsvorn:3000/v1/logs');
  // Invalid values fall through to the next source.
  assert.equal(loadConfig({ appRoot }, { OPSVORN_ENDPOINT: 'ftp://nope', OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318' }).endpoint, 'http://collector:4318');
  assert.equal(loadConfig({ appRoot }, { OPSVORN_ENDPOINT: 'not a url' }).endpoint, 'http://localhost:3000');
});

test('ingest key from OPSVORN_INGEST_KEY, OTLP headers or a vgi_ DD_API_KEY', () => {
  const headers = loadConfig({ appRoot }, { OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Bearer%20vgi_from_header,x-team=core%2Cweb' });
  assert.equal(headers.ingestKey, 'vgi_from_header');
  assert.deepEqual(headers.headers, { 'x-team': 'core,web' });
  assert.equal(loadConfig({ appRoot }, { OPSVORN_INGEST_KEY: 'vgi_env', OTEL_EXPORTER_OTLP_HEADERS: 'authorization=Bearer x' }).ingestKey, 'vgi_env');
  assert.equal(loadConfig({ appRoot, ingestKey: 'vgi_init' }, { OPSVORN_INGEST_KEY: 'vgi_env' }).ingestKey, 'vgi_init');
  assert.equal(loadConfig({ appRoot }, { DD_API_KEY: 'vgi_dd' }).ingestKey, 'vgi_dd');
  assert.equal(loadConfig({ appRoot }, { DD_API_KEY: '0123456789abcdef' }).ingestKey, undefined);
  // Non-bearer authorization headers are passed through.
  assert.deepEqual(loadConfig({ appRoot }, { OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Basic abc' }).headers, { Authorization: 'Basic abc' });
});

test('sample rate: init > OPSVORN_SAMPLE_RATE > OTEL_TRACES_SAMPLER > DD_TRACE_SAMPLE_RATE, invalid values ignored', () => {
  assert.equal(loadConfig({ appRoot, sampleRate: 0.5 }, { OPSVORN_SAMPLE_RATE: '0.25' }).sampleRate, 0.5);
  assert.equal(loadConfig({ appRoot }, { OPSVORN_SAMPLE_RATE: '0.25', DD_TRACE_SAMPLE_RATE: '0.1' }).sampleRate, 0.25);
  assert.equal(loadConfig({ appRoot }, { OTEL_TRACES_SAMPLER: 'parentbased_traceidratio', OTEL_TRACES_SAMPLER_ARG: '0.1' }).sampleRate, 0.1);
  assert.equal(loadConfig({ appRoot }, { OTEL_TRACES_SAMPLER: 'always_off' }).sampleRate, 0);
  assert.equal(loadConfig({ appRoot }, { DD_TRACE_SAMPLE_RATE: '0.3' }).sampleRate, 0.3);
  assert.equal(loadConfig({ appRoot }, { OPSVORN_SAMPLE_RATE: '2', DD_TRACE_SAMPLE_RATE: '0.3' }).sampleRate, 0.3);
  assert.equal(loadConfig({ appRoot }, { OPSVORN_SAMPLE_RATE: 'half' }).sampleRate, 1);
  assert.equal(loadConfig({ appRoot, sampleRate: -1 }, {}).sampleRate, 1);
});

test('propagation styles', () => {
  assert.deepEqual(loadConfig({ appRoot, propagation: ['b3'] }, { OPSVORN_PROPAGATION: 'datadog' }).propagation, ['b3']);
  assert.deepEqual(loadConfig({ appRoot }, { OPSVORN_PROPAGATION: 'tracecontext, B3 ,datadog' }).propagation, ['tracecontext', 'b3', 'datadog']);
  assert.deepEqual(loadConfig({ appRoot }, { OTEL_PROPAGATORS: 'tracecontext,baggage,b3multi' }).propagation, ['tracecontext', 'b3multi']);
  // Datadog's "b3" means the multi-header format.
  assert.deepEqual(loadConfig({ appRoot }, { DD_TRACE_PROPAGATION_STYLE: 'datadog,b3' }).propagation, ['datadog', 'b3multi']);
  assert.deepEqual(loadConfig({ appRoot }, { OPSVORN_PROPAGATION: 'none' }).propagation, []);
  assert.deepEqual(loadConfig({ appRoot }, { OPSVORN_PROPAGATION: 'jaeger' }).propagation, ['tracecontext', 'datadog']);
});

test('booleans, numbers and the enabled switch', () => {
  const c = loadConfig({ appRoot }, { OPSVORN_LOGS_INJECTION: 'false', DD_LOGS_INJECTION: 'true', OPSVORN_RUNTIME_METRICS: '0', OPSVORN_CONSOLE_CAPTURE: 'yes', OPSVORN_DEBUG: 'maybe' });
  assert.equal(c.logsInjection, false);
  assert.equal(c.runtimeMetrics, false);
  assert.equal(c.consoleCapture, true);
  assert.equal(c.debug, false);
  assert.equal(loadConfig({ appRoot, logsInjection: true }, { OPSVORN_LOGS_INJECTION: 'false' }).logsInjection, true);
  assert.equal(loadConfig({ appRoot }, { DD_RUNTIME_METRICS_ENABLED: 'false' }).runtimeMetrics, false);

  assert.equal(loadConfig({ appRoot }, { OPSVORN_ENABLED: 'false' }).enabled, false);
  assert.equal(loadConfig({ appRoot }, { OTEL_SDK_DISABLED: 'true' }).enabled, false);
  assert.equal(loadConfig({ appRoot }, { OTEL_SDK_DISABLED: 'true', OPSVORN_ENABLED: 'true' }).enabled, true);
  assert.equal(loadConfig({ appRoot, enabled: false }, {}).enabled, false);

  assert.equal(loadConfig({ appRoot }, { OPSVORN_FLUSH_INTERVAL: '1000' }).flushInterval, 1000);
  assert.equal(loadConfig({ appRoot }, { OPSVORN_FLUSH_INTERVAL: '5' }).flushInterval, 5000);
  assert.equal(loadConfig({ appRoot }, { OTEL_EXPORTER_OTLP_TIMEOUT: '3000' }).exportTimeout, 3000);
  assert.equal(loadConfig({ appRoot, exportTimeout: 'soon' }, {}).exportTimeout, 10_000);
  // Wrongly typed init options never throw.
  assert.doesNotThrow(() => loadConfig(/** @type {any} */ ({ appRoot, service: 42, tags: 7, propagation: 3, instrumentations: {} }), {}));
  assert.doesNotThrow(() => loadConfig(/** @type {any} */ (null), {}));
});

test('instrumentations: enable lists, disable lists and aliases', () => {
  const off = loadConfig({ appRoot }, { OPSVORN_INSTRUMENTATIONS: '-pg,-redis' });
  assert.equal(instrumentationEnabled(off, 'pg'), false);
  assert.equal(instrumentationEnabled(off, 'redis'), false);
  assert.equal(instrumentationEnabled(off, 'express'), true);

  const only = loadConfig({ appRoot }, { OPSVORN_INSTRUMENTATIONS: 'http,express' });
  assert.equal(instrumentationEnabled(only, 'express'), true);
  assert.equal(instrumentationEnabled(only, 'pino'), false);

  const aliases = loadConfig({ appRoot, instrumentations: ['-postgres', '-undici'] }, { DD_TRACE_DISABLED_PLUGINS: 'mysql' });
  assert.equal(instrumentationEnabled(aliases, 'pg'), false);
  assert.equal(instrumentationEnabled(aliases, 'fetch'), false);
  assert.equal(instrumentationEnabled(aliases, 'mysql2'), false);
  assert.equal(instrumentationEnabled(aliases, 'http'), true);
});

test('tag and list parsers', () => {
  assert.deepEqual(parseColonTags('a:1, b : 2,,c', false), { a: '1', b: '2', c: '' });
  assert.deepEqual(parseColonTags('a:1 b:2,c:3', true), { a: '1', b: '2', c: '3' });
  assert.deepEqual(parseColonTags('url:http://x', false), { url: 'http://x' });
  assert.deepEqual(parseEqualsList('k=v%20w,bad,=x,z=%E0%A4%A'), { k: 'v w', z: '%E0%A4%A' });
});
