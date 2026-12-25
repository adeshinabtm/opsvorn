import { describe, expect, it } from 'vitest';
import { SECRET_MASK } from '../src/shared/intake';
import { type PipelineProcessor, SDS_DEFAULT_TARGETS, SDS_LIBRARY } from '../src/shared/pipelines';
import { normalizeLog } from '../src/telemetry/logs/normalize';
import type { WorkingLog } from '../src/telemetry/logs/processors';
import { sha256Hex, signV4 } from '../src/telemetry/pipelines/archives/sigv4';
import { archiveKey } from '../src/telemetry/pipelines/archives/writer';
import { maskSecrets, openSecrets, parseDestinationConfig, storeSecrets } from '../src/telemetry/pipelines/destinations/config';
import {
  anyValue,
  datadogLog,
  elasticDocument,
  frameSyslog,
  indexName,
  otlpBody,
  otlpLog,
  splunkEvent,
  syslogLine,
} from '../src/telemetry/pipelines/destinations/encode';
import { BatchQueue, PermanentError } from '../src/telemetry/pipelines/destinations/queue';
import { LOG_ADAPTER } from '../src/telemetry/pipelines/fields';
import { compileQuota, type QuotaDef, QuotaTracker, quotaUsed } from '../src/telemetry/pipelines/quotas';
import {
  checkCustomPattern,
  compileSdsRule,
  ibanChecksum,
  isCardNumber,
  luhn,
  maskValue,
  scanLog,
  scanSample,
  type SdsRuleRow,
} from '../src/telemetry/pipelines/sds';
import { testPipeline } from '../src/telemetry/pipelines/tester';

const SECRET = 'test-instance-secret';
const AT = Date.UTC(2024, 0, 2, 3, 4, 5, 678);

function rule(over: Partial<SdsRuleRow>): SdsRuleRow {
  return {
    id: over.id ?? 'r1',
    name: 'Rule',
    libraryId: null,
    pattern: '',
    keywords: [],
    proximity: 40,
    signals: ['logs', 'spans'],
    scope: '',
    targets: SDS_DEFAULT_TARGETS,
    action: 'redact',
    replacement: '[X]',
    maskKeep: 4,
    enabled: true,
    ...over,
  };
}

const library = (id: string, over: Partial<SdsRuleRow> = {}) => {
  const e = SDS_LIBRARY.find((x) => x.id === id)!;
  return compileSdsRule(rule({ id, name: e.name, libraryId: id, action: e.defaultAction, replacement: e.defaultReplacement, ...over }), SECRET);
};

function log(over: Partial<WorkingLog> = {}): WorkingLog {
  return {
    timestamp: AT,
    status: 'error',
    message: 'boom',
    service: 'checkout',
    host: 'web-1',
    source: 'nginx',
    env: 'prod',
    attributes: { http: { status_code: 500 } },
    tags: { team: 'payments' },
    traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
    spanId: '00f067aa0ba902b7',
    ...over,
  };
}

describe('AWS Signature V4', () => {
  it('matches the AWS documentation example (GET object)', () => {
    const signed = signV4({
      method: 'GET',
      host: 'examplebucket.s3.amazonaws.com',
      path: '/test.txt',
      headers: { range: 'bytes=0-9' },
      payloadHash: sha256Hex(''),
      region: 'us-east-1',
      credentials: { accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' },
      date: new Date('2013-05-24T00:00:00Z'),
    });
    expect(signed.signature).toBe('f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41');
    expect(signed.headers.authorization).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41',
    );
    expect(signed.headers['x-amz-date']).toBe('20130524T000000Z');
  });
});

