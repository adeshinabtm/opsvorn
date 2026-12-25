// Global search (ux area): providers and matchers, permissions, ranking, the live index, favorites,
// recents, saved views, team preferences, analytics, the people page and the onboarding checklist.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { apmServices, hosts, monitors } from '../src/db/schema';
import { refreshSearchIndex, registerSearchMatcher, registerSearchProvider } from '../src/search';
import { flushSearchAnalytics } from '../src/search/analytics';
import { SYNTHETICS_SERVICE } from '../src/shared/apm';
import { boot, titles, type Account, type Harness, type Json } from './ux-helpers';

let h: Harness;
let ada: Account; // admin
let rita: Account; // responder, on call, created the private incident
let remy: Account; // responder
let vic: Account; // viewer
const ids: Record<string, string> = {};
let secretKey = '';
let outageKey = '';
let alertId = 0;
let scheduleId = '';

const search = (as: Account, q: string, params: Record<string, string> = {}) => h.ok('GET', `/search?${new URLSearchParams({ q, ...params })}`, { as });
const typesOf = (r: Json) => r.groups.map((g: Json) => g.type as string);

async function monitor(name: string, config: Json, extra: Json = {}): Promise<string> {
  const m = await h.ok('POST', '/monitors', { as: h.owner, body: { type: 'url' in config ? 'http' : 'tcp', name, config, ...extra } });
  ids[name] = m.id;
  return m.id;
}

beforeAll(async () => {
  h = await boot();
  ada = await h.addUser('Ada', 'admin');
  rita = await h.addUser('Rita', 'responder');
  remy = await h.addUser('Remy', 'responder');
  vic = await h.addUser('Vic', 'viewer');

  await monitor('Checkout API', { url: 'http://127.0.0.1:8080/checkout' });
  await monitor('Payments DB', { host: '10.1.2.3', port: 5432 });
  await monitor('Edge proxy east', { host: 'edge-east.internal', port: 443 });
  await monitor('Edge proxy west', { host: 'edge-west.internal', port: 443 });
  await monitor('Cache node alpha', { host: 'cache-a.internal', port: 6379 });
  await monitor('Cache node bravo', { host: 'cache-b.internal', port: 6379 });
  await monitor('Ledger sync', { host: 'ledger.internal', port: 7000 });
  await monitor('Ledger export', { host: 'ledger.internal', port: 7001 }, { tags: ['team:payments'] });
  for (let i = 1; i <= 7; i++) await monitor(`Batch job ${i}`, { host: `batch-${i}.internal`, port: 8000 + i });

  const schedule = await h.ok('POST', '/schedules', {
    as: h.owner,
    body: {
      name: 'Primary on-call',
      timezone: 'UTC',
      layers: [{ name: 'Weekly', rotationType: 'weekly', shiftLength: 1, startAt: new Date(Date.now() - 86_400_000).toISOString(), participants: [rita.id] }],
    },
  });
  scheduleId = schedule.id;
  const policy = await h.ok('POST', '/escalation-policies', {
    as: h.owner,
    body: {
      name: 'Checkout escalation',
      steps: [
        { delayMinutes: 5, targets: [{ type: 'user', id: rita.id }] },
        { delayMinutes: 10, targets: [{ type: 'schedule', id: schedule.id }] },
      ],
    },
  });
  const service = await h.ok('POST', '/services', { as: h.owner, body: { name: 'checkout', escalationPolicyId: policy.id } });
  ids.service = service.id;
  const alert = await h.ok('POST', '/alerts', { as: rita, body: { serviceId: service.id, summary: 'Checkout 5xx spike', dedupKey: 'checkout-5xx' } });
  alertId = alert.id;

  const secret = await h.ok('POST', '/incidents', { as: rita, body: { title: 'Payroll secret rotation', private: true } });
  secretKey = `INC-${secret.number}`;
  const outage = await h.ok('POST', '/incidents', { as: rita, body: { title: 'Checkout outage', severity: 'SEV-2' } });
  outageKey = `INC-${outage.number}`;

  await refreshSearchIndex(h.opsvorn.ctx, { full: true });
});

afterAll(async () => {
  await h?.opsvorn.close();
});

