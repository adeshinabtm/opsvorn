import type { AwsLambdaRow } from '@shared/aws';
import { awsRegionName } from '@shared/aws';
import { formatTagValue } from '@shared/metrics-query';
import { formatSearchTerm } from '@shared/search';
import { useQueries } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { ArrowUpRight, ChartLine, Rocket, ScrollText, Snowflake, SquareFunction } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { EmptyState, ErrorState, LoadingState, Stat, Table, TD, TR } from '../../../../components/data';
import { SearchInput } from '../../../../components/form';
import { Drawer } from '../../../../components/overlay';
import { TimeRangePicker, useTimeRange, type TimeRangeState } from '../../../../components/timerange';
import { TimeseriesChart, type TimeseriesType } from '../../../../components/timeseries';
import { Badge, ButtonLink, Card } from '../../../../components/ui';
import { formatCompact, formatLatency, formatNumber, formatPct, pluralize } from '../../../../lib/format';
import { sortRows, SortTH, type SortState } from '../../../apm/util';
import { metricsApi } from '../../../metrics/api';
import { commonUnit, useChartScale } from '../../../metrics/parts';
import { explorerLink } from '../../../metrics/state';
import { useAwsLambda } from './api';
import { AWS_BASE, formatUsd } from './parts';

type SortKey = 'functionName' | 'invocations' | 'errors' | 'errorRate' | 'coldStarts' | 'avgDurationMs' | 'p95DurationMs' | 'costUsd';

const rowKey = (r: AwsLambdaRow) => `${r.awsAccount ?? ''}|${r.region ?? ''}|${r.functionName}`;

