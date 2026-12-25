import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { originOf } from '../src/aiops/groups';
import { closeGroups } from '../src/aiops/correlate';
import { learn } from '../src/aiops/learn';
import { DependencyGraph, findPartner, learnPatterns, signatureOf, simulate, tagsOf, type MatchingRule, type Subject } from '../src/aiops/match';
import { forgetTopology } from '../src/aiops/subjects';
import { createOpsvorn } from '../src/app';
import { alertLogs, alerts, changeEvents, notifications, pagingAlertState } from '../src/db/schema';
import { createAlert, resolveAlert, type CreateAlertInput } from '../src/engine/alerts';
import { processEscalation } from '../src/engine/escalation';
import { reconcileGroups, releaseUnanswered } from '../src/paging/cascade';
import type { EvalAlert } from '../src/paging/conditions';

type Json = Record<string, any>;

const MIN = 60_000;
const DAY = 86_400_000;
const T0 = Date.parse('2026-10-05T09:00:00Z');

let seq = 0;
function subject(serviceName: string, summary: string, at: number, over: { tags?: string[]; source?: string; lasts?: number; pages?: boolean } = {}): Subject {
  const view: EvalAlert = {
    summary,
    details: '',
    severity: 'high',
    source: over.source ?? 'api',
    serviceId: `id-${serviceName}`,
    dedupKey: null,
    monitor: { type: 'http', name: summary, tags: over.tags ?? [] },
    meta: {},
  };
  return {
    id: ++seq,
    createdAt: at,
    resolvedAt: at + (over.lasts ?? 30) * MIN,
    serviceId: view.serviceId!,
    serviceName,
    names: [serviceName.toLowerCase()],
    monitorId: null,
    signature: signatureOf({ monitorId: null, serviceId: view.serviceId!, summary }),
    pages: over.pages ?? true,
    tags: tagsOf(view),
    view,
  };
}

const rule = (over: Partial<MatchingRule>): MatchingRule => ({
  name: 'r',
  matchMode: 'all',
  conditions: [],
  link: 'time',
  fields: [],
  members: [],
  windowMinutes: 10,
  paging: 'first',
  ...over,
});

const partnerOf = (r: MatchingRule, s: Subject, ...open: Subject[]) =>
  findPartner(r, s, open.map((o) => ({ subject: o, groupId: null, startedAt: o.createdAt, lastAt: o.createdAt })), graph)?.why ?? null;

const graph = new DependencyGraph();
graph.add('web', 'checkout');
graph.add('checkout', 'payments');
graph.add('payments', 'postgres');

