import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DateTime } from 'luxon';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inferColumns, parseCsv, toCsv } from '../src/rpa/datasets';
import type { Driver } from '../src/rpa/driver';
import { evalExpression, parseHumanNumber, renderTemplate, renderText, VaultScope } from '../src/rpa/expr';
import { BotInterpreter } from '../src/rpa/interpreter';
import type { RpaEffect, RpaLogUpdate, RpaProgress, RpaStepUpdate, RpaTaskPayload, RpaTaskResult } from '../src/rpa/protocol';
import { regex, stopRegexSandbox } from '../src/rpa/regex-sandbox';
import { base32Decode, base32Encode, Masker, MASK, parseTotpSecret, totp, totpFromKey } from '../src/rpa/secrets';
import { alertMatches, inBusinessHours, normalizeTriggerConfig, upcomingTimes, webhookInputs } from '../src/rpa/triggers';
import { diffDefinitions, hasErrors, resolveInputs, validateDefinition, type RpaDefinition, type RpaStep } from '../src/shared/rpa';
import { expressionError, templateError } from '../src/shared/rpa-expr';

afterAll(async () => {
  await stopRegexSandbox();
});

// ---------------------------------------------------------------- expressions

describe('expression language', () => {
  const scope = {
    total: 120,
    inputs: { region: 'eu', name: 'ada lovelace', count: '3' },
    rows: [
      { sku: 'A', qty: 2, price: 10 },
      { sku: 'B', qty: 0, price: 4.5 },
      { sku: 'C', qty: 5, price: 1 },
    ],
    row: { 'On hand': 7, 'Reorder point': 25 },
  };
  const ev = (src: string, s: Record<string, unknown> = scope) => evalExpression(src, s);

  it('evaluates operators with precedence, logic and comparisons', () => {
    expect(ev('1 + 2 * 3')).toBe(7);
    expect(ev('(1 + 2) * 3')).toBe(9);
    expect(ev('10 % 4 - -1')).toBe(3);
    expect(ev("total > 100 && inputs.region == 'eu'")).toBe(true);
    expect(ev("total > 500 || inputs.region != 'eu'")).toBe(false);
    expect(ev('missing ?? "fallback"')).toBe('fallback');
    expect(ev('total >= 120 ? "big" : "small"')).toBe('big');
    expect(ev('!(total < 10)')).toBe(true);
    expect(ev('"#" + 1 + 2')).toBe('#12');
    expect(ev('inputs.count == 3')).toBe(true);
    expect(ev('row["On hand"] < row["Reorder point"]')).toBe(true);
    expect(ev('rows[1].sku')).toBe('B');
    expect(ev('[1, 2] + [3]')).toEqual([1, 2, 3]);
    expect(ev('{ a: 1, "b c": [true] }')).toEqual({ a: 1, 'b c': [true] });
    expect(ev('nothing.deeper.still')).toBeNull();
  });

  it('provides text, number, list and date functions', () => {
    expect(ev('capitalize(upper(substr(inputs.name, 0, 3)))')).toBe('ADA');
    expect(ev("join(split('a,b,c', ','), ' | ')")).toBe('a | b | c');
    expect(ev("padStart(string(7), 3, '0')")).toBe('007');
    expect(ev("number('$1,234.50') + 0.5")).toBe(1235);
    expect(ev('round(10 / 3, 2)')).toBe(3.33);
    expect(ev("sum(rows, 'qty')")).toBe(7);
    expect(ev("pluck(where(rows, 'qty', 0), 'sku')")).toEqual(['B']);
    expect(ev("len(unique(pluck(rows, 'sku')))")).toBe(3);
    expect(ev("formatDate(addDays(date('2026-12-14T10:00:00Z'), -1), 'yyyy-LL-dd', 'UTC')")).toBe('2026-12-13');
    expect(ev("diffDays(date('2026-12-14'), date('2026-12-01'))")).toBe(13);
    expect(ev("regexGet('Invoice INV-2042 due', 'INV-(\\\\d+)')")).toBe('2042');
    expect(ev("jsonPath({ a: [{ b: 1 }, { b: 2 }] }, '$.a[*].b')")).toEqual([1, 2]);
    expect(ev("if(total > 1, 'yes', missing.call)")).toBe('yes');
  });

  it('parses numbers the way people write them', () => {
    expect(parseHumanNumber('$1,234.50')).toBe(1234.5);
    expect(parseHumanNumber('1.234,50 €')).toBe(1234.5);
    expect(parseHumanNumber('(12.00)')).toBe(-12);
    expect(parseHumanNumber('15%')).toBe(15);
    expect(parseHumanNumber('n/a')).toBeNaN();
  });

  it('renders templates, keeping the type of a single placeholder', () => {
    expect(renderTemplate('{{ rows }}', scope)).toEqual(scope.rows);
    expect(renderTemplate('Hello {{ capitalize(inputs.name) }}, {{ total }} items', scope)).toBe('Hello Ada lovelace, 120 items');
    expect(renderText('{{ total * 2 }}', scope)).toBe('240');
    expect(renderTemplate('no placeholders', scope)).toBe('no placeholders');
  });

  it('rejects unsafe or invalid expressions', () => {
    expect(() => ev('inputs.constructor')).toThrow(/cannot be accessed/);
    expect(() => ev("rows['__proto__']")).toThrow(/cannot be accessed/);
    expect(() => ev('process.exit(1)')).toThrow();
    expect(() => ev('eval("1")')).toThrow(/eval/);
    expect(() => ev('1 / 0')).toThrow(/Division by zero/);
    expect(() => ev("range(0, 1000000000)")).toThrow();
    expect(expressionError('total >')).toMatch(/./);
    expect(expressionError('upper(1, 2)')).toMatch(/upper/);
    expect(expressionError('total > 1')).toBeNull();
    expect(templateError('Hi {{ name + }}')).toMatch(/./);
    expect(templateError('Hi {{ }}')).toMatch(/Empty/);
    // A lone "{{" is plain text.
    expect(templateError('Hi {{ name')).toBeNull();
    expect(templateError('Hi {{ name }}')).toBeNull();
  });

  it('reads vault fields lazily and generates TOTP codes from them', () => {
    const seen: string[] = [];
    const now = 1_111_111_109_000;
    const secret = base32Encode('12345678901234567890');
    const vault = new VaultScope(
      { portal: { type: 'login', fields: { username: 'ops@acme.test', password: 'hunter2-hunter2', totp: secret } } },
      { now: () => now, onSecret: (v) => seen.push(v) },
    );
    const s = { vault };
    expect(evalExpression('vault.portal.username', s)).toBe('ops@acme.test');
    expect(evalExpression('vault.portal.code', s)).toBe(totp(secret, now));
    expect(seen).toEqual(['ops@acme.test', totp(secret, now)]);
    expect(() => evalExpression('vault.portal.pin', s)).toThrow(/has no field "pin"/);
    expect(() => evalExpression('vault.other.password', s)).toThrow(/does not exist or this bot may not use it/);
    expect(vault.used).toEqual(['portal']);
  });
});

