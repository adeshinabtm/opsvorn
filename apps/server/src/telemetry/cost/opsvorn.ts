// What observability costs: telemetry volumes received by Opsvorn priced with Opsvorn's own unit costs
// and with Datadog's list prices, plus the actual bill of Opsvorn's infrastructure when configured.
import { sql } from 'drizzle-orm';
import { rows } from '../../api/helpers';
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import {
  addDays,
  COST_DAY_MS,
  COST_PRICE_LABELS,
  type CostPriceBook,
  dayMs,
  dayOf,
  daysBetween,
  type OpsvornCostReport,
  type OpsvornServiceUsage,
  type OpsvornSourceUsage,
  type OpsvornUsageKind,
  type OpsvornUsageLine,
} from '../../shared/cost';
import { INTAKE_SOURCE_LABELS, type IntakeSource } from '../../shared/intake';
import { billableQuantity, usageProduct } from '../../shared/metering';
import type { TelemetryQuery } from '../../shared/query';
import { queryUsage, usageMeter } from '../intake/usage';
import { hourlyTotals } from '../metering/billing';
import { runTelemetryQuery } from '../query';
import { costBounds, dailyTotals } from './data';
import { loadCostSettings } from './settings';
import { num } from './sqlbase';

const GB = 1e9;
const HOUR_MS = 3_600_000;
/** Series of these metrics come from integrations or Opsvorn itself, not custom instrumentation. */
const STANDARD_METRIC_PREFIXES = [
  'system.',
  'process.',
  'docker.',
  'container.',
  'containerd.',
  'kubernetes.',
  'kubernetes_state.',
  'kube_',
  'ntp.',
  'datadog.',
  'trace.',
  'opsvorn.',
  'cost.',
  'synthetics.',
  'aws.',
  'gcp.',
  'azure.',
];
/** Monitor types that are not synthetic test runs (evaluations of telemetry, or pushed heartbeats). */
const NON_SYNTHETIC_TYPES = ['metric', 'log', 'apm', 'event', 'error_tracking', 'composite', 'heartbeat'];
/** Host counts look at the last week (a host-month is billed on concurrent hosts, not every host ever seen). */
const HOST_WINDOW_DAYS = 7;

interface Volumes {
  logBytes: number;
  logs: number;
  spanBytes: number;
  spans: number;
  apmHosts: number;
  customMetrics: number;
  infraHosts: number;
  rumSessions: number;
  replays: number | null;
  uptimeRuns: number;
  apiRuns: number;
  browserRuns: number;
}

interface KindSpec {
  kind: OpsvornUsageKind;
  label: string;
  unit: string;
  price: keyof CostPriceBook;
  /** Volume in the window, in units of `unit`. */
  volume: (v: Volumes) => number;
  /** Price units per volume unit (e.g. 1/1000 for "per 1,000 sessions"). */
  scale: number;
  /** Flows scale to a month; counts of hosts and series are already monthly. */
  flow: boolean;
}

const KINDS: KindSpec[] = [
  { kind: 'logs_ingested', label: 'Logs ingested', unit: 'GB', price: 'logsIngestedGb', volume: (v) => v.logBytes / GB, scale: 1, flow: true },
  { kind: 'logs_indexed', label: 'Logs indexed', unit: 'events', price: 'logsIndexedMillion', volume: (v) => v.logs, scale: 1e-6, flow: true },
  { kind: 'spans_ingested', label: 'Spans ingested', unit: 'GB', price: 'spansIngestedGb', volume: (v) => v.spanBytes / GB, scale: 1, flow: true },
  { kind: 'spans_indexed', label: 'Spans indexed', unit: 'spans', price: 'spansIndexedMillion', volume: (v) => v.spans, scale: 1e-6, flow: true },
  { kind: 'apm_hosts', label: 'APM hosts', unit: 'hosts', price: 'apmHostMonth', volume: (v) => v.apmHosts, scale: 1, flow: false },
  { kind: 'custom_metrics', label: 'Custom metrics', unit: 'series', price: 'customMetricMonth', volume: (v) => v.customMetrics, scale: 1, flow: false },
  { kind: 'infra_hosts', label: 'Infrastructure hosts', unit: 'hosts', price: 'infraHostMonth', volume: (v) => v.infraHosts, scale: 1, flow: false },
  { kind: 'rum_sessions', label: 'RUM sessions', unit: 'sessions', price: 'rumThousandSessions', volume: (v) => v.rumSessions, scale: 1e-3, flow: true },
  { kind: 'replays', label: 'Session replays', unit: 'replays', price: 'replayThousand', volume: (v) => v.replays ?? 0, scale: 1e-3, flow: true },
  { kind: 'uptime_checks', label: 'Uptime checks', unit: 'runs', price: 'uptimeTenThousand', volume: (v) => v.uptimeRuns, scale: 1e-4, flow: true },
  { kind: 'synthetics_api', label: 'API tests', unit: 'runs', price: 'syntheticsApiTenThousand', volume: (v) => v.apiRuns, scale: 1e-4, flow: true },
  { kind: 'synthetics_browser', label: 'Browser tests', unit: 'runs', price: 'syntheticsBrowserThousand', volume: (v) => v.browserRuns, scale: 1e-3, flow: true },
];

