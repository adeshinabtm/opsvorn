// The overview page: volume, active people, top events and pages, and what is set up.
import { sql } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { DAY_MS, num, query, tsParam } from './sqlutil';
import type { AnalyticsOverview } from './types';

const DAYS = 30;

export async function overview(ctx: Pick<Ctx, 'db'>, now = Date.now()): Promise<AnalyticsOverview> {
  const today = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate());
  const first = today - (DAYS - 1) * DAY_MS;
  const [vol] = await query<{ cur: unknown; prev: unknown }>(
    ctx,
    sql`select count(*) filter (where ts >= ${tsParam(now - DAY_MS)}) as cur, count(*) filter (where ts < ${tsParam(now - DAY_MS)}) as prev
        from analytics_events where ts >= ${tsParam(now - 2 * DAY_MS)} and ts < ${tsParam(now + 60_000)}`,
  );
  // A person's last_seen is their latest event, so "active in the period" needs no event scan.
  const [people] = await query<Record<string, unknown>>(
    ctx,
    sql`select count(*) as total,
          count(*) filter (where last_seen >= ${tsParam(now - DAY_MS)}) as dau,
          count(*) filter (where last_seen >= ${tsParam(now - 7 * DAY_MS)}) as wau,
          count(*) filter (where last_seen >= ${tsParam(now - 30 * DAY_MS)}) as mau,
          count(*) filter (where last_seen >= ${tsParam(now - 30 * DAY_MS)} and identified) as identified
        from analytics_users`,
  );
  // Grouping by day and person first (a hash aggregate) costs about 40% less than count(distinct), which sorts.
  const daily = await query<{ day: unknown; events: unknown; users: unknown }>(
    ctx,
    sql`select day, sum(n) as events, count(*) as users from (
          select (extract(epoch from date_trunc('day', ts at time zone 'UTC')) * 1000)::float8 as day, person_id, count(*) as n
          from analytics_events where ts >= ${tsParam(first)} and ts < ${tsParam(now + 60_000)} group by 1, 2
        ) d group by day order by day`,
  );
  const byDay = new Map(daily.map((d) => [num(d.day), d]));
  const days: AnalyticsOverview['daily'] = [];
  for (let d = first; d <= today; d += DAY_MS) {
    const r = byDay.get(d);
    days.push({ day: d, events: num(r?.events), users: num(r?.users) });
  }
  const topEvents = await query<{ name: string; n: unknown }>(
    ctx,
    sql`select name, sum(count) as n from analytics_event_daily where day >= ${new Date(today - 6 * DAY_MS).toISOString().slice(0, 10)}
        group by name order by n desc, name limit 10`,
  );
  const topPages = await query<{ page: string; n: unknown }>(
    ctx,
    sql`select page, count(*) as n from analytics_events where name = '$pageview' and ts >= ${tsParam(now - 7 * DAY_MS)} and page is not null
        group by page order by n desc, page limit 10`,
  );
  const [setup] = await query<{ sources: unknown; monitors: unknown; alerting: unknown }>(
    ctx,
    sql`select (select count(*) from analytics_sources) as sources, (select count(*) from analytics_monitors) as monitors,
          (select count(*) from analytics_monitors where state = 'alert' and enabled) as alerting`,
  );
  const mau = num(people?.mau);
  return {
    events24h: num(vol?.cur),
    eventsPrev24h: num(vol?.prev),
    dau: num(people?.dau),
    wau: num(people?.wau),
    mau,
    identifiedShare: mau ? num(people?.identified) / mau : 0,
    people: num(people?.total),
    daily: days,
    topEvents: topEvents.map((t) => ({ name: t.name, count: num(t.n) })),
    topPages: topPages.map((p) => ({ page: p.page, count: num(p.n) })),
    sources: num(setup?.sources),
    monitors: { total: num(setup?.monitors), alerting: num(setup?.alerting) },
  };
}
