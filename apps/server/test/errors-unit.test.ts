// Unified error tracking: pure logic (normalization, grouping, lifecycle rules, ownership patterns,
// suspect commits, source maps, Sentry wire formats, priority scoring).
import { describe, expect, it } from 'vitest';
import { fingerprintError } from '../src/telemetry/traces/errors';
import { rankSuspects, samePath } from '../src/telemetry/errors/commits';
import { defaultFingerprint, groupEvent, titleOf, type FingerprintRule } from '../src/telemetry/errors/grouping';
import { regresses, unignoreReason } from '../src/telemetry/errors/ingest';
import { scorePriority } from '../src/telemetry/errors/maintenance';
import { InvalidEvent, normalizeEvent, parseEnvelope, sentryEventToInput } from '../src/telemetry/errors/normalize';
import { codeownersRegExp, ruleMatchesEvent } from '../src/telemetry/errors/ownership';
import { keyOfDsn, sentryKeyOf } from '../src/telemetry/errors/sentry';
import { lookup, parseSourceMap } from '../src/telemetry/errors/sourcemaps';
import { compareReleases } from '../src/telemetry/errors/util';

const NOW = Date.parse('2026-12-11T12:00:00Z');
const STACK = [
  "TypeError: Cannot read properties of undefined (reading 'price')",
  '    at lineTotal (/app/src/checkout/price.ts:42:17)',
  '    at Array.map (<anonymous>)',
  '    at cartTotal (/app/src/checkout/cart.ts:88:5)',
  '    at Layer.handle (/app/node_modules/express/lib/router/layer.js:95:5)',
].join('\n');

const ev = (over: Record<string, unknown> = {}) => normalizeEvent({ service: 'checkout', stack: STACK, ...over }, { now: NOW });

describe('normalizeEvent', () => {
  it('parses the stack, derives type and message, and fills defaults', () => {
    const e = ev({ env: 'prod', version: 'v2.14.1', level: 'CRITICAL', user: { id: 'u-1', ip: '10.0.0.1' } });
    expect(e.errorType).toBe('TypeError');
    expect(e.message).toBe("Cannot read properties of undefined (reading 'price')");
    expect(e.level).toBe('fatal');
    expect(e.release).toBe('v2.14.1');
    expect(e.source).toBe('sdk');
    expect(e.eventId).toMatch(/^[0-9a-f]{32}$/);
    expect(e.frames[0]).toMatchObject({ function: 'lineTotal', file: '/app/src/checkout/price.ts', line: 42, inApp: true });
    expect(e.frames.find((f) => f.file?.includes('node_modules'))?.inApp).toBe(false);
    expect(e.userKey).toBe('id:u-1');
    expect(e.user?.ip).toBe('10.0.0.1');
  });

  it('rejects events without a service or older than retention, and redacts secrets in URLs', () => {
    expect(() => normalizeEvent({ message: 'x' }, { now: NOW })).toThrow(InvalidEvent);
    expect(() => normalizeEvent({ service: 's', ts: NOW - 40 * 86_400_000 }, { now: NOW })).toThrow(/retention/);
    const e = normalizeEvent({ service: 's', request: { method: 'get', url: 'https://x.test/a?token=abc&page=2', headers: { Cookie: 'secret', 'User-Agent': 'ua' } } }, { now: NOW });
    expect(e.request).toEqual({ method: 'GET', url: 'https://x.test/a?token=[redacted]&page=2', headers: { 'user-agent': 'ua' } });
    expect(normalizeEvent({ service: 's', ts: NOW / 1000 }, { now: NOW }).ts).toBe(NOW);
  });
});