// ---------------------------------------------------------------- secrets

describe('TOTP (RFC 6238) and masking', () => {
  const sha1 = Buffer.from('12345678901234567890');
  const sha256 = Buffer.from('12345678901234567890123456789012');
  const sha512 = Buffer.from('1234567890123456789012345678901234567890123456789012345678901234');

  it('matches the RFC 6238 test vectors', () => {
    const vectors: Array<[number, string, string, string]> = [
      [59, '94287082', '46119246', '90693936'],
      [1_111_111_109, '07081804', '68084774', '25091201'],
      [1_111_111_111, '14050471', '67062674', '99943326'],
      [1_234_567_890, '89005924', '91819424', '93441116'],
      [2_000_000_000, '69279037', '90698825', '38618901'],
      [20_000_000_000, '65353130', '77737706', '47863826'],
    ];
    for (const [t, a, b, c] of vectors) {
      expect(totpFromKey(sha1, { at: t * 1000, digits: 8 })).toBe(a);
      expect(totpFromKey(sha256, { at: t * 1000, digits: 8, algorithm: 'sha256' })).toBe(b);
      expect(totpFromKey(sha512, { at: t * 1000, digits: 8, algorithm: 'sha512' })).toBe(c);
    }
  });

  it('reads base32 secrets and otpauth URIs', () => {
    const b32 = base32Encode(sha1);
    expect(b32).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    expect(base32Decode(b32.toLowerCase().replace(/(.{4})/g, '$1 ')).equals(sha1)).toBe(true);
    expect(totp(b32, 59_000)).toBe('287082');
    const uri = `otpauth://totp/Acme:ops?secret=${b32}&digits=8&period=30&algorithm=SHA1`;
    expect(parseTotpSecret(uri)).toMatchObject({ digits: 8, period: 30, algorithm: 'sha1' });
    expect(totp(uri, 59_000)).toBe('94287082');
    expect(() => parseTotpSecret('otpauth://totp/x?secret=AAAA&algorithm=MD5')).toThrow(/Unsupported/);
  });

  it('masks secrets in every encoding and leaves short values alone', () => {
    const m = new Masker();
    m.add('p@ss word!');
    m.add('abc');
    expect(m.mask('login with p@ss word! now')).toBe(`login with ${MASK} now`);
    expect(m.mask(`url ?pw=${encodeURIComponent('p@ss word!')}`)).toBe(`url ?pw=${MASK}`);
    expect(m.mask(Buffer.from('p@ss word!').toString('base64'))).toBe(MASK);
    expect(m.mask('abc stays')).toBe('abc stays');
    expect(m.maskDeep({ a: ['p@ss word!'], b: { c: 'x p@ss word! y' }, n: 1 })).toEqual({ a: [MASK], b: { c: `x ${MASK} y` }, n: 1 });
  });
});

// ---------------------------------------------------------------- CSV, regex, inputs

