import { describe, expect, it } from 'vitest';
import type { LogProcessor, LogSampleInput } from '../src/shared/logs';
import { compileExpression } from '../src/telemetry/logs/arithmetic';
import { logFingerprint, logTemplate } from '../src/telemetry/logs/fingerprint';
import { normalizeLog } from '../src/telemetry/logs/normalize';
import { compilePipeline, compileProcessors, previewPipeline, runPipeline, runPipelines } from '../src/telemetry/logs/pipelines';
import type { WorkingLog } from '../src/telemetry/logs/processors';
import { parseUserAgent } from '../src/telemetry/logs/useragent';
import { zLogProcessor, zPipelineCreate } from '../src/telemetry/logs/validation';
import { normalizeTraceId, parseLogDate, statusFrom } from '../src/telemetry/logs/values';

const NOW = Date.UTC(2026, 11, 11, 12, 0, 0);

function mk(input: LogSampleInput): WorkingLog {
  return normalizeLog({ timestamp: NOW, ...input }, NOW).log;
}

function apply(processors: LogProcessor[], input: LogSampleInput | WorkingLog) {
  const log = 'attributes' in input && 'traceId' in input && typeof input.timestamp === 'number' ? (input as WorkingLog) : mk(input as LogSampleInput);
  const res = runPipeline({ processors: compileProcessors(processors) }, log);
  return { log, a: log.attributes as Record<string, any>, ...res };
}

const ACCESS =
  '10.1.2.3 - frank [11/Dec/2026:10:00:00 +0000] "GET /api/orders?id=7 HTTP/1.1" 502 1234 "https://shop.example.com/" "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"';

describe('grok', () => {
  it('parses a combined access log with typed captures', () => {
    const { a, changed, errors } = apply([{ type: 'grok', rules: ['%{HTTP_ACCESS_COMBINED}'] }], { message: ACCESS });
    expect(errors).toEqual([]);
    expect(changed).toBe(true);
    expect(a.network.client.ip).toBe('10.1.2.3');
    expect(a.http.auth).toBe('frank');
    expect(a.http.method).toBe('GET');
    expect(a.http.url).toBe('/api/orders?id=7');
    expect(a.http.status_code).toBe(502);
    expect(a.network.bytes_written).toBe(1234);
    expect(a.http.referer).toBe('https://shop.example.com/');
    expect(a.http.useragent).toMatch(/^Mozilla\/5\.0/);
    expect(a.date_access).toBe('11/Dec/2026:10:00:00 +0000');
  });

  it('tries rules in order, supports casts and custom patterns, and anchors unless partial', () => {
    const processors: LogProcessor[] = [
      {
        type: 'grok',
        rules: ['payment %{ORDER:order.id} failed after %{NUMBER:duration_ms:float}ms', 'user %{INT:user.id:int} %{WORD:action}'],
        patterns: { ORDER: 'ord-\\d+' },
      },
    ];
    expect(apply(processors, { message: 'user 42 login' }).a).toEqual({ user: { id: 42 }, action: 'login' });
    expect(apply(processors, { message: 'payment ord-77 failed after 12.5ms' }).a).toEqual({ order: { id: 'ord-77' }, duration_ms: 12.5 });
    expect(apply(processors, { message: 'prefix user 42 login' }).changed).toBe(false);
    const partial = apply([{ type: 'grok', rules: ['user %{INT:user.id:int}'], partial: true }], { message: 'prefix user 42 login' });
    expect(partial.a).toEqual({ user: { id: 42 } });
  });

  it('parses attributes as well as the message', () => {
    const { a } = apply([{ type: 'grok', source: 'raw', rules: ['%{LOGLEVEL:level} %{GREEDYDATA:rest}'] }], { message: 'x', attributes: { raw: 'WARN disk almost full' } });
    expect(a.level).toBe('WARN');
    expect(a.rest).toBe('disk almost full');
  });

  it('rejects unknown patterns and invalid expressions at validation time', () => {
    const bad = zLogProcessor.safeParse({ type: 'grok', rules: ['%{NOPE:x}'] });
    expect(bad.success).toBe(false);
    expect(JSON.stringify(bad.error?.issues)).toContain('Unknown grok pattern');
    expect(zLogProcessor.safeParse({ type: 'grok', rules: ['(unclosed %{WORD:x}'] }).success).toBe(false);
    expect(zLogProcessor.safeParse({ type: 'grok', rules: ['%{WORD:x}'], filter: 'status:(' }).success).toBe(false);
    expect(zLogProcessor.safeParse({ type: 'grok', rules: ['%{WORD:x}'] }).success).toBe(true);
  });
});