/** Lambda functions: invocations, errors, cold starts, duration and cost per function. */
export default function Lambda() {
  const range = useTimeRange('1h');
  const query = useAwsLambda(range.from, range.to);
  const [q, setQ] = useState('');
  const [sort, setSort] = useState<SortState<SortKey>>({ key: 'invocations', dir: 'desc' });
  const [open, setOpen] = useState<string | null>(null);
  const functions = query.data?.functions;
  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const list = (functions ?? []).filter((f) => !needle || `${f.functionName} ${f.region ?? ''} ${f.awsAccount ?? ''}`.toLowerCase().includes(needle));
    return sortRows(list, sort, (r, k) => r[k]);
  }, [functions, q, sort]);
  const totals = useMemo(() => {
    const list = functions ?? [];
    const sum = (f: (r: AwsLambdaRow) => number | null) => list.reduce((n, r) => n + (f(r) ?? 0), 0);
    const invocations = sum((r) => r.invocations);
    return {
      invocations,
      errors: sum((r) => r.errors),
      coldStarts: list.some((r) => r.coldStarts !== null) ? sum((r) => r.coldStarts) : null,
      cost: list.some((r) => r.costUsd !== null) ? sum((r) => r.costUsd) : null,
    };
  }, [functions]);
  const selected = functions?.find((f) => rowKey(f) === open) ?? null;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-3 lg:flex-row lg:items-end lg:justify-between">
        <div className="min-w-0">
          <h3 className="text-[13px] font-semibold text-zinc-100">Lambda functions</h3>
          <p className="mt-0.5 max-w-2xl text-xs leading-relaxed text-zinc-500">
            Enhanced metrics come from the REPORT lines of each function’s CloudWatch Logs (cold starts, timeouts, memory and cost per invocation); functions
            without logs fall back to the AWS/Lambda CloudWatch metrics.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <SearchInput value={q} onChange={setQ} placeholder="Filter functions" className="sm:w-52" />
          <TimeRangePicker value={range} />
        </div>
      </div>

      {query.error && !query.data ? (
        <ErrorState error={query.error} onRetry={() => void query.refetch()} />
      ) : !query.data ? (
        <LoadingState />
      ) : !query.data.functions.length ? (
        <Card>
          <EmptyState
            icon={<SquareFunction />}
            title="No Lambda invocations in this time range"
            description="Subscribe the /aws/lambda/* log groups (or stream the AWS/Lambda namespace) and functions appear here as they run."
            action={
              <ButtonLink to={`${AWS_BASE}/setup`} variant="primary" size="sm" icon={<Rocket />}>
                Set up AWS
              </ButtonLink>
            }
          />
        </Card>
      ) : (
        <>
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            <Stat label="Invocations" value={formatCompact(totals.invocations)} sub={pluralize(query.data.functions.length, 'function')} icon={<SquareFunction />} />
            <Stat
              label="Errors"
              value={formatCompact(totals.errors)}
              tone={totals.errors ? 'rose' : 'neutral'}
              sub={totals.invocations ? `${formatPct((totals.errors / totals.invocations) * 100)} of invocations` : undefined}
            />
            <Stat label="Cold starts" value={totals.coldStarts === null ? '—' : formatCompact(totals.coldStarts)} icon={<Snowflake />} sub={totals.coldStarts === null ? 'Needs REPORT log lines' : undefined} />
            <Stat label="Estimated cost" value={formatUsd(totals.cost)} sub="Compute and requests, list price" />
          </div>
          <Card>
            {rows.length ? (
              <Table>
                <thead className="border-b border-zinc-800/80 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">
                  <tr>
                    <SortTH k="functionName" sort={sort} onSort={setSort} defaultDir="asc">
                      Function
                    </SortTH>
                    <SortTH k="invocations" sort={sort} onSort={setSort} className="text-right">
                      Invocations
                    </SortTH>
                    <SortTH k="errors" sort={sort} onSort={setSort} className="text-right">
                      Errors
                    </SortTH>
                    <SortTH k="errorRate" sort={sort} onSort={setSort} className="text-right">
                      Error rate
                    </SortTH>
                    <SortTH k="coldStarts" sort={sort} onSort={setSort} className="text-right">
                      Cold starts
                    </SortTH>
                    <SortTH k="avgDurationMs" sort={sort} onSort={setSort} className="text-right">
                      Avg
                    </SortTH>
                    <SortTH k="p95DurationMs" sort={sort} onSort={setSort} className="text-right">
                      p95
                    </SortTH>
                    <SortTH k="costUsd" sort={sort} onSort={setSort} className="text-right">
                      Cost
                    </SortTH>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <TR key={rowKey(r)} onClick={() => setOpen(rowKey(r))} selected={open === rowKey(r)}>
                      <TD className="max-w-80">
                        <div className="flex items-center gap-2">
                          <span className="truncate font-medium text-zinc-100">{r.functionName}</span>
                          {r.source === 'cloudwatch' && (
                            <Badge tone="slate" title="From AWS/Lambda CloudWatch metrics: no REPORT log lines in this range">
                              CloudWatch
                            </Badge>
                          )}
                        </div>
                        <div className="truncate text-[11px] text-zinc-500">
                          {[r.region, r.awsAccount, r.memorySizeMb ? `${r.memorySizeMb} MB` : null].filter(Boolean).join(' · ') || '—'}
                        </div>
                      </TD>
                      <TD className="tabular text-right">{formatNumber(r.invocations)}</TD>
                      <TD className={clsx('tabular text-right', r.errors ? 'text-rose-300' : 'text-zinc-500')}>{formatNumber(r.errors)}</TD>
                      <TD className="text-right">
                        <ErrorRate rate={r.errorRate} />
                      </TD>
                      <TD className="tabular text-right text-zinc-300">{r.coldStarts === null ? <span className="text-zinc-600">—</span> : formatNumber(r.coldStarts)}</TD>
                      <TD className="tabular text-right text-zinc-300">{formatLatency(r.avgDurationMs)}</TD>
                      <TD className="tabular text-right text-zinc-300">{formatLatency(r.p95DurationMs)}</TD>
                      <TD className="tabular text-right text-zinc-300">{formatUsd(r.costUsd, r.costUsd !== null && r.costUsd < 1 ? 4 : 2)}</TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            ) : (
              <EmptyState compact icon={<SquareFunction />} title="No function matches" description={`Nothing matches “${q}”.`} />
            )}
          </Card>
          {query.data.truncated && <p className="text-[11px] text-amber-300">Showing the 500 busiest functions; narrow the time range or filter to see the rest.</p>}
        </>
      )}
      {selected && <FunctionDrawer fn={selected} range={range} onClose={() => setOpen(null)} />}
    </div>
  );
}