describe('sensitive data validators', () => {
  it('checks card numbers with Luhn and the issuer prefix', () => {
    expect(luhn('4111111111111111')).toBe(true);
    expect(luhn('4111111111111112')).toBe(false);
    expect(isCardNumber('4111 1111 1111 1111')).toBe(true);
    expect(isCardNumber('3782-822463-10005')).toBe(true);
    // Luhn-valid but no card network uses this prefix and length.
    expect(isCardNumber('1234567812345670')).toBe(false);
    expect(isCardNumber('4111 1111 1111 1112')).toBe(false);
  });

  it('checks IBANs with mod 97', () => {
    expect(ibanChecksum('GB82WEST12345698765432')).toBe(true);
    expect(ibanChecksum('DE89370400440532013000')).toBe(true);
    expect(ibanChecksum('GB82WEST12345698765433')).toBe(false);
  });

  it('masks letters and digits, keeps separators and never reveals everything', () => {
    expect(maskValue('4111-1111-1111-1111', 4)).toBe('****-****-****-1111');
    expect(maskValue('abc', 10)).toBe('*bc');
    expect(maskValue('ada@example.com', 0)).toBe('***@*******.***');
  });

  it('refuses unsafe or useless custom patterns', () => {
    expect(() => checkCustomPattern('')).toThrow(/required/);
    expect(() => checkCustomPattern('(a+)+$')).toThrow(/Nested quantifiers/);
    expect(() => checkCustomPattern('(\\w+\\s?)*x')).toThrow(/Nested quantifiers/);
    expect(() => checkCustomPattern('a*')).toThrow(/empty string/);
    expect(() => checkCustomPattern('[')).toThrow(/Invalid regular expression/);
    expect(checkCustomPattern('(?i)secret-\\d+').flags).toContain('i');
  });
});

describe('sensitive data scanner', () => {
  it('finds every library example with its default action', () => {
    for (const e of SDS_LIBRARY) {
      const { output, matches } = scanSample(e.example, [library(e.id)]);
      expect(matches.length, e.id).toBeGreaterThan(0);
      if (e.defaultAction !== 'tag') expect(output, e.id).not.toBe(e.example);
    }
  });

  it('redacts, masks, hashes or only tags', () => {
    expect(scanSample('kyc check for ssn 123-45-6789 passed', [library('us_ssn')]).output).toBe('kyc check for ssn [REDACTED_SSN] passed');
    expect(scanSample('card 4111 1111 1111 1111 declined', [library('credit_card')]).output).toBe('card **** **** **** 1111 declined');
    // A Luhn-invalid number is left alone.
    expect(scanSample('order 4111 1111 1111 1112', [library('credit_card')]).matches).toEqual([]);

    const hashed = scanSample('reset for ada@example.com', [library('email', { action: 'hash' })]).output;
    expect(hashed).toMatch(/^reset for sha256:[0-9a-f]{16}$/);
    expect(scanSample('reset for ada@example.com', [library('email', { action: 'hash' })]).output).toBe(hashed);
    const otherSecret = compileSdsRule(rule({ libraryId: 'email', name: 'Email', action: 'hash' }), 'another-secret');
    expect(scanSample('reset for ada@example.com', [otherSecret]).output).not.toBe(hashed);

    const tagged = scanSample('reset for ada@example.com', [library('email', { action: 'tag' })]);
    expect(tagged.output).toBe('reset for ada@example.com');
    expect(tagged.matches).toMatchObject([{ ruleId: 'email', start: 10, end: 25 }]);
  });

  it('reports where each match and its replacement are', () => {
    const text = 'ssn 123-45-6789 mail ada@example.com';
    const { output, matches } = scanSample(text, [library('us_ssn'), library('email')]);
    expect(output).toMatch(/^ssn \[REDACTED_SSN\] mail sha256:[0-9a-f]{16}$/);
    expect(matches.map((m) => text.slice(m.start, m.end))).toEqual(['123-45-6789', 'ada@example.com']);
    expect(matches.map((m) => output.slice(m.outStart, m.outEnd))).toEqual(['[REDACTED_SSN]', output.slice(output.indexOf('sha256:'))]);
  });

  it('requires a keyword shortly before the match when keywords are set', () => {
    const otp = compileSdsRule(rule({ pattern: '\\b\\d{6}\\b', keywords: ['otp'], proximity: 10 }), SECRET);
    expect(scanSample('otp is 123456', [otp]).output).toBe('otp is [X]');
    expect(scanSample('order 123456 shipped', [otp]).matches).toEqual([]);
    expect(scanSample(`otp ${'x'.repeat(30)} 123456`, [otp]).matches).toEqual([]);
    // Library rules with required keywords use their defaults.
    expect(scanSample('aws_secret_access_key=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', [library('aws_secret_key')]).output).toBe(
      'aws_secret_access_key=[REDACTED_AWS_SECRET]',
    );
    expect(scanSample('build wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', [library('aws_secret_key')]).matches).toEqual([]);
  });

  it('scans a log message, attributes and tags and tags the event', () => {
    const card = compileSdsRule(rule({ id: 'card', name: 'Card', libraryId: 'credit_card', action: 'mask' }), SECRET);
    const email = compileSdsRule(rule({ id: 'mail', name: 'Email', libraryId: 'email', replacement: '[EMAIL]', targets: { ...SDS_DEFAULT_TARGETS, attributes: 'paths', paths: ['@user'] } }), SECRET);
    const l = log({
      message: 'charged 4111 1111 1111 1111',
      attributes: { user: { email: 'ada@example.com' }, other: 'grace@example.com' },
      tags: { owner: 'alan@example.com' },
    });
    const out = scanLog(l, [card, email]);
    expect(out.changed).toBe(true);
    expect(l.message).toBe('charged **** **** **** 1111');
    expect(l.attributes).toEqual({ user: { email: '[EMAIL]' }, other: 'grace@example.com' });
    expect(l.tags.owner).toBe('[EMAIL]');
    expect(l.tags.sensitive_data).toBe('card,email');
    expect(out.findings.map((f) => [f.rule.id, f.field, f.count])).toEqual([
      ['card', 'message', 1],
      ['mail', '@user.email', 1],
      ['mail', 'tags.owner', 1],
    ]);
  });

  it('only scans logs in the rule scope', () => {
    const scoped = compileSdsRule(rule({ libraryId: 'us_ssn', name: 'SSN', scope: 'service:kyc' }), SECRET);
    const other = log({ message: 'ssn 123-45-6789' });
    expect(scanLog(other, [scoped]).findings).toEqual([]);
    const kyc = log({ service: 'kyc', message: 'ssn 123-45-6789' });
    expect(scanLog(kyc, [scoped]).findings).toHaveLength(1);
  });
});

