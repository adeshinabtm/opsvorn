// What a status page shows: components with 90-day bars, incidents, maintenance, history and response times.
import { and, desc, eq, gte, inArray, isNull, or, sql } from 'drizzle-orm';
import { rows as sqlRows } from '../api/helpers';
import { checkResults, incidents, maintenanceWindows, monitorDailyStats, monitors, statusPageEvents, statusPageMaintenance } from '../db/schema';
import type { Ctx } from '../engine/context';
import { publicIncidents } from '../engine/incidents';
import type {
  PublicComponent,
  PublicDayIncident,
  PublicHistoryPayload,
  PublicIncidentView,
  PublicMaintenanceView,
  PublicMetricsPayload,
  PublicState,
  PublicStatusPayload,
} from '../shared/statuspages';
import type { IncidentImpact, MonitorStatus } from '../shared/types';
import { externalBase, externalRows, externalState } from './external';
import { isInternal, pageAccess, pageLocale, pageOptions, pageSubscriptions, pageUrl, visibleComponents, type PageRow } from './pages';
import { componentState, impactState, worst } from './state';
import { occurrenceOf, windowComponents, windowDescription, windowTitle } from './windows';

export const DAYS = 90;
const DAY_MS = 86_400_000;
const RECENT_MS = 14 * DAY_MS;
const AUTO_HORIZON_MS = 14 * DAY_MS;
const LINKED_HORIZON_MS = 30 * DAY_MS;
const CACHE_MS = 15_000;
const HISTORY_PAGE = 20;

export type PublicCore = Omit<PublicStatusPayload, 'viewer'>;
type IncidentRow = typeof incidents.$inferSelect;

export const dayOf = (d: Date | number) => new Date(d).toISOString().slice(0, 10);

export function lastDays(now: Date, n = DAYS): string[] {
  const out: string[] = [];
  for (let d = n - 1; d >= 0; d--) out.push(dayOf(now.getTime() - d * DAY_MS));
  return out;
}

/** Which components a viewer sees; incidents and maintenance that only touch internal ones are hidden from the public. */
export class Audience {
  readonly internalIds: Set<string>;
  constructor(
    page: Pick<PageRow, 'components'>,
    readonly internal: boolean,
  ) {
    this.internalIds = new Set(page.components.filter(isInternal).map((c) => c.id));
  }
  shows(componentIds: string[]): boolean {
    return this.internal || !componentIds.length || componentIds.some((id) => !this.internalIds.has(id));
  }
  scope(componentIds: string[]): string[] {
    return this.internal ? componentIds : componentIds.filter((id) => !this.internalIds.has(id));
  }
}

type PublicIncident = Awaited<ReturnType<typeof publicIncidents>>[number];

const toView = (a: Audience, i: PublicIncident): PublicIncidentView => ({
  id: i.id,
  title: i.title,
  status: i.status,
  impact: i.impact,
  componentIds: a.scope(i.componentIds),
  createdAt: i.createdAt,
  updatedAt: i.updatedAt,
  resolvedAt: i.resolvedAt,
  updates: i.updates.map((u) => ({ id: u.id, status: u.status, message: u.message, createdAt: u.createdAt })),
});

export async function incidentViews(ctx: Ctx, a: Audience, list: IncidentRow[]): Promise<PublicIncidentView[]> {
  return (await publicIncidents(ctx, list)).map((i) => toView(a, i));
}

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