describe('datasets, regex sandbox and inputs', () => {
  it('parses RFC 4180 CSV and infers column types', () => {
    const csv = '\uFEFFsku;name;qty;active;since\r\nA-1;"Mug; large";12;yes;2026-01-02\nB-2;"Say ""hi""\nthere";1,200;no;2026-02-03\n';
    const rows = parseCsv(csv);
    expect(rows).toEqual([
      ['sku', 'name', 'qty', 'active', 'since'],
      ['A-1', 'Mug; large', '12', 'yes', '2026-01-02'],
      ['B-2', 'Say "hi"\nthere', '1,200', 'no', '2026-02-03'],
    ]);
    expect(inferColumns(rows[0]!, rows.slice(1)).map((c) => c.type)).toEqual(['string', 'string', 'number', 'boolean', 'date']);
    expect(() => parseCsv('a,"b')).toThrow(/quoted field/);
  });

  it('writes CSV that spreadsheets cannot run as formulas', () => {
    const out = toCsv(['a', 'b'], [{ a: '=HYPERLINK("x")', b: 'x,y' }, { a: -12.5, b: null }]);
    expect(out).toBe('a,b\r\n"\'=HYPERLINK(""x"")","x,y"\r\n-12.5,\r\n');
  });

  it('runs regular expressions in a sandbox that stops catastrophic backtracking', () => {
    expect(regex.get('(\\d+)-(\\d+)', '', 'id 12-34', 2)).toBe('34');
    expect(regex.all('INV-\\d+', '', 'INV-1 INV-22 INV-333', 0)).toEqual(['INV-1', 'INV-22', 'INV-333']);
    expect(regex.replace('\\s+', '', 'a   b c', ' ')).toBe('a b c');
    const started = Date.now();
    expect(() => regex.test('^(a+)+$', '', `${'a'.repeat(40)}!`)).toThrow(/took longer than/);
    expect(Date.now() - started).toBeLessThan(5_000);
    // The sandbox restarts after a timeout.
    expect(regex.test('^a+$', '', 'aaa')).toBe(true);
  });

  it('coerces run inputs to their declared types', () => {
    const { values, errors } = resolveInputs(
      [
        { name: 'count', type: 'number', required: true },
        { name: 'dryRun', type: 'boolean', default: false },
        { name: 'day', type: 'date' },
        { name: 'region', type: 'string', default: 'eu' },
      ],
      { count: '42', dryRun: 'true', day: '2026-12-14' },
    );
    expect(errors).toEqual([]);
    expect(values).toMatchObject({ count: 42, dryRun: true, region: 'eu' });
    expect(resolveInputs([{ name: 'count', type: 'number', required: true }], {}).errors[0]).toMatch(/count/);
    expect(resolveInputs([{ name: 'count', type: 'number' }], { count: 'lots' }).errors[0]).toMatch(/count/);
  });
});

// ---------------------------------------------------------------- triggers

