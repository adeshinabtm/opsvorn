// Unit tests for the synthetics building blocks: TOTP (RFC 6238 vectors), templates and generators,
// the JSON Schema validator, credential masking, tag queries, recording importers, test keys and the
// multistep API engine (OAuth 2.0 caching, digest auth, extraction, retries, non-critical steps and
// network steps against a local TCP server and DNS responder).
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { runApiTest, type ApiRunResult } from '../src/checks/api';
import { apiStepSchema, browserStepSchema } from '../src/checks/synthetics-schema';
import { formatDate, interpolate, interpolateRecord, parseOffset } from '../src/lib/template';
import type { ApiConfig, ApiStep, SyntheticStepResult } from '../src/shared/types';
import { matchesTagQuery, referencedVariables } from '../src/shared/synthetics';
import { emptyEnv } from '../src/telemetry/synthetics/env';
import { clearOAuthCache } from '../src/telemetry/synthetics/http';
import { importChromeRecording, importPlaywrightCode, recorderLocator } from '../src/telemetry/synthetics/importers';
import { parseSchema, validate } from '../src/telemetry/synthetics/jsonschema';
import { slugKey } from '../src/telemetry/synthetics/overview';
import { MASK, containsMask, holdsSecret, maskText, redactTestConfig, restoreMasked } from '../src/telemetry/synthetics/secrets';
import { base32Decode, base32Encode, parseTotpInput, totpCode, totpFromKey, totpRemaining } from '../src/telemetry/synthetics/totp';

describe('TOTP', () => {
  const times = [59, 1111111109, 1111111111, 1234567890, 2000000000, 20000000000];
  const vectors = {
    SHA1: { key: '12345678901234567890', codes: ['94287082', '07081804', '14050471', '89005924', '69279037', '65353130'] },
    SHA256: { key: '12345678901234567890123456789012', codes: ['46119246', '68084774', '67062674', '91819424', '90698825', '77737706'] },
    SHA512: { key: '1234567890'.repeat(7).slice(0, 64), codes: ['90693936', '25091201', '99943326', '93441116', '38618901', '47863826'] },
  } as const;

  it.each(Object.entries(vectors))('matches the RFC 6238 test vectors for %s', (algorithm, { key, codes }) => {
    const got = times.map((t) => totpFromKey(Buffer.from(key), t * 1000, { digits: 8, algorithm: algorithm as 'SHA1' }));
    expect(got).toEqual(codes);
  });

  it('decodes base32 seeds and otpauth URIs from QR codes', () => {
    const seed = base32Encode(Buffer.from('12345678901234567890'));
    expect(seed).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    expect(base32Decode('gezd gnbv-gy3t qojq gezd gnbv gy3t qojq====').toString()).toBe('12345678901234567890');
    expect(totpCode({ secret: seed, digits: 6, period: 30, algorithm: 'SHA1' }, 59_000)).toBe('287082');
    expect(totpRemaining({ period: 30 }, 59_000)).toBe(1);
    expect(totpRemaining({ period: 30 }, 60_000)).toBe(30);

    expect(parseTotpInput(`otpauth://totp/Acme:ana@example.com?secret=${seed}&issuer=Acme&algorithm=sha256&digits=8&period=60`)).toEqual({
      secret: seed,
      digits: 8,
      period: 60,
      algorithm: 'SHA256',
    });
    expect(parseTotpInput(`  ${seed}  `)).toEqual({ secret: seed });
  });
});