describe('global search', () => {
  it('lets other areas plug in providers and matchers, honouring their minimum role', async () => {
    const offProvider = registerSearchProvider({
      type: 'ux_widget',
      label: 'Widgets',
      icon: 'box',
      minRole: 'responder',
      description: 'Test widgets',
      async search(_ctx, q) {
        return /sprocket/i.test(q) ? [{ id: 'w1', type: 'ux_widget', title: 'Sprocket widget', url: '/widgets/w1', score: 0.9 }] : [];
      },
    });
    const offMatcher = registerSearchMatcher({
      id: 'ux-ticket',
      test: (q) => /^tick-\d+$/i.test(q),
      async resolve(_ctx, q) {
        return [{ id: q, type: 'ticket', title: `Ticket ${q.toUpperCase()}`, url: `/tickets/${q}`, score: 1 }];
      },
    });
    const catalog = async (as: Account) => ((await h.ok('GET', '/search/providers', { as })).providers as Json[]).map((p) => p.type);
    try {
      expect(await catalog(rita)).toContain('ux_widget');
      expect(await catalog(vic)).not.toContain('ux_widget');
      expect(titles(await search(rita, 'sprocket'), 'ux_widget')).toEqual(['Sprocket widget']);
      expect(titles(await search(vic, 'sprocket'), 'ux_widget')).toEqual([]);
      expect((await search(vic, 'tick-42')).jump[0]).toMatchObject({ type: 'ticket', title: 'Ticket TICK-42', url: '/tickets/tick-42' });
    } finally {
      offProvider();
      offMatcher();
    }
    expect(await catalog(rita)).not.toContain('ux_widget');
    expect((await search(rita, 'tick-42')).jump).toEqual([]);

    const forAdmin = await h.ok('GET', '/search/providers', { as: ada });
    expect(forAdmin.index.docs).toBeGreaterThan(0);
    expect(forAdmin.prefixes.map((p: Json) => p.prefix)).toEqual(['@', '#', '!', '>', '?']);
    expect((await h.ok('GET', '/search/providers', { as: vic })).index).toBeUndefined();
  });

  it('hides private incidents from people who are not involved, by text and by reference', async () => {
    for (const outsider of [vic, remy]) {
      expect(titles(await search(outsider, 'payroll'))).not.toContain('Payroll secret rotation');
      expect(titles(await search(outsider, secretKey))).not.toContain('Payroll secret rotation');
    }
    expect(titles(await search(rita, 'payroll'), 'incident')).toEqual(['Payroll secret rotation']);
    expect((await search(ada, secretKey)).jump[0]).toMatchObject({ type: 'incident', title: 'Payroll secret rotation', url: `/incidents/${secretKey}` });
    expect(titles(await search(vic, 'checkout outage'), 'incident')).toContain('Checkout outage');
  });

  it('jumps straight to what an identifier names', async () => {
    expect((await search(vic, outageKey)).jump[0]).toMatchObject({ type: 'incident', title: 'Checkout outage', url: `/incidents/${outageKey}` });
    expect((await search(vic, `alert #${alertId}`)).jump[0]).toMatchObject({ type: 'alert', title: 'Checkout 5xx spike', url: `/alerts/${alertId}` });

    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const trace = await search(vic, traceId);
    expect(trace.jump[0]).toMatchObject({ type: 'trace', url: `/apm/traces/${traceId}` });
    expect(trace.jump.some((x: Json) => x.type === 'logs' && x.url.includes(encodeURIComponent(`trace_id:${traceId}`)))).toBe(true);
    expect((await search(vic, `00-${traceId}-00f067aa0ba902b7-01`)).jump[0].url).toBe(`/apm/traces/${traceId}?span=00f067aa0ba902b7`);

    const email = await search(vic, 'rita@example.com');
    expect(email.jump[0]).toMatchObject({ type: 'user', title: 'Rita', url: `/search/people/${rita.id}` });
    expect(email.jump[0].subtitle).toContain('On call now: Primary on-call');

    expect((await search(vic, 'http://opsvorn.test/monitors?status=down')).jump[0]).toMatchObject({ type: 'page', url: '/monitors?status=down' });
    expect(titles(await search(vic, 'http://127.0.0.1:8080/checkout'))).toEqual(expect.arrayContaining(['Checkout API', 'Create another monitor for this URL']));
    expect((await search(vic, 'https://shop.example.org/cart')).jump.map((x: Json) => x.title)).toEqual(['Create a monitor for this URL']);
    expect((await search(vic, '10.1.2.3')).jump[0]).toMatchObject({ type: 'monitor', title: 'Payments DB', url: `/monitors/${ids['Payments DB']}` });
  });

  it('finds things despite typos and ranks favorites, recent visits and your team first', async () => {
    expect(titles(await search(remy, 'chekout'), 'monitor')).toContain('Checkout API');

    expect(titles(await search(remy, 'edge proxy'), 'monitor').slice(0, 2)).toEqual(['Edge proxy east', 'Edge proxy west']);
    const west = ids['Edge proxy west'];
    await h.ok('POST', '/search/favorites', { as: remy, body: { type: 'monitor', entityId: west, title: 'Edge proxy west', url: `/monitors/${west}` } });
    const starred = await search(remy, 'edge proxy', { explain: '1' });
    const top = starred.groups.find((g: Json) => g.type === 'monitor').hits[0];
    expect(top).toMatchObject({ title: 'Edge proxy west', favorite: true });
    expect(top.why).toContain('+0.25 favorite');
    expect(titles(await search(vic, 'edge proxy'), 'monitor')[0]).toBe('Edge proxy east');

    expect(titles(await search(remy, 'cache node'), 'monitor').slice(0, 2)).toEqual(['Cache node alpha', 'Cache node bravo']);
    const bravo = ids['Cache node bravo'];
    await h.ok('POST', '/search/recent', { as: remy, body: { type: 'monitor', entityId: bravo, title: 'Cache node bravo', url: `/monitors/${bravo}` } });
    const visited = await search(remy, 'cache node', { explain: 'true' });
    const first = visited.groups.find((g: Json) => g.type === 'monitor').hits[0];
    expect(first.title).toBe('Cache node bravo');
    expect(first.why.some((w: string) => w.includes('opened 1×'))).toBe(true);

    const ledger = (r: Json) => titles(r, 'monitor').filter((t) => t.startsWith('Ledger'));
    expect(ledger(await search(remy, 'ledger'))).toEqual(['Ledger sync', 'Ledger export']);
    if (await h.teamsManaged()) {
      // The organization manages teams (the platform area's tables), so the search picker is read-only.
      expect(await h.status('PUT', '/search/prefs', { as: remy, body: { teams: ['payments'] } })).toBe(400);
      await h.setTeams(remy, ['payments']);
    } else {
      expect(await h.ok('PUT', '/search/prefs', { as: remy, body: { teams: ['@Payments', 'payments'] } })).toEqual({ teams: ['payments'], teamsManaged: false });
    }
    expect(ledger(await search(remy, 'ledger'))).toEqual(['Ledger export', 'Ledger sync']);
    expect(titles(await search(remy, 'team:mine ledger'))).toEqual(['Ledger export']);
    expect(titles(await search(vic, 'team:payments'), 'monitor')).toEqual(['Ledger export']);
    expect((await h.ok('GET', '/search/teams', { as: vic })).teams.map((t: Json) => t.handle)).toContain('payments');
  });

  it('narrows results with prefixes and qualifiers', async () => {
    const people = await search(vic, '@rit');
    expect(titles(people, 'user')).toContain('Rita');
    expect(typesOf(people).every((t: string) => t === 'user' || t === 'team')).toBe(true);
    expect(typesOf(await search(vic, '#check'))).toEqual(['service']);
    const bang = await search(vic, '!checkout');
    expect(titles(bang, 'incident')).toContain('Checkout outage');
    expect(typesOf(bang).every((t: string) => t === 'incident' || t === 'alert')).toBe(true);
    expect(await search(vic, '>declare')).toMatchObject({ groups: [], jump: [], total: 0 });
    expect(typesOf(await search(vic, 'type:monitors checkout'))).toEqual(['monitor']);
    expect(typesOf(await search(vic, 'in:services checkout'))).toEqual(['service']);
    expect(typesOf(await search(vic, 'checkout', { types: 'service,alert' })).sort()).toEqual(['alert', 'service']);

    const favs = await search(remy, 'is:fav');
    expect(favs.groups).toHaveLength(1);
    expect(favs.groups[0]).toMatchObject({ type: 'favorite', total: 1 });
    expect(titles(favs)).toEqual(['Edge proxy west']);
    expect(titles(await search(remy, 'is:fav proxy'))).toEqual(['Edge proxy west']);
    expect(titles(await search(remy, 'is:fav cache'))).toEqual([]);
  });

  it('filters by status, and reads "down monitors" as that filter', async () => {
    const down = await monitor('Kiwi relay', { host: 'kiwi.internal', port: 9100 }, { tags: ['team:platform'] });
    await monitor('Kiwi mirror', { host: 'kiwi.internal', port: 9101 }, { enabled: false });
    await h.opsvorn.ctx.db.update(monitors).set({ status: 'down', statusChangedAt: new Date() }).where(eq(monitors.id, down));
    await refreshSearchIndex(h.opsvorn.ctx);
    expect(titles(await search(vic, 'status:down'))).toEqual(['Kiwi relay']);
    expect(titles(await search(vic, 'is:paused kiwi'))).toEqual(['Kiwi mirror']);
    expect(titles(await search(vic, 'kiwi status:failing,disabled')).sort()).toEqual(['Kiwi mirror', 'Kiwi relay']);
    for (const q of ['down monitors team:platform', 'show me monitors that are down']) expect(titles(await search(vic, q))).toEqual(['Kiwi relay']);
    expect(titles(await search(vic, 'down monitors team:payments'))).toEqual([]);

    const open = await search(vic, 'is:open checkout');
    expect(titles(open, 'incident')).toEqual(['Checkout outage']);
    expect(titles(open, 'alert')).toEqual(['Checkout 5xx spike']);
    expect(typesOf(open).sort()).toEqual(['alert', 'incident']);
  });

  it('pages through the results of one type', async () => {
    const all = await search(vic, 'batch job', { types: 'monitor', limit: '50' });
    expect(all.groups).toHaveLength(1);
    expect(all.groups[0].total).toBe(7);
    const names = all.groups[0].hits.map((x: Json) => x.title);
    expect(names).toEqual(['Batch job 1', 'Batch job 2', 'Batch job 3', 'Batch job 4', 'Batch job 5', 'Batch job 6', 'Batch job 7']);
    const page2 = await search(vic, 'batch job', { types: 'monitor', limit: '3', offset: '3' });
    expect(page2.groups[0].hits.map((x: Json) => x.title)).toEqual(names.slice(3, 6));
    expect(page2.groups[0].total).toBe(7);
    expect(page2.total).toBe(7);
    expect((await search(vic, 'batch job', { types: 'monitor', limit: '3', offset: '9' })).groups).toEqual([]);

    const browse = await search(vic, 'type:monitor', { limit: '5', offset: '5' });
    expect(browse.groups[0].total).toBe(Object.keys(ids).filter((k) => k !== 'service').length);
    expect(browse.groups[0].hits).toHaveLength(5);
    expect(await h.status('GET', '/search?q=x&limit=51', { as: vic })).toBe(400);
  });

  it('keeps the index fresh as monitors come, change and go', async () => {
    const ctx = h.opsvorn.ctx;
    await refreshSearchIndex(ctx);
    const id = await monitor('Quokka gateway', { host: 'gw-7.internal', port: 80 });
    await refreshSearchIndex(ctx);
    const found = await search(vic, 'quokka', { types: 'monitor' });
    expect(titles(found)).toEqual(['Quokka gateway']);
    expect(found.source).toBe('index');

    await h.ok('PATCH', `/monitors/${id}`, { as: h.owner, body: { name: 'Wombat gateway' } });
    const report = await refreshSearchIndex(ctx);
    expect(report.types.find((t) => t.type === 'monitor')).toMatchObject({ mode: 'incremental' });
    expect(titles(await search(vic, 'wombat', { types: 'monitor' }))).toEqual(['Wombat gateway']);
    expect(titles(await search(vic, 'quokka', { types: 'monitor' }))).toEqual([]);

    await h.ok('DELETE', `/monitors/${id}`, { as: h.owner });
    await refreshSearchIndex(ctx);
    const gone = await search(vic, 'wombat', { types: 'monitor' });
    expect(gone.source).toBe('index');
    expect(titles(gone)).toEqual([]);

    expect(await h.status('POST', '/search/reindex', { as: rita })).toBe(403);
    const reindexed = await h.ok('POST', '/search/reindex', { as: ada });
    expect(reindexed.report.types.every((t: Json) => t.mode === 'full')).toBe(true);
    expect(reindexed.status.ready).toBe(true);
  });

  it('suggests log and trace searches for natural-language questions', async () => {
    const r = await search(vic, 'errors in checkout last 2h');
    const logs = r.suggestions.find((s: Json) => s.id === 'nl:error-logs');
    expect(logs).toMatchObject({ type: 'suggestion', title: 'Error logs in checkout' });
    const url = new URL(logs.url, 'http://opsvorn.test');
    expect(url.pathname).toBe('/logs');
    expect(url.searchParams.get('q')).toBe('status:error service:checkout');
    expect(url.searchParams.get('t')).toBe('2h');
    expect(r.suggestions.some((s: Json) => s.url.startsWith('/apm/traces?'))).toBe(true);
    expect((await search(vic, 'edge proxy')).suggestions).toEqual([]);
  });
});

