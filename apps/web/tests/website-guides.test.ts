import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import type { IntakeSetup } from '@shared/intake';
import type { MobileEndpoints } from '@shared/mobile';
import { GUIDES, sourceGuideGroups, type GuideContext } from '../src/pages/data-sources/guides';
import { SHIPPERS_GUIDES } from '../src/pages/data-sources/guides-shippers';
import { sdkSnippet, symbolSnippet } from '../src/pages/mobile/Setup';
import { destinationTestBlocked } from '../src/pages/pipelines/Destinations';
import { examples } from '../src/pages/services/ServiceDetail';
import { alarmEvent, alarmFromSns } from '../../server/src/telemetry/aws/alarms';
import { azureAlertEvents } from '../../server/src/telemetry/azure/alerts';
import { gcpAlertEvents } from '../../server/src/telemetry/gcp/alerts';

const base = 'https://opsvorn.example.com';
const context: GuideContext = {
  base,
  key: 'vgi_test',
  setup: {
    baseUrl: base,
    endpoints: {
      otlpTraces: '/v1/traces', otlpMetrics: '/v1/metrics', otlpLogs: '/v1/logs',
      datadogSeriesV1: '/api/v1/series', datadogSeriesV2: '/api/v2/series',
      datadogLogs: '/api/v2/logs', datadogValidate: '/api/v1/validate',
      prometheusRemoteWrite: '/api/v1/prometheus/remote_write', loki: '/loki/api/v1/push', zipkin: '/api/v2/spans',
    },
    statsd: { enabled: false, host: '127.0.0.1', port: null }, listeners: {},
    limits: { maxBodyBytes: 1024, maxDecompressedBytes: 2048 }, corsOrigins: [], browserOrigins: [],
  } satisfies IntakeSetup,
};

const endpoints: MobileEndpoints = {
  rum: `${base}/api/v2/rum`, logs: `${base}/api/v2/rum/logs`, traces: `${base}/api/v2/rum/spans`,
  symbolIntake: base, symbols: `${base}/api/v1/mobile/symbols`,
};
const vars = { token: 'vrc_test', appId: 'app', env: 'production', service: 'checkout', e: endpoints };

test('OpenTelemetry is first and generic HTTP examples use its endpoints without dropping compatible examples', () => {
  assert.equal(GUIDES[0]?.id, 'otel-collector');
  assert.equal(GUIDES.find((g) => g.group === 'apps')?.id, 'otel-sdk');
  const guide = GUIDES.find((g) => g.id === 'http')!;
  assert.equal(guide.source, 'otlp');
  assert.deepEqual(guide.snippets(context).slice(0, 2).map((s) => s.label), ['Logs', 'Metrics']);
  const snippets = guide.snippets(context);
  for (const [label, route, field] of [['Logs', '/v1/logs', 'resourceLogs'], ['Metrics', '/v1/metrics', 'resourceMetrics']] as const) {
    const code = snippets.find((s) => s.label === label)!.code;
    assert.match(code, new RegExp(route.replace('/', '\\/')));
    assert.ok(code.includes(field));
    assert.ok(code.includes('X-Opsvorn-Key: vgi_test'));
  }
  assert.ok(snippets.find((s) => s.label === 'Compatible logs')!.code.includes('DD-API-KEY: vgi_test'));
  assert.ok(snippets.find((s) => s.label === 'Compatible metrics')!.code.includes('/api/v1/series'));
  assert.ok(snippets.find((s) => s.label === 'Traces')!.code.includes('/v1/traces'));
});