describe('grouping', () => {
  it('matches the APM fingerprint and ignores line numbers and variable message parts', () => {
    const apm = fingerprintError({ service: 'checkout', type: 'TypeError', message: 'x', stack: STACK, resource: 'POST /cart' });
    expect(defaultFingerprint(ev())).toBe(apm.fingerprint);
    const moved = ev({ stack: STACK.replace(':42:17', ':57:3').replace(':88:5', ':91:9') });
    expect(groupEvent(moved, []).fingerprint).toBe(groupEvent(ev(), []).fingerprint);
    const noStack = (msg: string) => normalizeEvent({ service: 'api', type: 'TimeoutError', message: msg, resource: 'GET /orders' }, { now: NOW });
    expect(groupEvent(noStack('timed out after 3012ms for order 81723'), []).fingerprint).toBe(groupEvent(noStack('timed out after 5000ms for order 1'), []).fingerprint);
    expect(groupEvent(ev({ type: 'RangeError' }), []).fingerprint).not.toBe(groupEvent(ev(), []).fingerprint);
    expect(titleOf(ev())).toBe("TypeError: Cannot read properties of undefined (reading 'price')");
  });

  it('applies the first matching fingerprint rule, then client fingerprints', () => {
    const rule = (over: Partial<FingerprintRule>): FingerprintRule => ({ id: 'r1', name: 'r', enabled: true, position: 0, matchers: [], fingerprint: 'x', title: null, ...over });
    const byPath = rule({ matchers: [{ field: 'path', pattern: '**/checkout/*.ts' }], fingerprint: 'checkout-{{ type }}', title: 'Checkout: {{ type }}' });
    const a = groupEvent(ev(), [byPath]);
    const b = groupEvent(ev({ type: 'RangeError', stack: STACK.replace('lineTotal', 'other') }), [byPath]);
    expect(a.ruleId).toBe('r1');
    expect(a.title).toBe('Checkout: TypeError');
    expect(a.fingerprint).not.toBe(a.defaultFingerprint);
    expect(b.fingerprint).not.toBe(a.fingerprint);
    // All TypeErrors of checkout collapse into one group whatever the frames.
    expect(groupEvent(ev({ stack: STACK.replace('lineTotal', 'renamed') }), [byPath]).fingerprint).toBe(a.fingerprint);
    expect(groupEvent(ev(), [{ ...byPath, enabled: false }]).ruleId).toBeNull();
    expect(groupEvent(ev(), [rule({ matchers: [{ field: 'tag.region', pattern: 'eu-*' }] })]).ruleId).toBeNull();
    expect(groupEvent(ev({ tags: { region: 'eu-west-1' } }), [rule({ matchers: [{ field: 'tag.region', pattern: 'eu-*' }] })]).ruleId).toBe('r1');

    const keep = groupEvent(ev({ fingerprint: ['{{ default }}'] }), []);
    expect(keep.fingerprint).toBe(keep.defaultFingerprint);
    const custom = groupEvent(ev({ fingerprint: ['{{ default }}', 'tenant-a'] }), []);
    expect(custom.fingerprint).not.toBe(custom.defaultFingerprint);
    expect(groupEvent(ev({ fingerprint: ['db-down'], stack: undefined, type: 'Other' }), []).fingerprint).toBe(groupEvent(ev({ fingerprint: ['db-down'] }), []).fingerprint);
  });
});