async function scalar(ctx: Ctx, query: ReturnType<typeof sql>): Promise<number> {
  const [r] = rows<{ n: unknown }>(await ctx.db.execute(query));
  return num(r?.n);
}

async function safe<T>(warnings: string[], what: string, fn: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    warnings.push(`${what} could not be read: ${errorMessage(err)}`);
    return fallback;
  }
}

const minDay = (a: string, b: string) => (a < b ? a : b);
const maxDay = (a: string, b: string) => (a > b ? a : b);

/** Count per service of a logs or spans query over the window, top 50. */
async function perService(ctx: Ctx, source: 'logs' | 'spans', fromMs: number, toMs: number): Promise<Map<string, number>> {
  const q: TelemetryQuery = { source, query: '', groupBy: ['service'], limit: 50 };
  const days = Math.ceil((toMs - fromMs) / COST_DAY_MS);
  const res = await runTelemetryQuery(ctx, q, { from: fromMs, to: toMs, step: COST_DAY_MS, maxPoints: days + 2 });
  const out = new Map<string, number>();
  for (const s of res.series) {
    const name = s.group.service || '(no service)';
    let total = 0;
    for (const [t, v] of s.points) if (v !== null && t >= fromMs) total += v;
    out.set(name, (out.get(name) ?? 0) + total);
  }
  return out;
}

const priceOf = (book: CostPriceBook, spec: KindSpec, volume: number) => volume * spec.scale * book[spec.price];