describe('schedules, webhooks and alert triggers', () => {
  it('lists cron fire times in the trigger timezone, inside business hours', () => {
    const from = new Date('2026-12-11T12:00:00Z'); // a Friday
    const times = upcomingTimes({ cron: '0 * * * *', timezone: 'Europe/London', businessHours: { days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00' } }, 6, from);
    expect(times.map((d) => DateTime.fromJSDate(d, { zone: 'Europe/London' }).toFormat('ccc HH:mm', { locale: 'en-US' }))).toEqual(['Fri 13:00', 'Fri 14:00', 'Fri 15:00', 'Fri 16:00', 'Mon 09:00', 'Mon 10:00']);
    const ny = upcomingTimes({ cron: '30 9 * * 1-5', timezone: 'America/New_York', businessHours: null }, 2, from);
    expect(ny.map((d) => d.toISOString())).toEqual(['2026-12-11T14:30:00.000Z', '2026-12-14T14:30:00.000Z']);
  });

  it('handles business hours that wrap past midnight', () => {
    const bh = { days: [5], start: '22:00', end: '02:00' };
    const at = (iso: string) => DateTime.fromISO(iso, { zone: 'UTC' });
    expect(inBusinessHours(bh, at('2026-12-11T23:00:00'))).toBe(true); // Friday night
    expect(inBusinessHours(bh, at('2026-12-12T01:30:00'))).toBe(true); // early Saturday
    expect(inBusinessHours(bh, at('2026-12-12T02:30:00'))).toBe(false);
    expect(inBusinessHours(bh, at('2026-12-10T23:00:00'))).toBe(false); // Thursday
  });

  it('validates trigger configs with readable errors', () => {
    expect(() => normalizeTriggerConfig('schedule', { cron: 'every day' })).toThrow(/Invalid cron/);
    expect(() => normalizeTriggerConfig('schedule', { cron: '0 9 * * *', timezone: 'Mars/Olympus' })).toThrow(/Unknown timezone/);
    expect(() => normalizeTriggerConfig('schedule', { cron: '0 3 * * *', timezone: 'UTC', businessHours: { days: [1], start: '09:00', end: '17:00' } })).toThrow(/never fires/);
    expect(normalizeTriggerConfig('schedule', { cron: '0 9 * * 1-5', timezone: 'Europe/London' })).toMatchObject({ cron: '0 9 * * 1-5', timezone: 'Europe/London', businessHours: null });
    expect(() => normalizeTriggerConfig('queue', { queueId: 'nope' })).toThrow(/work queue/);
    expect(normalizeTriggerConfig('alert', { minSeverity: 'bogus', cooldownMinutes: -5 })).toMatchObject({ minSeverity: 'warning', cooldownMinutes: 0, serviceIds: [] });
  });

  it('maps webhook bodies to inputs and matches alerts', () => {
    const def = { inputs: [{ name: 'orderId', type: 'string' as const }, { name: 'amount', type: 'number' as const }, { name: 'region', type: 'string' as const }] };
    expect(webhookInputs(def, { mapping: { orderId: '$.order.id' } }, { order: { id: 'o-7' }, amount: 12, extra: true }, { region: 'eu' })).toEqual({ orderId: 'o-7', amount: 12, region: 'eu' });
    const cfg = { serviceIds: ['s1'], minSeverity: 'high' as const, match: 'payments', cooldownMinutes: 30, inputs: {} };
    const alert = { serviceId: 's1', severity: 'critical', summary: 'Payments API errors', dedupKey: 'checks:1' };
    expect(alertMatches(cfg, 'bot-1', alert)).toBe(true);
    expect(alertMatches(cfg, 'bot-1', { ...alert, severity: 'warning' })).toBe(false);
    expect(alertMatches(cfg, 'bot-1', { ...alert, serviceId: 's2' })).toBe(false);
    expect(alertMatches(cfg, 'bot-1', { ...alert, summary: 'Search is slow' })).toBe(false);
    // A bot never reacts to its own failure alerts.
    expect(alertMatches(cfg, 'bot-1', { ...alert, dedupKey: 'rpa:bot-1' })).toBe(false);
  });
});

// ---------------------------------------------------------------- definitions

const target = (...selectors: Array<{ by: string; value: string; role?: string }>) => ({ selectors });

describe('definitions', () => {
  it('validates steps, expressions, nesting and references', () => {
    const def: RpaDefinition = {
      inputs: [{ name: 'day', type: 'date' }],
      outputs: [{ name: 'total' }],
      steps: [
        { id: 's1', type: 'goto', args: { url: '' } },
        { id: 's2', type: 'set', args: { var: 'x', value: 'total >' } },
        { id: 's2', type: 'click', args: { target: target({ by: 'css', value: '#go' }) } },
        { id: 's4', type: 'loop', args: { source: 'list', items: 'rows' }, blocks: { body: [{ id: 's5', type: 'approval', args: { title: 'OK?' } }] } },
        { id: 's6', type: 'log', args: { message: 'Day {{ inputs.missing }}' } },
        { id: 's7', type: 'set', args: { var: 'inputs', value: '1' } },
      ],
    };
    const issues = validateDefinition(def, { vault: [] });
    const messages = issues.map((i) => `${i.level}:${i.stepId}:${i.message}`);
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^error:s1:URL is required/),
        expect.stringMatching(/^error:s2:Value \(expression\): /),
        expect.stringMatching(/^error:s2:Step ids must be unique/),
        expect.stringMatching(/^warning:s2:Element: only a CSS selector/),
        expect.stringMatching(/^error:s5:Approvals cannot be inside a loop/),
        expect.stringMatching(/^warning:null:inputs.missing is used but there is no such input/),
        expect.stringMatching(/^error:s7:"inputs" is reserved/),
      ]),
    );
    expect(hasErrors(issues)).toBe(true);
    expect(hasErrors(validateDefinition({ inputs: [], outputs: [], steps: [{ id: 'a', type: 'log', args: { message: 'hi' } }] }))).toBe(false);
  });

  it('diffs versions by step', () => {
    const a: RpaDefinition = {
      inputs: [],
      outputs: [],
      steps: [
        { id: 'a', type: 'goto', args: { url: 'http://x/' } },
        { id: 'b', type: 'log', args: { message: 'one' } },
        { id: 'c', type: 'wait', args: { ms: 10 } },
      ],
    };
    const b: RpaDefinition = {
      inputs: [{ name: 'n', type: 'number' }],
      outputs: [],
      steps: [
        { id: 'a', type: 'goto', args: { url: 'http://y/' } },
        { id: 'b', type: 'log', args: { message: 'one' } },
        { id: 'd', type: 'log', args: { message: 'new' } },
      ],
    };
    expect(diffDefinitions(a, b)).toEqual([
      { kind: 'changed', stepId: 'a', label: expect.any(String), fields: ['url'] },
      { kind: 'added', stepId: 'd', label: expect.any(String) },
      { kind: 'removed', stepId: 'c', label: expect.any(String) },
      { kind: 'changed', stepId: null, label: 'Inputs' },
    ]);
    const moved: RpaDefinition = { ...a, steps: [a.steps[1]!, a.steps[0]!, a.steps[2]!] };
    expect(diffDefinitions(a, moved).map((e) => `${e.kind}:${e.stepId}`)).toEqual(['moved:b', 'moved:a']);
  });
});

