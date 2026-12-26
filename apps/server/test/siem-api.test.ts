import type { LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsvorn } from '../src/app';
import type { SiemRule, SiemSignalDetail, SiemSignalList, SiemSignalSummary } from '../src/shared/siem';
import { writeLogs } from '../src/telemetry/logs/store';
import type { LogInput } from '../src/telemetry/types';

type Json = Record<string, any>;
interface Account {
  email: string;
  cookie: string;
  id: string;
}

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

let opsvorn: Awaited<ReturnType<typeof createOpsvorn>>;
let owner: Account;
let admin: Account;
let responder: Account;
let viewer: Account;
/** Every seeded log is placed relative to this instant. */
let now0: number;

function cookieOf(res: LightMyRequestResponse): string {
  const raw = res.headers['set-cookie'];
  const found = (Array.isArray(raw) ? raw : [raw]).find((c) => c?.startsWith('opsvorn_session='));
  if (!found) throw new Error(`no session cookie (${res.statusCode} ${res.body.slice(0, 200)})`);
  return found.split(';')[0]!;
}

function call(method: string, url: string, opts: { body?: unknown; as?: Account } = {}) {
  return opsvorn.app.inject({
    method: method as 'GET',
    url: `/api/v1${url}`,
    payload: opts.body as string | undefined,
    headers: opts.as ? { cookie: opts.as.cookie } : {},
  });
}