/** Maintenance in progress or coming up, and maintenance completed in the last 14 days. */
export async function pageMaintenance(
  ctx: Ctx,
  page: PageRow,
  a: Audience,
  now: Date,
): Promise<{ upcoming: PublicMaintenanceView[]; completed: PublicMaintenanceView[] }> {
  const links = await ctx.db.select().from(statusPageMaintenance).where(eq(statusPageMaintenance.statusPageId, page.id));
  const linkBy = new Map(links.map((l) => [l.maintenanceId, l]));
  const auto = pageOptions(page).autoMaintenance;
  const windows = auto
    ? await ctx.db.select().from(maintenanceWindows)
    : linkBy.size
      ? await ctx.db
          .select()
          .from(maintenanceWindows)
          .where(inArray(maintenanceWindows.id, [...linkBy.keys()]))
      : [];
  const upcoming: PublicMaintenanceView[] = [];
  const completed: PublicMaintenanceView[] = [];
  const seen = new Set<string>();
  const recent = now.getTime() - RECENT_MS;
  for (const w of windows) {
    const link = linkBy.get(w.id);
    const componentIds = windowComponents(page, w, link);
    if (!link && !componentIds.length) continue;
    if (!a.shows(componentIds)) continue;
    const base = { id: w.id, title: windowTitle(w, link), description: windowDescription(w, link), componentIds: a.scope(componentIds) };
    const occ = occurrenceOf(w, now, link ? LINKED_HORIZON_MS : AUTO_HORIZON_MS);
    if (occ) upcoming.push({ ...base, status: occ.status, startsAt: iso(occ.startsAt), endsAt: iso(occ.endsAt) });
    if (w.active && w.strategy === 'once' && w.startsAt && w.endsAt && w.endsAt.getTime() <= now.getTime() && w.endsAt.getTime() >= recent) {
      seen.add(`${w.id}:${w.startsAt.toISOString()}`);
      completed.push({ ...base, status: 'completed', startsAt: iso(w.startsAt), endsAt: iso(w.endsAt) });
    }
  }
  const done = await ctx.db
    .select()
    .from(statusPageEvents)
    .where(and(eq(statusPageEvents.statusPageId, page.id), eq(statusPageEvents.kind, 'maintenance.completed'), gte(statusPageEvents.createdAt, new Date(recent))))
    .orderBy(desc(statusPageEvents.createdAt))
    .limit(50);
  for (const e of done) {
    const key = `${e.maintenanceId}:${iso(e.startsAt)}`;
    if (seen.has(key) || !a.shows(e.componentIds)) continue;
    seen.add(key);
    completed.push({
      id: e.maintenanceId ?? e.id,
      title: e.title,
      description: e.message,
      status: 'completed',
      startsAt: iso(e.startsAt),
      endsAt: iso(e.endsAt ?? e.createdAt),
      componentIds: a.scope(e.componentIds),
    });
  }
  const at = (m: PublicMaintenanceView) => (m.startsAt ? Date.parse(m.startsAt) : 0);
  upcoming.sort((x, y) => (x.status === y.status ? at(x) - at(y) : x.status === 'in_progress' ? -1 : 1));
  completed.sort((x, y) => Date.parse(y.endsAt ?? '') - Date.parse(x.endsAt ?? ''));
  return { upcoming, completed };
}