describe('templates', () => {
  afterEach(() => vi.useRealTimers());

  it('replaces variables and generator calls, and leaves unknown names alone', () => {
    const vars = { HOST: 'shop.test', USER: 'ana' };
    expect(interpolate('https://{{HOST}}/u/{{ USER }}?x={{ MISSING }}', vars)).toBe('https://shop.test/u/ana?x={{ MISSING }}');
    expect(interpolate('{{ numeric(6) }}')).toMatch(/^\d{6}$/);
    expect(interpolate("{{ alphabetic('4') }}")).toMatch(/^[a-zA-Z]{4}$/);
    expect(interpolate('{{ alphanumeric(12) }}')).toMatch(/^[a-zA-Z0-9]{12}$/);
    expect(interpolate('{{ uuid() }}')).toMatch(/^[0-9a-f-]{36}$/);
    expect(interpolate('{{ nope(1) }}')).toBe('{{ nope(1) }}');
    const fns = { shout: ([s]: string[]) => `${s}!`, broken: () => { throw new Error('no'); } };
    expect(interpolate('{{ shout("hi") }} {{ broken() }}', {}, fns)).toBe('hi! {{ broken() }}');
    expect(interpolateRecord({ Authorization: 'Bearer {{ TOKEN }}' }, { TOKEN: 't' })).toEqual({ Authorization: 'Bearer t' });
    expect(interpolateRecord(undefined, {})).toBeUndefined();
  });

  it('formats dates with offsets', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-31T23:30:05.042Z'));
    expect(interpolate('{{ date() }}')).toBe('2026-03-31');
    expect(interpolate("{{ date('+1d', 'DD/MM/YYYY HH:mm') }}")).toBe('01/04/2026 23:30');
    expect(interpolate('{{ date(-45m, HH:mm:ss.SSS) }}')).toBe('22:45:05.042');
    expect(interpolate('{{ timestamp() }}')).toBe(String(Math.floor(Date.parse('2026-03-31T23:30:05.042Z') / 1000)));
    expect(interpolate('{{ timestamp(+1h, ms) }}')).toBe(String(Date.parse('2026-04-01T00:30:05.042Z')));
    expect(formatDate(new Date(0), 'unix')).toBe('0');
    expect(formatDate(new Date(0), 'iso')).toBe('1970-01-01T00:00:00.000Z');
    expect(parseOffset('90')).toBe(90_000);
    expect(parseOffset('-2w')).toBe(-14 * 86_400_000);
    expect(parseOffset('250ms')).toBe(250);
    expect(() => parseOffset('tomorrow')).toThrow(/Invalid offset/);
  });
});

describe('JSON Schema assertions', () => {
  const schema = parseSchema(
    JSON.stringify({
      type: 'object',
      required: ['id', 'items'],
      properties: {
        id: { type: 'string', format: 'uuid' },
        total: { type: 'number', minimum: 0, multipleOf: 0.01 },
        status: { enum: ['pending', 'confirmed'] },
        items: { type: 'array', minItems: 1, items: { $ref: '#/$defs/item' } },
        coupon: { type: 'string', nullable: true },
      },
      additionalProperties: false,
      $defs: { item: { type: 'object', required: ['sku'], properties: { sku: { type: 'string', pattern: '^SKU-\\d+$' }, qty: { type: 'integer', minimum: 1 } } } },
    }),
  );

  it('accepts a matching document', () => {
    expect(validate(schema, { id: crypto.randomUUID(), total: 19.99, status: 'confirmed', items: [{ sku: 'SKU-1', qty: 2 }], coupon: null })).toEqual([]);
  });

  it('reports each violation with its path', () => {
    const errors = validate(schema, { id: 'nope', total: -1, status: 'lost', items: [{ sku: 'X', qty: 0.5 }], extra: true });
    const paths = errors.map((e) => e.path);
    expect(paths).toEqual(expect.arrayContaining(['$.id', '$.total', '$.status', '$.items[0].sku', '$.items[0].qty', '$.extra']));
    expect(validate(schema, { items: [] })).toEqual([
      { path: '$.id', message: 'is required' },
      { path: '$.items', message: 'must have at least 1 item' },
    ]);
  });

  it('rejects schemas that are not JSON objects', () => {
    expect(() => parseSchema('{ nope')).toThrow(/Invalid JSON Schema/);
    expect(validate(parseSchema('true'), 42)).toEqual([]);
    expect(validate(parseSchema('false'), 42)).toHaveLength(1);
  });
});