describe('regex, json and key-value parsers', () => {
  it('extracts named groups ("__" = nesting) under an optional prefix', () => {
    const { a } = apply([{ type: 'regex', pattern: '^(?<http__method>[A-Z]+) (?<path>\\S+)', target: 'req' }], { message: 'POST /checkout now' });
    expect(a).toEqual({ req: { http: { method: 'POST' }, path: '/checkout' } });
    expect(zLogProcessor.safeParse({ type: 'regex', pattern: '([A-Z]+)' }).success).toBe(false);
    expect(zLogProcessor.safeParse({ type: 'regex', pattern: '(?<x>' }).success).toBe(false);
  });

  it('parses JSON from the message or an attribute', () => {
    const msg = apply([{ type: 'json' }], { message: '{"a":1,"b":{"c":"d"}}', attributes: { keep: true } });
    expect(msg.a).toEqual({ keep: true, a: 1, b: { c: 'd' } });
    const attr = apply([{ type: 'json', source: 'payload', target: 'parsed' }], { message: 'x', attributes: { payload: '{"user":{"id":3}}' } });
    expect(attr.a.parsed).toEqual({ user: { id: 3 } });
    const keep = apply([{ type: 'json', override: false }], { message: '{"a":2,"z":1}', attributes: { a: 1 } });
    expect(keep.a).toEqual({ a: 1, z: 1 });
    expect(apply([{ type: 'json' }], { message: '{broken', attributes: { k: 1 } }).changed).toBe(false);
  });

  it('parses key=value pairs with quotes, numbers and custom separators', () => {
    const { a } = apply([{ type: 'kv' }], { message: 'user=bob id=7 note="hello world" ratio=0.5, path=/a/b' });
    expect(a).toEqual({ user: 'bob', id: 7, note: 'hello world', ratio: 0.5, path: '/a/b' });
    const custom = apply([{ type: 'kv', kvSeparator: ':', pairSeparator: '|', convertNumbers: false, target: 'kv' }], { message: 'a:1|b: two |c' });
    expect(custom.a).toEqual({ kv: { a: '1', b: 'two' } });
  });
});