describe('matching', () => {
  it('links alerts by common fields', () => {
    const r = rule({ link: 'fields', fields: ['tag:env', 'tag:cluster'] });
    const a = subject('A', 'x', T0, { tags: ['env:prod', 'cluster:eu-1'] });
    expect(partnerOf(r, subject('B', 'y', T0 + MIN, { tags: ['env:Prod', 'cluster:eu-1', 'team:b'] }), a)).toMatch(/env.*prod/);
    expect(partnerOf(r, subject('B', 'y', T0 + MIN, { tags: ['env:prod', 'cluster:us-1'] }), a)).toBeNull();
    expect(partnerOf(r, subject('B', 'y', T0 + MIN, { tags: ['env:prod'] }), a)).toBeNull();
    // Two alerts without the tag have nothing in common.
    expect(partnerOf(r, subject('B', 'y', T0 + MIN), subject('A', 'x', T0))).toBeNull();
  });

  it('links alerts along dependencies in either direction, but not services that only share a neighbour', () => {
    const r = rule({ link: 'dependencies' });
    const db = subject('Postgres', 'down', T0);
    expect(partnerOf(r, subject('Checkout', '5xx', T0 + MIN), db)).toBeTruthy();
    expect(partnerOf(r, subject('Postgres', 'down', T0 + MIN), subject('Checkout', '5xx', T0))).toBeTruthy();
    expect(partnerOf(r, subject('Search', '5xx', T0 + MIN), db)).toBeNull();
    const siblings = new DependencyGraph();
    siblings.add('a', 'shared');
    siblings.add('b', 'shared');
    expect(siblings.dependsOn(['a'], ['b'])).toBeNull();
  });

  it('respects the window, the conditions and alerts that must page by themselves', () => {
    const first = subject('A', 'x', T0);
    expect(partnerOf(rule({}), subject('B', 'y', T0 + 9 * MIN), first)).toBeTruthy();
    expect(partnerOf(rule({}), subject('B', 'y', T0 + 11 * MIN), first)).toBeNull();
    expect(partnerOf(rule({}), subject('B', 'y', T0 + MIN, { source: 'manual' }), first)).toBeNull();
    const conditions: MatchingRule['conditions'] = [{ field: 'summary', op: 'contains', value: 'x' }];
    expect(partnerOf(rule({ conditions }), subject('B', 'y', T0 + MIN), first)).toBeNull();
    expect(partnerOf(rule({ conditions }), subject('B', 'x too', T0 + MIN), first)).toBeTruthy();
  });

  it('counts the pages a rule would have saved', () => {
    const outage = (at: number) => [
      subject('Postgres', 'down', at),
      subject('Payments', '5xx', at + MIN),
      subject('Payments', 'latency', at + 2 * MIN),
      subject('Checkout', '5xx', at + 3 * MIN),
    ];
    const history = [...outage(T0), subject('Search', 'reindex failed', T0 + 5 * MIN), ...outage(T0 + DAY)];
    const linked = { link: 'dependencies' } as const;
    expect(simulate(rule(linked), history, graph, 14)).toMatchObject({ alerts: 9, grouped: 8, groups: 2, pagesBefore: 9, pagesAfter: 3 });
    // One page per service: Postgres, Payments and Checkout each time, plus Search.
    expect(simulate(rule({ ...linked, paging: 'service' }), history, graph, 14).pagesAfter).toBe(7);
    expect(simulate(rule({ ...linked, paging: 'all' }), history, graph, 14)).toMatchObject({ groups: 2, pagesAfter: 9 });
    expect(simulate(rule(linked), history, graph, 14).examples[0]).toMatchObject({ title: 'down', alerts: 4, services: ['Postgres', 'Payments', 'Checkout'], pages: 1 });
  });
});

describe('learning', () => {
  it('finds alerts that keep firing together and ignores coincidences', () => {
    const history: Subject[] = [];
    for (let i = 0; i < 6; i++) {
      const at = T0 + i * 3 * DAY + i * 47 * MIN;
      history.push(subject('Postgres', 'Replica lag on db-1', at), subject('Payments', 'Payments 5xx', at + 2 * MIN), subject('Checkout', 'Checkout latency', at + 4 * MIN));
    }
    // Fires all day long, also near the others.
    for (let i = 0; i < 18 * 48; i++) history.push(subject('Search', 'Queue length', T0 + i * 30 * MIN));
    // Twice is not a pattern.
    for (const d of [2, 7]) history.push(subject('Mail', 'Bounces', T0 + d * DAY), subject('Billing', 'Invoices late', T0 + d * DAY + MIN));
    history.sort((a, b) => a.createdAt - b.createdAt);

    const patterns = learnPatterns(history, { days: 30 });
    expect(patterns).toHaveLength(1);
    expect(patterns[0]!.members.map((m) => m.label)).toEqual(['Replica lag on db-1', 'Checkout latency', 'Payments 5xx']);
    expect(patterns[0]!.stats).toMatchObject({ times: 6, alerts: 18, extraPages: 12, first: { times: 6 } });
  });
});