describe('pipeline tester', () => {
  const sample = (over: Record<string, unknown>) => ({ timestamp: Date.now(), status: 'info', service: 'web', message: 'GET /', attributes: {}, tags: {}, ...over });

  it('runs processors in order and reports drops, changes and generated metrics', () => {
    const processors = [
      { id: 'count', type: 'generate_metrics', name: 'Count requests', enabled: true, query: '', metric: 'web.requests', measure: 'count', field: '', groupBy: ['@http.status_code'] },
      { id: 'debug', type: 'exclusion', name: 'Drop debug', enabled: true, query: 'status:debug', keepPercent: 0, keepErrors: false, sampleBy: '' },
      { id: 'team', type: 'add_fields', name: 'Team', enabled: true, query: '', tags: { team: 'storefront' }, attributes: {}, override: false },
      { id: 'rename', type: 'rename_field', name: 'Rename', enabled: true, query: '', from: '@usr', to: '@user', keepSource: false, override: false },
      { id: 'off', type: 'truncate', name: 'Off', enabled: false, query: '', maxMessageLength: 16 },
    ] as PipelineProcessor[];
    const res = testPipeline({ name: 'Web', signal: 'logs', filter: 'service:web', processors }, [
      sample({ status: 'debug', message: 'cache hit', attributes: { http: { status_code: 200 } } }),
      sample({ message: 'GET /orders', attributes: { http: { status_code: 200 }, usr: 'ada' } }),
      sample({ service: 'worker', message: 'job done' }),
      'a plain string sample',
    ]);
    expect(res.kept).toBe(3);
    expect(res.dropped).toBe(1);
    const [debug, request, worker, plain] = res.events;
    expect(debug).toMatchObject({ matched: true, dropped: true, droppedBy: 'Drop debug', after: null });
    expect(debug!.steps.map((s) => s.outcome)).toEqual(['counted', 'dropped']);
    expect(request!.steps.map((s) => s.outcome)).toEqual(['counted', 'nomatch', 'changed', 'changed', 'disabled']);
    expect(request!.after).toMatchObject({ tags: { team: 'storefront' }, attributes: { user: 'ada' } });
    expect(request!.changes.map((c) => c.field).sort()).toEqual(['@user', '@usr', 'tags.team']);
    expect(worker).toMatchObject({ matched: false, dropped: false, steps: [] });
    expect(plain).toMatchObject({ matched: false, before: expect.objectContaining({ message: 'a plain string sample' }) });
    expect(res.metrics).toEqual([{ metric: 'web.requests', measure: 'count', tags: { 'http.status_code': '200' }, count: 2, value: 2 }]);
  });

  it('dedupes and throttles in sample order', () => {
    const dedupe = testPipeline(
      { name: 'Dedupe', signal: 'logs', filter: '', processors: [{ id: 'd', type: 'dedupe', name: 'Dedupe', enabled: true, query: '', fields: ['message'], windowSeconds: 60 }] },
      [sample({ message: 'same' }), sample({ message: 'same' }), sample({ message: 'other' }), sample({ message: 'same' })],
    );
    expect(dedupe.events.map((e) => e.dropped)).toEqual([false, true, false, true]);

    const throttle = testPipeline(
      { name: 'Throttle', signal: 'logs', filter: '', processors: [{ id: 't', type: 'throttle', name: 'Throttle', enabled: true, query: '', limit: 2, windowSeconds: 60, groupBy: ['service'] }] },
      [sample({}), sample({}), sample({}), sample({ service: 'api' })],
    );
    expect(throttle.events.map((e) => e.dropped)).toEqual([false, false, true, false]);
  });

  it('samples deterministically by the chosen field', () => {
    const def = {
      name: 'Sample',
      signal: 'logs' as const,
      filter: '',
      processors: [{ id: 's', type: 'exclusion', name: 'Keep 30%', enabled: true, query: '', keepPercent: 30, keepErrors: true, sampleBy: '@user' }] as PipelineProcessor[],
    };
    const samples = Array.from({ length: 400 }, (_, i) => sample({ message: `request ${i}`, attributes: { user: `u${i % 200}` } }));
    const a = testPipeline(def, samples);
    const b = testPipeline(def, samples);
    expect(a.events.map((e) => e.dropped)).toEqual(b.events.map((e) => e.dropped));
    // The same user is always kept or always dropped.
    for (let i = 0; i < 200; i++) expect(a.events[i]!.dropped).toBe(a.events[i + 200]!.dropped);
    expect(a.kept / 400).toBeGreaterThan(0.2);
    expect(a.kept / 400).toBeLessThan(0.4);
    // Errors are always kept.
    expect(testPipeline(def, samples.map((s) => ({ ...s, status: 'error' }))).dropped).toBe(0);
  });

  it('applies the scanner rules first and lists findings', () => {
    const res = testPipeline({ name: 'P', signal: 'logs', filter: '', processors: [] }, [sample({ message: 'ssn 123-45-6789' })], [library('us_ssn')]);
    expect(res.events[0]!.findings).toEqual([{ ruleId: 'us_ssn', ruleName: 'US Social Security number', action: 'redact', field: 'message', count: 1 }]);
    expect(res.events[0]!.after).toMatchObject({ message: 'ssn [REDACTED_SSN]' });
  });

  it('tests span pipelines', () => {
    const res = testPipeline(
      {
        name: 'Spans',
        signal: 'spans',
        filter: '',
        processors: [{ id: 'h', type: 'exclusion', name: 'Drop health checks', enabled: true, query: 'resource:"GET /health"', keepPercent: 0, keepErrors: false, sampleBy: '' }],
      },
      [
        { service: 'web', name: 'http.request', resource: 'GET /health', durationMs: 2 },
        { service: 'web', name: 'http.request', resource: 'GET /orders', durationMs: 20 },
      ],
    );
    expect(res.events.map((e) => e.dropped)).toEqual([true, false]);
  });
});

