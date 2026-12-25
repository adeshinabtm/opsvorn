// Noise report: which sources and monitors page people the most, how much of it resolves on its own,
// what flaps and what wakes people up, with one-click suggestions (rules or service settings).
import crypto from 'node:crypto';
import { DateTime } from 'luxon';
import { and, desc, eq, gte, inArray, max } from 'drizzle-orm';
import { alertLogs, alerts, monitors, pagingAlertState, pagingRules, pagingServiceSettings, services } from '../db/schema';
import type { Ctx } from '../engine/context';
import { notFound } from '../lib/util';
import { alertSourceLabel } from '../shared/alertsource';
import type { NoiseReport, NoiseRow, NoiseSuggestion, RuleAction, RuleCondition, ServicePagingSettings, SupportHours } from '../shared/paging';
import { inWindow } from './conditions';
import { HEALTH_SOURCE } from './health';
import { invalidateRules } from './routing';

const DAY = 86_400_000;
const MAX_ROWS = 20_000;
const FLAP_MIN_ALERTS = 4;
const FLAP_MAX_OPEN_MIN = 15;
const BURST_WINDOW_MIN = 5;

interface Row {
  id: number;
  serviceId: string;
  monitorId: string | null;
  dedupKey: string;
  summary: string;
  severity: string;
  source: string;
  status: string;
  acknowledgedAt: Date | null;
  resolvedAt: Date | null;
  resolvedBy: string | null;
  dedupCount: number;
  createdAt: Date;
  meta: Record<string, unknown> | null;
  parentAlertId: number | null;
  suppressed: boolean | null;
  urgency: string | null;
}

const businessHours = (timezone: string): SupportHours => ({ timezone, days: [1, 2, 3, 4, 5], start: '08:00', end: '18:00' });
const median = (xs: number[]): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
};
const quantile = (xs: number[], q: number): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))]!;
};
const openMinutes = (r: Row) => (r.resolvedAt ? (r.resolvedAt.getTime() - r.createdAt.getTime()) / 60_000 : null);
const autoResolved = (r: Row) => r.status === 'resolved' && !r.resolvedBy && !r.acknowledgedAt;
const shortHash = (s: string) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 12);
const suppressedRow = (r: Row) => Boolean(r.suppressed) || Boolean((r.meta?.paging as { suppress?: string } | undefined)?.suppress);

function validZone(tz: string | undefined): string {
  return tz && DateTime.now().setZone(tz).isValid ? tz : 'UTC';
}

interface Bucket {
  row: NoiseRow;
  opens: number[];
}

function bucket(map: Map<string, Bucket>, key: string, init: () => Omit<NoiseRow, 'alerts' | 'events' | 'autoResolved' | 'acked' | 'afterHours' | 'lastAt'>): Bucket {
  let b = map.get(key);
  if (!b) {
    b = { row: { ...init(), alerts: 0, events: 0, autoResolved: 0, acked: 0, afterHours: 0, lastAt: new Date(0).toISOString() }, opens: [] };
    map.set(key, b);
  }
  return b;
}

function add(b: Bucket, r: Row, afterHours: boolean): void {
  b.row.alerts++;
  b.row.events += 1 + r.dedupCount;
  if (autoResolved(r)) b.row.autoResolved++;
  if (r.acknowledgedAt) b.row.acked++;
  if (afterHours) b.row.afterHours++;
  if (r.createdAt.toISOString() > b.row.lastAt) b.row.lastAt = r.createdAt.toISOString();
  const open = openMinutes(r);
  if (open !== null) b.opens.push(open);
}

const byAlerts = (a: NoiseRow, b: NoiseRow) => b.alerts - a.alerts || b.events - a.events;

