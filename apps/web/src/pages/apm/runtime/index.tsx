import { useQuery } from '@tanstack/react-query';
import { Cpu, ExternalLink, ListTree } from 'lucide-react';
import { useMemo, type ReactNode } from 'react';
import { Link } from 'react-router';
import type { MetricCatalogEntry, MetricQueryRequest, MetricSeries } from '@shared/metrics';
import { formatTagValue } from '@shared/metrics-query';
import { EmptyState, ErrorState, LoadingState } from '../../../components/data';
import { Toggle } from '../../../components/form';
import type { TimeRangeState } from '../../../components/timerange';
import { TimeseriesChart, type TimeseriesType } from '../../../components/timeseries';
import { ButtonLink, Card } from '../../../components/ui';
import { relativeTime } from '../../../lib/format';
import { metricsApi, useMetricQuery } from '../../metrics/api';
import { commonUnit, useChartScale } from '../../metrics/parts';
import { useParam } from '../util';

// ---------------------------------------------------------------- chart sets

/** One line on a chart, or one line per value of `by`. */
export interface RuntimeSeriesDef {
  metric: string;
  /** Space aggregator: avg, sum, min, max, count, or a percentile such as p99 (distributions). */
  agg: string;
  /** Legend label; grouped lines add their tag values. */
  label: string;
  /** Tag key to split the line by, e.g. heap_space. */
  by?: string;
}

export interface RuntimeChartDef {
  id: string;
  title: string;
  /** Unit of the values ("By", "ns", "%", "fraction", "s"…); empty for plain numbers. */
  unit?: string;
  series: RuntimeSeriesDef[];
  description?: string;
  type?: TimeseriesType;
  stacked?: boolean;
}

/**
 * A curated chart set: the default export of each `langs/*.ts` file, a plain object literal with no
 * imports so each SDK can add its language independently.
 */
export interface RuntimeLanguageDef {
  /** `telemetry.sdk.language` of the services it applies to, e.g. "nodejs" or "python". */
  language: string;
  /** Other language names reported for the same runtime (e.g. "javascript" by dd-trace). */
  aliases?: string[];
  title: string;
  charts: RuntimeChartDef[];
  /** Get started guide (`/data-sources?source=<guide>`) for the empty state. */
  guide?: string;
}

function isLanguageDef(v: unknown): v is RuntimeLanguageDef {
  const d = v as Partial<RuntimeLanguageDef> | null;
  return (
    !!d &&
    typeof d.language === 'string' &&
    typeof d.title === 'string' &&
    Array.isArray(d.charts) &&
    d.charts.every((c) => !!c && typeof c.id === 'string' && Array.isArray(c.series) && c.series.every((s) => typeof s?.metric === 'string' && typeof s.agg === 'string'))
  );
}

const modules = import.meta.glob<{ default: unknown }>('./langs/*.ts', { eager: true });

export const RUNTIME_LANGUAGES: RuntimeLanguageDef[] = Object.values(modules)
  .map((m) => m.default)
  .filter(isLanguageDef);

const metricsOf = (def: RuntimeLanguageDef) => def.charts.flatMap((c) => c.series.map((s) => s.metric));

function isFor(def: RuntimeLanguageDef, language: string | null | undefined): boolean {
  const lang = language?.toLowerCase();
  return !!lang && (def.language.toLowerCase() === lang || !!def.aliases?.some((a) => a.toLowerCase() === lang));
}

/**
 * The curated chart set for a service: the one for its SDK language, else one whose metrics it reports.
 * A set only applies when the service reports at least one of its metrics.
 */
export function pickRuntimeLanguage(language: string | null | undefined, reported: readonly string[], defs = RUNTIME_LANGUAGES): RuntimeLanguageDef | null {
  const names = new Set(reported);
  const usable = defs.filter((d) => metricsOf(d).some((m) => names.has(m)));
  return usable.find((d) => isFor(d, language)) ?? usable[0] ?? null;
}

const MAX_GENERIC_CHARTS = 24;

/** One chart per reported runtime metric, for languages without a curated set. */
function genericCharts(entries: MetricCatalogEntry[]): RuntimeChartDef[] {
  return entries.slice(0, MAX_GENERIC_CHARTS).map((e) => ({
    id: e.name,
    title: e.name,
    description: e.description ?? undefined,
    series:
      e.type === 'distribution'
        ? [
            { metric: e.name, agg: 'p50', label: 'p50' },
            { metric: e.name, agg: 'p99', label: 'p99' },
          ]
        : [{ metric: e.name, agg: e.type === 'count' ? 'sum' : 'avg', label: e.type === 'count' ? 'sum' : 'avg' }],
  }));
}

// ---------------------------------------------------------------- queries

// The SDKs report runtime metrics every 10 seconds: finer buckets would leave gaps between points.
const MIN_STEP_MS = 20_000;
const QUERY_NAMES = 'abcdefghij';

interface ChartQuery {
  name: string;
  query: string;
  label: string;
}

