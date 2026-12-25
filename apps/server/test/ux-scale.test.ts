// Global search (ux area) at scale: 10k entities answered from the in-memory index in well under
// 100 ms, plus the pure pieces (query parsing, type aliases, URL keys) that ranking relies on.
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { services } from '../src/db/schema';
import { parseSearchQuery, refreshSearchIndex, resolveType, searchIndexStatus } from '../src/search';
import { urlKey } from '../src/search/rank';
import { boot, titles, type Harness, type Json } from './ux-helpers';

const MONITORS = 8000;
const SERVICES = 2000;

let h: Harness;
/** Services that exist before the bulk insert (setup creates some). */
let baseServices = 0;

beforeAll(async () => {
  h = await boot();
  const { db } = h.opsvorn.ctx;
  baseServices = (await db.select({ id: services.id }).from(services)).length;
  await db.execute(sql`
    insert into monitors (name, type, config, tags, description)
    select
      (array['Checkout','Payments','Search','Cart','Login','Inventory','Shipping','Billing','Catalog','Accounts'])[1 + i % 10]
        || ' ' || (array['API','web','worker','database','cache','queue','gateway','CDN'])[1 + (i / 10) % 8]
        || ' ' || (array['us-east','eu-west','ap-south','us-west'])[1 + (i / 80) % 4]
        || ' #' || i,
      'http',
      jsonb_build_object('url', 'https://svc' || i || '.shop.example/health'),
      jsonb_build_array('team:' || (array['shop','payments','platform','growth'])[1 + i % 4]),
      'Synthetic load-test monitor ' || i
    from generate_series(1, ${MONITORS}) as g(i)`);
  await db.execute(sql`
    insert into services (name, description)
    select
      (array['Checkout','Payments','Search','Cart','Login','Inventory','Shipping','Billing','Catalog','Accounts'])[1 + i % 10]
        || ' ' || (array['backend','frontend','edge','batch'])[1 + (i / 10) % 4] || ' ' || i,
      'Owned by the ' || (array['shop','payments','platform','growth'])[1 + i % 4] || ' team'
    from generate_series(1, ${SERVICES}) as g(i)`);
}, 120_000);

afterAll(async () => {
  await h?.opsvorn.close();
});

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
};

describe('search at scale', () => {
  it('indexes 10k entities and answers from memory in under 100 ms', async () => {
    const report = await refreshSearchIndex(h.opsvorn.ctx, { full: true });
    const status = searchIndexStatus(h.opsvorn.ctx);
    const byType = Object.fromEntries(status.types.map((t) => [t.type, t]));
    expect(byType.monitor).toMatchObject({ docs: MONITORS, complete: true });
    expect(byType.service).toMatchObject({ docs: baseServices + SERVICES, complete: true });
    expect(report.docs).toBeGreaterThanOrEqual(MONITORS + SERVICES);

    const queries = ['checkout api', 'paymnts gateway', 'search worker eu-west', '#billing', 'type:monitor cart', 'inventory 4711', 'payments cdn 4711', 'zebra crossing'];
    for (const q of queries.slice(0, 2)) await h.ok('GET', `/search?${new URLSearchParams({ q })}`, { as: h.owner });

    const wall: number[] = [];
    const took: number[] = [];
    const last: Record<string, Json> = {};
    for (let round = 0; round < 3; round++) {
      for (const q of queries) {
        const t0 = performance.now();
        const r = await h.ok('GET', `/search?${new URLSearchParams({ q })}`, { as: h.owner });
        wall.push(performance.now() - t0);
        took.push(r.took);
        last[q] = r;
      }
    }
    console.info(`[ux-scale] full index ${report.took} ms for ${report.docs} docs; search median ${median(wall).toFixed(1)} ms wall, ${median(took).toFixed(1)} ms server`);
    expect(median(wall)).toBeLessThan(100);
    expect(median(took)).toBeLessThan(100);

    for (const q of queries.slice(0, -1)) expect(['index', 'mixed'], q).toContain(last[q]!.source);
    expect(last['type:monitor cart']!.source).toBe('index');
    expect(titles(last['payments cdn 4711']!, 'monitor')[0]).toBe('Payments CDN ap-south #4711');
    expect(titles(last['paymnts gateway']!, 'monitor')[0]).toMatch(/^Payments gateway /);
    expect(last['#billing']!.groups.map((g: Json) => g.type)).toEqual(['service']);
    expect(last['type:monitor cart']!.groups.map((g: Json) => g.type)).toEqual(['monitor']);
    expect(last['zebra crossing']!.total).toBe(0);
  }, 120_000);
});