/** Builds the report. `timezone` defines business hours for services without support hours. */
export async function noiseReport(ctx: Ctx, opts: { days?: number; timezone?: string; now?: Date } = {}): Promise<NoiseReport> {
  const days = Math.min(90, Math.max(1, Math.round(opts.days ?? 30)));
  const now = opts.now ?? new Date();
  const since = new Date(now.getTime() - days * DAY);
  const tz = validZone(opts.timezone);

  const list: Row[] = await ctx.db
    .select({
      id: alerts.id,
      serviceId: alerts.serviceId,
      monitorId: alerts.monitorId,
      dedupKey: alerts.dedupKey,
      summary: alerts.summary,
      severity: alerts.severity,
      source: alerts.source,
      status: alerts.status,
      acknowledgedAt: alerts.acknowledgedAt,
      resolvedAt: alerts.resolvedAt,
      resolvedBy: alerts.resolvedBy,
      dedupCount: alerts.dedupCount,
      createdAt: alerts.createdAt,
      meta: alerts.meta,
      parentAlertId: pagingAlertState.parentAlertId,
      suppressed: pagingAlertState.suppressed,
      urgency: pagingAlertState.urgency,
    })
    .from(alerts)
    .leftJoin(pagingAlertState, eq(pagingAlertState.alertId, alerts.id))
    .where(gte(alerts.createdAt, since))
    .orderBy(desc(alerts.id))
    .limit(MAX_ROWS);

  const serviceRows = await ctx.db.select({ id: services.id, name: services.name }).from(services);
  const serviceName = new Map(serviceRows.map((s) => [s.id, s.name]));
  const settingsRows = await ctx.db.select().from(pagingServiceSettings);
  const settingsOf = new Map(settingsRows.map((s) => [s.serviceId, s]));
  const hoursOf = (serviceId: string) => settingsOf.get(serviceId)?.supportHours ?? businessHours(tz);
  const monitorIds = [...new Set(list.map((r) => r.monitorId).filter((x): x is string => Boolean(x)))];
  const monitorName = new Map(
    monitorIds.length ? (await ctx.db.select({ id: monitors.id, name: monitors.name }).from(monitors).where(inArray(monitors.id, monitorIds))).map((m) => [m.id, m.name]) : [],
  );
  const paged = new Set(
    (
      await ctx.db
        .selectDistinct({ alertId: alertLogs.alertId })
        .from(alertLogs)
        .where(and(eq(alertLogs.event, 'escalated'), gte(alertLogs.createdAt, since)))
    ).map((r) => r.alertId),
  );

  const relevant = list.filter((r) => r.source !== HEALTH_SOURCE);
  const top = relevant.filter((r) => !r.parentAlertId && !suppressedRow(r));
  const grouped = relevant.filter((r) => r.parentAlertId).length;
  const suppressed = relevant.filter((r) => !r.parentAlertId && suppressedRow(r)).length;

  const sources = new Map<string, Bucket>();
  const mons = new Map<string, Bucket>();
  const keys = new Map<string, Bucket & { rows: Row[] }>();
  const afterHoursBy = new Map<string, { pages: number; total: number }>();
  const byHour = Array.from({ length: 24 }, (_, hour) => ({ hour, alerts: 0 }));
  const ackMinutes: number[] = [];
  let afterHoursPages = 0;

  for (const r of top) {
    const isAfter = !inWindow(r.createdAt, hoursOf(r.serviceId));
    const svc = serviceName.get(r.serviceId) ?? 'Deleted service';
    if (r.monitorId) {
      add(
        bucket(mons, r.monitorId, () => ({ key: r.monitorId!, label: monitorName.get(r.monitorId!) ?? 'Deleted monitor', serviceId: r.serviceId, serviceName: svc, source: r.source })),
        r,
        isAfter,
      );
    } else {
      add(bucket(sources, `${r.serviceId}|${r.source}`, () => ({ key: `${r.serviceId}|${r.source}`, label: alertSourceLabel(r.source), serviceId: r.serviceId, serviceName: svc, source: r.source })), r, isAfter);
    }
    const kk = `${r.serviceId}|${r.dedupKey}`;
    let kb = keys.get(kk);
    if (!kb) {
      const label = r.monitorId ? (monitorName.get(r.monitorId) ?? r.summary) : r.summary;
      const fresh = bucket(new Map(), kk, () => ({ key: r.dedupKey, label, serviceId: r.serviceId, serviceName: svc, source: r.source }));
      kb = { row: fresh.row, opens: fresh.opens, rows: [] };
      keys.set(kk, kb);
    }
    add(kb, r, isAfter);
    kb.rows.push(r);

    byHour[DateTime.fromJSDate(r.createdAt).setZone(tz).hour]!.alerts++;
    if (r.acknowledgedAt) ackMinutes.push((r.acknowledgedAt.getTime() - r.createdAt.getTime()) / 60_000);
    if (paged.has(r.id)) {
      const ah = afterHoursBy.get(r.serviceId) ?? { pages: 0, total: 0 };
      ah.total++;
      if (isAfter) {
        ah.pages++;
        afterHoursPages++;
      }
      afterHoursBy.set(r.serviceId, ah);
    }
  }

  const flapping = [...keys.values()]
    .filter((k) => k.row.alerts >= FLAP_MIN_ALERTS && (median(k.opens) ?? Infinity) <= FLAP_MAX_OPEN_MIN)
    .map((k) => ({ ...k.row, reopenCount: k.row.alerts - 1, medianOpenMinutes: round1(median(k.opens)) }))
    .sort(byAlerts);

  const report: NoiseReport = {
    days,
    timezone: tz,
    totals: {
      alerts: top.length,
      events: top.reduce((n, r) => n + 1 + r.dedupCount, 0),
      paged: top.filter((r) => paged.has(r.id)).length,
      autoResolvedPct: top.length ? Math.round((top.filter(autoResolved).length / top.length) * 100) : 0,
      afterHoursPages,
      flapping: flapping.length,
      medianAckMinutes: round1(median(ackMinutes)),
      grouped,
      suppressed,
    },
    sources: [...sources.values()].map((b) => b.row).sort(byAlerts).slice(0, 50),
    monitors: [...mons.values()].map((b) => b.row).sort(byAlerts).slice(0, 50),
    flapping: flapping.slice(0, 50),
    afterHours: [...afterHoursBy.entries()]
      .map(([serviceId, v]) => ({ serviceId, serviceName: serviceName.get(serviceId) ?? 'Deleted service', ...v }))
      .filter((x) => x.pages > 0)
      .sort((a, b) => b.pages - a.pages),
    byHour,
    suggestions: [],
  };
  const rules = await ctx.db
    .select({ serviceId: pagingRules.serviceId, matchMode: pagingRules.matchMode, conditions: pagingRules.conditions, actions: pagingRules.actions })
    .from(pagingRules)
    .where(eq(pagingRules.enabled, true));
  report.suggestions = suggest({ top, sources, keys, settingsOf, serviceName, paged, hoursOf, tz }).filter((s) => !s.rule || !rules.some((r) => covers(r, s.rule!)));
  return report;
}