describe('quotas', () => {
  const def = (over: Partial<QuotaDef> = {}): QuotaDef => ({
    id: 'q1',
    name: 'Per service',
    signal: 'logs',
    query: '',
    groupBy: 'service',
    unit: 'events',
    dailyLimit: 3,
    warnPercent: 80,
    action: 'drop',
    samplePercent: 0,
    channelIds: [],
    serviceId: null,
    enabled: true,
    ...over,
  });

  it('drops events over the daily limit per group', () => {
    const q = compileQuota(def(), LOG_ADAPTER);
    const t = new QuotaTracker();
    const now = Date.now();
    const out = [...Array.from({ length: 5 }, () => log({ service: 'a' })), log({ service: 'b' }), log({ service: null })].map((e) => t.apply([q], e, LOG_ADAPTER, now)?.id ?? null);
    expect(out).toEqual([null, null, null, 'q1', 'q1', null, null]);
    expect(t.used('q1', 'events', 'a', now)).toBe(3);
    expect(t.used('q1', 'events', 'b', now)).toBe(1);
    expect(t.used('q1', 'events', '(none)', now)).toBe(1);
  });

  it('only alerts, or samples, when told to', () => {
    const now = Date.now();
    const alert = compileQuota(def({ action: 'alert', groupBy: 'none', dailyLimit: 1 }), LOG_ADAPTER);
    const t = new QuotaTracker();
    for (let i = 0; i < 5; i++) expect(t.apply([alert], log(), LOG_ADAPTER, now)).toBeNull();
    const sampleAll = compileQuota(def({ id: 'q2', action: 'sample', groupBy: 'none', dailyLimit: 1, samplePercent: 100 }), LOG_ADAPTER);
    const sampleNone = compileQuota(def({ id: 'q3', action: 'sample', groupBy: 'none', dailyLimit: 1, samplePercent: 0 }), LOG_ADAPTER);
    const t2 = new QuotaTracker();
    const kept = Array.from({ length: 5 }, (_, i) => t2.apply([sampleAll], log({ message: `m${i}` }), LOG_ADAPTER, now));
    expect(kept.every((x) => x === null)).toBe(true);
    const t3 = new QuotaTracker();
    const dropped = Array.from({ length: 5 }, (_, i) => t3.apply([sampleNone], log({ message: `m${i}` }), LOG_ADAPTER, now));
    expect(dropped.filter((x) => x !== null)).toHaveLength(4);
  });

  it('counts bytes for byte quotas and refuses bad definitions', () => {
    expect(quotaUsed('bytes', { events: 1, bytes: 10 })).toBe(10);
    expect(quotaUsed('events', { events: 1, bytes: 10 })).toBe(1);
    const q = compileQuota(def({ unit: 'bytes', groupBy: 'none', dailyLimit: 1e9 }), LOG_ADAPTER);
    const t = new QuotaTracker();
    const now = Date.now();
    t.apply([q], log(), LOG_ADAPTER, now);
    expect(t.used('q1', 'bytes', '', now)).toBeGreaterThan(20);
    expect(() => compileQuota(def({ dailyLimit: 0 }), LOG_ADAPTER)).toThrow(/positive/);
    expect(() => compileQuota(def({ query: 'service:(' }), LOG_ADAPTER)).toThrow(/Query/);
    expect(() => compileQuota(def({ signal: 'spans' }), LOG_ADAPTER)).toThrow(/spans/);
  });
});