describe('favorites and recents', () => {
  it('keeps one favorite per page and remembers order and names', async () => {
    const id = ids['Checkout API'];
    const first = await h.call('POST', '/search/favorites', {
      as: vic,
      body: { type: 'monitor', entityId: id, title: 'Checkout API', subtitle: 'HTTP', url: `/monitors/${id}?t=1h` },
    });
    expect(first.statusCode).toBe(201);
    const again = await h.call('POST', '/search/favorites', { as: vic, body: { type: 'monitor', entityId: id, title: 'Checkout API', url: `/monitors/${id}` } });
    expect(again.statusCode).toBe(200);
    expect(again.json().created).toBe(false);
    await h.ok('POST', '/search/favorites', { as: vic, body: { title: 'Logs', url: '/logs?q=status%3Aerror' } });

    let favs = (await h.ok('GET', '/search/favorites', { as: vic })).favorites as Json[];
    expect(favs.map((f) => f.title)).toEqual(['Checkout API', 'Logs']);
    favs = (await h.ok('PUT', '/search/favorites/order', { as: vic, body: { ids: [favs[1]!.id] } })).favorites;
    expect(favs.map((f) => f.title)).toEqual(['Logs', 'Checkout API']);
    expect((await h.ok('PATCH', `/search/favorites/${favs[0]!.id}`, { as: vic, body: { title: 'Error logs' } })).favorite.title).toBe('Error logs');
    expect((await h.ok('DELETE', `/search/favorites?url=${encodeURIComponent(`/monitors/${id}?t=24h`)}`, { as: vic })).deleted).toBe(1);
    expect(((await h.ok('GET', '/search/favorites', { as: vic })).favorites as Json[]).map((f) => f.title)).toEqual(['Error logs']);
    expect(((await h.ok('GET', '/search/favorites', { as: rita })).favorites as Json[]).map((f) => f.title)).not.toContain('Error logs');
    expect(await h.status('DELETE', `/search/favorites/${favs[0]!.id}`, { as: rita })).toBe(404);
    expect(await h.status('DELETE', `/search/favorites/${favs[0]!.id}`, { as: vic })).toBe(200);

    for (const url of ['https://evil.example.com/', '//evil.example.com/', 'javascript:alert(1)', 'monitors']) {
      expect(await h.status('POST', '/search/favorites', { as: vic, body: { title: 'Bad', url } })).toBe(400);
    }
  });

  it('records visits without letting a plain page view erase what the page was', async () => {
    const id = ids['Payments DB'];
    await h.ok('POST', '/search/recent', {
      as: vic,
      body: { type: 'monitor', entityId: id, title: 'Payments DB', subtitle: 'TCP · 10.1.2.3:5432', url: `/monitors/${id}`, q: 'payments' },
    });
    await h.ok('POST', '/search/recent', { as: vic, body: { title: 'Payments DB · Monitors', url: `/monitors/${id}?t=24h` } });
    let recents = (await h.ok('GET', '/search/recent', { as: vic })).recents as Json[];
    const mine = recents.filter((r) => r.url.startsWith(`/monitors/${id}`));
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ type: 'monitor', title: 'Payments DB', subtitle: 'TCP · 10.1.2.3:5432', url: `/monitors/${id}?t=24h` });

    await h.ok('POST', '/search/recent', { as: vic, body: { title: 'Logs', url: '/logs' } });
    recents = (await h.ok('GET', '/search/recent', { as: vic })).recents;
    expect(recents.map((r) => r.title)).toEqual(['Logs', 'Payments DB']);
    expect((await h.ok('DELETE', `/search/recent/${recents[0]!.id}`, { as: vic })).deleted).toBe(1);
    expect(await h.status('DELETE', `/search/recent/${recents[0]!.id}`, { as: vic })).toBe(404);
    expect((await h.ok('DELETE', '/search/recent', { as: vic })).deleted).toBe(1);
    expect((await h.ok('GET', '/search/recent', { as: vic })).recents).toEqual([]);
    expect(await h.status('POST', '/search/recent', { as: vic, body: { title: 'x', url: 'https://example.com' } })).toBe(400);
  });
});