describe('origin', () => {
  it('prefers what the others depend on, then a recent deployment, then the first alert', () => {
    const web = subject('Web', '5xx', T0);
    const checkout = subject('Checkout', '5xx', T0 + MIN);
    const payments = subject('Payments', 'errors', T0 + 2 * MIN);
    const upstream = originOf([web, checkout, payments], [], { graph })!;
    expect(upstream.alertId).toBe(payments.id);
    expect(upstream.reasons[0]).toBe('Checkout and Web depend on Payments');

    const none = { graph: new DependencyGraph() };
    const deploy = { id: 'd', at: new Date(T0 - 3 * MIN), kind: 'deployment', title: 'Deploy', service: 'checkout', version: 'v42', url: null };
    expect(originOf([web, checkout], [deploy], none)).toEqual({ alertId: checkout.id, reasons: ['checkout was deployed (v42) 4 min before this alert'] });
    expect(originOf([web, checkout], [], none)).toEqual({ alertId: web.id, reasons: ['It came first, 1 min before the next one'] });
    expect(originOf([web], [], none)).toBeNull();
  });
});

describe('correlated paging', () => {
  let opsvorn: Awaited<ReturnType<typeof createOpsvorn>>;
  let cookie = '';
  let viewer = '';
  let userId = '';
  const services = new Map<string, string>();

  const call = (method: string, url: string, body?: unknown, as = cookie) =>
    opsvorn.app.inject({ method: method as 'GET', url: `/api/v1${url}`, payload: body as string | undefined, headers: as ? { cookie: as } : {} });
  const ok = async (method: string, url: string, body?: unknown): Promise<Json> => {
    const res = await call(method, url, body);
    if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
    return res.json() as Json;
  };
  const cookieOf = (res: { headers: Record<string, unknown> }) => String(res.headers['set-cookie']).split(';')[0]!;

  async function service(name: string, settings: Json = {}): Promise<string> {
    const known = services.get(name);
    if (known) return known;
    const policy = await ok('POST', '/escalation-policies', { name: `${name} policy`, repeat: 0, steps: [{ delayMinutes: 5, targets: [{ type: 'user', id: userId }] }] });
    const { id } = await ok('POST', '/services', { name, escalationPolicyId: policy.id });
    if (Object.keys(settings).length) await ok('PUT', `/paging/services/${id}/settings`, settings);
    services.set(name, id);
    return id;
  }
  const fire = async (name: string, summary: string, over: Partial<CreateAlertInput> = {}) =>
    (await createAlert(opsvorn.ctx, { serviceId: await service(name), summary, severity: 'high', source: 'api', dedupKey: `${name}:${summary}`, ...over }, { via: 'api', name: 'test' })).alert;
  const recover = (id: number) => resolveAlert(opsvorn.ctx, id, { via: 'monitor', name: 'Monitor' });
  const db = () => opsvorn.ctx.db;
  const row = async (id: number) => (await db().select().from(alerts).where(eq(alerts.id, id)))[0]!;
  const parentOf = async (id: number) => (await db().select().from(pagingAlertState).where(eq(pagingAlertState.alertId, id)))[0]?.parentAlertId ?? null;
  const pages = async (id: number) => (await db().select().from(notifications).where(eq(notifications.alertId, id))).length;
  const logOf = async (id: number, event: string) =>
    (await db().select().from(alertLogs).where(and(eq(alertLogs.alertId, id), eq(alertLogs.event, event)))).map((l) => l.message);
  const addRule = (body: Json) => ok('POST', '/correlations/rules', { name: 'Same cluster', link: 'fields', fields: ['meta.cluster'], ...body });
  const inCluster = (cluster: string): Partial<CreateAlertInput> => ({ meta: { cluster } });

  beforeAll(async () => {
    opsvorn = await createOpsvorn({ dataDir: ':memory:', baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error' });
    const setup = await call('POST', '/auth/setup', { name: 'Olive', email: 'owner@example.com', password: 'owner-password', orgName: 'Acme' }, '');
    cookie = cookieOf(setup);
    userId = setup.json().user.id;
    // Nothing listens there: what counts is that pages are queued.
    await ok('PUT', '/settings', { smtp: { host: '127.0.0.1', port: 9 } });
    await ok('POST', '/users', { name: 'Vic', email: 'vic@example.com', role: 'viewer', password: 'viewer-password' });
    viewer = cookieOf(await call('POST', '/auth/login', { email: 'vic@example.com', password: 'viewer-password' }, ''));
  });
  afterEach(async () => {
    for (const a of await db().select({ id: alerts.id }).from(alerts)) await resolveAlert(opsvorn.ctx, a.id, { userId, via: 'web' }).catch(() => undefined);
    for (const r of (await ok('GET', '/correlations/rules')).rules) await ok('DELETE', `/correlations/rules/${r.id}`);
    await closeGroups(opsvorn.ctx);
  });
  afterAll(() => opsvorn?.close());

  it('pages once for alerts of different services that belong together', async () => {
    const saved = await addRule({ windowMinutes: 15 });
    const lead = await fire('Database', 'Primary unreachable', inCluster('eu-1'));
    const other = await fire('Search', 'Reindex failed', inCluster('us-1'));
    const child = await fire('Shop', 'Error rate above 20%', inCluster('eu-1'));
    expect([await pages(lead.id), await pages(child.id), await pages(other.id)]).toEqual([1, 0, 1]);
    expect((await logOf(child.id, 'grouped'))[0]).toContain(`Grouped into alert #${lead.id} by the correlation rule "Same cluster"`);

    const { items } = await ok('GET', '/correlations/groups?status=open');
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ title: 'Primary unreachable', alerts: 2, openAlerts: 2, folded: 1, ruleId: saved.id, status: 'open', severity: 'high' });
    expect(items[0].services.map((s: Json) => s.name)).toEqual(['Database', 'Shop']);
    expect((await ok('GET', `/correlations/alerts/${child.id}`)).group.items.map((a: Json) => [a.id, a.folded])).toEqual([
      [lead.id, false],
      [child.id, true],
    ]);
    expect((await ok('GET', `/correlations/alerts/${other.id}`)).group).toBeNull();
    expect((await ok('GET', '/correlations/rules')).rules[0]).toMatchObject({ hits: 1 });
    expect(await ok('GET', '/correlations/overview')).toMatchObject({ openGroups: 1, folded: 1, rules: 1 });

    const done = await ok('POST', `/correlations/groups/${items[0].id}/resolve`);
    expect(done).toMatchObject({ openAlerts: 0, status: 'resolved' });
  });

  it('can keep one page per service, or only show the group', async () => {
    const perService = await addRule({ paging: 'service' });
    const a = await fire('Database', 'Disk full', inCluster('eu-2'));
    const b = await fire('Shop', 'Checkout down', inCluster('eu-2'));
    const c = await fire('Shop', 'Cart down', inCluster('eu-2'));
    expect([await pages(a.id), await pages(b.id), await pages(c.id)]).toEqual([1, 1, 0]);
    expect(await parentOf(c.id)).toBe(b.id);
    expect((await logOf(b.id, 'correlated'))[0]).toContain(`Related to alert #${a.id}`);

    await ok('PUT', `/correlations/rules/${perService.id}`, { ...perService, paging: 'all' });
    const d = await fire('Shop', 'Images down', inCluster('eu-2'));
    expect(await pages(d.id)).toBe(1);
    expect((await ok('GET', `/correlations/alerts/${d.id}`)).group.alerts).toBe(4);
  });

  it('never hides an alert behind one that nobody is paged for', async () => {
    await addRule({});
    await ok('POST', '/paging/rules', {
      serviceId: await service('Batch'),
      name: 'Record only',
      conditions: [],
      actions: [{ type: 'suppress', mode: 'record' }],
    });
    const silent = await fire('Batch', 'Nightly job late', inCluster('eu-3'));
    expect(await pages(silent.id)).toBe(0);
    const real = await fire('Shop', 'Orders failing', inCluster('eu-3'));
    expect(await pages(real.id)).toBe(1);
    expect(await parentOf(real.id)).toBeNull();
    // An urgent alert doesn't hide behind a quiet one either.
    await service('Reports', { urgency: 'low' });
    const quiet = await fire('Reports', 'Report slow', inCluster('eu-4'));
    const urgent = await fire('Shop', 'Payments failing', inCluster('eu-4'));
    expect(await parentOf(urgent.id)).toBeNull();
    expect((await ok('GET', `/correlations/alerts/${urgent.id}`)).group.items.map((i: Json) => i.id)).toEqual([quiet.id, urgent.id]);
    // Somebody raised this one on purpose.
    const byHand = await fire('Shop', 'Please look', { ...inCluster('eu-4'), source: 'manual' });
    expect(await pages(byHand.id)).toBe(1);
  });

  it('lets the next alert lead when the first one only recovered', async () => {
    await addRule({});
    const lead = await fire('Database', 'Failover', inCluster('eu-5'));
    const next = await fire('Shop', 'Errors after failover', inCluster('eu-5'));
    const third = await fire('Search', 'Errors after failover', inCluster('eu-5'));
    await recover(lead.id);
    await reconcileGroups(opsvorn.ctx);
    expect((await row(next.id)).status).toBe('triggered');
    expect([await parentOf(next.id), await parentOf(third.id)]).toEqual([null, next.id]);
    const due = (await row(next.id)).nextEscalationAt!.getTime() - Date.now();
    expect(due).toBeGreaterThan(4 * MIN);
    expect(due).toBeLessThanOrEqual(5 * MIN);
    expect((await logOf(next.id, 'promoted'))[0]).toContain('pages in 5 min unless it recovers too');
    await db().update(alerts).set({ nextEscalationAt: new Date() }).where(eq(alerts.id, next.id));
    await processEscalation(opsvorn.ctx, next.id);
    expect([await pages(next.id), await pages(third.id)]).toEqual([1, 0]);

    // Resolved by a person: the rest of the group is done too.
    await resolveAlert(opsvorn.ctx, next.id, { userId, via: 'web' });
    await reconcileGroups(opsvorn.ctx);
    expect((await row(third.id)).status).toBe('resolved');
  });

  it('pages the other teams when nobody reacts to the alert that leads', async () => {
    await addRule({});
    const lead = await fire('Database', 'Locks', inCluster('eu-6'));
    const same = await fire('Database', 'Slow queries', inCluster('eu-6'));
    const shop = await fire('Shop', 'Slow checkout', inCluster('eu-6'));
    const cart = await fire('Shop', 'Slow cart', inCluster('eu-6'));
    expect(await releaseUnanswered(opsvorn.ctx)).toBe(0);
    // The policy of the leading alert is through.
    await db().update(alerts).set({ nextEscalationAt: null }).where(eq(alerts.id, lead.id));
    expect(await releaseUnanswered(opsvorn.ctx)).toBe(1);
    await processEscalation(opsvorn.ctx, shop.id);
    expect([await pages(same.id), await pages(shop.id), await pages(cart.id)]).toEqual([0, 1, 0]);
    expect([await parentOf(shop.id), await parentOf(cart.id)]).toEqual([null, shop.id]);
  });

  it('takes an alert out of its group', async () => {
    await addRule({});
    const lead = await fire('Database', 'Connections', inCluster('eu-7'));
    const child = await fire('Shop', 'Unrelated really', inCluster('eu-7'));
    const { group } = await ok('GET', `/correlations/alerts/${child.id}`);
    expect(await ok('DELETE', `/correlations/groups/${group.id}/alerts/${child.id}`)).toEqual({ removed: true, pages: true });
    await processEscalation(opsvorn.ctx, child.id);
    expect(await pages(child.id)).toBe(1);
    expect((await ok('GET', `/correlations/groups/${group.id}`)).items.map((i: Json) => i.id)).toEqual([lead.id]);
  });

  it('follows the dependencies of the catalog and names the origin', async () => {
    const entity = async (name: string, relations: Json[]) =>
      ok('POST', '/catalog/entities', { kind: 'service', name: name.toLowerCase(), oncallServiceId: await service(name), relations });
    await entity('Storefront', [{ type: 'dependsOn', target: 'ledger' }]);
    await entity('Ledger', []);
    await entity('Newsletter', []);
    forgetTopology(opsvorn.ctx);
    await db().insert(changeEvents).values({ ts: new Date(Date.now() - 5 * MIN), kind: 'deployment', title: 'Deploy ledger', service: 'ledger', version: 'v7' });
    await addRule({ name: 'Dependencies', link: 'dependencies', fields: [] });

    const storefront = await fire('Storefront', 'Orders failing');
    const newsletter = await fire('Newsletter', 'Sending is slow');
    const ledger = await fire('Ledger', 'Out of connections');
    expect([await pages(storefront.id), await pages(newsletter.id), await pages(ledger.id)]).toEqual([1, 1, 0]);
    const { group } = await ok('GET', `/correlations/alerts/${storefront.id}`);
    expect(group.items.map((a: Json) => a.id)).toEqual([storefront.id, ledger.id]);
    expect(group.dependencies).toEqual([{ from: 'Storefront', to: 'Ledger' }]);
    expect(group.changes[0]).toMatchObject({ title: 'Deploy ledger', version: 'v7' });
    expect(group.origin.alertId).toBe(ledger.id);
    expect(group.origin.reasons).toEqual(['Storefront depends on Ledger', expect.stringContaining('ledger was deployed (v7) 5 min before')]);
  });

  it('learns patterns from past alerts and turns one into a rule', async () => {
    const ids = [await service('Queue'), await service('Worker')];
    for (let i = 1; i <= 4; i++) {
      for (const [n, serviceId] of ids.entries()) {
        const createdAt = new Date(Date.now() - i * 4 * DAY + n * MIN);
        await db()
          .insert(alerts)
          .values({ serviceId, dedupKey: `past-${i}-${n}`, summary: n ? 'Worker backlog' : 'Queue unreachable', details: '', severity: 'high', source: 'api', status: 'resolved', createdAt, resolvedAt: new Date(createdAt.getTime() + 20 * MIN) });
      }
    }
    expect(await ok('POST', '/correlations/learn')).toMatchObject({ patterns: 1 });
    const { items } = await ok('GET', '/correlations/suggestions');
    expect(items[0]).toMatchObject({ times: 4, status: 'new' });
    expect(items[0].members.map((m: Json) => m.serviceName)).toEqual(['Queue', 'Worker']);

    await ok('POST', `/correlations/suggestions/${items[0].id}/dismiss`);
    expect(await learn(opsvorn.ctx)).toMatchObject({ patterns: 0 });
    await ok('POST', `/correlations/suggestions/${items[0].id}/restore`);
    const preview = await ok('POST', '/correlations/preview', { link: 'set', members: items[0].members, windowMinutes: 10 });
    expect(preview).toMatchObject({ groups: 3, days: 14 });
    const learned = await ok('POST', `/correlations/suggestions/${items[0].id}/accept`);
    expect(learned).toMatchObject({ source: 'learned', link: 'set', name: 'Queue, Worker fire together' });

    const first = await fire('Queue', 'Queue unreachable');
    const second = await fire('Worker', 'Worker backlog');
    expect([await pages(first.id), await pages(second.id)]).toEqual([1, 0]);
    expect(await ok('POST', '/correlations/learn')).toMatchObject({ patterns: 0 });
  });

  it('checks rules and roles', async () => {
    const refused = async (body: Json, as = cookie) => {
      const res = await call('POST', '/correlations/rules', { name: 'x', ...body }, as);
      return [res.statusCode, res.json().error];
    };
    expect(await refused({ link: 'fields' })).toEqual([400, expect.stringContaining('at least one field')]);
    expect(await refused({ link: 'fields', fields: ['bogus'] })).toEqual([400, expect.stringContaining('Unknown field "bogus"')]);
    expect(await refused({ link: 'set', members: [{ signature: 'a' }] })).toEqual([400, expect.stringContaining('at least two')]);
    expect((await refused({ link: 'time' }, viewer))[0]).toBe(403);
    expect((await call('GET', '/correlations/rules', undefined, viewer)).statusCode).toBe(200);
    expect(await ok('GET', '/correlations/fields')).toMatchObject({ days: 14 });
  });
});
