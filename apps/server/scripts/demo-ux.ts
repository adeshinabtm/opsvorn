// Demo data for global search and navigation (ux area): Ada's favorites and recent pages, saved
// views on monitors and logs, a week of search analytics from the team, and an onboarding checklist
// with one personal step left (the command palette, which ticks itself off on first use).
import { sql } from 'drizzle-orm';
import { searchQueries } from '../src/db/schema';
import type { Ctx } from '../src/engine/context';
import { runSearch, type SearchUser } from '../src/search';
import type { DemoSeed } from './demo-kit';

type Json = Record<string, any>;

interface Person {
  id: string;
  name?: string;
  email?: string;
}

export interface UxSeedInput {
  ctx: Ctx;
  /** Signed in as `owner`. */
  api: <T = Json>(method: string, url: string, body?: unknown) => Promise<T>;
  owner: Person;
  /** Teammates whose searches show up in the analytics. */
  teammates: Person[];
  log: (msg: string) => void;
}

export interface UxSeedResult {
  favorites: number;
  recents: number;
  views: number;
  searches: number;
}

interface Entry {
  type: string;
  entityId?: string;
  title: string;
  subtitle?: string;
  url: string;
}

const DAY = 86_400_000;

/** A small deterministic generator, so the demo looks the same every time. */
function random(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s ^ (s >>> 15), 0x2c1b3c6d) + 0x9e3779b9) >>> 0;
    return s / 0x1_0000_0000;
  };
}

/** What the team looked for this week: query, results, the type opened (null = nothing opened). */
const SEARCHES: [string, number, string | null][] = [
  ['checkout', 14, 'service'],
  ['payments gateway', 3, 'monitor'],
  ['stripe', 2, 'incident'],
  ['INC-1', 1, 'incident'],
  ['grace', 2, 'user'],
  ['redis', 1, 'monitor'],
  ['checkout availability', 2, 'slo'],
  ['payments primary', 1, 'schedule'],
  ['search api', 4, 'monitor'],
  ['storefront', 6, 'status_page'],
  ['error budget', 3, 'slo'],
  ['cart', 3, null],
  ['kafka', 0, null],
  ['billing v2', 0, null],
  ['terraform', 0, null],
  ['payments runbook', 0, null],
];

const logsUrl = (q: string) => `/logs?${new URLSearchParams({ q })}`;

/**
 * Favorites, recent pages and saved views for `owner`, plus a week of search analytics. Run it after
 * the rest of the workspace exists (it looks entities up by name). Never throws: a part that fails
 * is logged and skipped.
 */
export async function seedUxData(input: UxSeedInput): Promise<UxSeedResult> {
  const { ctx, api, owner: ada, log } = input;
  const user: SearchUser = { id: ada.id, role: 'owner', email: ada.email, name: ada.name };
  const done: UxSeedResult = { favorites: 0, recents: 0, views: 0, searches: 0 };

  const step = async (what: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (err) {
      log(`ux seed: ${what} skipped (${err instanceof Error ? err.message : String(err)})`);
    }
  };

  /** The best match of one type, as the palette would show it. */
  const find = async (type: string, q: string): Promise<Entry | null> => {
    const r = await runSearch(ctx, { q, user, types: [type], limit: 1, record: false });
    const hit = r.groups.find((g) => g.type === type)?.hits[0];
    return hit && hit.url.startsWith('/') ? { type, entityId: hit.id, title: hit.title, subtitle: hit.subtitle ?? '', url: hit.url } : null;
  };

  await step('favorites', async () => {
    const wanted: (Entry | null)[] = [
      await find('service', 'Checkout'),
      await find('monitor', 'Payments gateway'),
      await find('status_page', 'Acme'),
      await find('user', 'Grace'),
      { type: 'page', title: 'Payment errors', subtitle: 'Logs', url: logsUrl('service:payments status:error') },
    ];
    for (const e of wanted) {
      if (!e) continue;
      const r = await api<Json>('POST', '/search/favorites', e);
      if (r.created) done.favorites++;
    }
  });

  await step('recent pages', async () => {
    // Oldest first: the last one recorded is the most recent visit.
    const visits: (Entry | null)[] = [
      { type: 'page', title: 'Monitors', url: '/monitors' },
      await find('schedule', 'Payments primary'),
      await find('service', 'Payments'),
      { type: 'page', title: 'Logs', subtitle: 'service:checkout status:error', url: logsUrl('service:checkout status:error') },
      await find('monitor', 'Checkout API health'),
      await find('incident', 'Stripe'),
    ];
    for (const e of visits) {
      if (!e) continue;
      await api('POST', '/search/recent', e);
      done.recents++;
    }
  });

  await step('saved views', async () => {
    const existing = new Set(((await api<Json>('GET', '/search/views')).views as Json[]).map((v) => `${v.page}:${v.name}`));
    const views = [
      { name: 'Down monitors', page: 'monitors', url: '/monitors?status=down', visibility: 'org', description: 'Everything failing right now' },
      { name: 'Checkout monitors', page: 'monitors', url: '/monitors?q=checkout', visibility: 'teams', teams: ['platform'], description: 'Storefront, cart and order checks' },
      { name: 'Payment errors', page: 'logs', url: logsUrl('service:payments status:error'), visibility: 'org', description: 'Errors from the payments service' },
      { name: 'Slow checkout requests', page: 'logs', url: logsUrl('service:checkout @duration:>500ms'), visibility: 'private' },
    ];
    for (const v of views) {
      if (existing.has(`${v.page}:${v.name}`)) continue;
      await api('POST', '/search/views', v);
      done.views++;
    }
  });

  await step('search analytics', async () => {
    const [row] = (await ctx.db.select({ n: sql<number>`count(*)::int` }).from(searchQueries)) as { n: number }[];
    if ((row?.n ?? 0) > 0) return;
    const people = [...input.teammates, ada];
    const rnd = random(20_261_211);
    const pick = <T>(xs: T[]) => xs[Math.floor(rnd() * xs.length)]!;
    const rows: (typeof searchQueries.$inferInsert)[] = [];
    const now = Date.now();
    for (let day = 6; day >= 0; day--) {
      const count = 6 + Math.floor(rnd() * 10);
      for (let i = 0; i < count; i++) {
        const [q, results, clicked] = pick(SEARCHES);
        const who = pick(people);
        // Ada has not used the palette yet: that is the step left on her checklist.
        const source = who.id === ada.id ? 'page' : rnd() < 0.8 ? 'palette' : rnd() < 0.5 ? 'page' : 'api';
        rows.push({
          userId: who.id,
          q,
          scope: '',
          source,
          results,
          tookMs: Math.round((3 + rnd() * rnd() * 60) * 10) / 10,
          clickedType: clicked && rnd() < 0.85 ? clicked : null,
          createdAt: new Date(Math.min(now - 60_000, now - day * DAY - Math.floor(rnd() * DAY))),
        });
      }
    }
    await ctx.db.insert(searchQueries).values(rows);
    done.searches = rows.length;
  });

  return done;
}

export const seed: DemoSeed = async (kit) => {
  const { ada, grace, alan, katherine } = kit.story.people;
  const done = await seedUxData({ ctx: kit.ctx, api: kit.api, owner: ada, teammates: [grace, alan, katherine], log: kit.log });
  return {
    lines: [
      `Search:       ⌘K (Ctrl K) on any page; ${done.favorites} favorites, ${done.recents} recent pages and ${done.views} saved views for Ada,`,
      `              a week of search analytics (${kit.baseUrl}/search?tab=analytics) and a getting-started checklist on Overview`,
    ],
  };
};