describe('saved views', () => {
  const view = (body: Json) => ({ name: 'View', page: 'monitors', url: '/monitors?status=down', ...body });

  it('shares views with teams or the org and keeps private ones private', async () => {
    await h.setTeams(rita, ['checkout']);
    const shared = await h.call('POST', '/search/views', { as: rita, body: view({ name: 'Checkout monitors', visibility: 'teams', teams: ['checkout'], filters: { q: 'checkout' } }) });
    expect(shared.statusCode).toBe(201);
    const teamView = shared.json().view;
    expect(teamView).toMatchObject({ visibility: 'teams', teams: ['checkout'], mine: true, canEdit: true, filters: { q: 'checkout' } });
    const { view: secret } = await h.ok('POST', '/search/views', { as: rita, body: view({ name: 'Rita scratchpad' }) });
    const { view: org } = await h.ok('POST', '/search/views', { as: rita, body: view({ name: 'All down monitors', visibility: 'org' }) });

    const names = async (as: Account, page = 'monitors') => ((await h.ok('GET', `/search/views?page=${page}`, { as })).views as Json[]).map((v) => v.name);
    expect(await names(rita)).toEqual(['All down monitors', 'Checkout monitors', 'Rita scratchpad']);
    expect(await names(remy)).toEqual(['All down monitors']);
    expect(await names(ada)).toEqual(['All down monitors', 'Checkout monitors']);
    expect(await names(rita, 'logs')).toEqual([]);
    expect(await h.status('GET', `/search/views/${secret.id}`, { as: ada })).toBe(404);

    await h.setTeams(remy, ['payments', 'checkout']);
    expect(await names(remy)).toEqual(['All down monitors', 'Checkout monitors']);
    expect((await h.ok('GET', `/search/views/${teamView.id}`, { as: remy })).view).toMatchObject({ mine: false, canEdit: false });
    expect(await h.status('PATCH', `/search/views/${teamView.id}`, { as: remy, body: { name: 'Mine now' } })).toBe(403);
    // A patch changes only what it names.
    const described = await h.ok('PATCH', `/search/views/${teamView.id}`, { as: rita, body: { description: 'Checkout team triage' } });
    expect(described.view).toMatchObject({ name: 'Checkout monitors', description: 'Checkout team triage', visibility: 'teams', teams: ['checkout'], filters: { q: 'checkout' } });

    // Saved views are searchable by the people who can see them.
    await refreshSearchIndex(h.opsvorn.ctx, { types: ['view'] });
    expect(titles(await search(remy, 'checkout monitors'), 'view')).toEqual(['Checkout monitors']);
    expect(titles(await search(vic, 'checkout monitors'), 'view')).toEqual([]);
    expect(titles(await search(ada, 'scratchpad'), 'view')).toEqual([]);
    expect(titles(await search(rita, 'scratchpad'), 'view')).toEqual(['Rita scratchpad']);

    const renamed = await h.ok('PATCH', `/search/views/${org.id}`, { as: ada, body: { name: 'Every down monitor' } });
    expect(renamed.view).toMatchObject({ name: 'Every down monitor', visibility: 'org', canEdit: true, mine: false });
    expect((await h.ok('DELETE', `/search/views/${org.id}`, { as: rita })).deleted).toBe(1);
    expect(await h.status('GET', `/search/views/${org.id}`, { as: rita })).toBe(404);
  });

  it('limits who can share and with whom', async () => {
    expect(await h.status('POST', '/search/views', { as: vic, body: view({ name: 'Mine' }) })).toBe(201);
    expect(await h.status('POST', '/search/views', { as: vic, body: view({ name: 'Everyone', visibility: 'org' }) })).toBe(403);
    expect(await h.status('POST', '/search/views', { as: remy, body: view({ name: 'Foreign', visibility: 'teams', teams: ['database'] }) })).toBe(403);
    expect(await h.status('POST', '/search/views', { as: remy, body: view({ name: 'Nobody', visibility: 'teams', teams: [] }) })).toBe(400);
    expect(await h.status('POST', '/search/views', { as: ada, body: view({ name: 'DB team', visibility: 'teams', teams: ['database'] }) })).toBe(201);
    expect(await h.status('POST', '/search/views', { as: rita, body: view({ name: 'Bad page', page: '../etc' }) })).toBe(400);
    expect(await h.status('POST', '/search/views', { as: rita, body: view({ name: 'Bad url', url: 'https://evil.example.com' }) })).toBe(400);
  });
});