type RuleShape = { serviceId: string | null; matchMode: string; conditions: RuleCondition[]; actions: RuleAction[] };
const sameCondition = (a: RuleCondition, b: RuleCondition) => a.field === b.field && a.op === b.op && JSON.stringify(a.value) === JSON.stringify(b.value);

/** An enabled rule already does what a suggested rule would: same scope (or global), same kind of action, and it matches at least the same alerts. */
function covers(rule: RuleShape, suggested: NonNullable<NoiseSuggestion['rule']>): boolean {
  if (rule.serviceId !== null && rule.serviceId !== suggested.serviceId) return false;
  if (!suggested.actions.every((a) => rule.actions.some((b) => b.type === a.type))) return false;
  const inSuggestion = (c: RuleCondition) => suggested.conditions.some((d) => sameCondition(c, d));
  if (!rule.conditions.length) return true;
  return rule.matchMode === 'any' ? rule.conditions.some(inSuggestion) : rule.conditions.every(inSuggestion);
}

function round1(v: number | null): number | null {
  return v === null ? null : Math.round(v * 10) / 10;
}

interface SuggestInput {
  top: Row[];
  sources: Map<string, Bucket>;
  keys: Map<string, Bucket & { rows: Row[] }>;
  settingsOf: Map<string, typeof pagingServiceSettings.$inferSelect>;
  serviceName: Map<string, string>;
  paged: Set<number>;
  hoursOf: (serviceId: string) => SupportHours;
  tz: string;
}

