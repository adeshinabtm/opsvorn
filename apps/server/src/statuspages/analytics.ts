// Status page analytics: views, unique visitors, API and feed calls, subscription changes and referrers per day.
// Counters are buffered in memory and flushed in batches; visitors are counted with a salted daily hash.
import { and, eq, gte, lt, sql } from 'drizzle-orm';
import { statusPageDailyStats, statusPageVisitors } from '../db/schema';
import type { Ctx } from '../engine/context';
import { sha256 } from '../lib/crypto';
import { errorMessage } from '../lib/util';
import { dayOf } from './public';

export type AnalyticsKind = 'view' | 'api' | 'subscribe' | 'unsubscribe';

interface Bucket {
  pageId: string;
  day: string;
  views: number;
  apiCalls: number;
  subscribes: number;
  unsubscribes: number;
  referrers: Map<string, number>;
  visitors: Set<string>;
}

const MAX_REFERRERS = 50;
const MAX_VISITORS = 5_000;
const buffers = new WeakMap<Ctx, Map<string, Bucket>>();

function bucket(ctx: Ctx, pageId: string, day: string): Bucket {
  let map = buffers.get(ctx);
  if (!map) buffers.set(ctx, (map = new Map()));
  const key = `${pageId}|${day}`;
  let b = map.get(key);
  if (!b) map.set(key, (b = { pageId, day, views: 0, apiCalls: 0, subscribes: 0, unsubscribes: 0, referrers: new Map(), visitors: new Set() }));
  return b;
}

function referrerHost(referrer: string | undefined, selfHost: string | undefined): string | null {
  if (!referrer) return null;
  try {
    const host = new URL(referrer).hostname.toLowerCase();
    if (!host || host === selfHost?.toLowerCase().replace(/:\d+$/, '')) return null;
    return host.slice(0, 120);
  } catch {
    return null;
  }
}

export interface TrackInfo {
  ip?: string;
  userAgent?: string;
  referrer?: string;
  host?: string;
}

export function track(ctx: Ctx, pageId: string, kind: AnalyticsKind, info: TrackInfo = {}): void {
  const day = dayOf(Date.now());
  const b = bucket(ctx, pageId, day);
  if (kind === 'api') b.apiCalls++;
  else if (kind === 'subscribe') b.subscribes++;
  else if (kind === 'unsubscribe') b.unsubscribes++;
  else {
    b.views++;
    if (info.ip && b.visitors.size < MAX_VISITORS) b.visitors.add(sha256(`${day}|${info.ip}|${info.userAgent ?? ''}|${ctx.secret}`).slice(0, 16));
    const ref = referrerHost(info.referrer, info.host);
    if (ref && (b.referrers.has(ref) || b.referrers.size < MAX_REFERRERS)) b.referrers.set(ref, (b.referrers.get(ref) ?? 0) + 1);
  }
}

const mergedReferrers = sql`(
  select coalesce(jsonb_object_agg(k, n), '{}'::jsonb) from (
    select k, sum(v)::int as n from (
      select key as k, value::int as v from jsonb_each_text(${statusPageDailyStats.referrers})
      union all
      select key, value::int from jsonb_each_text(excluded.referrers)
    ) r group by k order by n desc limit ${MAX_REFERRERS}
  ) top
)`;