// ---------------------------------------------------------------- interpreter

type Handler = (args: Record<string, any>) => unknown;

class FakeDriver implements Driver {
  calls: Array<{ op: string; args: Record<string, any> }> = [];
  closed = false;
  constructor(private readonly handlers: Record<string, Handler> = {}) {}
  async call<T>(op: string, args: Record<string, unknown>): Promise<T> {
    this.calls.push({ op, args: args as Record<string, any> });
    const h = this.handlers[op];
    if (h) return (await h(args as Record<string, any>)) as T;
    if (op === 'screenshot') return { image: 'c2hvdA==' } as T;
    if (op === 'action') return { strategy: 0, by: (args.target as any).selectors[0].by, count: 1 } as T;
    return {} as T;
  }
  async close() {
    this.closed = true;
  }
}

function payload(steps: RpaStep[], extra: Partial<RpaTaskPayload> & { definition?: Partial<RpaDefinition> } = {}): RpaTaskPayload {
  const { definition, ...rest } = extra;
  return {
    runId: '00000000-0000-4000-8000-000000000001',
    number: 7,
    attempt: 1,
    trigger: 'manual',
    segment: 0,
    traceId: 'a'.repeat(32),
    rootSpanId: 'b'.repeat(16),
    bot: { id: 'bot-1', name: 'Test bot', slug: 'test-bot', version: 3, definition: { inputs: [], outputs: [], ...definition, steps } },
    subBots: {},
    inputs: {},
    env: {},
    vault: {},
    vaultAccess: {},
    datasets: {},
    assets: [],
    settings: { stepTimeoutMs: 5_000, screenshots: 'failures', viewport: { width: 1280, height: 800 } },
    debug: null,
    resume: null,
    ...rest,
  };
}

interface Outcome {
  result: RpaTaskResult;
  steps: RpaStepUpdate[];
  logs: RpaLogUpdate[];
  effects: RpaEffect[];
  driver: FakeDriver;
  started: number;
}

async function run(p: RpaTaskPayload, handlers: Record<string, Handler> = {}, signal = new AbortController().signal): Promise<Outcome> {
  const updates: RpaProgress[] = [];
  const driver = new FakeDriver(handlers);
  let started = 0;
  const result = await new BotInterpreter({
    payload: p,
    signal,
    emit: (u) => updates.push(u),
    browser: async () => {
      started++;
      return driver;
    },
  }).run();
  return {
    result,
    steps: updates.filter((u): u is RpaStepUpdate => u.t === 'step' && u.status !== 'running'),
    logs: updates.filter((u): u is RpaLogUpdate => u.t === 'log'),
    effects: updates.flatMap((u) => (u.t === 'effect' ? [u.effect] : [])),
    driver,
    started,
  };
}

const step = (id: string, type: RpaStep['type'], args: Record<string, unknown> = {}, more: Partial<RpaStep> = {}): RpaStep => ({ id, type, args, ...more });