describe('people, alerts and analytics', () => {
  it('shows who someone is, when they are on call and how they get paged', async () => {
    const p = await h.ok('GET', `/search/people/${rita.id}`, { as: vic });
    expect(p.user).toMatchObject({ id: rita.id, name: 'Rita', email: 'rita@example.com' });
    expect(p.user.passwordHash).toBeUndefined();
    expect(p.teams).toEqual(['checkout']);
    expect(p.onCall.now.map((s: Json) => s.schedule)).toEqual(['Primary on-call']);
    expect(p.shifts.length).toBeGreaterThan(0);
    expect(p.schedules).toEqual([{ id: scheduleId, name: 'Primary on-call', timezone: 'UTC' }]);
    expect(p.policies).toEqual([expect.objectContaining({ name: 'Checkout escalation', steps: [1, 2], via: ['direct', 'Primary on-call'] })]);
    expect(await h.status('GET', '/search/people/00000000-0000-4000-8000-000000000000', { as: vic })).toBe(404);
  });

  it("lists the open alerts that paged me, for the palette's acknowledge command", async () => {
    const mine = await h.ok('GET', '/search/my-alerts', { as: rita });
    expect(mine.alerts.map((a: Json) => a.summary)).toEqual(['Checkout 5xx spike']);
    expect(mine.triggered).toEqual([alertId]);
    expect((await h.ok('GET', '/search/my-alerts', { as: vic })).alerts).toEqual([]);
    await h.ok('POST', '/alerts/bulk', { as: rita, body: { ids: mine.triggered, action: 'ack' } });
    const after = await h.ok('GET', '/search/my-alerts', { as: rita });
    expect(after.alerts[0].status).toBe('acknowledged');
    expect(after.triggered).toEqual([]);
  });

  it('gives admins search analytics', async () => {
    await search(ada, 'zebra crossing', { origin: 'palette' });
    // Three people look for the same thing from the search page; only Ada opens a result.
    for (const who of [ada, rita, vic]) await search(who, 'payments db', { origin: 'page' });
    await h.ok('POST', '/search/recent', { as: ada, body: { type: 'monitor', entityId: ids['Payments DB'], title: 'Payments DB', url: `/monitors/${ids['Payments DB']}`, q: 'payments db' } });
    expect(await h.status('GET', '/search/analytics', { as: rita })).toBe(403);
    const a = await h.ok('GET', '/search/analytics?days=7', { as: ada });
    expect(a.totals.searches).toBeGreaterThanOrEqual(2);
    expect(a.zeroResults.map((z: Json) => z.q)).toContain('zebra crossing');
    expect(a.topQueries.find((q: Json) => q.q === 'payments db')).toMatchObject({ searches: 3, clicks: 1 });
    expect(a.clickedTypes).toContainEqual({ type: 'monitor', clicks: expect.any(Number) });
    expect(a.sources.map((s: Json) => s.source)).toEqual(expect.arrayContaining(['palette', 'page']));
    expect(await h.status('GET', '/search/analytics?days=90', { as: ada })).toBe(400);
  });

  it('publishes an OpenSearch description so browsers can search Opsvorn', async () => {
    const res = await h.call('GET', '/opensearch.xml');
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('application/opensearchdescription+xml');
    expect(res.body).toContain('<ShortName>Opsvorn Acme</ShortName>');
    expect(res.body).toContain('template="http://opsvorn.test/search?q={searchTerms}&amp;src=opensearch"');
  });

  it('keeps search behind sign-in', async () => {
    expect(await h.status('GET', '/search?q=checkout')).toBe(401);
    expect(await h.status('GET', '/search/favorites')).toBe(401);
  });
});