function ErrorRate({ rate }: { rate: number | null }) {
  if (rate === null) return <span className="text-zinc-600">—</span>;
  const pct = rate * 100;
  return (
    <span className="inline-flex items-center justify-end gap-2">
      <span className="hidden h-1.5 w-12 overflow-hidden rounded-full bg-zinc-800 sm:block">
        <span className={clsx('block h-full rounded-full', pct >= 5 ? 'bg-rose-400' : pct >= 1 ? 'bg-amber-400' : 'bg-emerald-400')} style={{ width: `${Math.min(100, Math.max(pct, pct > 0 ? 4 : 0))}%` }} />
      </span>
      <span className={clsx('tabular', pct >= 5 ? 'text-rose-300' : pct >= 1 ? 'text-amber-300' : 'text-zinc-300')}>{formatPct(pct, pct && pct < 0.1 ? 2 : 1)}</span>
    </span>
  );
}

// ---------------------------------------------------------------- function detail

function FunctionDrawer({ fn, range, onClose }: { fn: AwsLambdaRow; range: TimeRangeState; onClose: () => void }) {
  const enhanced = fn.source === 'enhanced';
  const filter = [`functionname:${formatTagValue(fn.functionName)}`, fn.region && `region:${formatTagValue(fn.region)}`, fn.awsAccount && `aws_account:${formatTagValue(fn.awsAccount)}`]
    .filter(Boolean)
    .join(',');
  const metric = (name: string) => (enhanced ? `aws.lambda.enhanced.${name}` : `aws.lambda.${name}`);
  const timeParams: Record<string, string> = range.preset ? { t: range.preset } : { from: String(range.from), to: String(range.to) };
  const logsQuery = [formatSearchTerm('source', 'lambda'), formatSearchTerm('@lambda.function_name', fn.functionName)].join(' ');
  const logsParams = new URLSearchParams({ q: logsQuery, ...timeParams });
  return (
    <Drawer
      open
      onClose={onClose}
      size="lg"
      title={fn.functionName}
      description={[fn.region, fn.region && awsRegionName(fn.region) !== fn.region && awsRegionName(fn.region), fn.awsAccount && `account ${fn.awsAccount}`].filter(Boolean).join(' · ') || undefined}
      footer={
        <div className="flex flex-wrap justify-end gap-2">
          <ButtonLink to={`/logs?${logsParams.toString()}`} size="sm" icon={<ScrollText />}>
            View logs
          </ButtonLink>
          <ButtonLink to={explorerLink(`sum:${metric('invocations')}{${filter}}.as_count()`, timeParams)} size="sm" icon={<ChartLine />}>
            Open in explorer
          </ButtonLink>
        </div>
      }
    >
      <div className="flex flex-col gap-5">
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          <Figure label="Invocations" value={formatNumber(fn.invocations)} />
          <Figure label="Errors" value={formatNumber(fn.errors)} tone={fn.errors ? 'text-rose-300' : undefined} />
          <Figure label="p95 duration" value={formatLatency(fn.p95DurationMs)} />
          <Figure label="Cost" value={formatUsd(fn.costUsd, fn.costUsd !== null && fn.costUsd < 1 ? 4 : 2)} />
          {enhanced && <Figure label="Cold starts" value={formatNumber(fn.coldStarts)} />}
          {enhanced && <Figure label="Timeouts" value={formatNumber(fn.timeouts)} tone={fn.timeouts ? 'text-rose-300' : undefined} />}
          <Figure label="Avg duration" value={formatLatency(fn.avgDurationMs)} />
          <Figure label="Memory" value={fn.memorySizeMb ? `${fn.memorySizeMb} MB` : '—'} />
        </div>
        {!enhanced && (
          <p className="rounded-lg border border-zinc-800 bg-zinc-900/60 px-3 py-2 text-xs leading-relaxed text-zinc-400">
            These figures come from the AWS/Lambda CloudWatch metrics. Subscribe the function’s log group to get cold starts, timeouts, memory use and cost per
            invocation from its REPORT lines.
          </p>
        )}
        <MetricChart
          title="Invocations and errors"
          type="bars"
          range={range}
          queries={[
            { key: 'invocations', label: 'Invocations', query: `sum:${metric('invocations')}{${filter}}.as_count()` },
            { key: 'errors', label: 'Errors', query: `sum:${metric('errors')}{${filter}}.as_count()`, color: '#fb7185' },
          ]}
        />
        <MetricChart
          title="Duration"
          range={range}
          queries={[
            { key: 'p95', label: 'p95', query: `p95:${metric('duration')}{${filter}}` },
            { key: 'avg', label: 'Average', query: `avg:${metric('duration')}{${filter}}` },
          ]}
        />
        {enhanced && (
          <MetricChart
            title="Cold starts and timeouts"
            type="bars"
            range={range}
            queries={[
              { key: 'cold', label: 'Cold starts', query: `sum:${metric('cold_starts')}{${filter}}.as_count()`, color: '#38bdf8' },
              { key: 'timeouts', label: 'Timeouts', query: `sum:${metric('timeouts')}{${filter}}.as_count()`, color: '#fbbf24' },
            ]}
          />
        )}
        <Link to={`/metrics/summary?q=${encodeURIComponent(enhanced ? 'aws.lambda.enhanced.' : 'aws.lambda.')}`} className="inline-flex w-fit items-center gap-1 text-[11px] text-zinc-500 hover:text-zinc-200">
          All {enhanced ? 'enhanced ' : ''}Lambda metrics
          <ArrowUpRight className="size-3" />
        </Link>
      </div>
    </Drawer>
  );
}