describe('credential masking', () => {
  it('only treats literal values as secrets', () => {
    expect(holdsSecret('hunter2')).toBe(true);
    expect(holdsSecret('{{ PASSWORD }}')).toBe(false);
    expect(holdsSecret('Bearer {{ TOKEN }}')).toBe(false);
    expect(holdsSecret('Basic {{TOKEN}}')).toBe(false);
    expect(holdsSecret('{{ USER }}:hunter2')).toBe(true);
    expect(holdsSecret('Bearer abc.{{ TOKEN }}')).toBe(true);
    expect(holdsSecret('')).toBe(false);
    expect(holdsSecret(MASK)).toBe(false);
  });

  it('hides credentials in API and browser configs and restores them when the config comes back', () => {
    const api = {
      variables: { API_KEY: 'k-123', REGION: 'eu' },
      steps: [
        {
          name: 'Log in',
          url: 'https://x.test',
          headers: { Authorization: 'Bearer lit-token', 'X-Api-Key': '{{ API_KEY }}', Accept: 'application/json' },
          auth: { type: 'oauth2', tokenUrl: 'https://x.test/token', clientId: 'opsvorn', clientSecret: 'cs-1' },
          clientCert: { cert: 'CERT', key: 'PRIVATE KEY', passphrase: '{{ KEY_PASS }}' },
        },
      ],
    };
    const exported = redactTestConfig(api, 'secrets') as typeof api;
    expect(exported.variables).toEqual({ API_KEY: MASK, REGION: 'eu' });
    expect(exported.steps[0]!.headers).toEqual({ Authorization: MASK, 'X-Api-Key': '{{ API_KEY }}', Accept: 'application/json' });
    expect(exported.steps[0]!.auth.clientSecret).toBe(MASK);
    expect(exported.steps[0]!.clientCert).toEqual({ cert: 'CERT', key: MASK, passphrase: '{{ KEY_PASS }}' });
    expect(redactTestConfig(api, 'all').variables).toEqual({ API_KEY: MASK, REGION: MASK });
    expect(api.steps[0]!.auth.clientSecret).toBe('cs-1');

    expect(containsMask(exported)).toBe(true);
    const edited = structuredClone(exported);
    edited.steps[0]!.headers.Accept = 'text/plain';
    const restored = restoreMasked(edited, api);
    expect(restored.steps[0]!.headers).toEqual({ Authorization: 'Bearer lit-token', 'X-Api-Key': '{{ API_KEY }}', Accept: 'text/plain' });
    expect(restored.steps[0]!.auth.clientSecret).toBe('cs-1');
    expect(containsMask(restored)).toBe(false);

    const browser = redactTestConfig(
      {
        steps: [],
        emulation: {
          cookies: [{ name: 'sid', value: 's3cr3t' }, { name: 'ab', value: '{{ AB }}' }],
          httpCredentials: { username: 'ana', password: 'pw' },
          proxy: { server: 'http://proxy:3128', password: 'proxy-pw' },
          headers: { Cookie: 'a=b' },
        },
      },
      'secrets',
    ) as Record<string, any>;
    expect(browser.emulation.cookies.map((c: { value: string }) => c.value)).toEqual([MASK, '{{ AB }}']);
    expect(browser.emulation.httpCredentials).toEqual({ username: 'ana', password: MASK });
    expect(browser.emulation.proxy.password).toBe(MASK);
    expect(browser.emulation.headers.Cookie).toBe(MASK);
  });

  it('masks secret values in text, longest first', () => {
    expect(maskText('token=abcdef, short=abc, tiny=ab', ['abc', 'abcdef', 'ab'])).toBe(`token=${MASK}, short=${MASK}, tiny=ab`);
  });
});

describe('tag queries and references', () => {
  const test = { name: 'Checkout API flow', type: 'api', tags: ['checkout', 'env:prod', 'team:payments'] };

  it('needs every include term and no exclude term', () => {
    expect(matchesTagQuery('checkout', test)).toBe(true);
    expect(matchesTagQuery('checkout env:prod type:api', test)).toBe(true);
    expect(matchesTagQuery('env:* -wip', test)).toBe(true);
    expect(matchesTagQuery('checkout -team:payments', test)).toBe(false);
    expect(matchesTagQuery('type:browser', test)).toBe(false);
    expect(matchesTagQuery('name:api', test)).toBe(true);
    expect(matchesTagQuery('-wip', test)).toBe(true);
    expect(matchesTagQuery('*', test)).toBe(true);
    expect(matchesTagQuery('   ', test)).toBe(false);
  });

  it('finds the variables and TOTP seeds a config uses', () => {
    const config = { steps: [{ url: '{{ SHOP_URL }}/login', body: "{\"code\":\"{{ totp('MFA_SEED') }}\",\"n\":\"{{ numeric(4) }}\",\"x\":\"{{ lower }}\"}" }] };
    expect(referencedVariables(config).sort()).toEqual(['MFA_SEED', 'SHOP_URL']);
  });

  it('derives stable test keys from names', () => {
    expect(slugKey('Checkout API flow')).toBe('checkout-api-flow');
    expect(slugKey('  Café — Login (iPhone 15)  ')).toBe('cafe-login-iphone-15');
    expect(slugKey('!!!')).toBe('test');
  });
});