describe('remappers', () => {
  it('moves, copies and converts attributes and tags', () => {
    const moved = apply([{ type: 'remap', sources: ['username', 'user'], target: 'usr.name' }], { message: 'x', attributes: { user: 'ada' } });
    expect(moved.a).toEqual({ usr: { name: 'ada' } });
    const copied = apply([{ type: 'remap', sources: ['user'], target: 'team', targetType: 'tag', preserveSource: true }], { message: 'x', attributes: { user: 'ada' } });
    expect(copied.a).toEqual({ user: 'ada' });
    expect(copied.log.tags.team).toBe('ada');
    const conflict: LogProcessor = { type: 'remap', sources: ['a'], target: 'b' };
    expect(apply([conflict], { message: 'x', attributes: { a: 1, b: 2 } }).a).toEqual({ a: 1, b: 2 });
    expect(apply([{ ...conflict, overrideOnConflict: true }], { message: 'x', attributes: { a: 1, b: 2 } }).a).toEqual({ b: 1 });
    expect(apply([{ type: 'remap', sources: ['code'], target: 'code_n', targetFormat: 'integer' }], { message: 'x', attributes: { code: ' 42.9 ' } }).a).toEqual({ code_n: 42 });
  });

  it('remaps status (names, syslog, pino), service, message, date and trace ids', () => {
    expect(apply([{ type: 'status_remapper', sources: ['lvl', 'level'] }], { message: 'x', attributes: { level: 'ERROR' } }).log.status).toBe('error');
    expect(apply([{ type: 'status_remapper', sources: ['level'] }], { message: 'x', attributes: { level: 50 } }).log.status).toBe('error');
    expect(apply([{ type: 'status_remapper', sources: ['level'] }], { message: 'x', attributes: { level: 'banana' } }).log.status).toBe('info');
    expect(apply([{ type: 'service_remapper', sources: ['app.name'] }], { message: 'x', attributes: { app: { name: 'billing' } } }).log.service).toBe('billing');
    const m = apply([{ type: 'message_remapper', sources: ['event'] }], { message: 'raw', attributes: { event: 'checkout completed' } });
    expect(m.log.message).toBe('checkout completed');
    expect(m.a.event).toBe('checkout completed');
    expect(apply([{ type: 'date_remapper', sources: ['t'], format: 'epoch_s' }], { message: 'x', attributes: { t: 1765454400 } }).log.timestamp).toBe(1765454400000);
    expect(apply([{ type: 'date_remapper', sources: ['t'] }], { message: 'x', attributes: { t: '11/Dec/2026:10:00:00 +0100' } }).log.timestamp).toBe(Date.UTC(2026, 11, 11, 9));
    const ids = apply([{ type: 'trace_id_remapper', sources: ['dd.trace_id'], spanSources: ['dd.span_id'] }], {
      message: 'x',
      attributes: { dd: { trace_id: '1234567890123456789', span_id: '987654321' } },
    });
    expect(ids.log.traceId).toBe('0000000000000000112210f47de98115');
    expect(ids.log.spanId).toBe('000000003ade68b1');
  });
});