test('compatible shippers retain their selected protocol settings and put OpenTelemetry first', () => {
  const hec = SHIPPERS_GUIDES.find((g) => g.id === 'splunk-hec')!;
  const snippets = hec.snippets(context);
  assert.equal(hec.label, 'Splunk HEC');
  assert.equal(snippets[0]?.label, 'OpenTelemetry Collector');
  assert.ok(snippets[0]!.code.includes('otlphttp/opsvorn'));
  assert.match(hec.intro, /Splunk HTTP Event Collector/);
  assert.ok(snippets.find((s) => s.label === 'Compatible Collector exporter')!.code.includes('splunk_hec:'));
  assert.ok(snippets.find((s) => s.label === 'curl')!.code.includes('Authorization: Splunk vgi_test'));
  const elastic = SHIPPERS_GUIDES.find((g) => g.id === 'elasticsearch')!;
  assert.equal(elastic.snippets(context)[0]?.label, 'OpenTelemetry Collector');
  assert.ok(elastic.snippets(context).find((s) => s.label === 'Filebeat')!.code.includes('/elasticsearch'));
  const loki = GUIDES.find((g) => g.id === 'loki')!;
  assert.equal(loki.snippets(context)[0]?.label, 'OpenTelemetry Collector');
  const influx = SHIPPERS_GUIDES.find((g) => g.id === 'influxdb')!;
  assert.equal(influx.snippets(context)[0]?.label, 'OpenTelemetry Collector');
  assert.ok(influx.snippets(context)[0]!.code.includes('hostmetrics:'));
  assert.ok(influx.snippets(context).find((s) => s.label === 'Telegraf')!.code.includes('outputs.influxdb_v2'));
});

test('selected compatibility guides still lead with a native or OpenTelemetry option', () => {
  for (const [id, label, match] of [
    ['datadog-agent', 'Opsvorn Agent', '/install/agent.sh'],
    ['datadog-dual-shipping', 'Opsvorn Agent', '/install/agent.sh'],
    ['datadog-tracers', 'OpenTelemetry SDK', 'OTEL_EXPORTER_OTLP_ENDPOINT'],
    ['datadog-profiler', 'Opsvorn profile API', '/v1/profiles'],
    ['kubernetes-datadog-agent', 'Opsvorn Helm', '/install/kubernetes-chart.tgz'],
    ['datadog-ci', 'Opsvorn deployment API', '/intake/v1/deployments'],
    ['zipkin', 'OpenTelemetry SDK', 'OTEL_EXPORTER_OTLP_ENDPOINT'],
    ['pyroscope', 'Opsvorn profile API', '/v1/profiles'],
  ] as const) {
    const guide = GUIDES.find((g) => g.id === id)!;
    assert.equal(guide.snippets(context)[0]?.label, label, id);
    assert.ok(guide.snippets(context)[0]!.code.includes(match), id);
  }
});

test('compatibility sources follow the recommended choices and stay searchable by their selected names', () => {
  const groups = sourceGuideGroups(GUIDES);
  assert.equal(groups.at(-1)?.label, 'Already using another tool?');
  const compatible = groups.at(-1)!.items;
  for (const id of ['datadog-agent', 'datadog-profiler', 'datadog-tracers', 'datadog-dual-shipping', 'kubernetes-datadog-agent', 'datadog-ci', 'splunk-hec', 'elasticsearch', 'loki', 'influxdb', 'zipkin', 'pyroscope']) {
    assert.ok(compatible.some((guide) => guide.id === id), id);
    assert.ok(groups.slice(0, -1).every((group) => !group.items.some((guide) => guide.id === id)), id);
  }
  assert.deepEqual(groups.find((group) => group.id === 'apps')!.items.slice(0, 1).map((guide) => guide.id), ['otel-sdk']);
  assert.deepEqual(groups.find((group) => group.id === 'collectors')!.items.slice(0, 1).map((guide) => guide.id), ['otel-collector']);
  assert.deepEqual(sourceGuideGroups(GUIDES.filter((guide) => guide.id === 'datadog-agent')).map((group) => group.id), ['compatibility']);
  assert.deepEqual(sourceGuideGroups(GUIDES.filter((guide) => guide.id === 'otel-sdk')).map((group) => group.id), ['apps']);
  assert.equal(new Set(groups.flatMap((group) => group.items.map((guide) => guide.id))).size, GUIDES.length);
});