function suggest(x: SuggestInput): NoiseSuggestion[] {
  const out: NoiseSuggestion[] = [];
  const svc = (id: string) => x.serviceName.get(id) ?? 'this service';

  // 1. Sources whose alerts mostly fix themselves within minutes: wait before paging.
  for (const b of x.sources.values()) {
    const r = b.row;
    if (r.alerts < 5 || r.autoResolved / r.alerts < 0.6) continue;
    const p75 = quantile(b.opens, 0.75);
    if (p75 === null || p75 > 20) continue;
    const minutes = Math.min(30, Math.max(2, Math.ceil(p75)));
    const impact = b.opens.filter((m) => m <= minutes).length;
    out.push({
      id: `delay:${r.serviceId}:${shortHash(r.source)}`,
      kind: 'delay',
      title: `Wait ${minutes} min before paging for "${r.label}" alerts on ${r.serviceName}`,
      description: `${Math.round((r.autoResolved / r.alerts) * 100)}% of ${r.alerts} alerts from ${r.label} resolved on their own, most within ${minutes} minutes. A delay lets them clear before anyone is woken up; alerts still open after the delay page as usual.`,
      impact,
      serviceId: r.serviceId,
      rule: {
        name: `Delay ${r.label} alerts ${minutes} min`,
        serviceId: r.serviceId,
        conditions: [{ field: 'source', op: 'equals', value: r.source }],
        actions: [{ type: 'delay', minutes }],
      },
    });
  }

  // 2. Flapping keys: the same problem opening and closing again and again.
  for (const k of x.keys.values()) {
    const r = k.row;
    const med = median(k.opens);
    if (r.alerts < FLAP_MIN_ALERTS || med === null || med > FLAP_MAX_OPEN_MIN) continue;
    const minutes = Math.min(30, Math.max(3, Math.ceil((quantile(k.opens, 0.75) ?? med) + 1)));
    const condition: RuleCondition = { field: 'dedupKey', op: 'equals', value: r.key };
    out.push({
      id: `flap:${r.serviceId}:${shortHash(r.key)}`,
      kind: 'delay',
      title: `"${r.label.slice(0, 80)}" flapped ${r.alerts} times`,
      description: `It opened ${r.alerts} times and was usually resolved within ${Math.round(med)} min. Delaying pages by ${minutes} min stops the flapping from paging while a real outage still does.`,
      impact: k.opens.filter((m) => m <= minutes).length,
      serviceId: r.serviceId,
      rule: { name: `Delay flapping: ${r.label.slice(0, 60)}`, serviceId: r.serviceId, conditions: [condition], actions: [{ type: 'delay', minutes }] },
    });
  }

  // 3. Bursts of separate alerts on one service: group them into one page.
  const byService = new Map<string, Row[]>();
  for (const r of x.top) byService.set(r.serviceId, [...(byService.get(r.serviceId) ?? []), r]);
  for (const [serviceId, list] of byService) {
    const mode = x.settingsOf.get(serviceId)?.groupingMode ?? 'off';
    if (mode !== 'off') continue;
    const sorted = [...list].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    let folded = 0;
    let bursts = 0;
    let leader: Row | null = null;
    let inBurst = false;
    for (const r of sorted) {
      if (leader && r.createdAt.getTime() - leader.createdAt.getTime() <= BURST_WINDOW_MIN * 60_000) {
        folded++;
        if (!inBurst) bursts++;
        inBurst = true;
      } else {
        leader = r;
        inBurst = false;
      }
    }
    if (bursts < 3 || folded < 5) continue;
    out.push({
      id: `group:${serviceId}`,
      kind: 'grouping',
      title: `Group alert storms on ${svc(serviceId)}`,
      description: `${bursts} times, several alerts opened within ${BURST_WINDOW_MIN} minutes of each other (${folded} extra pages). Time-window grouping folds them into the first alert so on-call gets one page per incident.`,
      impact: folded,
      serviceId,
      grouping: { groupingMode: 'time', groupingWindowMinutes: 10 },
    });
  }

  // 4. Low-severity pages outside business hours: make urgency follow severity and business hours.
  for (const [serviceId, list] of byService) {
    const s = x.settingsOf.get(serviceId);
    if (s && (s.urgency !== 'high' || s.supportHours)) continue;
    const hours = x.hoursOf(serviceId);
    const night = list.filter((r) => x.paged.has(r.id) && (r.severity === 'warning' || r.severity === 'info') && !inWindow(r.createdAt, hours));
    if (night.length < 3) continue;
    const patch: Partial<ServicePagingSettings> = { urgency: 'severity', supportHours: businessHours(x.tz) };
    out.push({
      id: `urgency:${serviceId}`,
      kind: 'urgency',
      title: `Stop paging for warnings at night on ${svc(serviceId)}`,
      description: `${night.length} warning or info alerts paged someone outside business hours. With severity-based urgency and support hours (Mon–Fri 08:00–18:00 ${x.tz}), they notify quietly and page when business hours start if still open. Critical and high alerts keep paging immediately.`,
      impact: night.length,
      serviceId,
      grouping: patch,
    });
  }

  // 5. Info alerts nobody ever acknowledges: keep a record without paging.
  for (const b of x.sources.values()) {
    const r = b.row;
    const info = x.top.filter((a) => !a.monitorId && a.serviceId === r.serviceId && a.source === r.source && a.severity === 'info');
    if (info.length < 10 || info.some((a) => a.acknowledgedAt)) continue;
    out.push({
      id: `suppress:${r.serviceId}:${shortHash(r.source)}`,
      kind: 'suppress',
      title: `Record info alerts from "${r.label}" without paging`,
      description: `${info.length} info alerts from ${r.label} on ${r.serviceName} were never acknowledged. Suppressing them (record only) keeps them in the alert list and reports without notifying anyone.`,
      impact: info.length,
      serviceId: r.serviceId,
      rule: {
        name: `Record ${r.label} info alerts`,
        serviceId: r.serviceId,
        conditions: [
          { field: 'source', op: 'equals', value: r.source },
          { field: 'severity', op: 'equals', value: 'info' },
        ],
        actions: [{ type: 'suppress', mode: 'record' }],
      },
    });
  }

  return out.sort((a, b) => b.impact - a.impact).slice(0, 20);
}