describe('enrichment processors', () => {
  it('categorizes with the first matching rule', () => {
    const p: LogProcessor = {
      type: 'category',
      target: 'http.status_category',
      rules: [
        { query: '@http.status_code:>=500', value: 'error' },
        { query: '@http.status_code:[400 TO 499]', value: 'warning' },
        { query: '@http.status_code:<400', value: 'ok' },
      ],
    };
    const cat = (code: number) => apply([p], { message: 'x', attributes: { http: { status_code: code } } }).a.http.status_category;
    expect([cat(503), cat(404), cat(200)]).toEqual(['error', 'warning', 'ok']);
  });

  it('builds strings, evaluates arithmetic and looks up values', () => {
    const attrs = { http: { method: 'GET', url: '/x' }, a: 2, b: '3', code: 'US' };
    const sb = apply([{ type: 'string_builder', target: 'summary', template: '%{@http.method} %{@http.url} on %{service}' }], { message: 'x', service: 'web', attributes: attrs });
    expect(sb.a.summary).toBe('GET /x on web');
    expect(apply([{ type: 'string_builder', target: 's', template: '%{@missing}!' }], { message: 'x', attributes: attrs }).a.s).toBeUndefined();
    expect(apply([{ type: 'string_builder', target: 's', template: '%{@missing}!', replaceMissing: true }], { message: 'x', attributes: attrs }).a.s).toBe('!');
    expect(apply([{ type: 'arithmetic', target: 'r', expression: '(@a + @b) * 2 - max(1, @a) / 4' }], { message: 'x', attributes: attrs }).a.r).toBe(9.5);
    expect(apply([{ type: 'arithmetic', target: 'r', expression: '@a / 0' }], { message: 'x', attributes: attrs }).a.r).toBeUndefined();
    expect(apply([{ type: 'arithmetic', target: 'r', expression: '@nope + 1', replaceMissing: true }], { message: 'x', attributes: attrs }).a.r).toBe(1);
    const lookup: LogProcessor = { type: 'lookup', source: 'code', target: 'country', table: { us: 'United States' }, caseInsensitive: true, defaultValue: 'Unknown' };
    expect(apply([lookup], { message: 'x', attributes: attrs }).a.country).toBe('United States');
    expect(apply([lookup], { message: 'x', attributes: { code: 'FR' } }).a.country).toBe('Unknown');
  });

  it('parses URLs and user agents', () => {
    const url = apply([{ type: 'url_parser' }], { message: 'x', attributes: { http: { url: 'https://shop.example.com:8443/cart/items?id=3&id=4&q=x#top' } } });
    expect(url.a.http.url_details).toEqual({ scheme: 'https', host: 'shop.example.com', port: 8443, path: '/cart/items', queryString: { id: ['3', '4'], q: 'x' }, fragment: 'top' });
    const rel = apply([{ type: 'url_parser', source: 'path', target: 'u' }], { message: 'x', attributes: { path: '/a?b=1' } });
    expect(rel.a.u).toEqual({ path: '/a', queryString: { b: '1' } });

    const mac = parseUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36');
    expect(mac.browser.family).toBe('Chrome');
    expect(mac.os.family).toBe('macOS');
    expect(mac.device.category).toBe('desktop');
    const phone = parseUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.1 Mobile/15E148 Safari/604.1');
    expect(phone.browser.family).toBe('Mobile Safari');
    expect(phone.os.family).toBe('iOS');
    expect(phone.device.category).toBe('mobile');
    expect(parseUserAgent('Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)').bot).toBe(true);
    const ua = apply([{ type: 'user_agent_parser' }], { message: 'x', attributes: { http: { useragent: 'curl/8.4.0' } } });
    expect(ua.a.http.useragent_details.browser.family).toBe('curl');
  });

  it('adds tags and attributes without overriding unless asked', () => {
    const t = apply([{ type: 'add_tag', tags: { team: 'payments', tier: '1' } }], { message: 'x', tags: { team: 'core' } });
    expect(t.log.tags).toEqual({ team: 'core', tier: '1' });
    const o = apply([{ type: 'add_tag', tags: { team: 'payments' }, override: true }], { message: 'x', tags: { team: 'core' } });
    expect(o.log.tags.team).toBe('payments');
    const s = apply([{ type: 'set_attribute', attributes: { 'billing.plan': 'pro', a: 2 } }], { message: 'x', attributes: { a: 1 } });
    expect(s.a).toEqual({ a: 1, billing: { plan: 'pro' } });
  });
});