function Figure({ label, value, tone }: { label: string; value: ReactNode; tone?: string }) {
  return (
    <div className="rounded-lg border border-zinc-800/70 bg-zinc-950/40 px-3 py-2">
      <div className="text-[11px] text-zinc-500">{label}</div>
      <div className={clsx('tabular mt-0.5 text-sm font-semibold', tone ?? 'text-zinc-100')}>{value}</div>
    </div>
  );
}

/** A small chart of several single-series queries, one legend entry each. */
function MetricChart({
  title,
  queries,
  range,
  type = 'line',
}: {
  title: string;
  queries: Array<{ key: string; label: string; query: string; color?: string }>;
  range: TimeRangeState;
  type?: TimeseriesType;
}) {
  const results = useQueries({
    queries: queries.map((q) => ({
      queryKey: ['metrics', 'query', { query: q.query, from: range.from, to: range.to }],
      queryFn: () => metricsApi.query({ query: q.query, from: range.from, to: range.to, maxSeries: 1 }),
      staleTime: 5_000,
    })),
  });
  const dataKey = [...queries.map((q) => q.query), ...results.map((r) => r.dataUpdatedAt)].join('|');
  // results is a new array on every render; dataKey changes with its data
  const series = useMemo(() => queries.map((q, i) => ({ key: q.key, label: q.label, color: q.color, points: results[i]?.data?.series[0]?.points ?? [] })), [dataKey]);
  const unit = commonUnit(results.flatMap((r) => r.data?.series ?? []));
  const scaled = useChartScale(series, unit);
  return (
    <div>
      <div className="mb-1.5 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">{title}</div>
      <TimeseriesChart
        series={scaled.series}
        type={type}
        height={150}
        from={range.from}
        to={range.to}
        format={scaled.format}
        legend="always"
        loading={results.some((r) => r.isLoading)}
        emptyLabel="No data in this range"
      />
    </div>
  );
}