/** Applies a suggestion by id: creates the rule or updates the service settings. */
export async function applySuggestion(
  ctx: Ctx,
  id: string,
  opts: { days?: number; timezone?: string; userId?: string | null },
): Promise<{ suggestion: NoiseSuggestion; ruleId?: string }> {
  const report = await noiseReport(ctx, opts);
  const s = report.suggestions.find((x) => x.id === id);
  if (!s) throw notFound('Suggestion');
  if (s.rule) {
    const [{ pos } = { pos: null }] = await ctx.db
      .select({ pos: max(pagingRules.position) })
      .from(pagingRules)
      .where(eq(pagingRules.serviceId, s.rule.serviceId ?? s.serviceId));
    const [rule] = await ctx.db
      .insert(pagingRules)
      .values({
        serviceId: s.rule.serviceId,
        name: s.rule.name.slice(0, 200),
        description: `From the noise report: ${s.title}`.slice(0, 1000),
        position: (pos ?? -1) + 1,
        matchMode: 'all',
        conditions: s.rule.conditions,
        actions: s.rule.actions,
        createdBy: opts.userId ?? null,
      })
      .returning({ id: pagingRules.id });
    invalidateRules(ctx);
    return { suggestion: s, ruleId: rule!.id };
  }
  if (s.grouping) {
    const patch = s.grouping;
    await ctx.db
      .insert(pagingServiceSettings)
      .values({
        serviceId: s.serviceId,
        groupingMode: patch.groupingMode ?? 'off',
        groupingWindowMinutes: patch.groupingWindowMinutes ?? 10,
        groupingFields: patch.groupingFields ?? [],
        urgency: patch.urgency ?? 'high',
        supportHours: patch.supportHours ?? null,
      })
      .onConflictDoUpdate({
        target: pagingServiceSettings.serviceId,
        set: {
          ...(patch.groupingMode ? { groupingMode: patch.groupingMode } : {}),
          ...(patch.groupingWindowMinutes ? { groupingWindowMinutes: patch.groupingWindowMinutes } : {}),
          ...(patch.urgency ? { urgency: patch.urgency } : {}),
          ...(patch.supportHours !== undefined ? { supportHours: patch.supportHours } : {}),
          updatedAt: new Date(),
        },
      });
  }
  return { suggestion: s };
}