describe('browser step validation', () => {
  const ok = (step: unknown) => browserStepSchema.safeParse(step).success;

  it('lets keyboard typing go to the focused element and takes drop targets as locators', () => {
    expect(ok({ action: 'type', value: 'hello' })).toBe(true);
    expect(ok({ action: 'fill', value: 'hello' })).toBe(false);
    expect(ok({ action: 'drag', selector: '#card', target: { css: '#done' } })).toBe(true);
    expect(ok({ action: 'drag', selector: '#card', target: { role: 'list', name: 'Done' } })).toBe(true);
    expect(ok({ action: 'drag', selector: '#card', target: { selector: '#done' } })).toBe(true);
    expect(ok({ action: 'drag', selector: '#card', target: { css: '  ', exact: true } })).toBe(false);
    expect(ok({ action: 'drag', selector: '#card' })).toBe(false);
  });
});

describe('recording importers', () => {
  it('folds Recorder selectors into one locator', () => {
    expect(recorderLocator([['aria/Pay now[role="button"]'], ['#pay'], ['xpath///*[@id="pay"]'], ['text/Pay now']])).toEqual({
      locator: { role: 'button', name: 'Pay now', css: '#pay', xpath: '//*[@id="pay"]', text: 'Pay now' },
    });
    expect(recorderLocator([['iframe', '#inside']])).toEqual({ locator: { css: '#inside' }, warning: expect.stringMatching(/shadow root or iframe/) });
    expect(recorderLocator(undefined)).toEqual({});
  });

  it('imports Chrome recordings with modifier keys, waits and network conditions', () => {
    const res = importChromeRecording({
      title: 'Search',
      steps: [
        { type: 'navigate', url: 'https://shop.test/' },
        { type: 'emulateNetworkConditions', download: 50_000, upload: 25_000, latency: 300 },
        { type: 'keyDown', key: 'Control' },
        { type: 'click', selectors: [['a.product']] },
        { type: 'keyUp', key: 'Control' },
        { type: 'keyDown', key: 'Enter' },
        { type: 'waitForElement', selectors: [['.result']], count: 3, operator: '>=' },
        { type: 'customStep', name: 'x' },
      ],
    });
    expect(res.name).toBe('Search');
    expect(res.config.emulation).toEqual({ network: 'custom', customNetwork: { downloadKbps: 400, uploadKbps: 200, latencyMs: 300 } });
    expect(res.config.steps).toEqual([
      { action: 'goto', value: 'https://shop.test/' },
      { action: 'click', locator: { css: 'a.product' }, modifiers: ['Control'] },
      { action: 'press', value: 'Enter' },
      { action: 'assert_count', locator: { css: '.result' }, operator: 'gte', value: '3' },
    ]);
    expect(res.skipped).toEqual([{ line: 8, text: 'customStep', reason: expect.stringMatching(/Recorder extensions/) }]);
    expect(() => importChromeRecording({ nope: true })).toThrow(/No "steps" array/);
  });

  it('imports Playwright codegen with keyboard, URL waits and assertions', () => {
    const res = importPlaywrightCode(
      [
        "const { chromium } = require('playwright');",
        '(async () => {',
        '  const browser = await chromium.launch();',
        '  const page = await browser.newPage();',
        "  await page.goto('https://shop.test/login');",
        "  await page.getByPlaceholder('Email').fill('ana@example.com');",
        "  await page.keyboard.press('Enter');",
        '  await page.waitForURL(/\\/account/);',
        "  await expect(page.locator('#cart .count')).toHaveText('2');",
        "  await page.getByTestId('logout').dblclick();",
        '  await browser.close();',
        '})();',
      ].join('\n'),
    );
    expect(res.config.steps!.map((s) => s.action)).toEqual(['goto', 'fill', 'press', 'wait_for_url', 'assert_text', 'dblclick']);
    expect(res.config.steps![1]).toMatchObject({ locator: { placeholder: 'Email' }, value: 'ana@example.com' });
    expect(res.config.steps![3]).toMatchObject({ value: '/\\/account/' });
    expect(res.config.steps![5]).toMatchObject({ locator: { testId: 'logout' } });
    expect(res.skipped).toEqual([]);
  });
});