async function buildCore(ctx: Ctx, page: PageRow, internal: boolean): Promise<PublicCore> {
  const now = new Date();
  const a = new Audience(page, internal);
  const options = pageOptions(page);
  const comps = visibleComponents(page, internal);
  const monitorIds = [...new Set(comps.flatMap((c) => c.monitorIds))];
  const days = lastDays(now);
  const [mons, stats, ext] = await Promise.all([
    monitorIds.length
      ? ctx.db.select({ id: monitors.id, status: monitors.status }).from(monitors).where(inArray(monitors.id, monitorIds))
      : Promise.resolve([]),
    monitorIds.length
      ? ctx.db
          .select()
          .from(monitorDailyStats)
          .where(and(inArray(monitorDailyStats.monitorId, monitorIds), gte(monitorDailyStats.day, days[0]!)))
      : Promise.resolve([]),
    externalRows(ctx, [...new Set(comps.map((c) => externalBase(c.external?.url)).filter((u): u is string => Boolean(u)))]),
  ]);
  const statusById = new Map(mons.map((m) => [m.id, m.status as MonitorStatus]));
  const statsBy = new Map<string, { total: number; up: number }>();
  for (const s of stats) statsBy.set(`${s.monitorId}:${s.day}`, { total: s.total, up: s.up });

  const since = new Date(now.getTime() - DAYS * DAY_MS);
  const list = (
    await ctx.db
      .select()
      .from(incidents)
      .where(and(eq(incidents.statusPageId, page.id), eq(incidents.private, false), or(isNull(incidents.resolvedAt), gte(incidents.resolvedAt, since))))
      .orderBy(desc(incidents.createdAt))
      .limit(500)
  ).filter((r) => a.shows(r.componentIds));
  const activeRows = list.filter((r) => !r.resolvedAt);
  const recentRows = list.filter((r) => r.resolvedAt && r.resolvedAt.getTime() >= now.getTime() - RECENT_MS).slice(0, 50);
  const views = await incidentViews(ctx, a, [...activeRows, ...recentRows]);
  const active = views.slice(0, activeRows.length);
  const recentIncidents = views.slice(activeRows.length);

  // Incident markers per day: an incident marks every day from its start to its resolution.
  const markers = new Map<string, Array<{ inc: PublicDayIncident; componentIds: string[] }>>();
  for (const r of list) {
    const end = (r.resolvedAt ?? now).getTime();
    let t = Math.max(r.createdAt.getTime(), since.getTime());
    t -= t % DAY_MS;
    for (let n = 0; t <= end && n <= DAYS; t += DAY_MS, n++) {
      const day = dayOf(t);
      let arr = markers.get(day);
      if (!arr) markers.set(day, (arr = []));
      arr.push({ inc: { id: r.id, title: r.publicTitle?.trim() || r.title, impact: r.impact as IncidentImpact }, componentIds: r.componentIds });
    }
  }

  const { upcoming, completed } = await pageMaintenance(ctx, page, a, now);
  const inMaintenance = new Set(upcoming.filter((m) => m.status === 'in_progress').flatMap((m) => m.componentIds));

  let pageUp = 0;
  let pageTotal = 0;
  for (const id of monitorIds) {
    for (const day of days) {
      const s = statsBy.get(`${id}:${day}`);
      if (s) {
        pageUp += s.up;
        pageTotal += s.total;
      }
    }
  }

  const components: PublicComponent[] = comps.map((c) => {
    const base = externalBase(c.external?.url);
    const extRow = base ? ext.get(base) : undefined;
    let state: PublicState;
    if (base) state = externalState(extRow, c.external?.componentName);
    else if (!c.monitorIds.length) state = 'operational';
    else state = componentState(c.monitorIds.map((id) => statusById.get(id)).filter((s): s is MonitorStatus => Boolean(s)));
    for (const inc of active) if (inc.componentIds.includes(c.id)) state = worst(state, impactState(inc.impact));
    if (inMaintenance.has(c.id)) state = worst(state, 'maintenance');
    let up = 0;
    let total = 0;
    const bars = days.map((day) => {
      let t = 0;
      let u = 0;
      for (const id of c.monitorIds) {
        const s = statsBy.get(`${id}:${day}`);
        if (s) {
          t += s.total;
          u += s.up;
        }
      }
      up += u;
      total += t;
      const dayIncidents = (markers.get(day) ?? []).filter((m) => !m.componentIds.length || m.componentIds.includes(c.id)).map((m) => m.inc);
      return options.showUptime
        ? { day, uptime: t ? (u / t) * 100 : null, downChecks: t - u, incidents: dayIncidents }
        : { day, uptime: null, downChecks: 0, incidents: dayIncidents };
    });
    return {
      id: c.id,
      name: c.name,
      description: c.description ?? '',
      group: c.group?.trim() ?? '',
      status: state,
      uptime: options.showUptime && total ? (up / total) * 100 : null,
      internal: isInternal(c),
      external: base ? { url: base, name: extRow?.name ?? null, checkedAt: iso(extRow?.checkedAt) } : null,
      hasMetrics: options.showResponseTime && c.monitorIds.length > 0,
      days: bars,
    };
  });

  let overall: PublicState = 'unknown';
  for (const c of components) if (c.status !== 'unknown') overall = worst(overall, c.status);
  for (const inc of active) overall = worst(overall, impactState(inc.impact));
  if (inMaintenance.size || upcoming.some((m) => m.status === 'in_progress' && !m.componentIds.length)) overall = worst(overall, 'maintenance');
  if (overall === 'unknown' && components.length) overall = 'operational';

  const subs = pageSubscriptions(page);
  return {
    slug: page.slug,
    title: page.title,
    description: page.description,
    footer: page.footer,
    url: pageUrl(ctx, page),
    overall,
    uptime: options.showUptime && pageTotal ? (pageUp / pageTotal) * 100 : null,
    components,
    activeIncidents: active,
    recentIncidents,
    maintenance: upcoming,
    completedMaintenance: completed,
    theme: page.theme,
    locale: pageLocale(page),
    strings: page.strings,
    subscriptions: { email: subs.email, sms: subs.sms, webhook: subs.webhook, slack: subs.slack, rss: subs.rss },
    options: { showUptime: options.showUptime, showResponseTime: options.showResponseTime },
    access: pageAccess(page),
    generatedAt: now.toISOString(),
  };
}