/** Writes buffered counters; returns how many page-days were written. */
export async function flushAnalytics(ctx: Ctx): Promise<number> {
  const map = buffers.get(ctx);
  if (!map?.size) return 0;
  const list = [...map.values()];
  map.clear();
  let written = 0;
  for (const b of list) {
    try {
      let visitors = 0;
      if (b.visitors.size) {
        const added = await ctx.db
          .insert(statusPageVisitors)
          .values([...b.visitors].map((visitor) => ({ statusPageId: b.pageId, day: b.day, visitor })))
          .onConflictDoNothing()
          .returning({ visitor: statusPageVisitors.visitor });
        visitors = added.length;
      }
      await ctx.db
        .insert(statusPageDailyStats)
        .values({
          statusPageId: b.pageId,
          day: b.day,
          views: b.views,
          visitors,
          apiCalls: b.apiCalls,
          subscribes: b.subscribes,
          unsubscribes: b.unsubscribes,
          referrers: Object.fromEntries(b.referrers),
        })
        .onConflictDoUpdate({
          target: [statusPageDailyStats.statusPageId, statusPageDailyStats.day],
          set: {
            views: sql`${statusPageDailyStats.views} + excluded.views`,
            visitors: sql`${statusPageDailyStats.visitors} + excluded.visitors`,
            apiCalls: sql`${statusPageDailyStats.apiCalls} + excluded.api_calls`,
            subscribes: sql`${statusPageDailyStats.subscribes} + excluded.subscribes`,
            unsubscribes: sql`${statusPageDailyStats.unsubscribes} + excluded.unsubscribes`,
            referrers: mergedReferrers,
          },
        });
      written++;
    } catch (err) {
      // Usually the page was deleted in the meantime.
      ctx.log.debug(`dropping status page analytics for ${b.pageId}: ${errorMessage(err)}`);
    }
  }
  return written;
}

export async function pruneAnalytics(ctx: Ctx): Promise<void> {
  const now = Date.now();
  await ctx.db.delete(statusPageVisitors).where(lt(statusPageVisitors.day, dayOf(now - 2 * 86_400_000)));
  await ctx.db.delete(statusPageDailyStats).where(lt(statusPageDailyStats.day, dayOf(now - 400 * 86_400_000)));
}

export interface AnalyticsDay {
  day: string;
  views: number;
  visitors: number;
  apiCalls: number;
  subscribes: number;
  unsubscribes: number;
}

export interface PageAnalytics {
  days: AnalyticsDay[];
  totals: Omit<AnalyticsDay, 'day'>;
  referrers: Array<{ host: string; views: number }>;
}

/** Daily counters for the last `days` days, including what is still buffered. */
export async function pageAnalytics(ctx: Ctx, pageId: string, days: number): Promise<PageAnalytics> {
  const n = Math.min(Math.max(Math.trunc(days) || 30, 1), 365);
  const now = Date.now();
  const first = dayOf(now - (n - 1) * 86_400_000);
  const stored = await ctx.db
    .select()
    .from(statusPageDailyStats)
    .where(and(eq(statusPageDailyStats.statusPageId, pageId), gte(statusPageDailyStats.day, first)));
  const byDay = new Map<string, AnalyticsDay>();
  const referrers = new Map<string, number>();
  const add = (day: string, d: Omit<AnalyticsDay, 'day'>, refs: Iterable<[string, number]>) => {
    const cur = byDay.get(day) ?? { day, views: 0, visitors: 0, apiCalls: 0, subscribes: 0, unsubscribes: 0 };
    cur.views += d.views;
    cur.visitors += d.visitors;
    cur.apiCalls += d.apiCalls;
    cur.subscribes += d.subscribes;
    cur.unsubscribes += d.unsubscribes;
    byDay.set(day, cur);
    for (const [host, v] of refs) referrers.set(host, (referrers.get(host) ?? 0) + Number(v));
  };
  for (const r of stored) add(r.day, r, Object.entries(r.referrers ?? {}));
  for (const b of buffers.get(ctx)?.values() ?? []) {
    // Buffered visitors may repeat stored ones; they are counted for real on the next flush.
    if (b.pageId === pageId && b.day >= first) add(b.day, { ...b, visitors: 0 }, b.referrers);
  }
  const list: AnalyticsDay[] = [];
  for (let i = n - 1; i >= 0; i--) {
    const day = dayOf(now - i * 86_400_000);
    list.push(byDay.get(day) ?? { day, views: 0, visitors: 0, apiCalls: 0, subscribes: 0, unsubscribes: 0 });
  }
  const totals = list.reduce(
    (t, d) => ({
      views: t.views + d.views,
      visitors: t.visitors + d.visitors,
      apiCalls: t.apiCalls + d.apiCalls,
      subscribes: t.subscribes + d.subscribes,
      unsubscribes: t.unsubscribes + d.unsubscribes,
    }),
    { views: 0, visitors: 0, apiCalls: 0, subscribes: 0, unsubscribes: 0 },
  );
  return {
    days: list,
    totals,
    referrers: [...referrers.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([host, views]) => ({ host, views })),
  };
}