describe('issue lifecycle rules', () => {
  const resolved = (over: Record<string, unknown>) =>
    ({ status: 'resolved', resolveMode: 'now', resolvedAt: new Date(NOW), resolvedInRelease: null, resolveBaseRelease: null, ...over }) as Parameters<typeof regresses>[0];

  it('regresses resolved issues according to the resolution mode', () => {
    expect(regresses(resolved({}), { ts: NOW + 1, release: null })).toBe(true);
    expect(regresses(resolved({}), { ts: NOW - 1, release: null })).toBe(false);
    // An old release still running after the fix shipped doesn't reopen it.
    expect(regresses(resolved({ resolveBaseRelease: '2.1.0' }), { ts: NOW + 1, release: '2.0.9' })).toBe(false);
    // Next release: only once a release after the one current at resolution shows up.
    const next = resolved({ resolveMode: 'next_release', resolveBaseRelease: '2.1.0' });
    expect(regresses(next, { ts: NOW + 1, release: '2.1.0' })).toBe(false);
    expect(regresses(next, { ts: NOW + 1, release: null })).toBe(false);
    expect(regresses(next, { ts: NOW + 1, release: '2.2.0' })).toBe(true);
    expect(regresses(resolved({ resolveMode: 'next_release', resolvedInRelease: '2.2.0' }), { ts: NOW + 1, release: '2.1.5' })).toBe(false);
    expect(regresses(resolved({ resolveMode: 'in_version', resolvedInRelease: '3.0.0' }), { ts: NOW + 1, release: '3.0.0-rc.1' })).toBe(false);
    expect(regresses(resolved({ resolveMode: 'in_version', resolvedInRelease: '3.0.0' }), { ts: NOW + 1, release: '3.0.1' })).toBe(true);
    expect(regresses({ ...resolved({}), status: 'ignored' }, { ts: NOW + 1, release: null })).toBe(false);
  });

  it('brings ignored issues back on count, users or time', () => {
    const ignored = (ignoreUntil: Record<string, unknown> | null, count = 10, userCount = 2) => ({ status: 'ignored', ignoreUntil, count, userCount }) as Parameters<typeof unignoreReason>[0];
    expect(unignoreReason(ignored({ count: 5, baseCount: 6 }), NOW)).toBeNull();
    expect(unignoreReason(ignored({ count: 4, baseCount: 6 }), NOW)).toBe('it occurred 4 more times');
    expect(unignoreReason(ignored({ users: 1, baseCount: 0, baseUsers: 1 }), NOW)).toBe('it affected 1 more user');
    expect(unignoreReason(ignored({ until: new Date(NOW - 1).toISOString(), baseCount: 0, baseUsers: 0 }), NOW)).toBe('the ignore period ended');
    expect(unignoreReason(ignored(null), NOW)).toBeNull();
  });

  it('orders releases semantically, falling back to first-seen order', () => {
    expect(compareReleases('v2.14.1', 'v2.14.0')).toBe(1);
    expect(compareReleases('2.10.0', '2.9.9')).toBe(1);
    expect(compareReleases('3.0.0-rc.1', '3.0.0')).toBe(-1);
    const seen = new Map([
      ['blue', 2],
      ['green', 1],
    ]);
    expect(compareReleases('blue', 'green', (r) => seen.get(r))).toBe(1);
  });

  it('scores priority from level, volume, reach and regressions', () => {
    expect(scorePriority({ level: 'fatal', events24h: 1, users: 0, regressed: false })).toBe('high');
    expect(scorePriority({ level: 'error', events24h: 150, users: 0, regressed: false })).toBe('high');
    expect(scorePriority({ level: 'error', events24h: 12, users: 1, regressed: true })).toBe('high');
    expect(scorePriority({ level: 'error', events24h: 3, users: 1, regressed: false })).toBe('medium');
    expect(scorePriority({ level: 'warning', events24h: 3, users: 1, regressed: false })).toBe('low');
  });
});

describe('ownership and suspect commits', () => {
  it('matches CODEOWNERS patterns like git does', () => {
    const m = (pattern: string, path: string) => codeownersRegExp(pattern).test(path);
    expect(m('*.ts', 'src/checkout/price.ts')).toBe(true);
    expect(m('/src/checkout/', 'src/checkout/price.ts')).toBe(true);
    expect(m('/src/checkout/', 'lib/src/checkout/price.ts')).toBe(false);
    expect(m('checkout/', 'apps/web/checkout/x.ts')).toBe(true);
    expect(m('src/**/price.ts', 'src/a/b/price.ts')).toBe(true);
    expect(m('docs/*', 'docs/a/b.md')).toBe(false);
    expect(m('docs/*', 'docs/a.md')).toBe(true);
    expect(m('*', 'any/where.go')).toBe(true);
    const e = ev();
    expect(ruleMatchesEvent({ kind: 'path', pattern: '/src/checkout/' }, e)).toBe(true);
    expect(ruleMatchesEvent({ kind: 'path', pattern: 'express/' }, e)).toBe(false);
    expect(ruleMatchesEvent({ kind: 'type', pattern: 'Type*' }, e)).toBe(true);
    expect(ruleMatchesEvent({ kind: 'service', pattern: 'pay*' }, e)).toBe(false);
  });

  it('ranks commits touching frames of the stack, top frames first', () => {
    expect(samePath('src/checkout/price.ts', 'app/src/checkout/price.ts')).toBe(true);
    expect(samePath('price.ts', 'src/checkout/xprice.ts')).toBe(false);
    const commits = [
      { sha: 'aaaaaaa1', message: 'docs', files: ['README.md'] },
      { sha: 'bbbbbbb2', message: 'cart cleanup', files: ['src/checkout/cart.ts'] },
      { sha: 'ccccccc3', message: 'refactor price rounding', files: ['src/checkout/price.ts', 'src/checkout/cart.ts'] },
    ];
    const ranked = rankSuspects(ev().frames, 'v2.14.1', commits, 'https://git.example.com/acme/shop.git');
    expect(ranked.map((c) => c.sha)).toEqual(['ccccccc3', 'bbbbbbb2']);
    expect(ranked[0]).toMatchObject({ release: 'v2.14.1', url: 'https://git.example.com/acme/shop/commit/ccccccc3', matched: [{ file: 'src/checkout/price.ts', line: 42 }, { file: 'src/checkout/cart.ts' }] });
  });
});