const caches = new WeakMap<Ctx, Map<string, { at: number; body: PublicCore; monitorIds: Set<string> }>>();

/** Forgets cached public payloads: one page's, or all of them. */
export function invalidatePublic(ctx: Ctx, pageId?: string): void {
  const cache = caches.get(ctx);
  if (!cache) return;
  if (!pageId) return cache.clear();
  cache.delete(`${pageId}:i`);
  cache.delete(`${pageId}:p`);
}

/** Forgets the cached payloads of pages that show a monitor, so its state changes show at once. */
export function invalidatePublicMonitor(ctx: Ctx, monitorId: string): void {
  const cache = caches.get(ctx);
  if (!cache) return;
  for (const [key, entry] of cache) if (entry.monitorIds.has(monitorId)) cache.delete(key);
}

/** The public payload without viewer details, cached for 15 seconds per page and audience. */
export async function publicCore(ctx: Ctx, page: PageRow, internal: boolean): Promise<PublicCore> {
  let cache = caches.get(ctx);
  if (!cache) caches.set(ctx, (cache = new Map()));
  const key = `${page.id}:${internal ? 'i' : 'p'}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.body;
  const body = await buildCore(ctx, page, internal);
  if (page.published) {
    cache.set(key, { at: Date.now(), body, monitorIds: new Set(visibleComponents(page, internal).flatMap((c) => c.monitorIds)) });
    if (cache.size > 1000) cache.delete(cache.keys().next().value!);
  }
  return body;
}

/** All public incidents of a page, newest first, 20 per page; completed maintenance comes with the first page. */
export async function publicHistory(ctx: Ctx, page: PageRow, internal: boolean, pageNum: number): Promise<PublicHistoryPayload> {
  const a = new Audience(page, internal);
  const all = (
    await ctx.db
      .select({ id: incidents.id, componentIds: incidents.componentIds })
      .from(incidents)
      .where(and(eq(incidents.statusPageId, page.id), eq(incidents.private, false)))
      .orderBy(desc(incidents.createdAt))
      .limit(5000)
  ).filter((r) => a.shows(r.componentIds));
  const slice = all.slice((pageNum - 1) * HISTORY_PAGE, pageNum * HISTORY_PAGE);
  const full = slice.length
    ? await ctx.db
        .select()
        .from(incidents)
        .where(
          inArray(
            incidents.id,
            slice.map((s) => s.id),
          ),
        )
        .orderBy(desc(incidents.createdAt))
    : [];
  let maintenance: PublicMaintenanceView[] = [];
  if (pageNum === 1) {
    const done = await ctx.db
      .select()
      .from(statusPageEvents)
      .where(and(eq(statusPageEvents.statusPageId, page.id), eq(statusPageEvents.kind, 'maintenance.completed')))
      .orderBy(desc(statusPageEvents.createdAt))
      .limit(100);
    maintenance = done
      .filter((e) => a.shows(e.componentIds))
      .map((e) => ({
        id: e.maintenanceId ?? e.id,
        title: e.title,
        description: e.message,
        status: 'completed' as const,
        startsAt: iso(e.startsAt),
        endsAt: iso(e.endsAt ?? e.createdAt),
        componentIds: a.scope(e.componentIds),
      }));
  }
  return { incidents: await incidentViews(ctx, a, full), maintenance, page: pageNum, hasMore: all.length > pageNum * HISTORY_PAGE };
}

export async function publicIncident(ctx: Ctx, page: PageRow, id: string, internal: boolean): Promise<PublicIncidentView | null> {
  const [row] = await ctx.db
    .select()
    .from(incidents)
    .where(and(eq(incidents.id, id), eq(incidents.statusPageId, page.id), eq(incidents.private, false)));
  const a = new Audience(page, internal);
  if (!row || !a.shows(row.componentIds)) return null;
  const [view] = await incidentViews(ctx, a, [row]);
  return view ?? null;
}

/** The most recent incidents a viewer may see, newest first (feeds and the incidents.json API). */
export async function latestIncidents(ctx: Ctx, page: PageRow, internal: boolean, limit = 50): Promise<PublicIncidentView[]> {
  const a = new Audience(page, internal);
  const list = (
    await ctx.db
      .select()
      .from(incidents)
      .where(and(eq(incidents.statusPageId, page.id), eq(incidents.private, false)))
      .orderBy(desc(incidents.createdAt))
      .limit(limit * 2)
  )
    .filter((r) => a.shows(r.componentIds))
    .slice(0, limit);
  return incidentViews(ctx, a, list);
}

export const METRIC_RANGES = ['24h', '7d', '30d', '90d'] as const;
export type MetricRange = (typeof METRIC_RANGES)[number];

/** Response times of a component's monitors: hourly for 24h/7d (successful checks), daily for 30d/90d. */
export async function publicMetrics(ctx: Ctx, page: PageRow, componentId: string, range: MetricRange, internal: boolean): Promise<PublicMetricsPayload | null> {
  const c = visibleComponents(page, internal).find((x) => x.id === componentId);
  if (!c || !c.monitorIds.length || !pageOptions(page).showResponseTime) return null;
  const now = Date.now();
  const points: PublicMetricsPayload['points'] = [];
  if (range === '24h' || range === '7d') {
    const hours = range === '24h' ? 24 : 168;
    const HOUR = 3_600_000;
    const first = Math.floor(now / HOUR) * HOUR - (hours - 1) * HOUR;
    const res = sqlRows<{ t: string; avg: number | null; max: number | null }>(
      await ctx.db.execute(sql`
        select to_char(date_trunc('hour', created_at at time zone 'UTC'), 'YYYY-MM-DD"T"HH24":00:00Z"') as t,
               avg(latency_ms)::float8 as avg, max(latency_ms)::int as max
        from check_results
        where ${inArray(checkResults.monitorId, c.monitorIds)} and created_at >= ${new Date(first).toISOString()}::timestamptz and status <> 'down'
        group by 1 order by 1`),
    );
    const byHour = new Map(res.map((r) => [Date.parse(r.t), r]));
    for (let i = 0; i < hours; i++) {
      const t = first + i * HOUR;
      const r = byHour.get(t);
      points.push({ t: new Date(t).toISOString(), avg: r?.avg == null ? null : Math.round(Number(r.avg)), max: r?.max == null ? null : Number(r.max) });
    }
  } else {
    const n = range === '30d' ? 30 : 90;
    const days = lastDays(new Date(now), n);
    const stats = await ctx.db
      .select()
      .from(monitorDailyStats)
      .where(and(inArray(monitorDailyStats.monitorId, c.monitorIds), gte(monitorDailyStats.day, days[0]!)));
    for (const day of days) {
      const rows = stats.filter((s) => s.day === day && s.total > 0);
      const total = rows.reduce((acc, s) => acc + s.total, 0);
      const sum = rows.reduce((acc, s) => acc + s.latencySum, 0);
      points.push({
        t: `${day}T00:00:00.000Z`,
        avg: total ? Math.round(sum / total) : null,
        max: rows.length ? Math.max(...rows.map((s) => s.latencyMax)) : null,
      });
    }
  }
  return { componentId, range, points };
}