describe('destination encoders', () => {
  it('writes Splunk HEC events', () => {
    const ev = JSON.parse(splunkEvent('logs', log(), null, { index: 'main' }).text);
    expect(ev).toMatchObject({ time: AT / 1000, host: 'web-1', source: 'nginx', sourcetype: 'opsvorn:log', index: 'main', fields: { team: 'payments' } });
    expect(ev.event).toMatchObject({ date: '2024-01-02T03:04:05.678Z', status: 'error', message: 'boom', service: 'checkout', attributes: { http: { status_code: 500 } } });
  });

  it('writes Elasticsearch bulk actions into dated indices', () => {
    expect(indexName('opsvorn-%Y.%m.%d', AT)).toBe('opsvorn-2024.01.02');
    const [action, doc] = elasticDocument('logs', log(), 'Noise: Drop debug', 'logs-%Y-%m-%d').text.split('\n');
    expect(JSON.parse(action!)).toEqual({ create: { _index: 'logs-2024-01-02' } });
    const parsed = JSON.parse(doc!);
    expect(parsed['@timestamp']).toBe('2024-01-02T03:04:05.678Z');
    expect(parsed.dropped_by).toBe('Noise: Drop debug');
    expect(parsed).not.toHaveProperty('date');
  });

  it('writes Datadog logs', () => {
    expect(JSON.parse(datadogLog(log(), null).text)).toEqual({
      http: { status_code: 500 },
      ddsource: 'nginx',
      ddtags: 'team:payments,env:prod',
      hostname: 'web-1',
      service: 'checkout',
      status: 'error',
      message: 'boom',
      timestamp: AT,
      trace_id: '4bf92f3577b34da6a3ce929d0e0e4736',
      span_id: '00f067aa0ba902b7',
    });
  });

  it('writes RFC 5424 syslog with both framings', () => {
    const line = syslogLine(log({ message: 'line one\nline two' }), null, { facility: 16 });
    expect(line.startsWith('<131>1 2024-01-02T03:04:05.678Z web-1 checkout - nginx [opsvorn@32473 status="error" service="checkout" env="prod" source="nginx"')).toBe(true);
    expect(line).toContain('[tags@32473 team="payments"]');
    expect(frameSyslog(line, 'octet')).toBe(`${Buffer.byteLength(line)} ${line}`);
    expect(frameSyslog(line, 'newline')).toMatch(/line one line two\n$/);
    expect(syslogLine(log({ host: null, status: 'info' }), null, { facility: 1, appName: 'my app' })).toMatch(/^<14>1 \S+ - my_app /);
  });

  it('writes OTLP/JSON grouped by resource', () => {
    const body = JSON.parse(otlpBody('logs', [otlpLog(log(), null), otlpLog(log({ message: 'two' }), null), otlpLog(log({ service: 'search' }), null)]));
    expect(body.resourceLogs).toHaveLength(2);
    const [first] = body.resourceLogs;
    expect(first.resource.attributes).toContainEqual({ key: 'service.name', value: { stringValue: 'checkout' } });
    const records = first.scopeLogs[0].logRecords;
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ timeUnixNano: `${AT}000000`, severityNumber: 17, severityText: 'ERROR', body: { stringValue: 'boom' }, traceId: '4bf92f3577b34da6a3ce929d0e0e4736' });
    expect(anyValue(3)).toEqual({ intValue: '3' });
    expect(anyValue(1.5)).toEqual({ doubleValue: 1.5 });
    expect(anyValue({ a: [true] })).toEqual({ kvlistValue: { values: [{ key: 'a', value: { arrayValue: { values: [{ boolValue: true }] } } }] } });
  });
});