describe('onboarding checklist', () => {
  let o: Harness;
  beforeAll(async () => {
    o = await boot();
  });
  afterAll(async () => {
    await o?.opsvorn.close();
  });

  it('follows real setup progress and can be skipped or dismissed per person', async () => {
    let s = await o.ok('GET', '/search/onboarding', { as: o.owner });
    const step = (id: string) => (s.steps as Json[]).find((x) => x.id === id)!;
    expect(s.steps.map((x: Json) => x.id)).toEqual(['monitor', 'contact', 'oncall', 'invite', 'status_page', 'data', 'sdk', 'palette']);
    // The palette is a tip, not a requirement.
    expect((s.steps as Json[]).filter((x) => x.optional).map((x) => x.id)).toEqual(['palette']);
    expect(s.total).toBe(7);
    expect(s.steps.every((x: Json) => x.href.startsWith('/') && x.cta)).toBe(true);
    expect(step('monitor').done).toBe(false);
    expect(step('invite').done).toBe(false);
    expect(s.visible).toBe(true);

    await o.ok('POST', '/monitors', { as: o.owner, body: { type: 'tcp', name: 'Database', config: { host: '127.0.0.1', port: 5432 } } });
    const val = await o.addUser('Val', 'viewer');
    s = await o.ok('GET', '/search/onboarding', { as: o.owner });
    expect(step('monitor').done).toBe(true);
    expect(step('invite').done).toBe(true);
    expect(step('oncall').done).toBe(false);
    const before = s.completed;
    await o.ok('POST', '/schedules', {
      as: o.owner,
      body: { name: 'Primary', timezone: 'UTC', layers: [{ name: 'Weekly', rotationType: 'weekly', shiftLength: 1, startAt: new Date().toISOString(), participants: [o.owner.id] }] },
    });
    s = await o.ok('GET', '/search/onboarding', { as: o.owner });
    expect(step('oncall').done).toBe(true);
    expect(s.completed).toBe(before + 1);

    // The palette step is personal: it completes with the first palette search of that person.
    await o.ok('GET', '/search?q=database&origin=page', { as: o.owner });
    expect((await o.ok('GET', '/search/onboarding', { as: o.owner })).steps.find((x: Json) => x.id === 'palette').done).toBe(false);
    await o.ok('GET', '/search?q=database&origin=palette', { as: o.owner });
    s = await o.ok('GET', '/search/onboarding', { as: o.owner });
    expect(step('palette').done).toBe(true);
    await flushSearchAnalytics(o.opsvorn.ctx, true);
    s = await o.ok('GET', '/search/onboarding', { as: o.owner });
    expect(step('palette').done).toBe(true);
    expect((await o.ok('GET', '/search/onboarding', { as: val })).steps.find((x: Json) => x.id === 'palette').done).toBe(false);

    // A viewer is only offered what a viewer can do.
    expect((await o.ok('GET', '/search/onboarding', { as: val })).steps.map((x: Json) => x.id)).toEqual(['contact', 'palette']);

    for (const x of (s.steps as Json[]).filter((x) => !x.done)) s = await o.ok('POST', '/search/onboarding/skip', { as: o.owner, body: { step: x.id } });
    expect(s.visible).toBe(false);
    s = await o.ok('POST', '/search/onboarding/skip', { as: o.owner, body: { step: 'sdk', skip: false } });
    expect(step('sdk').skipped).toBe(false);
    expect(s.visible).toBe(step('sdk').done ? false : true);
    expect(await o.status('POST', '/search/onboarding/skip', { as: o.owner, body: { step: 'nope' } })).toBe(400);

    expect(await o.ok('POST', '/search/onboarding/dismiss', { as: o.owner })).toMatchObject({ dismissed: true, visible: false });
    expect((await o.ok('GET', '/search/onboarding', { as: val })).dismissed).toBe(false);
    expect((await o.ok('DELETE', '/search/onboarding/dismiss', { as: o.owner })).dismissed).toBe(false);
  });

  it('asks for a contact method that has been shown to work', async () => {
    const contact = async () => ((await o.ok('GET', '/search/onboarding', { as: o.owner })).steps as Json[]).find((x) => x.id === 'contact')!.done;
    // The sign-up address exists, but this workspace cannot send email.
    expect(await contact()).toBe(false);
    const seen: string[] = [];
    const server = http.createServer((req, res) => {
      seen.push(req.url!);
      res.end('ok');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/page`;
      const cm = await o.ok('POST', `/users/${o.owner.id}/contact-methods`, { as: o.owner, body: { type: 'webhook', name: 'Laptop', config: { url } } });
      expect(await contact()).toBe(false);
      await o.ok('POST', `/contact-methods/${cm.id}/test`, { as: o.owner });
      expect(seen).toEqual(['/page']);
      expect(await contact()).toBe(true);
    } finally {
      server.close();
    }
  });

  it('does not count telemetry Opsvorn records about itself as a connected source', async () => {
    const done = async () => Object.fromEntries(((await o.ok('GET', '/search/onboarding', { as: o.owner })).steps as Json[]).map((x) => [x.id, x.done]));
    const now = new Date();
    await o.opsvorn.ctx.db.insert(hosts).values({ name: 'opsvorn-server-1', sources: ['server'], lastReportAt: now });
    await o.opsvorn.ctx.db.insert(apmServices).values({ service: SYNTHETICS_SERVICE, firstSeenAt: now, lastSeenAt: now });
    expect(await done()).toMatchObject({ data: false, sdk: false });

    await o.opsvorn.ctx.db.insert(hosts).values({ name: 'web-1', sources: ['opsvorn-agent'], lastReportAt: now });
    await o.opsvorn.ctx.db.insert(apmServices).values({ service: 'checkout', firstSeenAt: now, lastSeenAt: now });
    expect(await done()).toMatchObject({ data: true, sdk: true });
  });
});