/** `{service:…,env:…,version:…}` contents for the selected service, env and version. */
export function runtimeTagFilter(service: string, env: string, version: string): string {
  const parts = [`service:${formatTagValue(service)}`];
  if (env) parts.push(`env:${formatTagValue(env)}`);
  if (version) parts.push(`version:${formatTagValue(version)}`);
  return parts.join(',');
}

export function chartQueries(chart: RuntimeChartDef, filter: string, splitByHost: boolean): ChartQuery[] {
  return chart.series.slice(0, QUERY_NAMES.length).map((s, i) => {
    const keys = [...(s.by ? [s.by] : []), ...(splitByHost ? ['host'] : [])];
    return { name: QUERY_NAMES[i]!, query: `${s.agg}:${s.metric}{${filter}}${keys.length ? ` by {${keys.join(',')}}` : ''}`, label: s.label };
  });
}

function seriesLabel(s: MetricSeries, queries: ChartQuery[]): string {
  const label = queries.find((q) => q.name === s.query)?.label ?? '';
  const group = Object.values(s.group).filter(Boolean).join(' · ');
  if (!group) return label || s.label;
  return label ? `${label} · ${group}` : group;
}

/** Opens a chart's queries in the metrics explorer with the same time range and display. */
function explorerHref(queries: ChartQuery[], range: TimeRangeState, type: TimeseriesType, stacked: boolean): string {
  const p = new URLSearchParams();
  for (const q of queries) p.append('q', queries.length === 1 ? q.query : `${q.name}=${q.query}`);
  if (type !== 'line') p.set('viz', type);
  if (stacked) p.set('stack', '1');
  if (range.preset) p.set('t', range.preset);
  else {
    p.set('from', String(Math.round(range.from)));
    p.set('to', String(Math.round(range.to)));
  }
  return `/metrics?${p}`;
}

// ---------------------------------------------------------------- charts