describe('redaction', () => {
  it('redacts presets in the message and nested string attributes', () => {
    const { log, a } = apply([{ type: 'redact', presets: ['email', 'credit_card', 'ipv4', 'bearer_token', 'api_key', 'jwt'] }], {
      message: 'login ada@example.com from 10.0.0.7 card 4111 1111 1111 1111 (not 4111 1111 1111 1112) Authorization: Bearer abcdef123456789 api_key=sk_live_51abcdefghijkl',
      attributes: { user: { password: 'hunter2', email: 'bob@example.org' }, token: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJl', pin: 1234, ok: 'fine' },
    });
    expect(log.message).toBe('login [REDACTED] from [REDACTED] card [REDACTED] (not 4111 1111 1111 1112) Authorization: Bearer [REDACTED] api_key=[REDACTED]');
    expect(a.user).toEqual({ password: '[REDACTED]', email: '[REDACTED]' });
    expect(a.token).toBe('[REDACTED]');
    expect(a.pin).toBe(1234);
    expect(a.ok).toBe('fine');
  });

  it('supports custom patterns, a replacement and limited sources', () => {
    const { log, a } = apply([{ type: 'redact', patterns: ['acct-\\d+'], replacement: '***', sources: ['message'] }], {
      message: 'charged acct-123',
      attributes: { account: 'acct-456' },
    });
    expect(log.message).toBe('charged ***');
    expect(a.account).toBe('acct-456');
    expect(zLogProcessor.safeParse({ type: 'redact', patterns: ['a*'] }).success).toBe(false);
    expect(zLogProcessor.safeParse({ type: 'redact' }).success).toBe(false);
  });
});

describe('exclusion sampling', () => {
  const logs = Array.from({ length: 4000 }, (_, i) => mk({ message: `request ${i} done`, status: i % 4 === 0 ? 'debug' : 'info', traceId: i % 10 === 0 ? 'abcabcabcabcabcabcabcabcabcabcab' : null }));

  it('drops matching logs, keeping a deterministic fraction', () => {
    const drop = compileProcessors([{ type: 'exclusion', query: 'status:debug' }]);
    const kept = logs.filter((l) => !runPipeline({ processors: drop }, structuredClone(l)).dropped);
    expect(kept.length).toBe(3000);

    const sample = compileProcessors([{ type: 'exclusion', query: 'status:info', rate: 0.25 }]);
    const decide = () => logs.map((l) => runPipeline({ processors: sample }, structuredClone(l)).dropped);
    const first = decide();
    expect(decide()).toEqual(first);
    const infoIdx = logs.flatMap((l, i) => (l.status === 'info' ? [i] : []));
    const keptInfo = infoIdx.filter((i) => !first[i]).length / infoIdx.length;
    expect(keptInfo).toBeGreaterThan(0.18);
    expect(keptInfo).toBeLessThan(0.34);
    // Logs of one trace share a single decision.
    const traced = infoIdx.filter((i) => logs[i]!.traceId);
    expect(new Set(traced.map((i) => first[i])).size).toBe(1);
  });
});

describe('pipelines', () => {
  it('isolates failing processors and records them', () => {
    const pipeline = compilePipeline(
      {
        id: 'p1',
        name: 'Checkout',
        filter: 'service:checkout',
        processors: [
          { type: 'kv' },
          { type: 'regex', pattern: '(?<broken' } as LogProcessor,
          { type: 'add_tag', tags: { parsed: 'yes' } },
        ],
      },
      { processed: 0, dropped: 0, errors: 0, lastError: null, lastErrorAt: null },
    );
    const log = mk({ message: 'order=9 total=12.5', service: 'checkout' });
    const res = runPipelines([pipeline], log);
    expect(res).toEqual({ dropped: false, changed: true });
    expect(log.attributes.order).toBe(9);
    expect(log.tags.parsed).toBe('yes');
    expect(log.attributes._pipeline_errors).toEqual([expect.stringContaining('Checkout › Regex parser:')]);
    expect(pipeline.stats).toMatchObject({ processed: 1, errors: 1 });

    const other = mk({ message: 'order=1', service: 'web' });
    expect(runPipelines([pipeline], other)).toEqual({ dropped: false, changed: false });
    expect(other.attributes).toEqual({});
  });

  it('skips disabled processors and those whose filter does not match', () => {
    const { log } = apply(
      [
        { type: 'add_tag', tags: { a: '1' }, enabled: false },
        { type: 'add_tag', tags: { b: '1' }, filter: 'status:error' },
        { type: 'add_tag', tags: { c: '1' }, filter: '-status:error' },
      ],
      { message: 'x' },
    );
    expect(log.tags).toEqual({ c: '1' });
  });

  it('previews before/after changes, drops and errors', () => {
    const results = previewPipeline(
      {
        filter: 'service:web',
        processors: [{ type: 'grok', rules: ['%{HTTP_ACCESS_COMBINED}'] }, { type: 'status_remapper', sources: ['lvl'] }, { type: 'exclusion', query: '@http.status_code:200' }],
      },
      [
        { id: '1', log: mk({ message: ACCESS, service: 'web' }) },
        { id: '2', log: mk({ message: ACCESS.replace('502', '200'), service: 'web' }) },
        { id: '3', log: mk({ message: ACCESS, service: 'api' }) },
      ],
    );
    expect(results.map((r) => [r.matched, r.dropped])).toEqual([
      [true, false],
      [true, true],
      [false, false],
    ]);
    expect(results[0]!.changes).toContainEqual({ field: '@http.status_code', before: null, after: 502 });
    expect(results[0]!.output?.attributes).toMatchObject({ http: { method: 'GET' } });
    expect(results[1]!.output).toBeNull();
    expect(results[2]!.changes).toEqual([]);
  });

  it('validates pipeline bodies', () => {
    expect(zPipelineCreate.safeParse({ name: 'x', filter: 'service:(' }).success).toBe(false);
    const ok = zPipelineCreate.parse({ name: 'Nginx' });
    expect(ok).toMatchObject({ name: 'Nginx', filter: '', enabled: true, processors: [] });
  });

  it('runs three typical pipelines fast', () => {
    const stats = () => ({ processed: 0, dropped: 0, errors: 0, lastError: null, lastErrorAt: null });
    const pipelines = [
      compilePipeline(
        {
          id: 'nginx',
          name: 'Nginx',
          filter: 'source:nginx',
          processors: [
            { type: 'grok', rules: ['%{HTTP_ACCESS_COMBINED}'] },
            { type: 'url_parser' },
            { type: 'user_agent_parser' },
            { type: 'category', target: 'http.status_category', rules: [{ query: '@http.status_code:>=500', value: 'error' }, { query: '@http.status_code:>=400', value: 'warn' }] },
            { type: 'status_remapper', sources: ['http.status_category'] },
          ],
        },
        stats(),
      ),
      compilePipeline(
        {
          id: 'app',
          name: 'App',
          filter: 'service:(checkout OR payments)',
          processors: [
            { type: 'kv' },
            { type: 'remap', sources: ['usr'], target: 'usr.id' },
            { type: 'arithmetic', target: 'duration_s', expression: '@duration / 1000' },
          ],
        },
        stats(),
      ),
      compilePipeline({ id: 'all', name: 'Redact', filter: '', processors: [{ type: 'redact', presets: ['email', 'credit_card'] }, { type: 'add_tag', tags: { pipeline: 'yes' } }] }, stats()),
    ];
    const inputs = Array.from({ length: 20_000 }, (_, i) =>
      i % 2 === 0
        ? { message: ACCESS.replace('502', String(200 + (i % 7) * 50)), source: 'nginx', service: 'nginx' }
        : { message: `charge ok usr=${i} amount=${i % 300}.5 duration=${i % 900} email=user${i}@example.com`, service: i % 3 ? 'checkout' : 'payments' },
    );
    const started = performance.now();
    for (const input of inputs) runPipelines(pipelines, normalizeLog(input, NOW).log);
    const perSecond = inputs.length / ((performance.now() - started) / 1000);
    // The target is ≥ 20k logs/s on a laptop; leave headroom for slow CI machines.
    expect(perSecond).toBeGreaterThan(8_000);
  });
});

describe('normalization', () => {
  it('auto-parses JSON messages when the record has no attributes', () => {
    const log = mk({ message: '{"level":"error","msg":"boom","user":42,"trace_id":"4bf92f3577b34da6a3ce929d0e0e4736","service":"api","ts":"2026-12-11T11:00:00Z"}' });
    expect(log).toMatchObject({ message: 'boom', status: 'error', service: 'api', traceId: '4bf92f3577b34da6a3ce929d0e0e4736', timestamp: Date.UTC(2026, 11, 11, 11) });
    expect(log.attributes).toMatchObject({ user: 42, level: 'error' });
    const explicit = mk({ message: '{"level":"error","msg":"boom"}', status: 'warn' });
    expect(explicit.status).toBe('warn');
    const withAttrs = mk({ message: '{"msg":"boom"}', attributes: { a: 1 } });
    expect(withAttrs.message).toBe('{"msg":"boom"}');
  });

  it('parses dates, ids and levels in common formats', () => {
    expect(parseLogDate(1765454400)).toBe(1765454400000);
    expect(parseLogDate(1765454400123)).toBe(1765454400123);
    expect(parseLogDate('1765454400123456789')).toBe(1765454400123);
    expect(parseLogDate('2026-12-11T12:00:00.5+01:00')).toBe(Date.UTC(2026, 11, 11, 11, 0, 0, 500));
    expect(parseLogDate('Thu, 11 Dec 2026 12:00:00 GMT')).toBe(NOW);
    expect(parseLogDate('Dec 11 12:00:00', 'auto', NOW)).toBe(NOW);
    expect(parseLogDate('not a date')).toBeNull();
    expect(normalizeTraceId('4BF92F35-77B3-4DA6-A3CE-929D0E0E4736')).toBe('4bf92f3577b34da6a3ce929d0e0e4736');
    expect(normalizeTraceId('0')).toBeNull();
    expect(statusFrom('WARNING')).toBe('warn');
    expect(statusFrom(3)).toBe('error');
    expect(statusFrom(60, { pino: true })).toBe('critical');
  });
});

describe('patterns and expressions', () => {
  it('masks variable parts so fingerprints are stable', () => {
    expect(logTemplate('user 42 logged in from 10.0.0.7:5432')).toBe('user <num> logged in from <ip>');
    expect(logTemplate('GET /orders/8f14e45f-ceea-467f-a9e5-4d1a0e8f1a2b took 12ms for ada@example.com')).toBe('GET /orders/<uuid> took <num>ms for <email>');
    expect(logTemplate('cache miss key="user:9" at 2026-12-11T10:00:00Z hash deadbeef42')).toBe('cache miss key="<*>" at <date> hash <hex>');
    expect(logTemplate('Traceback (most recent call last):\n  File "x.py", line 3, in handler\n  more')).toBe('Traceback (most recent call last): File "<*>", line <num>, in handler');
    expect(logTemplate('java.lang.IllegalStateException: pool exhausted\n\tat com.acme.Db.get(Db.java:42)')).toBe('java.lang.IllegalStateException: pool exhausted');
    const a = logFingerprint('user 42 logged in from 10.0.0.7', 'web');
    expect(logFingerprint('user 7 logged in from 192.168.1.20', 'web')).toBe(a);
    expect(logFingerprint('user 7 logged in from 192.168.1.20', 'api')).not.toBe(a);
    expect(logFingerprint('user 7 logged out', 'web')).not.toBe(a);
    expect(a).toMatch(/^[0-9a-f]{16}$/);
  });

  it('does not rescan long unbroken log tokens for an email at every character', () => {
    expect(logTemplate('mail +alerts@example.test and .owner@example.test')).toBe('mail <email> and <email>');
    const message = 'GET /orders finished ' + 'x'.repeat(950);
    expect(logTemplate(message)).toBe(message);
    const started = performance.now();
    for (let i = 0; i < 4096; i++) logFingerprint(`${message} ${i}`, 'web');
    expect(performance.now() - started).toBeLessThan(4000);
  });

  it('evaluates arithmetic with precedence, unary minus and functions', () => {
    const vars: Record<string, number> = { a: 6, 'b.c': 4 };
    const ev = (src: string) => compileExpression(src).evaluate((p) => vars[p] ?? null);
    expect(ev('1 + 2 * 3')).toBe(7);
    expect(ev('(1 + 2) * 3')).toBe(9);
    expect(ev('-@a + @b.c % 3')).toBe(-5);
    expect(ev('round(@a / @b.c)')).toBe(2);
    expect(ev('@missing * 2')).toBeNull();
    expect(compileExpression('@a + @b.c').references).toEqual(['a', 'b.c']);
    expect(() => compileExpression('1 +')).toThrow();
    expect(() => compileExpression('2 * (3')).toThrow();
  });
});