describe('query parsing', () => {
  it('reads prefixes, qualifiers and type aliases', () => {
    expect(parseSearchQuery('@ada')).toEqual({ prefix: '@', text: 'ada', types: new Set(['user', 'team']), team: null, fav: false, status: null, natural: null });
    expect(parseSearchQuery('type:monitors,svc  checkout   api')).toMatchObject({ prefix: null, text: 'checkout api', types: new Set(['monitor', 'service']) });
    expect(parseSearchQuery('#type:monitor').types).toEqual(new Set(['__none__']));
    expect(parseSearchQuery('!in:alerts db')).toMatchObject({ prefix: '!', text: 'db', types: new Set(['alert']) });
    expect(parseSearchQuery('team:@Payments is:fav latency')).toMatchObject({ text: 'latency', team: 'payments', fav: true, types: null });
    expect(parseSearchQuery('team:mine').team).toBe('mine');
    expect(parseSearchQuery('is:shiny checkout')).toMatchObject({ text: 'is:shiny checkout', fav: false, status: null });
    expect(parseSearchQuery('type: checkout').text).toBe('type: checkout');
    expect(parseSearchQuery('> type:monitor')).toMatchObject({ prefix: '>', text: 'type:monitor', types: null });
  });

  it('reads statuses, and short phrases like "down monitors" as filters', () => {
    expect(parseSearchQuery('status:failing,Paused cache')).toMatchObject({ text: 'cache', status: new Set(['down', 'paused']) });
    expect(parseSearchQuery('is:open checkout')).toMatchObject({ text: 'checkout', fav: false, status: new Set(['open', 'active', 'stable', 'triggered', 'acknowledged']) });
    expect(parseSearchQuery('down monitors team:platform')).toMatchObject({
      text: '',
      types: new Set(['monitor']),
      status: new Set(['down']),
      team: 'platform',
      natural: 'down monitors',
    });
    expect(parseSearchQuery('show me monitors that are down')).toMatchObject({ text: '', types: new Set(['monitor']), status: new Set(['down']) });
    expect(parseSearchQuery('alerts firing')).toMatchObject({ text: '', types: new Set(['alert']), status: new Set(['triggered']) });
    for (const q of ['Checkout monitors', 'down services', 'constructor monitors', 'checkout is down']) {
      expect(parseSearchQuery(q)).toMatchObject({ text: q, types: null, status: null, natural: null });
    }
    expect(parseSearchQuery('#down monitors')).toMatchObject({ text: 'down monitors', status: null });
  });

  it('accepts plurals, labels and common nicknames for types', () => {
    expect(resolveType('monitors')).toBe('monitor');
    expect(resolveType('Policies')).toBe('policy');
    expect(resolveType('escalation-policies')).toBe('policy');
    expect(resolveType('status-pages')).toBe('status_page');
    expect(resolveType('people')).toBe('user');
    expect(resolveType('oncall')).toBe('schedule');
    expect(resolveType('wombat')).toBe('wombat');
  });

  it('keys URLs so the same page is one favorite whatever the time range or param order', () => {
    expect(urlKey('/logs?q=error&from=now-1h&service=checkout')).toBe(urlKey('/logs/?service=checkout&q=error&to=now'));
    expect(urlKey('/apm/traces/abc?span=123')).toBe('/apm/traces/abc');
    expect(urlKey('/monitors/m1#history')).toBe('/monitors/m1#history');
    expect(urlKey('/')).toBe('/');
    expect(urlKey('https://docs.example.com/a/?b=1')).toBe('https://docs.example.com/a?b=1');
  });
});