describe('source maps', () => {
  it('maps generated positions back to original sources', () => {
    // Line 1: col 0 -> a.ts 1:1 "x"; col 10 -> b.ts 5:3.
    const map = parseSourceMap(JSON.stringify({ version: 3, sources: ['a.ts', 'b.ts'], sourceRoot: 'webpack://shop/', names: ['x'], mappings: 'AAAAA,UCIE' }));
    expect(lookup(map, 1, 1)).toEqual({ source: 'webpack://shop/a.ts', line: 1, column: 1, name: 'x' });
    expect(lookup(map, 1, 15)).toEqual({ source: 'webpack://shop/b.ts', line: 5, column: 3, name: null });
    expect(lookup(map, 9, 1)).toBeNull();
    expect(() => parseSourceMap('{"version":2}')).toThrow(/version 3/);
  });
});

describe('Sentry wire formats', () => {
  it('reads DSN keys from headers, query and DSNs', () => {
    expect(sentryKeyOf({ 'x-sentry-auth': 'Sentry sentry_version=7, sentry_key=abc123, sentry_client=sentry.javascript/8' }, {})).toBe('abc123');
    expect(sentryKeyOf({ authorization: 'DSN https://k9@opsvorn.test/4' }, {})).toBe('k9');
    expect(sentryKeyOf({}, { sentry_key: 'q1' })).toBe('q1');
    expect(sentryKeyOf({}, {})).toBeNull();
    expect(keyOfDsn('https://pub@opsvorn.test/12')).toEqual({ key: 'pub', projectId: '12' });
  });

  it('parses envelopes with and without item lengths', () => {
    const event = JSON.stringify({ event_id: 'a'.repeat(32), message: 'héllo' });
    const body = Buffer.from(
      `{"event_id":"${'a'.repeat(32)}","dsn":"https://k@opsvorn.test/1"}\n{"type":"event","length":${Buffer.byteLength(event)}}\n${event}\n{"type":"session"}\n{"status":"ok"}\n`,
    );
    const env = parseEnvelope(body);
    expect(env.headers.dsn).toBe('https://k@opsvorn.test/1');
    expect(env.items.map((i) => i.type)).toEqual(['event', 'session']);
    expect(JSON.parse(env.items[0]!.payload.toString('utf8')).message).toBe('héllo');
  });

  it('maps a Sentry event: exception chain, frames innermost first, user, tags and request', () => {
    const input = sentryEventToInput(
      {
        event_id: 'b'.repeat(32),
        timestamp: NOW / 1000,
        platform: 'javascript',
        level: 'error',
        environment: 'prod',
        release: 'shop@2.14.1',
        exception: {
          values: [
            { type: 'DbError', value: 'connection reset', stacktrace: { frames: [{ filename: 'db.ts', function: 'query', lineno: 3 }] } },
            {
              type: 'TypeError',
              value: "Cannot read properties of undefined (reading 'price')",
              mechanism: { handled: false },
              stacktrace: {
                frames: [
                  { filename: '/app/src/server.ts', function: 'main', lineno: 1, in_app: true },
                  { filename: '/app/src/checkout/price.ts', function: 'lineTotal', lineno: 42, colno: 17, in_app: true, context_line: 'return item.price * qty;' },
                ],
              },
            },
          ],
        },
        user: { id: 'u-7', ip_address: '{{auto}}' },
        tags: { region: 'eu-west-1' },
        request: { method: 'POST', url: 'https://shop.test/cart' },
        fingerprint: ['{{ default }}'],
      },
      { service: 'checkout', env: null, platform: null },
    );
    const e = normalizeEvent(input, { now: NOW });
    expect(e).toMatchObject({ eventId: 'b'.repeat(32), service: 'checkout', env: 'prod', errorType: 'TypeError', handled: false, platform: 'javascript', userKey: 'id:u-7', tags: { region: 'eu-west-1' } });
    expect(e.release).toBe('2.14.1');
    expect(e.frames.map((f) => f.function)).toEqual(['lineTotal', 'main']);
    expect(e.frames[0]!.contextLine).toBe('return item.price * qty;');
    expect(e.causes).toEqual([expect.objectContaining({ type: 'DbError', message: 'connection reset' })]);
    expect(e.user?.ip).toBeUndefined();
  });
});