describe('destination settings', () => {
  it('fills defaults and rejects missing settings', () => {
    const s3 = parseDestinationConfig('s3', { bucket: 'acme-logs' });
    expect(s3.ok && s3.config).toMatchObject({ bucket: 'acme-logs', region: 'us-east-1' });
    expect(parseDestinationConfig('s3', {}).ok).toBe(false);
    expect(parseDestinationConfig('http', {}).ok).toBe(false);
  });

  it('seals secrets, masks them in responses and keeps them when the mask is sent back', () => {
    const stored = storeSecrets(SECRET, 'splunk_hec', { token: 'hec-token' });
    expect(stored.token).not.toContain('hec-token');
    expect(maskSecrets(SECRET, stored)).toEqual({ token: SECRET_MASK });
    expect(openSecrets(SECRET, storeSecrets(SECRET, 'splunk_hec', { token: SECRET_MASK }, stored))).toEqual({ token: 'hec-token' });
    expect(storeSecrets(SECRET, 'splunk_hec', { token: '' }, stored)).toEqual({});
    expect(() => storeSecrets(SECRET, 'splunk_hec', { password: 'x' })).toThrow(/Unknown secret/);

    const headers = storeSecrets(SECRET, 'http', { headers: { Authorization: 'Bearer abc', 'X-Team': 'ops' } });
    expect(maskSecrets(SECRET, headers)).toEqual({ headers: { Authorization: SECRET_MASK, 'X-Team': SECRET_MASK } });
    const kept = storeSecrets(SECRET, 'http', { headers: { Authorization: SECRET_MASK, 'X-Env': 'prod' } }, headers);
    expect(openSecrets(SECRET, kept).headers).toEqual({ Authorization: 'Bearer abc', 'X-Env': 'prod' });
    expect(() => storeSecrets(SECRET, 'http', { headers: { Host: 'x' } })).toThrow(/cannot be set/);
  });
});