async function ok<T = Json>(method: string, url: string, opts: { body?: unknown; as?: Account } = {}): Promise<T> {
  const res = await call(method, url, opts);
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 400)}`);
  return (res.body ? res.json() : null) as T;
}

async function status(method: string, url: string, opts: { body?: unknown; as?: Account } = {}) {
  return (await call(method, url, opts)).statusCode;
}

async function me(cookie: string, email: string): Promise<Account> {
  const res = await opsvorn.app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } });
  return { email, cookie, id: res.json().id };
}

async function addUser(role: string): Promise<Account> {
  const email = `${role}@example.com`;
  await ok('POST', '/users', { as: owner, body: { name: `The ${role}`, email, role, password: 'correct-horse-battery' } });
  const res = await call('POST', '/auth/login', { body: { email, password: 'correct-horse-battery' } });
  expect(res.statusCode).toBe(200);
  return me(cookieOf(res), email);
}

function rec(at: number, over: Partial<LogInput>): LogInput {
  return { timestamp: at, status: 'info', message: '', service: null, host: null, source: null, env: 'prod', attributes: {}, tags: {}, traceId: null, spanId: null, ...over };
}

async function write(list: LogInput[]) {
  const res = await writeLogs(opsvorn.ctx, list);
  expect(res.rejected).toBe(0);
}

function login(at: number, source: string, user: string, ip: string, country: string | null, outcome = 'success'): LogInput {
  return rec(at, {
    source,
    service: 'idp',
    status: outcome === 'success' ? 'info' : 'warn',
    message: `${user} sign-in ${outcome} from ${ip}`,
    attributes: {
      evt: { name: 'authentication', outcome },
      usr: { name: user },
      network: { client: { ip, ...(country ? { geoip: { country: { iso_code: country } } } : {}) } },
    },
  });
}

async function createRule(body: Json): Promise<SiemRule> {
  const res = await call('POST', '/security/rules', { as: admin, body: { enabled: false, notify: 'none', severity: 'medium', ...body } });
  expect(res.statusCode, res.body).toBe(201);
  return res.json();
}

const runRule = (id: string, since = now0 - 2 * HOUR) => ok<Json>('POST', `/security/rules/${id}/run`, { as: admin, body: { since } });

async function signalsOf(ruleId: string, extra = ''): Promise<SiemSignalSummary[]> {
  return (await ok<SiemSignalList>('GET', `/security/signals?rule=${ruleId}&limit=200${extra}`, { as: viewer })).signals;
}

const SSH_RULE = {
  type: 'threshold',
  query: 'source:testssh @evt.outcome:failure',
  groupBy: ['@network.client.ip'],
  measure: 'count',
  operator: '>',
  threshold: 10,
  windowMinutes: 10,
  cases: [{ threshold: 25, severity: 'critical' }],
};

/** Logs of every scenario; each scenario has its own source so the rules never see each other's logs. */
async function seed() {
  const list: LogInput[] = [];
  // Threshold: 30 failed SSH logins from one address in 5 minutes, 3 from another.
  for (let i = 0; i < 30; i++) {
    list.push(
      rec(now0 - 40 * MIN + i * 10 * SEC, {
        source: 'testssh',
        host: 'bastion-1',
        status: 'warn',
        message: `Failed password for root from 198.51.100.7 port ${40000 + i}`,
        attributes: { evt: { name: 'authentication', outcome: 'failure' }, usr: { name: 'root' }, network: { client: { ip: '198.51.100.7' } } },
      }),
    );
  }
  for (let i = 0; i < 3; i++) {
    list.push(
      rec(now0 - 38 * MIN + i * 30 * SEC, {
        source: 'testssh',
        host: 'bastion-1',
        status: 'warn',
        message: 'Failed password for deploy from 198.51.100.8',
        attributes: { evt: { name: 'authentication', outcome: 'failure' }, usr: { name: 'deploy' }, network: { client: { ip: '198.51.100.8' } } },
      }),
    );
  }
  // Cardinality: one address tries 12 different accounts, another 3.
  for (let i = 0; i < 12; i++) list.push(login(now0 - 35 * MIN + i * 15 * SEC, 'testspray', `user${i}`, '203.0.113.50', 'US', 'failure'));
  for (let i = 0; i < 3; i++) list.push(login(now0 - 35 * MIN + i * 15 * SEC, 'testspray', `user${i}`, '203.0.113.51', 'US', 'failure'));
  // Anomaly: 3 logs per 10 minutes for 6 hours, then 80 more in one 10-minute bucket.
  for (let t = now0 - 6 * HOUR; t < now0 - 5 * MIN; t += 200 * SEC) {
    list.push(rec(t, { source: 'testapi', service: 'checkout-api', message: 'POST /api/login 200' }));
  }
  const spike = Math.floor((now0 - 45 * MIN) / (10 * MIN)) * 10 * MIN;
  for (let i = 0; i < 80; i++) list.push(rec(spike + SEC + i * 5 * SEC, { source: 'testapi', service: 'checkout-api', message: 'POST /api/login 401' }));
  // New value: alice and carol have history; alice shows up from a new country, bob is brand new.
  list.push(login(now0 - 2 * DAY, 'testauth', 'alice', '203.0.113.20', 'US'));
  list.push(login(now0 - 2 * DAY + HOUR, 'testauth', 'alice', '203.0.113.20', 'US'));
  list.push(login(now0 - 2 * DAY, 'testauth', 'carol', '203.0.113.21', 'US'));
  list.push(login(now0 - 30 * MIN, 'testauth', 'alice', '198.51.100.40', 'RU'));
  list.push(login(now0 - 20 * MIN, 'testauth', 'bob', '198.51.100.41', 'DE'));
  list.push(login(now0 - 25 * MIN, 'testauth', 'carol', '203.0.113.21', 'US'));
  // Impossible travel: dave goes from the US to Japan in 10 minutes; erin stays home; frank's first
  // address is private (not locatable), so his second login has nothing to compare with.
  list.push(login(now0 - 50 * MIN, 'testidp', 'dave', '203.0.113.10', 'US'));
  list.push(login(now0 - 40 * MIN, 'testidp', 'dave', '198.51.100.20', 'JP'));
  list.push(login(now0 - 50 * MIN, 'testidp', 'erin', '203.0.113.11', 'US'));
  list.push(login(now0 - 30 * MIN, 'testidp', 'erin', '203.0.113.12', 'US'));
  list.push(login(now0 - 50 * MIN, 'testidp', 'frank', '10.0.0.5', 'US'));
  list.push(login(now0 - 45 * MIN, 'testidp', 'frank', '198.51.100.21', 'JP'));
  // Sequence: mallory fails 5 times then gets in; oscar fails only twice.
  for (let i = 0; i < 5; i++) list.push(login(now0 - 28 * MIN + i * 20 * SEC, 'testvpn', 'mallory', '198.51.100.30', null, 'failure'));
  list.push(login(now0 - 25 * MIN, 'testvpn', 'mallory', '198.51.100.30', null, 'success'));
  for (let i = 0; i < 2; i++) list.push(login(now0 - 28 * MIN + i * 20 * SEC, 'testvpn', 'oscar', '198.51.100.31', null, 'failure'));
  list.push(login(now0 - 26 * MIN, 'testvpn', 'oscar', '198.51.100.31', null, 'success'));
  // Threat intel: a listed address, an address inside a listed network and a listed domain.
  for (let i = 0; i < 3; i++) {
    list.push(rec(now0 - 20 * MIN + i * MIN, { source: 'testfw', host: 'edge-1', message: 'inbound connection', attributes: { network: { client: { ip: '198.51.100.66' } } } }));
  }
  list.push(rec(now0 - 15 * MIN, { source: 'testfw', host: 'web-7', message: 'outbound connection', attributes: { network: { destination: { ip: '192.0.2.200' } } } }));
  list.push(rec(now0 - 12 * MIN, { source: 'testfw', host: 'web-7', message: 'dns query', attributes: { dns: { question: { name: 'cdn.evil.example' } } } }));
  list.push(rec(now0 - 11 * MIN, { source: 'testfw', host: 'edge-1', message: 'inbound connection', attributes: { network: { client: { ip: '198.51.100.67' } } } }));
  await write(list);
}

beforeAll(async () => {
  opsvorn = await createOpsvorn({ dataDir: ':memory:', baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error' });
  const setup = await call('POST', '/auth/setup', { body: { name: 'Olive Owner', email: 'owner@example.com', password: 'correct-horse-battery', orgName: 'Acme' } });
  expect(setup.statusCode).toBeLessThan(300);
  owner = await me(cookieOf(setup), 'owner@example.com');
  admin = await addUser('admin');
  responder = await addUser('responder');
  viewer = await addUser('viewer');
  now0 = Date.now();
  await seed();
});

afterAll(async () => {
  await opsvorn?.close();
});

describe('detection rules', () => {
  let sshRule: SiemRule;

  it('threshold: counts matching logs per group over a sliding window, with severity cases', async () => {
    sshRule = await createRule({ name: 'SSH failures', definition: SSH_RULE });
    expect(sshRule).toMatchObject({ type: 'threshold', builtin: false, enabled: false, version: 1 });
    const run = await runRule(sshRule.id);
    expect(run.error).toBeNull();
    expect(run.signalsCreated).toBe(1);
    const [sig, ...rest] = await signalsOf(sshRule.id);
    expect(rest).toHaveLength(0);
    expect(sig).toMatchObject({ severity: 'critical', status: 'open', groupValues: { '@network.client.ip': '198.51.100.7' }, ruleName: 'SSH failures' });
    expect(sig!.entities).toEqual(expect.arrayContaining([{ type: 'ip', value: '198.51.100.7' }, { type: 'host', value: 'bastion-1' }]));

    // Evaluating the same logs again extends the open signal instead of opening another.
    const again = await runRule(sshRule.id);
    expect(again.signalsCreated).toBe(0);
    expect(again.signalsUpdated).toBe(1);
    const after = await signalsOf(sshRule.id);
    expect(after).toHaveLength(1);
    expect(after[0]!.count).toBe(2);

    const detail = await ok<SiemSignalDetail>('GET', `/security/signals/${sig!.id}`, { as: viewer });
    expect(detail.samples.length).toBeGreaterThan(0);
    expect(detail.facts).toMatchObject({ value: 30, threshold: 10, windowMinutes: 10 });
    expect(detail.events.map((e) => e.kind)).toContain('created');
    expect(detail.rule).toMatchObject({ id: sshRule.id, type: 'threshold' });
    expect(detail.logsQuery).toContain('source:testssh');
  });

  it('threshold: counts distinct values (password spraying)', async () => {
    const rule = await createRule({
      name: 'Password spraying',
      definition: { type: 'threshold', query: 'source:testspray @evt.outcome:failure', groupBy: ['@network.client.ip'], measure: 'cardinality', field: '@usr.name', operator: '>=', threshold: 10, windowMinutes: 10 },
    });
    expect((await runRule(rule.id)).error).toBeNull();
    const list = await signalsOf(rule.id);
    expect(list).toHaveLength(1);
    expect(list[0]!.groupKey).toBe('203.0.113.50');
    const detail = await ok<SiemSignalDetail>('GET', `/security/signals/${list[0]!.id}`, { as: viewer });
    expect(detail.facts.value).toBe(12);
  });

  it('anomaly: flags a bucket far above its own baseline', async () => {
    const rule = await createRule({
      name: 'Login volume anomaly',
      definition: { type: 'anomaly', query: 'source:testapi', groupBy: ['service'], measure: 'count', bucketMinutes: 10, baselineHours: 3, sensitivity: 4, minValue: 10 },
    });
    const run = await runRule(rule.id, now0 - 90 * MIN);
    expect(run.error).toBeNull();
    const list = await signalsOf(rule.id);
    expect(list).toHaveLength(1);
    expect(list[0]!.groupValues).toEqual({ service: 'checkout-api' });
    expect(list[0]!.entities).toContainEqual({ type: 'service', value: 'checkout-api' });
    const detail = await ok<SiemSignalDetail>('GET', `/security/signals/${list[0]!.id}`, { as: viewer });
    expect(detail.facts.value).toBe(83);
    expect(detail.facts.baselineMean).toBe(3);
    expect(detail.message).toContain('usually 3');
  });

  it('new value: learns history per group, then flags a new country for a known user', async () => {
    const rule = await createRule({
      name: 'Sign-in from a new country',
      definition: { type: 'new_value', query: 'source:testauth @evt.outcome:success', field: '@network.client.geoip.country.iso_code', groupBy: ['@usr.name'], learningDays: 1, forgetDays: 30 },
    });
    expect((await runRule(rule.id)).error).toBeNull();
    const list = await signalsOf(rule.id);
    // bob signs in for the first time ever (still learning); carol comes back from the US.
    expect(list).toHaveLength(1);
    expect(list[0]!.groupValues).toEqual({ '@usr.name': 'alice', '@network.client.geoip.country.iso_code': 'RU' });
    expect(list[0]!.title).toBe('Sign-in from a new country: RU (alice)');
  });

  it('impossible travel: two sign-ins too far apart for the time between them', async () => {
    const rule = await createRule({
      name: 'Impossible travel',
      definition: {
        type: 'impossible_travel',
        query: 'source:testidp @evt.outcome:success',
        userField: '@usr.name',
        ipField: '@network.client.ip',
        countryField: '@network.client.geoip.country.iso_code',
        maxSpeedKmh: 900,
        minDistanceKm: 500,
        baselineLocations: true,
      },
    });
    expect((await runRule(rule.id)).error).toBeNull();
    const list = await signalsOf(rule.id);
    expect(list).toHaveLength(1);
    expect(list[0]!.groupKey).toBe('dave');
    const detail = await ok<SiemSignalDetail>('GET', `/security/signals/${list[0]!.id}`, { as: viewer });
    expect(detail.facts).toMatchObject({ fromIp: '203.0.113.10', toIp: '198.51.100.20', fromLocation: 'United States', toLocation: 'Japan', minutes: 10 });
    expect(Number(detail.facts.speedKmh)).toBeGreaterThan(900);
    expect(detail.entities).toEqual(expect.arrayContaining([{ type: 'user', value: 'dave' }, { type: 'ip', value: '198.51.100.20' }, { type: 'ip', value: '203.0.113.10' }]));
  });

  it('sequence: several failures followed by a success', async () => {
    const rule = await createRule({
      name: 'Brute force then success',
      definition: {
        type: 'sequence',
        steps: [
          { name: 'failures', query: 'source:testvpn @evt.outcome:failure', entityField: '@usr.name', minCount: 5 },
          { name: 'success', query: 'source:testvpn @evt.outcome:success', entityField: '@usr.name', minCount: 1 },
        ],
        withinMinutes: 15,
      },
    });
    expect((await runRule(rule.id)).error).toBeNull();
    const list = await signalsOf(rule.id);
    expect(list).toHaveLength(1);
    expect(list[0]!.groupKey).toBe('mallory');
    expect(list[0]!.message).toMatch(/^5 × failures → 1 × success within/);
  });

  it('rejects invalid rules with a readable message', async () => {
    const bad = await call('POST', '/security/rules', { as: admin, body: { name: 'Bad', severity: 'high', definition: { type: 'threshold', query: 'source:(', groupBy: [], threshold: 1, windowMinutes: 5 } } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toMatch(/Invalid query/);
    const noField = await ok('POST', '/security/rules/validate', { as: viewer, body: { name: 'x', severity: 'low', definition: { type: 'threshold', query: '*', measure: 'cardinality', threshold: 1, windowMinutes: 5 } } });
    expect(noField).toMatchObject({ ok: false });
    expect(noField.errors[0]).toMatch(/needs a field/);
    const technique = await call('POST', '/security/rules', { as: admin, body: { name: 'x', severity: 'low', technique: 'T9999', definition: { type: 'threshold', query: '*', threshold: 1, windowMinutes: 5 } } });
    expect(technique.statusCode).toBe(400);
    expect(await ok('POST', '/security/rules/validate', { as: viewer, body: { name: 'x', severity: 'low', definition: { type: 'threshold', query: '*', threshold: 1, windowMinutes: 5 } } })).toEqual({ ok: true, errors: [] });
  });

  it('suppressions: matching logs never count', async () => {
    const noisy: LogInput[] = [];
    for (let i = 0; i < 30; i++) {
      noisy.push(
        rec(now0 - 15 * MIN + i * 5 * SEC, {
          source: 'testssh',
          host: 'bastion-1',
          status: 'warn',
          message: 'Failed password for admin from 198.51.100.99',
          attributes: { evt: { name: 'authentication', outcome: 'failure' }, usr: { name: 'admin' }, network: { client: { ip: '198.51.100.99' } } },
        }),
      );
    }
    await write(noisy);
    expect(await status('POST', '/security/suppressions', { as: admin, body: { name: 'Everything', query: '*' } })).toBe(400);
    expect(await status('POST', '/security/suppressions', { as: responder, body: { name: 'Scanner', query: '@network.client.ip:198.51.100.99' } })).toBe(403);
    expect(await status('POST', '/security/suppressions', { as: admin, body: { name: 'Scanner', query: '@network.client.ip:198.51.100.99', ruleId: '00000000-0000-4000-8000-000000000000' } })).toBe(400);
    const sup = await ok('POST', '/security/suppressions', { as: admin, body: { name: 'Internal scanner', query: '@network.client.ip:198.51.100.99', ruleId: sshRule.id, reason: 'Weekly pen test box' } });
    expect(sup).toMatchObject({ name: 'Internal scanner', ruleId: sshRule.id, ruleName: 'SSH failures', enabled: true });
    expect((await ok('GET', '/security/suppressions', { as: viewer })).suppressions).toHaveLength(1);

    expect((await runRule(sshRule.id, now0 - 20 * MIN)).error).toBeNull();
    expect((await signalsOf(sshRule.id)).map((s) => s.groupKey)).toEqual(['198.51.100.7']);

    // Disabled, the suppression no longer applies.
    await ok('PATCH', `/security/suppressions/${sup.id}`, { as: admin, body: { enabled: false } });
    await runRule(sshRule.id, now0 - 20 * MIN);
    expect((await signalsOf(sshRule.id)).map((s) => s.groupKey).sort()).toEqual(['198.51.100.7', '198.51.100.99']);
    expect(await status('DELETE', `/security/suppressions/${sup.id}`, { as: admin })).toBe(204);
  });

  it('previews rule queries and backtests a rule without storing anything', async () => {
    const preview = await ok('POST', '/security/rules/preview', { as: viewer, body: { definition: SSH_RULE, from: now0 - 2 * HOUR, to: now0 } });
    expect(preview.queries).toHaveLength(1);
    expect(preview.queries[0]).toMatchObject({ name: 'a', count: 63, error: null });
    expect(preview.queries[0].samples.length).toBe(10);
    expect(preview.queries[0].histogram.reduce((n: number, b: { count: number }) => n + b.count, 0)).toBe(63);
    const suppressed = await ok('POST', '/security/rules/preview', { as: viewer, body: { definition: SSH_RULE, suppression: { query: '@usr.name:admin' }, from: now0 - 2 * HOUR, to: now0 } });
    expect(suppressed.queries[0].count).toBe(33);
    const bad = await call('POST', '/security/rules/preview', { as: viewer, body: { definition: { ...SSH_RULE, query: 'source:(' }, from: now0 - 2 * HOUR, to: now0 } });
    expect(bad.statusCode).toBe(400);

    const before = (await ok<SiemSignalList>('GET', '/security/signals?limit=1', { as: viewer })).total;
    const bt = await ok('POST', '/security/rules/backtest', {
      as: viewer,
      body: { rule: { name: 'SSH failures', severity: 'medium', definition: { ...SSH_RULE, threshold: 20 } }, from: now0 - 2 * HOUR, to: now0 },
    });
    expect(bt.matched).toBe(63);
    expect(bt.truncated).toBe(false);
    expect(bt.signals.map((s: Json) => s.groupKey).sort()).toEqual(['198.51.100.7', '198.51.100.99']);
    expect(bt.signals.find((s: Json) => s.groupKey === '198.51.100.7').severity).toBe('critical');
    expect(bt.histogram.reduce((n: number, b: { count: number }) => n + b.count, 0)).toBeGreaterThanOrEqual(2);
    expect((await ok<SiemSignalList>('GET', '/security/signals?limit=1', { as: viewer })).total).toBe(before);
  });

  it('keeps versions and restores an older one', async () => {
    const updated = await ok<SiemRule>('PUT', `/security/rules/${sshRule.id}`, { as: owner, body: { ...sshRule, definition: { ...SSH_RULE, threshold: 50 }, severity: 'high' } });
    expect(updated).toMatchObject({ version: 2, severity: 'high' });
    expect((updated.definition as Json).threshold).toBe(50);
    const { versions } = await ok('GET', `/security/rules/${sshRule.id}/versions`, { as: viewer });
    expect(versions.map((v: Json) => v.version)).toEqual([2, 1]);
    expect(versions[1].rule.definition.threshold).toBe(10);
    expect(versions[0].user).toMatchObject({ id: owner.id });
    expect(versions[1].user).toMatchObject({ id: admin.id });
    const restored = await ok<SiemRule>('POST', `/security/rules/${sshRule.id}/versions/1/restore`, { as: admin });
    expect(restored).toMatchObject({ version: 3, severity: 'medium' });
    expect((restored.definition as Json).threshold).toBe(10);
    expect(await status('POST', `/security/rules/${sshRule.id}/versions/9/restore`, { as: admin })).toBe(404);
  });

  it('clones, exports and imports rules', async () => {
    const clone = await ok<SiemRule>('POST', `/security/rules/${sshRule.id}/clone`, { as: admin });
    expect(clone).toMatchObject({ name: 'SSH failures (copy)', enabled: false, builtin: false });
    const exported = await ok('GET', `/security/rules/export?ids=${sshRule.id},${clone.id}`, { as: viewer });
    expect(exported).toMatchObject({ format: 'opsvorn.siem.rules', version: 1 });
    expect(exported.rules).toHaveLength(2);
    const imported = await ok('POST', '/security/rules/import', { as: admin, body: { rules: [...exported.rules, { name: 'Broken', severity: 'nope' }] } });
    expect(imported.created.map((r: Json) => r.name).sort()).toEqual(['SSH failures (copy) 2', 'SSH failures 2']);
    expect(imported.errors).toHaveLength(1);
    expect(imported.errors[0]).toMatchObject({ index: 2, name: 'Broken' });
    expect(await status('DELETE', `/security/rules/${clone.id}`, { as: admin })).toBe(204);
    expect(await status('GET', `/security/rules/${clone.id}`, { as: viewer })).toBe(404);
  });
});

describe('out-of-the-box content', () => {
  it('installs the catalog, mapped to MITRE ATT&CK, grouped in content packs', async () => {
    const { rules } = await ok<{ rules: SiemRule[] }>('GET', '/security/rules', { as: viewer });
    const builtin = rules.filter((r) => r.builtin);
    expect(builtin.length).toBeGreaterThanOrEqual(40);
    expect(builtin.every((r) => r.tactic && r.technique && r.pack && r.description && r.triage)).toBe(true);

    const { packs } = await ok('GET', '/security/packs', { as: viewer });
    expect(packs.map((p: Json) => p.id)).toEqual(['aws-cloudtrail', 'kubernetes-audit', 'okta', 'linux', 'workload', 'web', 'opsvorn', 'threat-intel']);
    expect(packs.reduce((n: number, p: Json) => n + p.rules, 0)).toBe(builtin.length);

    const mitre = await ok('GET', '/security/mitre', { as: viewer });
    expect(mitre.tactics.map((t: Json) => t.id)[0]).toBe('TA0043');
    expect(mitre.coveredTechniques).toBeGreaterThan(20);
    const credentialAccess = mitre.tactics.find((t: Json) => t.id === 'TA0006');
    expect(credentialAccess.techniques.find((t: Json) => t.id === 'T1110').enabledRules).toBeGreaterThan(0);
  });

  it('enables and disables whole packs', async () => {
    const okta = (await ok('GET', '/security/packs', { as: viewer })).packs.find((p: Json) => p.id === 'okta');
    expect(await ok('POST', '/security/packs/okta/enable', { as: admin, body: { enabled: false } })).toEqual({ changed: okta.rules });
    expect(await ok('POST', '/security/packs/okta/enable', { as: admin, body: { enabled: false } })).toEqual({ changed: 0 });
    expect((await ok('GET', '/security/packs', { as: viewer })).packs.find((p: Json) => p.id === 'okta').enabledRules).toBe(0);
    expect(await ok('POST', '/security/packs/okta/enable', { as: admin, body: { enabled: true } })).toEqual({ changed: okta.rules });
    expect(await status('POST', '/security/packs/nope/enable', { as: admin, body: { enabled: true } })).toBe(404);
    expect(await status('POST', '/security/packs/okta/enable', { as: responder, body: { enabled: true } })).toBe(403);
  });

  it('marks edited builtin rules as modified, restores the default and refuses deletion', async () => {
    const { rules } = await ok<{ rules: SiemRule[] }>('GET', '/security/rules', { as: viewer });
    const rule = rules.find((r) => r.key === 'linux-ssh-brute-force')!;
    const edited = await ok<SiemRule>('PUT', `/security/rules/${rule.id}`, { as: admin, body: { ...rule, severity: 'critical' } });
    expect(edited).toMatchObject({ modified: true, severity: 'critical', version: rule.version + 1 });
    const restored = await ok<SiemRule>('POST', `/security/rules/${rule.id}/restore-default`, { as: admin });
    expect(restored).toMatchObject({ modified: false, severity: rule.severity });
    expect(await status('DELETE', `/security/rules/${rule.id}`, { as: admin })).toBe(409);
    const disabled = await ok<SiemRule>('POST', `/security/rules/${rule.id}/enable`, { as: admin, body: { enabled: false } });
    expect(disabled.enabled).toBe(false);
    await ok('POST', `/security/rules/${rule.id}/enable`, { as: admin, body: { enabled: true } });
  });
});

describe('threat intel', () => {
  let listId: string;

  it('imports indicator lists from CSV and looks values up', async () => {
    const list = await ok('POST', '/security/intel/lists', { as: admin, body: { name: 'Botnet C2', description: 'Feed from the ISAC', severity: 'high' } });
    listId = list.id;
    const csv = ['value,threat,confidence', '198.51.100.66,botnet c2,90', '192.0.2.128/25,scanner,50', 'evil[.]example,phishing,80', 'not an ip!,x,1', '# comment'].join('\n');
    const res = await ok('POST', `/security/intel/lists/${listId}/import`, { as: admin, body: { csv } });
    expect(res).toMatchObject({ added: 3, updated: 0, total: 4 });
    expect(res.errors).toEqual([{ line: 5, message: expect.stringContaining('not an IP address') }]);
    const again = await ok('POST', `/security/intel/lists/${listId}/indicators`, { as: admin, body: { indicators: [{ value: '198.51.100.66', threat: 'botnet c2' }, { value: '10.0.0.0/4' }] } });
    expect(again).toMatchObject({ added: 0, updated: 1 });
    expect(again.errors[0].message).toMatch(/too broad/);

    const { indicators } = await ok('GET', `/security/intel/lists/${listId}/indicators?limit=10`, { as: viewer });
    expect(indicators.map((i: Json) => `${i.kind}:${i.value}`).sort()).toEqual(['cidr:192.0.2.128/25', 'domain:evil.example', 'ip:198.51.100.66']);
    expect((await ok('GET', `/security/intel/lists/${listId}`, { as: viewer })).indicators).toBe(3);

    const { matches } = await ok('GET', `/security/intel/lookup?value=${encodeURIComponent('192.0.2.200,https://cdn.evil.example/x 203.0.113.9')}`, { as: viewer });
    expect(matches.map((m: Json) => `${m.value}=${m.indicator}`).sort()).toEqual(['192.0.2.200=192.0.2.128/25', 'https://cdn.evil.example/x=evil.example']);
  });

  it('pages on-call for high severity signals and resolves the alert when archived', async () => {
    const service = await ok('POST', '/services', { as: admin, body: { name: 'Security on-call' } });
    expect(await status('PUT', '/security/settings', { as: admin, body: { serviceId: '00000000-0000-4000-8000-000000000000' } })).toBe(400);
    expect(await status('PUT', '/security/settings', { as: responder, body: { serviceId: service.id } })).toBe(403);
    const saved = await ok('PUT', '/security/settings', { as: admin, body: { serviceId: service.id, pageMinSeverity: 'high' } });
    expect(saved.settings).toMatchObject({ serviceId: service.id, pageMinSeverity: 'high', notifyMinSeverity: 'medium' });

    const rule = await createRule({ name: 'Threat intel match', notify: 'auto', definition: { type: 'threat_intel', query: 'source:testfw', fields: ['@network.client.ip', '@network.destination.ip', '@dns.question.name'], listIds: [listId] } });
    expect((await runRule(rule.id)).error).toBeNull();
    const list = await signalsOf(rule.id);
    expect(list.map((s) => s.groupKey).sort()).toEqual(['192.0.2.128/25', '198.51.100.66', 'evil.example']);
    // The rule is medium but the list is high: matches take the higher severity and page.
    expect(list.every((s) => s.severity === 'high' && s.alertId !== null)).toBe(true);
    const sig = list.find((s) => s.groupKey === '198.51.100.66')!;
    expect(sig.matchCount).toBe(3);
    const detail = await ok<SiemSignalDetail>('GET', `/security/signals/${sig.id}`, { as: viewer });
    expect(detail.intel.map((m) => m.indicator)).toContain('198.51.100.66');
    expect(detail.events.map((e) => e.kind)).toEqual(expect.arrayContaining(['created', 'paged']));

    const alert = await ok('GET', `/alerts/${sig.alertId}`, { as: viewer });
    expect(alert).toMatchObject({ status: 'triggered', source: 'siem', serviceId: service.id });
    expect(alert.summary).toMatch(/^\[Security\] Threat intel match: 198\.51\.100\.66/);

    await ok('PATCH', `/security/signals/${sig.id}`, { as: responder, body: { status: 'archived', archiveReason: 'resolved' } });
    expect((await ok('GET', `/alerts/${sig.alertId}`, { as: viewer })).status).toBe('resolved');
  });

  it('pages by hand from a signal', async () => {
    const [sig] = await signalsOf((await ok<{ rules: SiemRule[] }>('GET', '/security/rules', { as: viewer })).rules.find((r) => r.name === 'Password spraying')!.id);
    expect(sig!.alertId).toBeNull();
    expect(await status('POST', `/security/signals/${sig!.id}/page`, { as: viewer, body: {} })).toBe(403);
    const paged = await ok<SiemSignalDetail>('POST', `/security/signals/${sig!.id}/page`, { as: responder, body: {} });
    expect(paged.alertId).not.toBeNull();
    expect(paged.events.find((e) => e.kind === 'paged')?.user).toMatchObject({ id: responder.id });
  });

  it('deletes indicators and lists', async () => {
    expect(await ok('POST', `/security/intel/lists/${listId}/indicators/delete`, { as: admin, body: { values: ['evil.example', 'unknown.example'] } })).toEqual({ deleted: 1 });
    const lists = (await ok('GET', '/security/intel/lists', { as: viewer })).lists;
    expect(lists).toHaveLength(1);
    expect(lists[0]).toMatchObject({ name: 'Botnet C2', indicators: 2, enabled: true });
    await ok('PATCH', `/security/intel/lists/${listId}`, { as: admin, body: { enabled: false } });
    expect((await ok('GET', '/security/intel/lookup?value=198.51.100.66', { as: viewer })).matches).toEqual([]);
  });
});

describe('triage', () => {
  it('assigns, comments, filters and bulk-archives signals', async () => {
    const all = (await ok<SiemSignalList>('GET', '/security/signals?limit=200&status=open', { as: viewer })).signals;
    const ssh = all.find((s) => s.ruleName === 'SSH failures' && s.groupKey === '198.51.100.7')!;
    expect(await status('PATCH', `/security/signals/${ssh.id}`, { as: viewer, body: { status: 'under_review' } })).toBe(403);
    const updated = await ok<SiemSignalDetail>('PATCH', `/security/signals/${ssh.id}`, { as: responder, body: { status: 'under_review', assigneeId: responder.id, severity: 'high' } });
    expect(updated).toMatchObject({ status: 'under_review', severity: 'high', assignee: { id: responder.id, email: 'responder@example.com' } });
    const comment = await call('POST', `/security/signals/${ssh.id}/comments`, { as: responder, body: { text: '  Blocked at the firewall  ' } });
    expect(comment.statusCode).toBe(201);
    expect(comment.json()).toMatchObject({ kind: 'comment', text: 'Blocked at the firewall', user: { id: responder.id } });
    const detail = await ok<SiemSignalDetail>('GET', `/security/signals/${ssh.id}`, { as: viewer });
    expect(detail.events.map((e) => e.kind)).toEqual(expect.arrayContaining(['created', 'status', 'assigned', 'severity', 'comment']));

    const mine = await ok<SiemSignalList>('GET', `/security/signals?assignee=${responder.id}`, { as: viewer });
    expect(mine.signals.map((s) => s.id)).toEqual([ssh.id]);
    const unassigned = await ok<SiemSignalList>('GET', '/security/signals?assignee=none&limit=200', { as: viewer });
    expect(unassigned.signals.some((s) => s.id === ssh.id)).toBe(false);
    expect(unassigned.total).toBeGreaterThan(0);
    expect((await ok<SiemSignalList>('GET', '/security/signals?q=198.51.100.7', { as: viewer })).signals.map((s) => s.id)).toContain(ssh.id);
    expect((await ok<SiemSignalList>('GET', '/security/signals?entity=user:dave', { as: viewer })).signals).toHaveLength(1);
    expect((await ok<SiemSignalList>('GET', '/security/signals?entityType=service', { as: viewer })).signals.map((s) => s.ruleName)).toContain('Login volume anomaly');
    expect(await status('GET', '/security/signals?status=bogus', { as: viewer })).toBe(400);

    const facets = await ok('GET', '/security/signals/facets', { as: viewer });
    expect(facets.status.find((f: Json) => f.value === 'under_review').count).toBe(1);
    expect(facets.assignee.find((f: Json) => f.value === responder.id)).toMatchObject({ label: 'The responder', count: 1 });
    expect(facets.rule.find((f: Json) => f.label === 'SSH failures').count).toBe(2);
    const hist = await ok('GET', '/security/signals/histogram', { as: viewer });
    expect(hist.buckets.reduce((n: number, b: Json) => n + Object.values(b.counts as Record<string, number>).reduce((a, c) => a + c, 0), 0)).toBe(
      (await ok<SiemSignalList>('GET', '/security/signals?limit=1', { as: viewer })).total,
    );

    const travel = all.find((s) => s.ruleName === 'Impossible travel')!;
    const sequence = all.find((s) => s.ruleName === 'Brute force then success')!;
    const bulk = await ok('POST', '/security/signals/bulk', { as: responder, body: { ids: [travel.id, sequence.id], status: 'archived', archiveReason: 'testing' } });
    expect(bulk).toEqual({ updated: 2 });
    const archived = await ok<SiemSignalList>('GET', '/security/signals?status=archived&limit=200', { as: viewer });
    expect(archived.signals.map((s) => s.id)).toEqual(expect.arrayContaining([travel.id, sequence.id]));
    expect(archived.signals.find((s) => s.id === travel.id)!.archiveReason).toBe('testing');

    // Sorting and paging.
    const bySeverity = await ok<SiemSignalList>('GET', '/security/signals?sort=severity&limit=2', { as: viewer });
    expect(bySeverity.signals).toHaveLength(2);
    expect(bySeverity.nextCursor).toBe('2');
    const page2 = await ok<SiemSignalList>(`GET`, `/security/signals?sort=severity&limit=2&cursor=${bySeverity.nextCursor}`, { as: viewer });
    expect(page2.signals.map((s) => s.id)).not.toContain(bySeverity.signals[0]!.id);
  });

  it('investigates an entity: its signals, logs and related entities', async () => {
    const { entities } = await ok('GET', '/security/entities?type=ip', { as: viewer });
    expect(entities.map((e: Json) => e.value)).toEqual(expect.arrayContaining(['198.51.100.7', '203.0.113.50']));
    const ip = await ok('GET', '/security/entities/ip/198.51.100.7', { as: viewer });
    expect(ip.logCount).toBe(30);
    expect(ip.signals.map((s: Json) => s.ruleName)).toContain('SSH failures');
    expect(ip.recentLogs).toHaveLength(25);
    expect(ip.related).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'host', value: 'bastion-1' })]));
    expect(ip.logsQuery).toContain('@network.client.ip:198.51.100.7');
    expect(ip.histogram.reduce((n: number, b: Json) => n + b.count, 0)).toBe(30);
    const user = await ok('GET', '/security/entities/user/dave', { as: viewer });
    expect(user.logCount).toBe(2);
    expect(await status('GET', '/security/entities/planet/earth', { as: viewer })).toBe(400);
  });

  it('summarizes the security posture', async () => {
    const o = await ok('GET', '/security/overview', { as: viewer });
    expect(o.severityCounts.critical).toBeGreaterThanOrEqual(1);
    expect(o.statusCounts.archived).toBeGreaterThanOrEqual(3);
    expect(o.rules.total).toBeGreaterThan(40);
    expect(o.rules.failing).toBe(0);
    expect(o.rules.firing).toBeGreaterThan(0);
    expect(o.rules.firing).toBeLessThanOrEqual(o.rules.total);
    expect(o.topRules.length).toBeGreaterThan(0);
    expect(o.topEntities.length).toBeGreaterThan(0);
  });
});

describe('Opsvorn audit log', () => {
  it('forwards the audit log into logs and detects new administrators', async () => {
    await ok('PUT', '/security/settings', { as: admin, body: { evaluationDelaySeconds: 0 } });
    const res = await ok('POST', '/security/forwarder/run', { as: admin });
    expect(res.forwarded).toBeGreaterThan(5);
    expect(res.forwarder).toMatchObject({ enabled: true, lastError: null });
    const found = await ok<{ logs: Json[] }>('POST', '/logs/search', { as: viewer, body: { query: 'source:opsvorn-audit @evt.name:user.create', from: now0 - HOUR, to: Date.now() + MIN } });
    expect(found.logs).toHaveLength(3);
    const adminCreated = found.logs.find((l) => l.attributes.opsvorn.meta.role === 'admin')!;
    expect(adminCreated).toMatchObject({ service: 'opsvorn', message: expect.stringMatching(/^owner@example\.com user\.create /) });
    expect(adminCreated.attributes.usr.email).toBe('owner@example.com');
    expect((await ok('POST', '/security/forwarder/run', { as: admin })).forwarded).toBeGreaterThanOrEqual(0);

    const { rules } = await ok<{ rules: SiemRule[] }>('GET', '/security/rules', { as: viewer });
    const rule = rules.find((r) => r.key === 'opsvorn-admin-created')!;
    expect((await runRule(rule.id, now0 - HOUR)).error).toBeNull();
    const list = await signalsOf(rule.id);
    expect(list).toHaveLength(1);
    expect(list[0]!.groupValues).toEqual({ '@usr.email': 'owner@example.com' });
    expect(list[0]).toMatchObject({ tactic: 'TA0003', technique: 'T1136', severity: 'high', source: 'opsvorn-audit' });
  });

  it('detects password spraying against Opsvorn sign-in from the platform audit trail', async () => {
    for (let i = 0; i < 11; i++) {
      const res = await opsvorn.app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email: `spray${i}@example.com`, password: 'Winter2026!' }, headers: { 'user-agent': 'spray-bot/1.0' } });
      expect(res.statusCode).toBe(401);
    }
    await ok('POST', '/security/forwarder/run', { as: admin });
    const found = await ok<{ logs: Json[] }>('POST', '/logs/search', { as: viewer, body: { query: 'source:opsvorn-audit @evt.name:user.login_failed', from: now0 - HOUR, to: Date.now() + MIN } });
    expect(found.logs).toHaveLength(11);
    expect(found.logs[0]!.attributes).toMatchObject({ network: { client: { ip: '127.0.0.1' } }, http: { useragent: 'spray-bot/1.0' }, evt: { outcome: 'failure' } });
    expect(found.logs[0]!.attributes.usr.email).toMatch(/^spray\d+@example\.com$/);

    const { rules } = await ok<{ rules: SiemRule[] }>('GET', '/security/rules', { as: viewer });
    const rule = rules.find((r) => r.key === 'opsvorn-login-brute-force')!;
    expect((await runRule(rule.id, now0 - HOUR)).error).toBeNull();
    const list = await signalsOf(rule.id);
    expect(list).toHaveLength(1);
    expect(list[0]!.groupValues).toEqual({ '@network.client.ip': '127.0.0.1' });
  });
});

describe('access control and the catalog', () => {
  it('enforces roles', async () => {
    expect(await status('GET', '/security/signals', {})).toBe(401);
    expect(await status('GET', '/security/overview', { as: viewer })).toBe(200);
    expect(await status('POST', '/security/rules', { as: responder, body: {} })).toBe(403);
    expect(await status('POST', '/security/run', { as: responder })).toBe(403);
    expect(await status('POST', '/security/intel/lists', { as: viewer, body: { name: 'x' } })).toBe(403);
    expect(await status('PUT', '/security/settings', { as: viewer, body: {} })).toBe(403);
    expect(await status('POST', '/security/signals/bulk', { as: viewer, body: { ids: [] } })).toBe(403);
    expect(await status('GET', '/security/settings', { as: viewer })).toBe(200);
  });

  it('runs every enabled rule of the catalog without errors', async () => {
    const stats = await ok('POST', '/security/run', { as: admin });
    expect(stats.errors).toEqual([]);
    expect(stats.rules).toBeGreaterThan(40);
    const { rules } = await ok<{ rules: SiemRule[] }>('GET', '/security/rules', { as: viewer });
    const failing = rules.filter((r) => r.enabled && r.lastError && !r.lastError.startsWith('Warning:'));
    expect(failing.map((r) => `${r.name}: ${r.lastError}`)).toEqual([]);
    expect(rules.filter((r) => r.builtin && r.enabled).every((r) => r.lastRunAt !== null)).toBe(true);
  }, 120_000);
});