// ------------------------------------------------------------------ API engine

interface Seen {
  method: string;
  path: string;
  authorization?: string;
  body: string;
}

let server: http.Server;
let base = '';
const seen: Seen[] = [];
let flakyCalls = 0;

const DIGEST = { realm: 'vault', nonce: 'n0nce', opaque: 'op4que', username: 'ana', password: 'digest-pw' };
const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

function digestOk(header: string | undefined, method: string, uri: string): boolean {
  if (!header?.startsWith('Digest ')) return false;
  const p = Object.fromEntries([...header.matchAll(/(\w+)=(?:"([^"]*)"|([^\s,]+))/g)].map((m) => [m[1]!, m[2] ?? m[3]!]));
  const ha1 = sha256(`${DIGEST.username}:${DIGEST.realm}:${DIGEST.password}`);
  const ha2 = sha256(`${method}:${uri}`);
  return p.uri === uri && p.opaque === DIGEST.opaque && p.response === sha256(`${ha1}:${DIGEST.nonce}:${p.nc}:${p.cnonce}:auth:${ha2}`);
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString();
      const path = (req.url ?? '/').split('?')[0]!;
      seen.push({ method: req.method ?? 'GET', path, authorization: req.headers.authorization, body });
      const json = (status: number, value: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(value));
      };
      if (path === '/oauth/token') {
        const form = new URLSearchParams(body);
        const basic = req.headers.authorization === `Basic ${Buffer.from('opsvorn:cs-1').toString('base64')}`;
        const valid = form.get('grant_type') === 'client_credentials' && (basic || (form.get('client_id') === 'opsvorn' && form.get('client_secret') === 'cs-1'));
        return valid ? json(200, { access_token: `at-${seen.filter((s) => s.path === '/oauth/token').length}`, expires_in: 3600 }) : json(401, { error: 'invalid_client', error_description: 'Bad client credentials' });
      }
      if (path === '/orders') return req.headers.authorization?.startsWith('Bearer at-') ? json(200, { order: 'order-42 ready', token: 'refresh-777' }) : json(401, { error: 'no token' });
      if (path === '/vault') {
        if (digestOk(req.headers.authorization, req.method ?? 'GET', req.url ?? '/')) return json(200, { secret: 'opened' });
        res.writeHead(401, { 'www-authenticate': `Digest realm="${DIGEST.realm}", qop="auth", algorithm=SHA-256, nonce="${DIGEST.nonce}", opaque="${DIGEST.opaque}"` });
        return res.end();
      }
      if (path === '/flaky') return ++flakyCalls < 3 ? json(503, { busy: true }) : json(200, { ok: true });
      if (path === '/echo') return json(200, { auth: req.headers.authorization ?? null, body });
      if (path === '/down') return json(500, { error: 'boom' });
      return json(404, {});
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
afterEach(() => {
  seen.length = 0;
  flakyCalls = 0;
  clearOAuthCache();
});

const run = (steps: ApiStep[], extra: Partial<ApiConfig> = {}, env = emptyEnv()) => runApiTest({ steps, ...extra }, { timeoutMs: 10_000, env });
const stepsOf = (r: ApiRunResult) => r.outcome.details.steps as SyntheticStepResult[];
const ok200 = [{ source: 'status' as const, operator: 'eq' as const, target: 200 }];

describe('multistep API engine', () => {
  it('fetches OAuth 2.0 tokens once, caches them, and keeps them out of results', async () => {
    const step: ApiStep = {
      name: 'Orders',
      method: 'GET',
      url: `${base}/orders`,
      auth: { type: 'oauth2', tokenUrl: `${base}/oauth/token`, clientId: 'opsvorn', clientSecret: '{{ CLIENT_SECRET }}' },
      assertions: ok200,
      extract: [
        { name: 'ORDER', source: 'body_regex', path: 'order-(\\d+)' },
        { name: 'REFRESH', source: 'json', path: '$.token', secure: true },
      ],
    };
    const env = { ...emptyEnv(), variables: { CLIENT_SECRET: 'cs-1' }, secrets: ['cs-1'] };
    const first = await run([step, { name: 'Echo', method: 'POST', url: `${base}/echo`, bodyType: 'json', body: '{"order":"{{ ORDER }}","refresh":"{{ REFRESH }}"}', assertions: ok200 }], {}, env);
    expect(first.outcome.status).toBe('up');
    const [orders, echo] = stepsOf(first);
    expect(orders!.extracted).toEqual({ ORDER: '42', REFRESH: MASK });
    expect(echo!.request!.body).toBe(`{"order":"42","refresh":"${MASK}"}`);
    expect(seen.find((s) => s.path === '/echo')!.body).toBe('{"order":"42","refresh":"refresh-777"}');
    expect(orders!.request!.headers.authorization).toBe(`Bearer ${MASK}`);
    const text = JSON.stringify(first.outcome);
    for (const secret of ['cs-1', 'at-1', 'refresh-777']) expect(text).not.toContain(secret);

    await run([step], {}, env);
    expect(seen.filter((s) => s.path === '/oauth/token')).toHaveLength(1);

    clearOAuthCache();
    const basic = await run([{ ...step, auth: { ...step.auth!, clientSecret: 'cs-1', clientAuth: 'basic' } }]);
    expect(basic.outcome.status).toBe('up');
    expect(seen.filter((s) => s.path === '/oauth/token').at(-1)!.body).not.toContain('client_secret');

    clearOAuthCache();
    const bad = await run([{ ...step, auth: { ...step.auth!, clientSecret: 'wrong' } }]);
    expect(bad.outcome.message).toMatch(/OAuth token request failed: Bad client credentials/);
  });

  it('answers digest challenges', async () => {
    const vault: ApiStep = { name: 'Vault', method: 'GET', url: `${base}/vault?x=1`, auth: { type: 'digest', username: 'ana', password: 'digest-pw' }, assertions: ok200 };
    const res = await run([vault]);
    expect(res.outcome.status).toBe('up');
    expect(seen.map((s) => s.path)).toEqual(['/vault', '/vault']);
    expect(JSON.stringify(res.outcome)).not.toContain('digest-pw');
    expect((await run([{ ...vault, auth: { type: 'digest', username: 'ana', password: 'nope' } }])).outcome.status).toBe('down');
  });

  it('retries steps, continues after failures that allow it and tolerates non-critical steps', async () => {
    const retried = await run([{ name: 'Flaky', method: 'GET', url: `${base}/flaky`, assertions: ok200, retry: { count: 2, intervalMs: 10 } }]);
    expect(retried.outcome.status).toBe('up');
    expect(stepsOf(retried)[0]).toMatchObject({ status: 'passed', attempts: 3 });

    const nonCritical = await run([
      { name: 'Optional', method: 'GET', url: `${base}/down`, assertions: ok200, critical: false },
      { name: 'Echo', method: 'GET', url: `${base}/echo`, assertions: ok200 },
    ]);
    expect(nonCritical.outcome.status).toBe('up');
    expect(nonCritical.outcome.message).toMatch(/1 non-critical step failed/);
    expect(stepsOf(nonCritical).map((s) => [s.status, s.allowedFailure ?? false])).toEqual([
      ['failed', true],
      ['passed', false],
    ]);

    const continued = await run([
      { name: 'Broken', method: 'GET', url: `${base}/down`, assertions: ok200, continueOnFailure: true },
      { name: 'Echo', method: 'GET', url: `${base}/echo`, assertions: ok200 },
      { name: 'Broken again', method: 'GET', url: `${base}/down`, assertions: ok200 },
      { name: 'Never', method: 'GET', url: `${base}/echo` },
    ]);
    expect(continued.outcome.status).toBe('down');
    expect(continued.outcome.message).toMatch(/^Step "Broken" failed: Assertion failed: status = 200/);
    expect(stepsOf(continued).map((s) => s.status)).toEqual(['failed', 'passed', 'failed', 'skipped']);
  });

  it('fails clearly on undefined variables and runs wait steps', async () => {
    const res = await run([
      { kind: 'wait', name: 'Pause', waitMs: 20 },
      { name: 'Echo', url: `${base}/echo?u={{ NOT_SET }}` },
    ]);
    expect(res.outcome.status).toBe('down');
    expect(stepsOf(res)[0]).toMatchObject({ kind: 'wait', status: 'passed' });
    expect(stepsOf(res)[1]!.error).toBe('Undefined variable {{ NOT_SET }} in the URL');
    expect(seen).toHaveLength(0);
  });
});

/** Answers A queries with one record and other types with no data, like a tiny authoritative server. */
function dnsAnswer(query: Buffer, ip: number[]): Buffer {
  let end = 12;
  while (query[end]! !== 0) end += query[end]! + 1;
  end += 5; // the root label, QTYPE and QCLASS
  const isA = query.readUInt16BE(end - 4) === 1;
  const header = Buffer.alloc(12);
  query.copy(header, 0, 0, 2);
  header.writeUInt16BE(0x8180, 2);
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(isA ? 1 : 0, 6);
  const answer = Buffer.from([0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, ...ip]);
  return Buffer.concat([header, query.subarray(12, end), ...(isA ? [answer] : [])]);
}

describe('network steps in API tests', () => {
  let tcp: net.Server;
  let dns: dgram.Socket;
  let tcpPort = 0;
  let closedPort = 0;
  let nameServer = '';
  const listen = (s: net.Server) => new Promise<number>((resolve) => s.listen(0, '127.0.0.1', () => resolve((s.address() as AddressInfo).port)));

  beforeAll(async () => {
    tcp = net.createServer((socket) => socket.end());
    tcpPort = await listen(tcp);
    const spare = net.createServer();
    closedPort = await listen(spare);
    await new Promise<void>((resolve) => spare.close(() => resolve()));
    dns = dgram.createSocket('udp4');
    dns.on('message', (query, peer) => dns.send(dnsAnswer(query, [10, 0, 0, 7]), peer.port, peer.address));
    await new Promise<void>((resolve) => dns.bind(0, '127.0.0.1', resolve));
    nameServer = `127.0.0.1:${dns.address().port}`;
  });
  afterAll(async () => {
    await new Promise<void>((resolve) => tcp.close(() => resolve()));
    await new Promise<void>((resolve) => dns.close(() => resolve()));
  });

  it('runs TCP checks between requests and passes their results on', async () => {
    const res = await run(
      [
        {
          kind: 'protocol',
          name: 'Database port',
          protocol: 'tcp',
          check: { host: '{{ DB_HOST }}', port: String(tcpPort) },
          assertions: [
            { source: 'latency', operator: 'lt', target: 5000 },
            { source: 'json', property: '$.status', operator: 'eq', target: 'up' },
          ],
          extract: [{ name: 'DB_STATUS', source: 'json', path: '$.status' }],
        },
        { name: 'Echo', url: `${base}/echo?db={{ DB_STATUS }}`, assertions: ok200 },
      ],
      { variables: { DB_HOST: '127.0.0.1' } },
    );
    expect(res.outcome.status).toBe('up');
    const target = `tcp://127.0.0.1:${tcpPort}`;
    const [db, echo] = stepsOf(res);
    expect(db).toMatchObject({ kind: 'protocol', status: 'passed', url: target, extracted: { DB_STATUS: 'up' }, protocol: { type: 'tcp', target, up: true, result: { status: 'up' } } });
    expect(db!.protocol!.message).toMatch(/^Connected in \d+ms$/);
    expect(db!.assertions!.map((a) => a.passed)).toEqual([true, true]);
    expect(echo!.url).toBe(`${base}/echo?db=up`);
    expect(res.state.spans[0]).toMatchObject({ name: 'Database port', method: 'TCP', url: target });
  });

  it('fails with the probe message unless the step asserts on the status itself', async () => {
    const closed: ApiStep = { kind: 'protocol', name: 'Legacy port', protocol: 'tcp', check: { host: '127.0.0.1', port: closedPort } };
    const down = await run([closed, { name: 'Never', url: `${base}/echo` }]);
    expect(down.outcome.status).toBe('down');
    expect(down.outcome.message).toMatch(/^Step "Legacy port" failed: connect ECONNREFUSED/);
    expect(stepsOf(down).map((s) => s.status)).toEqual(['failed', 'skipped']);
    expect(stepsOf(down)[0]!.protocol).toMatchObject({ up: false, result: { status: 'down' } });

    const isDown = [{ source: 'json' as const, property: '$.status', operator: 'eq' as const, target: 'down' }];
    const expected = await run([{ ...closed, assertions: isDown }]);
    expect(expected.outcome.status).toBe('up');
    expect(stepsOf(expected)[0]).toMatchObject({ status: 'passed', protocol: { up: false } });

    const open = await run([{ ...closed, check: { host: '127.0.0.1', port: tcpPort }, assertions: isDown }]);
    expect(stepsOf(open)[0]!.error).toMatch(/^Assertion failed: /);
  });

  it('resolves templated options when the step runs', async () => {
    const step: ApiStep = { kind: 'protocol', name: 'DB', protocol: 'tcp', check: { host: '{{ DB_HOST }}', port: '{{ DB_PORT }}' } };
    const unset = await run([step]);
    expect(stepsOf(unset)[0]!.error).toBe('Undefined variable {{ DB_HOST }} in the host option');
    const invalid = await run([step], { variables: { DB_HOST: '127.0.0.1', DB_PORT: 'postgres' } });
    expect(stepsOf(invalid)[0]!.error).toMatch(/^Invalid TCP options: /);
    expect(stepsOf(invalid)[0]!.protocol).toEqual({ type: 'tcp', target: 'tcp://127.0.0.1:postgres' });
  });

  it('resolves DNS records through the configured name server', async () => {
    const step: ApiStep = {
      kind: 'protocol',
      name: 'Resolve shop',
      protocol: 'dns',
      check: { hostname: 'shop.opsvorn.test', resolver: nameServer },
      assertions: [{ source: 'json', property: '$.records', operator: 'contains', target: '10.0.0.7' }],
      extract: [{ name: 'SHOP_IP', source: 'json', path: '$.records[0]' }],
    };
    const res = await run([step]);
    expect(res.outcome.status).toBe('up');
    expect(stepsOf(res)[0]).toMatchObject({
      status: 'passed',
      url: `dns://shop.opsvorn.test?type=A&server=${nameServer}`,
      extracted: { SHOP_IP: '10.0.0.7' },
      protocol: { type: 'dns', up: true, result: { records: ['10.0.0.7'] } },
    });
    const aaaa = await run([{ ...step, check: { ...step.check, recordType: 'AAAA' }, assertions: [], extract: [] }]);
    expect(stepsOf(aaaa)[0]).toMatchObject({ status: 'failed', protocol: { type: 'dns', up: false } });
  });

  it('validates network step options', () => {
    const issues = (s: Record<string, unknown>) => {
      const r = apiStepSchema.safeParse({ kind: 'protocol', name: 'Net', ...s });
      return r.success ? [] : r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
    };
    expect(issues({ protocol: 'tcp', check: { host: 'db.internal', port: 5432, tls: true } })).toEqual([]);
    expect(issues({ protocol: 'tcp', check: { host: '{{ DB_HOST }}', port: '{{ DB_PORT }}' } })).toEqual([]);
    expect(issues({ check: { host: 'db' } })).toEqual(['protocol: Choose tcp, dns, tls, ping']);
    expect(issues({ protocol: 'tcp', check: { port: 70000, verbose: true } })).toEqual([
      'check.verbose: Not an option of TCP steps',
      'check.host: Required',
      'check.port: Must be between 1 and 65535',
    ]);
    expect(issues({ protocol: 'dns', check: { hostname: 'https://shop.test', recordType: 'PTR' } })).toEqual([
      'check.hostname: Enter a host name without the scheme, e.g. shop.example.com',
      'check.recordType: Must be one of A, AAAA, CNAME, MX, TXT, NS, SRV, CAA, SOA',
    ]);
    expect(
      issues({
        protocol: 'tls',
        check: { host: 'shop.test' },
        assertions: [{ source: 'status', operator: 'eq', target: 200 }],
        extract: [{ name: 'H', source: 'header', path: 'x-id' }],
      }),
    ).toEqual(['assertions.0.source: Network steps assert on latency, json, body, json_schema', 'extract.0.source: Network steps extract from json or body_regex']);
  });
});