/** Observability volumes and their cost over the last `days` days (1–90). */
export async function opsvornCostReport(ctx: Ctx, opts: { days?: number; now?: number } = {}): Promise<OpsvornCostReport> {
  const days = Math.min(Math.max(Math.round(opts.days ?? 30), 1), 90);
  const now = opts.now ?? Date.now();
  const fromMs = now - days * COST_DAY_MS;
  const hostFromMs = now - Math.min(days, HOST_WINDOW_DAYS) * COST_DAY_MS;
  const warnings: string[] = [];
  const settings = await loadCostSettings(ctx);

  await usageMeter(ctx)
    .flush()
    .catch(() => undefined);
  const firstDay = dayOf(fromMs);
  const usage = await safe(warnings, 'Telemetry usage', () => queryUsage(ctx, dayMs(firstDay), now, COST_DAY_MS), []);
  const inWindow = usage.filter((u) => u.t + COST_DAY_MS > fromMs);
  // Telemetry that started arriving inside the window (a new install) is extrapolated from the days it covers.
  const firstHour = inWindow.length
    ? await safe(warnings, 'Telemetry usage', () => scalar(ctx, sql`select extract(epoch from min(hour)) * 1000 as n from telemetry_usage where hour >= ${new Date(fromMs - HOUR_MS)}`), 0)
    : 0;
  const observedDays = firstHour > 0 ? Math.min(days, Math.max(1, (now - Math.max(firstHour, fromMs)) / COST_DAY_MS)) : days;
  const monthly = 30 / observedDays;
  const sum = (signal: string, field: 'count' | 'bytes') => inWindow.filter((u) => u.signal === signal).reduce((a, u) => a + u[field], 0);

  const from = new Date(fromMs);
  const hostFrom = new Date(hostFromMs);
  const notLike = sql.join(
    STANDARD_METRIC_PREFIXES.map((p) => sql`name not like ${`${p}%`}`),
    sql` and `,
  );
  const nonSynthetic = sql.join(
    NON_SYNTHETIC_TYPES.map((t) => sql`${t}`),
    sql`, `,
  );
  // Hosts and series as Usage & metering bills them, so both pages show one quantity. Until the first
  // metered hour, count what was seen in the window.
  const metered = await safe(warnings, 'Metered hosts and series', () => hourlyTotals(ctx, fromMs, now), new Map<string, Map<number, number>>());
  const level = (product: string): number | null => {
    const hours = metered.get(product);
    if (!hours?.size) return null;
    const elapsed = Math.max(1, Math.round((now - Math.min(...hours.keys())) / HOUR_MS));
    return billableQuantity(usageProduct(product)!.aggregation, [...hours.values()], elapsed);
  };
  const levels = { customMetrics: level('custom_metrics'), infraHosts: level('infra_hosts'), apmHosts: level('apm_hosts') };
  const [customMetrics, infraHosts, apmHosts, rumSessions, checks] = await Promise.all([
    levels.customMetrics ??
      safe(warnings, 'Custom metrics', () => scalar(ctx, sql`select count(*)::int as n from metric_series where last_seen_at >= ${from} and ${notLike}`), 0),
    levels.infraHosts ?? safe(warnings, 'Hosts', () => scalar(ctx, sql`select count(*)::int as n from hosts where last_seen_at >= ${hostFrom}`), 0),
    levels.apmHosts ?? safe(
      warnings,
      'APM hosts',
      () => scalar(ctx, sql`select count(distinct host)::int as n from spans where start_time >= ${hostFrom} and host is not null and host <> ''`),
      0,
    ),
    safe(warnings, 'RUM sessions', () => scalar(ctx, sql`select count(*)::int as n from rum_sessions where started_at >= ${from} and not synthetic`), 0),
    safe(
      warnings,
      'Synthetic test runs',
      async () =>
        rows<{ kind: string; n: number }>(
          await ctx.db.execute(sql`
            select case when m.type like '%browser%' then 'browser' when m.type = 'api' then 'api' else 'uptime' end as kind, count(*)::int as n
            from check_results r join monitors m on m.id = r.monitor_id
            where r.created_at >= ${from} and m.type not in (${nonSynthetic})
            group by 1`),
        ),
      [] as { kind: string; n: number }[],
    ),
  ]);

  const runs = (kind: string) => checks.filter((c) => c.kind === kind).reduce((a, c) => a + c.n, 0);
  const book = settings.datadogPrices;
  const v: Volumes = {
    logBytes: sum('logs', 'bytes'),
    logs: sum('logs', 'count'),
    spanBytes: sum('spans', 'bytes'),
    spans: sum('spans', 'count'),
    apmHosts,
    customMetrics,
    infraHosts,
    rumSessions,
    replays: null,
    uptimeRuns: runs('uptime'),
    apiRuns: runs('api'),
    browserRuns: runs('browser'),
  };

  const lines: OpsvornUsageLine[] = KINDS.map((spec) => {
    const volume = spec.volume(v);
    const monthlyVolume = spec.flow ? volume * monthly : volume;
    const line: OpsvornUsageLine = {
      kind: spec.kind,
      label: spec.label,
      volume,
      unit: spec.unit,
      monthlyVolume,
      price: spec.price,
      opsvorn: 0,
      datadog: priceOf(book, spec, monthlyVolume),
    };
    if (spec.kind === 'replays') line.note = 'Replay volume is not metered by this build';
    if (spec.kind === 'apm_hosts' || spec.kind === 'infra_hosts') {
      line.note = levels[spec.kind === 'apm_hosts' ? 'apmHosts' : 'infraHosts'] === null ? `Distinct hosts in the last ${Math.min(days, HOST_WINDOW_DAYS)} days` : '99th percentile hour, as billed';
    }
    if (spec.kind === 'custom_metrics') {
      line.note = `${levels.customMetrics === null ? 'Series seen in the window' : 'Average active series per hour, as billed'}; integration and system metrics are free`;
    }
    if (spec.kind === 'spans_indexed') line.note = 'Opsvorn keeps every span searchable; the comparison prices them all as indexed';
    return line;
  });
  const datadogMonthly = lines.reduce((a, l) => a + l.datadog, 0);

  // Opsvorn's own machines from the bills: the run rate of the last 30 billed days, plus the bill of
  // each billed day in the window for the daily chart.
  const infra = Object.keys(settings.opsvornInfraFilter).length
    ? await safe(
        warnings,
        'Opsvorn infrastructure cost',
        async () => {
          const { first, last } = await costBounds(ctx);
          if (!first || !last) return null;
          const runFrom = maxDay(first, addDays(last, -29));
          const from = maxDay(first, minDay(runFrom, firstDay));
          const totals = await dailyTotals(ctx, { from, to: last, filter: settings.opsvornInfraFilter });
          const run = [...totals].reduce((a, [day, cost]) => (day >= runFrom ? a + cost : a), 0);
          return { monthly: (run * 30) / (daysBetween(runFrom, last) + 1), from, to: last, totals };
        },
        null,
      )
    : null;
  const opsvornMonthly = infra?.monthly ?? settings.opsvornMonthlyCost;
  const share = opsvornMonthly !== null && datadogMonthly > 0 ? opsvornMonthly / datadogMonthly : 0;
  for (const l of lines) l.opsvorn = l.datadog * share;

  // Per service: each service's share of the stored logs and spans, applied to the metered
  // volume (the stores may keep less than the window, or the meter may have started later).
  const [logsBy, spansBy] = await Promise.all([
    safe(warnings, 'Logs per service', () => perService(ctx, 'logs', dayMs(firstDay), now), new Map<string, number>()),
    safe(warnings, 'Spans per service', () => perService(ctx, 'spans', dayMs(firstDay), now), new Map<string, number>()),
  ]);
  const logTotal = [...logsBy.values()].reduce((a, b) => a + b, 0);
  const spanTotal = [...spansBy.values()].reduce((a, b) => a + b, 0);
  const servicesUsage: OpsvornServiceUsage[] = [...new Set([...logsBy.keys(), ...spansBy.keys()])]
    .map((service) => {
      const logShare = logTotal ? (logsBy.get(service) ?? 0) / logTotal : 0;
      const spanShare = spanTotal ? (spansBy.get(service) ?? 0) / spanTotal : 0;
      const logs = Math.round(Math.max(v.logs, logTotal) * logShare);
      const spans = Math.round(Math.max(v.spans, spanTotal) * spanShare);
      const logBytes = v.logBytes * logShare;
      const spanBytes = v.spanBytes * spanShare;
      const datadog =
        ((logBytes / GB) * book.logsIngestedGb + (logs / 1e6) * book.logsIndexedMillion + (spanBytes / GB) * book.spansIngestedGb + (spans / 1e6) * book.spansIndexedMillion) *
        monthly;
      return { service, logs, logBytes, spans, spanBytes, opsvorn: datadog * share, datadog };
    })
    .sort((a, b) => b.datadog - a.datadog)
    .slice(0, 25);

  const bySource = new Map<string, OpsvornSourceUsage>();
  for (const u of inWindow) {
    const key = `${u.source}|${u.signal}`;
    const cur = bySource.get(key) ?? {
      source: u.source,
      label: INTAKE_SOURCE_LABELS[u.source as IntakeSource] ?? u.source,
      signal: u.signal,
      count: 0,
      bytes: 0,
      rejected: 0,
    };
    cur.count += u.count;
    cur.bytes += u.bytes;
    cur.rejected += u.rejected;
    bySource.set(key, cur);
  }
  const sources = [...bySource.values()].sort((a, b) => b.bytes - a.bytes);

  // Daily: flows priced per day; hosts and series spread evenly.
  const fixedDatadog = lines.filter((l) => !KINDS.find((k) => k.kind === l.kind)!.flow).reduce((a, l) => a + l.datadog, 0) / 30;
  const otherFlows =
    KINDS.filter((k) => k.flow && !k.kind.startsWith('logs') && !k.kind.startsWith('spans')).reduce((a, k) => a + priceOf(book, k, k.volume(v)), 0) / observedDays;
  const dayMap = new Map<string, { logs: number; logBytes: number; spans: number; spanBytes: number; bytes: number }>();
  for (const u of usage) {
    const day = dayOf(u.t);
    const d = dayMap.get(day) ?? { logs: 0, logBytes: 0, spans: 0, spanBytes: 0, bytes: 0 };
    d.bytes += u.bytes;
    if (u.signal === 'logs') {
      d.logs += u.count;
      d.logBytes += u.bytes;
    } else if (u.signal === 'spans') {
      d.spans += u.count;
      d.spanBytes += u.bytes;
    }
    dayMap.set(day, d);
  }
  const daily: OpsvornCostReport['daily'] = [];
  for (let day = firstDay; day <= dayOf(now); day = addDays(day, 1)) {
    const d = dayMap.get(day) ?? { logs: 0, logBytes: 0, spans: 0, spanBytes: 0, bytes: 0 };
    const flows =
      (d.logBytes / GB) * book.logsIngestedGb + (d.logs / 1e6) * book.logsIndexedMillion + (d.spanBytes / GB) * book.spansIngestedGb + (d.spans / 1e6) * book.spansIndexedMillion;
    daily.push({
      day,
      opsvorn: infra && day >= infra.from && day <= infra.to ? (infra.totals.get(day) ?? 0) : (opsvornMonthly ?? 0) / 30,
      datadog: flows + fixedDatadog + otherFlows,
      bytes: d.bytes,
    });
  }
  if (!usage.length) warnings.push('No telemetry was received in the window');

  return {
    from: firstDay,
    to: dayOf(now),
    days,
    observedDays,
    lines,
    opsvornMonthly,
    datadogMonthly,
    opsvornSource: infra ? 'bills' : settings.opsvornMonthlyCost !== null ? 'settings' : null,
    savingsMonthly: opsvornMonthly === null ? null : datadogMonthly - opsvornMonthly,
    services: servicesUsage,
    sources,
    daily,
    warnings,
  };
}

/** Labels of the price book fields, re-exported for the API's validation. */
export const PRICE_KEYS = Object.keys(COST_PRICE_LABELS) as (keyof CostPriceBook)[];