test('mobile symbol commands put Opsvorn first, preserve compatibility and quote shell placeholders', () => {
  const service = "shop's app";
  const ios = symbolSnippet('ios', { ...vars, service });
  assert.match(ios[0]!.label, /Opsvorn/);
  assert.ok(ios[0]!.code.includes(`service=${service.replace("'", "'\\''")}`));
  assert.ok(ios[0]!.code.includes("'version=<versionName>'"));
  assert.ok(ios[0]!.code.includes("'build=<versionCode>'"));
  assert.ok(ios[1]!.code.includes('@datadog/datadog-ci'));
  assert.ok(symbolSnippet('android', vars)[0]!.code.includes('mapping.txt'));
  assert.ok(symbolSnippet('flutter', vars)[0]!.code.includes('platform=flutter'));
  assert.ok(symbolSnippet('react-native', vars)[1]!.code.includes("--release-version '<version>' --build-version '<build>'"));
  assert.match(sdkSnippet('http', vars).install.code, /mobile RUM/);
});

test('mobile SDK snippets preserve service names containing shell and language syntax', () => {
  const service = `shop's "app" $(printf hacked)`;
  const mobile = { ...vars, service, env: `prod's "west"` };
  assert.ok(sdkSnippet('ios', mobile).init.code.includes(`service: ${JSON.stringify(service)}`));
  assert.ok(sdkSnippet('android', mobile).init.code.includes(`service = ${JSON.stringify(service)}`));
  assert.ok(sdkSnippet('react-native', mobile).init.code.includes(`config.serviceName = 'shop\\'s "app" $(printf hacked)'`));
  assert.ok(sdkSnippet('flutter', mobile).init.code.includes(`service: 'shop\\'s "app" $(printf hacked)'`));
  const shell = spawnSync('bash', ['-c', `curl() { cat; }; date() { printf 123; }; uuidgen() { printf id; }; ${sdkSnippet('http', mobile).init.code}`], { encoding: 'utf8' });
  assert.equal(shell.status, 0, shell.stderr);
  assert.equal(JSON.parse(shell.stdout).service, service);
  const compatible = symbolSnippet('react-native', mobile).find((snippet) => snippet.label.startsWith('Compatible'))!;
  const args = spawnSync('bash', ['-c', `npx() { printf '%s\\n' "$@"; }; ${compatible.code}`], { encoding: 'utf8' });
  assert.equal(args.status, 0, args.stderr);
  assert.ok(args.stdout.split('\n').includes(service));
});

test('destination testing ignores only a blank name, and never sends a draft with other missing values', () => {
  assert.equal(destinationTestBlocked({ name: 'Name the destination', query: null, url: null }), false);
  assert.equal(destinationTestBlocked({ name: 'Name the destination', query: null, url: 'A URL is required' }), true);
  assert.equal(destinationTestBlocked({ name: null, query: 'Invalid search', url: null }), true);
  assert.equal(destinationTestBlocked({ name: null, token: 'Required while the destination is enabled' }), true);
  assert.equal(destinationTestBlocked({ name: null, query: null, url: null }), false);
});

test('service integration curl examples use the actual cloud alert payloads and resolve with the same key', () => {
  const payloads = (type: 'cloudwatch' | 'azure-monitor' | 'gcp-monitoring') => examples({
    id: 'key', name: 'test', type, token: 'token', url: `${base}/api/v1/integrations/token/${type}`, serviceId: 'service', createdAt: '2024-10-27T19:30:00Z',
  }).map((snippet) => {
    assert.ok(snippet.code.includes(`${base}/api/v1/integrations/token/${type}`));
    const json = /-d '([^']+)'/.exec(snippet.code)?.[1];
    assert.ok(json, snippet.label);
    return JSON.parse(json);
  });
  const aws = payloads('cloudwatch').map((payload) => alarmEvent(alarmFromSns(payload)!));
  const azure = payloads('azure-monitor').map((payload) => azureAlertEvents(payload).events[0]);
  const gcp = payloads('gcp-monitoring').map((payload) => gcpAlertEvents(payload).events[0]);
  for (const [trigger, resolve] of [aws, azure, gcp]) {
    assert.equal(trigger?.action, 'trigger');
    assert.equal(resolve?.action, 'resolve');
    assert.ok(trigger?.dedupKey);
    assert.equal(resolve?.dedupKey, trigger?.dedupKey);
  }
});