function RuntimeChart({ chart, queries, range, syncId }: { chart: RuntimeChartDef; queries: ChartQuery[]; range: TimeRangeState; syncId: string }) {
  const type = chart.type ?? 'line';
  const stacked = chart.stacked ?? false;
  const step = Math.max(range.step(), MIN_STEP_MS);
  const request = useMemo<MetricQueryRequest>(
    () => ({ queries: Object.fromEntries(queries.map((q) => [q.name, q.query])), from: range.from, to: range.to, step }),
    [queries, range.from, range.to, step],
  );
  const result = useMetricQuery(request);
  // A query with no matching data answers with one all-null series: treat that as no data.
  const raw = useMemo(() => (result.data?.series ?? []).filter((s) => !s.band && s.points.some((p) => p[1] !== null)), [result.data]);
  const unit = chart.unit === undefined ? commonUnit(raw) : chart.unit || null;
  const labelled = useMemo(() => raw.map((s) => ({ key: s.id, label: seriesLabel(s, queries), points: s.points })), [raw, queries]);
  const { series, format } = useChartScale(labelled, unit, stacked);

  return (
    <Card className="min-w-0">
      <div className="flex items-start justify-between gap-2 px-4 pt-3">
        <div className="min-w-0">
          <h3 className="truncate text-[13px] font-semibold text-zinc-100" title={chart.title}>
            {chart.title}
          </h3>
          {chart.description && (
            <p className="mt-0.5 truncate text-[11px] text-zinc-500" title={chart.description}>
              {chart.description}
            </p>
          )}
        </div>
        <Link
          to={explorerHref(queries, range, type, stacked)}
          className="focus-ring inline-flex shrink-0 items-center gap-1 rounded px-1 text-[11px] text-zinc-500 transition-colors hover:text-zinc-200"
          title="Open in the metrics explorer"
        >
          Explore
          <ExternalLink className="size-3" />
        </Link>
      </div>
      <div className="px-2 pt-1 pb-2">
        {result.error && !result.data ? (
          <ErrorState error={result.error} onRetry={() => void result.refetch()} />
        ) : (
          <TimeseriesChart
            series={series}
            type={type}
            stacked={stacked}
            height={190}
            from={range.from}
            to={range.to}
            format={format}
            onZoom={range.setAbsolute}
            loading={result.isLoading}
            emptyLabel="No data in this time range"
            syncId={syncId}
          />
        )}
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------- tab

/** The metrics catalog refreshes a series' lastSeen at most every 5 minutes, so anything more recent means "reporting now". */
const REPORTING_WINDOW_MS = 7 * 60_000;

/** Runtime metrics (CPU, memory, event loop, GC…) that the service's SDK reports, on the APM service page. */
export function RuntimeTab({
  service,
  env,
  version,
  language,
  range,
}: {
  service: string;
  env: string;
  version: string;
  /** `telemetry.sdk.language` from the service's spans. */
  language: string | null | undefined;
  range: TimeRangeState;
}) {
  const [split, setSplit] = useParam('split');
  const splitByHost = split === 'host';
  const filter = runtimeTagFilter(service, env, version);
  const catalog = useQuery({
    queryKey: ['apm', 'runtime-metrics', filter],
    queryFn: () => metricsApi.catalog({ q: 'runtime.*', tag: filter, limit: 200 }),
    staleTime: 30_000,
  });
  const entries = useMemo(() => catalog.data?.metrics ?? [], [catalog.data]);
  const def = useMemo(() => pickRuntimeLanguage(language, entries.map((e) => e.name)), [language, entries]);
  const charts = useMemo(() => (def ? def.charts : genericCharts(entries)), [def, entries]);

  if (catalog.isLoading) return <LoadingState />;
  if (catalog.error) return <ErrorState error={catalog.error} onRetry={() => void catalog.refetch()} />;
  if (!entries.length) return <NoRuntimeMetrics service={service} env={env} version={version} language={language} />;

  const used = new Set(def ? metricsOf(def) : charts.map((c) => c.id));
  const shown = entries.filter((e) => used.has(e.name));
  const hosts = Math.max(0, ...shown.map((e) => e.hosts));
  const lastSeen = shown.reduce<string | null>((max, e) => (e.lastSeen && (!max || e.lastSeen > max) ? e.lastSeen : max), null);
  const summaryHref = `/metrics/summary?${new URLSearchParams({ q: 'runtime.*', tag: filter })}`;
  const hidden = def ? 0 : entries.length - charts.length;

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-zinc-400">
          <span className="font-medium text-zinc-200">{def ? `${def.title} runtime` : 'Runtime metrics'}</span>
          {hosts > 0 && (
            <>
              <span aria-hidden>·</span>
              <span>{hosts === 1 ? '1 host' : `${hosts} hosts`}</span>
            </>
          )}
          {lastSeen && (
            <>
              <span aria-hidden>·</span>
              {Date.now() - Date.parse(lastSeen) < REPORTING_WINDOW_MS ? (
                <span className="inline-flex items-center gap-1.5">
                  <span className="size-1.5 rounded-full bg-emerald-400" aria-hidden />
                  Reporting
                </span>
              ) : (
                <span>Last reported {relativeTime(lastSeen)}</span>
              )}
            </>
          )}
        </p>
        <div className="flex items-center gap-4">
          <Toggle size="sm" checked={splitByHost} onChange={(v) => setSplit(v ? 'host' : '')} label="Split by host" />
          <Link to={summaryHref} className="inline-flex items-center gap-1 text-xs text-accent-300 hover:underline">
            <ListTree className="size-3.5" aria-hidden />
            All runtime metrics
          </Link>
        </div>
      </div>
      <div className="grid gap-3 lg:grid-cols-2">
        {charts.map((c) => (
          <RuntimeChartCard key={c.id} chart={c} filter={filter} splitByHost={splitByHost} range={range} syncId={`runtime-${service}`} />
        ))}
      </div>
      {hidden > 0 && (
        <p className="text-center text-xs text-zinc-500">
          {hidden} more runtime {hidden === 1 ? 'metric' : 'metrics'} in the{' '}
          <Link to={summaryHref} className="text-accent-300 hover:underline">
            metrics summary
          </Link>
          .
        </p>
      )}
    </div>
  );
}

function RuntimeChartCard({ chart, filter, splitByHost, range, syncId }: { chart: RuntimeChartDef; filter: string; splitByHost: boolean; range: TimeRangeState; syncId: string }) {
  const queries = useMemo(() => chartQueries(chart, filter, splitByHost), [chart, filter, splitByHost]);
  return <RuntimeChart chart={chart} queries={queries} range={range} syncId={syncId} />;
}

function NoRuntimeMetrics({ service, env, version, language }: { service: string; env: string; version: string; language: string | null | undefined }) {
  // Services without a known language most likely run Node.js, the first SDK with runtime metrics.
  const def = RUNTIME_LANGUAGES.find((d) => isFor(d, language || 'nodejs'));
  const scope = [env && `env:${env}`, version && `version:${version}`].filter(Boolean).join(', ');
  const action: ReactNode = def?.guide ? (
    <ButtonLink size="sm" variant="primary" to={`/data-sources?source=${encodeURIComponent(def.guide)}`}>
      Set up the Opsvorn SDK for {def.title}
    </ButtonLink>
  ) : (
    <ButtonLink size="sm" to="/data-sources">
      Browse data sources
    </ButtonLink>
  );
  return (
    <Card>
      <EmptyState
        icon={<Cpu />}
        title="No runtime metrics"
        description={
          <>
            <span className="font-medium text-zinc-300">{service}</span> has not reported any <code className="text-zinc-300">runtime.*</code> metrics
            {scope ? ` for ${scope}` : ''}.{' '}
            {def
              ? `The Opsvorn SDK for ${def.title} reports CPU, memory, heap and garbage collection metrics alongside traces.`
              : 'Opsvorn SDKs report CPU, memory and garbage collection metrics alongside traces.'}
          </>
        }
        action={action}
      />
    </Card>
  );
}