describe('archives', () => {
  it('partitions files by date and hour', () => {
    expect(archiveKey('prod', Date.UTC(2024, 0, 2, 3, 4, 5, 6), 'abc')).toBe('prod/dt=20240102/hour=03/archive_030405.006.abc.ndjson.gz');
    expect(archiveKey('', Date.UTC(2024, 11, 31, 23, 0, 0, 0), 'x')).toBe('dt=20241231/hour=23/archive_230000.000.x.ndjson.gz');
  });
});

describe('delivery queue', () => {
  const item = (text: string) => ({ text, ts: Date.now(), bytes: text.length + 1 });
  const options = { backoffMs: 5, maxBackoffMs: 10, buffer: { maxEvents: 100, whenFull: 'drop_newest' as const } };

  it('batches, retries transient failures and counts deliveries', async () => {
    const batches: string[][] = [];
    let failures = 1;
    const q = new BatchQueue({
      ...options,
      batching: { maxEvents: 2, maxBytes: 1_000_000, maxWaitMs: 60_000 },
      maxRetries: 3,
      send: async (items) => {
        if (failures-- > 0) throw new Error('HTTP 503');
        batches.push(items.map((i) => i.text));
        return { sent: items.length, bytes: 10 };
      },
    });
    for (const t of ['a', 'b', 'c']) expect(q.push(item(t))).toBe(true);
    // A flush stops at a failed batch; the next one sends what is left.
    await q.flush(2000);
    expect(await q.flush(2000)).toBe(true);
    expect(batches).toEqual([['a', 'b'], ['c']]);
    expect(q.takeStats()).toMatchObject({ sentEvents: 3, failedBatches: 1, deadLetterEvents: 0, droppedEvents: 0, lastError: 'HTTP 503' });
    await q.close(100);
  });

  it('drops new events when the buffer is full', async () => {
    const sent: string[] = [];
    const q = new BatchQueue({
      ...options,
      buffer: { maxEvents: 3, whenFull: 'drop_newest' },
      batching: { maxEvents: 10, maxBytes: 1_000_000, maxWaitMs: 60_000 },
      maxRetries: 3,
      send: async (items) => {
        sent.push(...items.map((i) => i.text));
        return { sent: items.length, bytes: 10 };
      },
    });
    expect(['a', 'b', 'c', 'd'].map((t) => q.push(item(t)))).toEqual([true, true, true, false]);
    expect(await q.flush(1000)).toBe(true);
    expect(sent).toEqual(['a', 'b', 'c']);
    expect(q.takeStats()).toMatchObject({ sentEvents: 3, droppedEvents: 1 });
    await q.close(100);
  });

  it('dead-letters permanent failures at once', async () => {
    let calls = 0;
    const q = new BatchQueue({
      ...options,
      batching: { maxEvents: 10, maxBytes: 1_000_000, maxWaitMs: 60_000 },
      maxRetries: 5,
      send: async () => {
        calls++;
        throw new PermanentError('HTTP 401: bad token');
      },
    });
    q.push(item('a'));
    expect(await q.flush(1000)).toBe(true);
    expect(calls).toBe(1);
    expect(q.size).toBe(0);
    expect(q.takeStats()).toMatchObject({ deadLetterEvents: 1, sentEvents: 0, lastError: 'HTTP 401: bad token' });
    await q.close(100);
  });
});