describe('bot interpreter', () => {
  let server: ReturnType<typeof createServer>;
  let base = '';
  const requests: Array<{ method: string; url: string; headers: IncomingMessage['headers']; body: string }> = [];
  let flaky = 0;

  beforeAll(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        requests.push({ method: req.method!, url: req.url!, headers: req.headers, body });
        if (req.url === '/flaky' && flaky-- > 0) {
          res.writeHead(503, { 'content-type': 'text/plain' }).end('try later');
          return;
        }
        if (req.url?.startsWith('/missing')) {
          res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"no such order"}');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, method: req.method, echo: body ? JSON.parse(body) : null, orders: [{ id: 'o-1', total: 30 }, { id: 'o-2', total: 12.5 }] }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('runs an API-only bot without starting a browser', async () => {
    requests.length = 0;
    const p = payload(
      [
        step('h1', 'http', { method: 'POST', url: `${base}/orders?day={{ inputs.day }}`, headers: { 'x-api-key': '{{ vault.shop.apiKey }}' }, body: '{{ { day: inputs.day } }}', var: 'res', extract: { totals: '$.orders[*].total' } }),
        step('s1', 'set', { var: 'sum', value: "sum(pluck(res.body.orders, 'total'))" }),
        step('j1', 'jsonPath', { input: 'res.body', path: '$.orders[0].id', first: true, var: 'firstId' }),
        step('r1', 'regex', { input: "'Order ' + firstId", pattern: 'o-(\\d+)', var: 'num' }),
        step('i1', 'if', { condition: 'sum > 40' }, { blocks: { then: [step('o1', 'output', { name: 'total', value: 'sum' })], else: [step('o2', 'output', { name: 'total', value: '0' })] } }),
        step('o3', 'output', { name: 'first', value: 'firstId + "#" + num' }),
        step('m1', 'metric', { name: 'orders.total', value: 'sum', kind: 'gauge', tags: { day: '{{ inputs.day }}' } }),
        step('l1', 'log', { message: 'Key {{ vault.shop.apiKey }} done', level: 'warn' }),
      ],
      {
        definition: { inputs: [{ name: 'day', type: 'date' }], outputs: [{ name: 'total' }, { name: 'first' }] },
        inputs: { day: '2026-12-14' },
        vault: { shop: { type: 'apiKey', fields: { apiKey: 'sk_live_51Hsecret' } } },
      },
    );
    const o = await run(p);
    expect(o.result).toMatchObject({ status: 'succeeded', error: null, outputs: { total: 42.5, first: 'o-1#1' }, usedVault: ['shop'], steps: 9 });
    expect(o.started).toBe(0);
    expect(requests[0]).toMatchObject({ method: 'POST', url: '/orders?day=2026-12-14', body: '{"day":"2026-12-14"}' });
    expect(requests[0]!.headers['x-api-key']).toBe('sk_live_51Hsecret');
    // The request joins the run's trace.
    expect(requests[0]!.headers.traceparent).toMatch(new RegExp(`^00-${'a'.repeat(32)}-[0-9a-f]{16}-01$`));
    expect(o.result.vars).toMatchObject({ totals: 30, sum: 42.5, firstId: 'o-1', num: '1' });
    expect(o.effects).toEqual([{ kind: 'metric', name: 'orders.total', value: 42.5, metricKind: 'gauge', tags: { day: '2026-12-14' } }]);
    // Secrets never leave the run unmasked.
    expect(o.logs.find((l) => l.level === 'warn')?.message).toBe(`Key ${MASK} done`);
    expect(JSON.stringify(o.steps)).not.toContain('sk_live_51Hsecret');
    expect(JSON.stringify(o.result)).not.toContain('sk_live_51Hsecret');
    expect(o.steps.map((s) => `${s.stepId}:${s.status}:${s.depth}`)).toEqual(['h1:succeeded:0', 's1:succeeded:0', 'j1:succeeded:0', 'r1:succeeded:0', 'o1:succeeded:1', 'i1:succeeded:0', 'o3:succeeded:0', 'm1:succeeded:0', 'l1:succeeded:0']);
    const http = o.steps[0]!;
    expect(http.parentSpanId).toBe('b'.repeat(16));
    expect(o.steps.find((s) => s.stepId === 'o1')!.parentSpanId).toBe(o.steps.find((s) => s.stepId === 'i1')!.spanId);
  });

  it('fails with the step, its message and the HTTP status', async () => {
    const o = await run(payload([step('h1', 'http', { url: `${base}/missing/7`, var: 'res' }), step('l1', 'log', { message: 'never' })]));
    expect(o.result).toMatchObject({ status: 'failed', errorStepId: 'h1' });
    expect(o.result.error).toMatch(/answered 404.*no such order/);
    expect(o.result.message).toMatch(/^Failed at "/);
    expect(o.steps.map((s) => s.stepId)).toEqual(['h1']);
    // failOnError: false keeps going and records a warning.
    const lenient = await run(payload([step('h1', 'http', { url: `${base}/missing/7`, var: 'res', failOnError: false }), step('o1', 'output', { name: 'status', value: 'res.status' })]));
    expect(lenient.result).toMatchObject({ status: 'succeeded', outputs: { status: 404 } });
    expect(lenient.steps[0]!.status).toBe('warning');
  });

  it('retries try blocks with backoff, then runs the catch block', async () => {
    flaky = 2;
    const ok = await run(payload([step('t1', 'try', { retries: 3, backoffMs: 5, factor: 2 }, { blocks: { body: [step('h1', 'http', { url: `${base}/flaky`, var: 'res' })] } })]));
    expect(ok.result.status).toBe('succeeded');
    expect(ok.steps.filter((s) => s.stepId === 'h1').map((s) => s.status)).toEqual(['failed', 'failed', 'succeeded']);
    expect(ok.logs.filter((l) => /retrying in/.test(l.message)).map((l) => l.message.match(/retrying in (\d+) ms/)![1])).toEqual(['5', '10']);

    flaky = 5;
    const caught = await run(
      payload([
        step('t1', 'try', { retries: 1, backoffMs: 1 }, { blocks: { body: [step('h1', 'http', { url: `${base}/flaky` })], catch: [step('o1', 'output', { name: 'why', value: 'error.message' })] } }),
        step('o2', 'output', { name: 'after', value: 'true' }),
      ]),
    );
    flaky = 0;
    expect(caught.result).toMatchObject({ status: 'succeeded', outputs: { after: true } });
    expect(String(caught.result.outputs.why)).toMatch(/answered 503/);
    expect(caught.steps.find((s) => s.stepId === 't1')!.status).toBe('warning');
  });

  it('loops over lists, ranges and datasets, and writes dataset rows', async () => {
    const ds = { id: 'ds-1', name: 'Stock', uniqueKey: 'sku', columns: [{ name: 'sku', type: 'string' as const }, { name: 'qty', type: 'number' as const }], rows: [{ sku: 'A', qty: 1 }, { sku: 'B', qty: 0 }], truncated: false };
    const o = await run(
      payload(
        [
          step('s0', 'set', { var: 'seen', value: '[]' }),
          step('l1', 'loop', { source: 'range', from: '3', to: '1', as: 'n' }, { blocks: { body: [step('s1', 'set', { var: 'seen', value: 'append(seen, n * 10 + index)' })] } }),
          step('l2', 'loop', { source: 'dataset', dataset: 'ds-1' }, { blocks: { body: [step('w1', 'datasetWrite', { dataset: 'ds-1', mode: 'update', row: { sku: '{{ item.sku }}', qty: '{{ item.qty + 5 }}' } })] } }),
          step('w2', 'datasetWrite', { dataset: 'ds-1', mode: 'upsert', row: { sku: 'C', qty: '{{ 9 }}' } }),
          step('r1', 'datasetRead', { dataset: 'ds-1', where: { qty: '{{ 9 }}' }, var: 'nine' }),
          step('o1', 'output', { name: 'seen', value: 'seen' }),
          step('o2', 'output', { name: 'nine', value: "pluck(nine, 'sku')" }),
          step('w3', 'datasetWrite', { dataset: 'ds-1', mode: 'append', row: { sku: 'A', qty: '1' } }),
        ],
        { datasets: { 'ds-1': ds } },
      ),
    );
    expect(o.result.outputs).toEqual({ seen: [30, 21, 12], nine: ['C'] });
    expect(o.effects).toEqual([
      { kind: 'datasetWrite', datasetId: 'ds-1', mode: 'update', row: { sku: 'A', qty: 6 } },
      { kind: 'datasetWrite', datasetId: 'ds-1', mode: 'update', row: { sku: 'B', qty: 5 } },
      { kind: 'datasetWrite', datasetId: 'ds-1', mode: 'upsert', row: { sku: 'C', qty: 9 } },
    ]);
    // Appending a duplicate key fails the run at that step.
    expect(o.result).toMatchObject({ status: 'failed', errorStepId: 'w3' });
    expect(o.result.error).toMatch(/already has a row with sku = A/);
  });

  it('continues past failing steps marked "continue" and stops on a stop step', async () => {
    const o = await run(
      payload([
        step('a1', 'assert', { condition: '1 > 2', message: 'Numbers broke' }, { onError: 'continue' }),
        step('x1', 'log', { message: 'skipped' }, { disabled: true }),
        step('s1', 'stop', { status: 'succeeded', message: 'Nothing to do today' }),
        step('l1', 'log', { message: 'never' }),
      ]),
    );
    expect(o.result).toMatchObject({ status: 'succeeded', message: 'Nothing to do today', error: null });
    expect(o.steps.map((s) => `${s.stepId}:${s.status}`)).toEqual(['a1:warning', 's1:succeeded']);
    expect(o.steps[0]!.error).toBe('Numbers broke');
    const failed = await run(payload([step('s1', 'stop', { status: 'failed', message: 'Portal says {{ 1 + 1 }} invoices are missing' })]));
    expect(failed.result).toMatchObject({ status: 'failed', error: 'Portal says 2 invoices are missing', errorStepId: 's1' });
  });

  it('uses the fallback selector when the preferred one stops matching, and records it', async () => {
    const o = await run(
      payload([
        step('g1', 'goto', { url: 'http://portal.test/login' }),
        step('c1', 'click', { target: target({ by: 'testid', value: 'login-submit' }, { by: 'role', role: 'button', value: 'Sign in' }) }),
        step('e1', 'extract', { target: target({ by: 'css', value: '#total' }), what: 'text', var: 'total' }),
      ]),
      {
        goto: (a) => ({ url: a.url, title: 'Sign in', status: 200 }),
        action: () => ({ strategy: 1, by: 'role', count: 1 }),
        extract: () => ({ value: '$1,234.50', strategy: 0, by: 'css', count: 1 }),
      },
    );
    expect(o.result.status).toBe('succeeded');
    expect(o.started).toBe(1);
    const click = o.steps.find((s) => s.stepId === 'c1')!;
    expect(click).toMatchObject({ strategy: 1, strategyBy: 'role' });
    expect(o.logs.some((l) => l.level === 'warn' && /preferred selector \(testid\) no longer matches; used fallback #2 \(role\)/.test(l.message))).toBe(true);
    expect(o.result.vars.total).toBe('$1,234.50');
    expect(o.driver.calls.map((c) => c.op)).toEqual(['goto', 'action', 'extract']);
  });

  it('takes a screenshot when a browser step fails', async () => {
    const o = await run(payload([step('g1', 'goto', { url: 'http://portal.test/' }), step('c1', 'click', { target: target({ by: 'text', value: 'Pay now' }) })]), {
      goto: () => ({ url: 'http://portal.test/', title: 'Home', status: 200 }),
      action: () => {
        throw new Error('Could not find text "Pay now" within 5000 ms');
      },
    });
    expect(o.result).toMatchObject({ status: 'failed', errorStepId: 'c1' });
    const failed = o.steps.find((s) => s.stepId === 'c1')!;
    expect(failed.status).toBe('failed');
    expect(failed.screenshot).toBe('c2hvdA==');
    expect(o.steps.find((s) => s.stepId === 'g1')!.screenshot).toBeNull();
  });

  it('stops a debug run before the chosen step', async () => {
    const o = await run(payload([step('a', 'set', { var: 'x', value: '1' }), step('b', 'log', { message: 'Halfway' }, { label: 'Halfway' }), step('c', 'set', { var: 'x', value: '2' })], { debug: { untilStepId: 'b' } }));
    expect(o.result).toMatchObject({ status: 'succeeded', message: 'Debug run stopped before "Halfway"', vars: { x: 1 } });
    expect(o.steps.map((s) => s.stepId)).toEqual(['a']);
  });

  it('pauses at an approval and resumes after it, re-running the login step', async () => {
    const steps = [
      step('login', 'group', {}, { label: 'Log in', blocks: { body: [step('l1', 'log', { message: 'logging in' })] } }),
      step('s1', 'set', { var: 'order', value: '{ sku: "TEE-042", qty: 40 }' }),
      step('ap', 'approval', { title: 'Order {{ order.qty }} × {{ order.sku }}?', data: 'order', resumeFrom: 'login', timeoutMinutes: 60, onTimeout: 'reject' }),
      step('o1', 'output', { name: 'decision', value: "approval.approved ? 'ordered by ' + approval.by : 'skipped'" }),
    ];
    const first = await run(payload(steps));
    expect(first.result.status).toBe('paused');
    expect(first.result.pause).toMatchObject({ stepId: 'ap', title: 'Order 40 × TEE-042?', data: { sku: 'TEE-042', qty: 40 }, resumeFrom: 'login', timeoutMinutes: 60, onTimeout: 'reject', varName: 'approval', vars: { order: { sku: 'TEE-042', qty: 40 } } });
    expect(first.steps.map((s) => s.stepId)).toEqual(['l1', 'login', 's1', 'ap']);

    const pause = first.result.pause!;
    const resumed = await run(
      payload(steps, {
        segment: 1,
        resume: { stepId: pause.stepId, resumeFrom: pause.resumeFrom, varName: pause.varName, vars: pause.vars, outputs: pause.outputs, decision: { approved: true, comment: 'Go', by: 'Grace', at: '2026-12-14T09:00:00Z' } },
      }),
    );
    expect(resumed.result).toMatchObject({ status: 'succeeded', outputs: { decision: 'ordered by Grace' } });
    expect(resumed.steps.map((s) => s.stepId)).toEqual(['l1', 'login', 'o1']);
    expect(resumed.logs.map((l) => l.message)).toContain('Resumed after the approval');
  });

  it('runs sub-bots with their own inputs and outputs', async () => {
    const child = {
      id: 'bot-2',
      name: 'Price helper',
      slug: 'price-helper',
      version: 2,
      definition: { inputs: [{ name: 'price', type: 'number' as const, required: true }], outputs: [{ name: 'withTax' }], steps: [step('c1', 'output', { name: 'withTax', value: 'round(inputs.price * 1.2, 2)' })] },
    };
    const o = await run(payload([step('sb', 'subBot', { bot: 'bot-2', inputs: { price: '10.5' }, var: 'priced' }), step('o1', 'output', { name: 'gross', value: 'priced.withTax' })], { subBots: { 'bot-2': child } }));
    expect(o.result).toMatchObject({ status: 'succeeded', outputs: { gross: 12.6 } });
    expect(o.steps.map((s) => s.stepId)).toEqual(['sb/c1', 'sb', 'o1']);
    expect(o.steps[0]).toMatchObject({ depth: 1, parentSpanId: o.steps[1]!.spanId });
    const bad = await run(payload([step('sb', 'subBot', { bot: 'bot-2', inputs: {} })], { subBots: { 'bot-2': child } }));
    expect(bad.result.error).toMatch(/Sub-bot "Price helper": .*price/);
  });

  it('keeps vault entries a bot may not use out of its reach', async () => {
    const o = await run(
      payload([step('l1', 'log', { message: '{{ vault.payroll.password }}' })], {
        vault: { payroll: { type: 'login', fields: { username: 'pay', password: 'payroll-secret-1' } } },
        vaultAccess: { 'bot-1': [] },
      }),
    );
    expect(o.result.status).toBe('failed');
    expect(o.result.error).toMatch(/Vault entry "payroll" does not exist or this bot may not use it/);
  });

  it('stops promptly when cancelled', async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error('Cancelled by Olive')), 50);
    const started = Date.now();
    const o = await run(payload([step('w1', 'wait', { ms: '60000' }), step('l1', 'log', { message: 'never' })]), {}, ac.signal);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(o.result).toMatchObject({ status: 'cancelled', error: 'Cancelled by Olive' });
  });
});
