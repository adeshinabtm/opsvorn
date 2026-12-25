import { clsx } from 'clsx';
import { AlertTriangle, ExternalLink, Gauge, GitCompareArrows, Network, Rows3 } from 'lucide-react';
import { useMemo } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import type { DbmCallers, DbmPlanChange, DbmPlanSummary, DbmQueryDetail, DbmSample, Point } from '@shared/dbm';
import { CopyButton, EmptyState, ErrorState, LoadingState, PageHeader, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { TimeRangePicker, useTimeRange, type TimeRangeState } from '../../components/timerange';
import { TimeseriesChart, type TimeseriesMarker } from '../../components/timeseries';
import { Badge, ButtonLink, Card } from '../../components/ui';
import { ApiError } from '../../lib/api';
import { formatDateTime, formatNumber, formatTime, pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { ChartCard } from '../apm/charts';
import { ERROR_COLOR, servicePath, tracePath } from '../apm/util';
import { useDbmQuery } from './api';
import {
  Ago,
  caption,
  DBM_RANGE,
  formatBlocks,
  formatMs,
  formatPct1,
  formatRate,
  formatSessions,
  formatRowsPerCall,
  instancePath,
  planPath,
  ShareBar,
  SqlBlock,
  SqlLine,
  useDbmLink,
  useDbmParam,
  WaitLabel,
  waitColor,
} from './util';

export default function QueryDetail() {
  const { signature } = useParams<{ signature: string }>();
  const range = useTimeRange(DBM_RANGE);
  const [instance, setInstance] = useDbmParam('instance');
  const link = useDbmLink();
  const detail = useDbmQuery(signature, { from: range.from, to: range.to, instanceId: instance || undefined });
  useDocumentTitle(detail.data ? `${detail.data.op ?? 'Query'}${detail.data.table ? ` ${detail.data.table}` : ''} · Queries` : 'Query · Database Monitoring');
  const back = { to: link('/databases/queries', { instance: instance || null }), label: 'Queries' };

  if (detail.isLoading) return <LoadingState />;
  if (detail.error || !detail.data) {
    const missing = detail.error instanceof ApiError && detail.error.status === 404;
    return (
      <>
        <PageHeader title="Query" back={back} />
        <Card>
          {missing ? (
            <EmptyState
              icon={<Gauge />}
              title={instance ? 'This query has not run on that instance' : 'Query not found'}
              description="Opsvorn keeps normalized statements for as long as their metrics are retained. It may have aged out, or the link points to another instance."
              action={
                instance ? (
                  <ButtonLink to={link(`/databases/queries/${signature}`, { instance: null })} size="sm">
                    Show all instances
                  </ButtonLink>
                ) : (
                  <ButtonLink to={back.to} size="sm">
                    Back to queries
                  </ButtonLink>
                )
              }
            />
          ) : (
            <ErrorState error={detail.error} onRetry={() => void detail.refetch()} />
          )}
        </Card>
      </>
    );
  }
  return <Body d={detail.data} range={range} instance={instance} setInstance={setInstance} back={back} />;
}

function Body({
  d,
  range,
  instance,
  setInstance,
  back,
}: {
  d: DbmQueryDetail;
  range: TimeRangeState;
  instance: string;
  setInstance: (v: string | null) => void;
  back: { to: string; label: string };
}) {
  const link = useDbmLink();
  const t = d.totals;
  const seconds = Math.max(1, (d.to - d.from) / 1000);
  const markers = useMemo<TimeseriesMarker[]>(
    () => d.planChanges.map((c) => ({ at: c.at, label: `Plan changed (${costRatio(c)})`, color: '#fb923c' })),
    [d.planChanges],
  );
  const single = d.instances.length === 1 ? d.instances[0] : null;
  const showing = instance ? d.instances.find((i) => i.id === instance) : null;
  return (
    <>
      <PageHeader
        title={
          <span className="flex items-center gap-2">
            {d.op ? <span>{d.op}</span> : 'Query'}
            {d.table && <span className="font-mono text-[0.8em] font-normal text-zinc-400">{d.table}</span>}
          </span>
        }
        back={back}
        meta={
          <span className="text-xs text-zinc-500">
            {caption(
              <span className="font-mono">{d.signature}</span>,
              <>first seen <Ago ts={d.firstSeenAt} /></>,
              <>last seen <Ago ts={d.lastSeenAt} /></>,
            )}
          </span>
        }
        actions={
          <>
            {d.instances.length > 1 && (
              <div className="flex items-center gap-1 rounded-lg border border-zinc-800 bg-zinc-900/60 p-0.5" role="group" aria-label="Instance">
                {[{ id: '', name: 'All instances' }, ...d.instances].map((i) => (
                  <button
                    key={i.id}
                    type="button"
                    onClick={() => setInstance(i.id || null)}
                    className={clsx(
                      'rounded-md px-2.5 py-1 text-xs font-medium transition-colors',
                      instance === i.id ? 'bg-zinc-800 text-zinc-50' : 'text-zinc-400 hover:text-zinc-200',
                    )}
                  >
                    {i.name}
                  </button>
                ))}
              </div>
            )}
            <TimeRangePicker value={range} />
          </>
        }
      />

      <div className="space-y-5">
        <SqlBlock sql={d.query} actions={<CopyButton text={d.query} label="Copy" size="xs" />} />
        <p className="-mt-3 text-xs text-zinc-500">
          {caption(
            single || showing ? (
              <>
                on{' '}
                <Link className="text-zinc-300 hover:text-zinc-100" to={link(instancePath((showing ?? single)!.id))}>
                  {(showing ?? single)!.name}
                </Link>
              </>
            ) : (
              `on ${pluralize(d.instances.length, 'instance')}`
            ),
            `database ${[...new Set(d.instances.flatMap((i) => (showing && i.id !== showing.id ? [] : i.databases)))].join(', ') || '—'}`,
            `as ${[...new Set(d.instances.flatMap((i) => (showing && i.id !== showing.id ? [] : i.users)))].join(', ') || '—'}`,
          )}
        </p>

        <div className="grid grid-cols-2 gap-3 lg:grid-cols-3 xl:grid-cols-6">
          <Stat label="Calls" value={formatNumber(t.calls)} sub={formatRate(t.calls / seconds)} />
          <Stat label="Average latency" value={formatMs(t.meanMs)} sub="per execution" />
          <Stat label="Total time" value={formatMs(t.totalMs)} sub={`avg ${formatSessions(t.totalMs / 1000 / seconds)} sessions busy`} />
          <Stat label="Rows / call" value={formatRowsPerCall(t.calls ? t.rows / t.calls : null)} sub={pluralize(t.rows, 'row')} />
          <Stat
            label="Cache hit"
            value={formatPct1(t.hitPct)}
            tone={t.hitPct !== null && t.hitPct < 90 ? 'amber' : 'neutral'}
            sub={`${formatBlocks(t.sharedHit + t.sharedRead)} touched`}
          />
          <Stat
            label="Disk reads"
            value={formatBlocks(t.sharedRead)}
            tone={t.tempBlks > 0 ? 'amber' : 'neutral'}
            sub={t.tempBlks > 0 ? `${formatBlocks(t.tempBlks)} spilled to temp files` : 'no temp file spill'}
          />
        </div>

        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <ChartCard title="Calls / s">
            <TimeseriesChart
              series={[{ key: 'calls', label: 'Calls / s', points: d.series.calls, color: '#818cf8' }]}
              type="bars"
              height={170}
              from={range.from}
              to={range.to}
              onZoom={range.setAbsolute}
              syncId="dbm-query"
              markers={markers}
              format={(v) => formatRate(v, '')}
            />
          </ChartCard>
          <ChartCard title="Average latency" value={markers.length ? 'Orange lines mark execution plan changes' : undefined}>
            <TimeseriesChart
              series={[{ key: 'mean', label: 'Average latency', points: d.series.meanMs, color: '#38bdf8' }]}
              height={170}
              from={range.from}
              to={range.to}
              onZoom={range.setAbsolute}
              syncId="dbm-query"
              markers={markers}
              format={formatMs}
            />
          </ChartCard>
          <ChartCard title="Load" value="Average concurrent executions (execution time per second)">
            <TimeseriesChart
              series={[{ key: 'load', label: 'Concurrent executions', points: scale(d.series.load, 1 / 1000), color: '#a78bfa' }]}
              type="area"
              height={170}
              from={range.from}
              to={range.to}
              onZoom={range.setAbsolute}
              syncId="dbm-query"
              markers={markers}
              format={(v) => (v < 10 ? v.toFixed(2) : formatNumber(Math.round(v)))}
            />
          </ChartCard>
          <ChartCard title="Rows / call">
            <TimeseriesChart
              series={[{ key: 'rows', label: 'Rows / call', points: d.series.rowsPerCall, color: '#2dd4bf' }]}
              height={170}
              from={range.from}
              to={range.to}
              onZoom={range.setAbsolute}
              syncId="dbm-query"
              format={(v) => formatRowsPerCall(v)}
            />
          </ChartCard>
          <ChartCard title="Buffer I/O / s" value="Shared buffer hits and blocks read from disk or the OS cache">
            <TimeseriesChart
              series={[
                { key: 'hit', label: 'Cache hits', points: scale(d.series.sharedHit, 8192), color: '#34d399' },
                { key: 'read', label: 'Disk reads', points: scale(d.series.sharedRead, 8192), color: '#fb923c' },
              ]}
              type="bars"
              stacked
              height={170}
              from={range.from}
              to={range.to}
              onZoom={range.setAbsolute}
              syncId="dbm-query"
              format={bytesPerSec}
            />
          </ChartCard>
          <ChartCard title="Temp file writes / s" value="Sorts and hashes that did not fit in work_mem">
            <TimeseriesChart
              series={d.series.tempBlks.some((p) => !!p[1]) ? [{ key: 'temp', label: 'Temp writes', points: scale(d.series.tempBlks, 8192), color: '#fbbf24' }] : []}
              type="bars"
              height={170}
              from={range.from}
              to={range.to}
              onZoom={range.setAbsolute}
              syncId="dbm-query"
              format={bytesPerSec}
              emptyLabel="Never spilled to temp files in this range"
            />
          </ChartCard>
        </div>

        <div className="grid grid-cols-1 gap-4 xl:grid-cols-5">
          <PlansCard plans={d.plans} changes={d.planChanges} className="xl:col-span-3" />
          <WaitsCard waits={d.waits} className="xl:col-span-2" />
        </div>

        <CallersCard callers={d.callers} signature={d.signature} />
        <SamplesCard samples={d.samples} />
      </div>
    </>
  );
}

function scale(points: Point[], k: number): Point[] {
  return points.map(([t, v]) => [t, v === null ? null : v * k]);
}

function bytesPerSec(v: number): string {
  return `${formatBlocks(v / 8192)}/s`;
}

function costRatio(c: Pick<DbmPlanChange, 'fromCost' | 'toCost'>): string {
  if (!c.fromCost) return 'new plan';
  const r = c.toCost / c.fromCost;
  return r >= 1 ? `${r >= 10 ? Math.round(r) : r.toFixed(1)}× cost` : `${Math.round((1 - r) * 100)}% cheaper`;
}

function formatCost(v: number): string {
  return v >= 1000 ? formatNumber(Math.round(v)) : v.toFixed(2);
}

// ------------------------------------------------------------------------------------------ plans

function PlansCard({ plans, changes, className }: { plans: DbmPlanSummary[]; changes: DbmPlanChange[]; className?: string }) {
  const navigate = useNavigate();
  const link = useDbmLink();
  const current = plans.reduce<DbmPlanSummary | null>((a, p) => (!a || p.lastSeenAt > a.lastSeenAt ? p : a), null);
  return (
    <SectionCard
      title="Execution plans"
      description="EXPLAIN of sampled executions, never EXPLAIN ANALYZE"
      icon={<Rows3 />}
      className={clsx('min-w-0', className)}
      bodyClassName=""
    >
      {plans.length ? (
        <>
          <Table>
            <THead>
              <TH>Plan</TH>
              <TH>Most expensive step</TH>
              <TH className="text-right">Cost</TH>
              <TH className="text-right">Rows</TH>
              <TH className="text-right">Seen</TH>
            </THead>
            <tbody>
              {plans.map((p) => (
                <TR key={p.id} onClick={() => navigate(link(planPath(p.id)))}>
                  <TD className="whitespace-nowrap">
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-xs text-zinc-300">{p.planHash.slice(0, 8)}</span>
                      {p.id === current?.id && plans.length > 1 && <Badge tone="accent">Current</Badge>}
                    </div>
                    <div className="mt-0.5 text-xs text-zinc-500">{caption(p.instanceName, p.database, pluralize(p.nodeCount, 'node'))}</div>
                  </TD>
                  <TD className="max-w-0 w-full">
                    {p.hottest ? (
                      <div className="truncate text-zinc-200">
                        {p.hottest.type}
                        {p.hottest.relation && <span className="text-zinc-400"> on {p.hottest.relation}</span>}
                        <span className="text-zinc-500"> · {Math.round(p.hottest.pct)}%</span>
                      </div>
                    ) : (
                      <span className="text-zinc-600">—</span>
                    )}
                  </TD>
                  <TD className="tabular text-right whitespace-nowrap text-zinc-200">{formatCost(p.totalCost)}</TD>
                  <TD className="tabular text-right whitespace-nowrap text-zinc-200">{formatNumber(p.rows)}</TD>
                  <TD className="text-right text-xs whitespace-nowrap text-zinc-500">
                    <div>
                      <Ago ts={p.lastSeenAt} />
                    </div>
                    <div>{formatNumber(p.timesSeen)}×</div>
                  </TD>
                </TR>
              ))}
            </tbody>
          </Table>
          {changes.length > 0 && (
            <div className="border-t border-zinc-800/70 px-4 py-3">
              <div className="mb-2 flex items-center gap-1.5 text-xs font-medium text-zinc-400">
                <GitCompareArrows className="size-3.5" /> Plan changes
              </div>
              <ul className="space-y-1.5">
                {changes.map((c) => (
                  <li key={`${c.toPlanId}:${c.at}`} className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
                    <span className="tabular text-zinc-500" title={formatDateTime(c.at)}>
                      {formatTime(c.at)}
                    </span>
                    <Link to={link(planPath(c.fromPlanId))} className="text-zinc-400 hover:text-zinc-200">
                      {c.fromHottest ?? 'previous plan'}
                    </Link>
                    <span className="text-zinc-600">→</span>
                    <Link to={link(planPath(c.toPlanId))} className="text-zinc-200 hover:text-accent-200">
                      {c.toHottest ?? 'new plan'}
                    </Link>
                    <span className={clsx('tabular', c.toCost > c.fromCost * 1.5 ? 'text-rose-300' : c.toCost >= c.fromCost ? 'text-amber-300' : 'text-emerald-300')}>
                      {costRatio(c)}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      ) : (
        <p className="px-4 py-8 text-center text-xs text-zinc-500">
          No plans captured yet. Opsvorn explains sampled statements that carry their literal values, when “Explain plans” is on for the instance.
        </p>
      )}
    </SectionCard>
  );
}

// ------------------------------------------------------------------------------------------ waits

function WaitsCard({ waits, className }: { waits: Array<{ group: string; samples: number }>; className?: string }) {
  const total = waits.reduce((s, w) => s + w.samples, 0);
  return (
    <SectionCard title="Time by wait event" description="Share of session samples running this query" className={clsx('min-w-0', className)}>
      {total ? (
        <>
          <ShareBar parts={waits.map((w) => ({ key: w.group, value: w.samples, color: waitColor(w.group) }))} className="h-2.5" />
          <ul className="mt-4 space-y-2">
            {waits.map((w) => (
              <li key={w.group} className="flex items-center justify-between gap-3 text-[13px]">
                <WaitLabel group={w.group} className="text-zinc-200" />
                <span className="tabular text-zinc-400">
                  {Math.round((w.samples / total) * 100)}% <span className="text-zinc-600">· {formatNumber(w.samples)}</span>
                </span>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p className="py-4 text-center text-xs text-zinc-500">No live sessions were caught running this query in this range.</p>
      )}
    </SectionCard>
  );
}

// ------------------------------------------------------------------------------------------ APM callers

function CallersCard({ callers, signature }: { callers: DbmCallers | null; signature: string }) {
  const navigate = useNavigate();
  if (!callers) return null;
  const empty = !callers.services.length;
  return (
    <SectionCard
      title="Called by"
      description="APM client spans whose statement normalizes to this query"
      icon={<Network />}
      actions={
        callers.truncated ? (
          <span className="flex items-center gap-1 text-xs text-amber-300" title={`Looked at the latest ${formatNumber(callers.scanned)} database spans`}>
            <AlertTriangle className="size-3.5" /> partial
          </span>
        ) : undefined
      }
      bodyClassName=""
    >
      {empty ? (
        <p className="px-4 py-6 text-center text-xs text-zinc-500">
          No traced service ran this query in this range. Instrument your services with OpenTelemetry and their database spans link here automatically (signature{' '}
          <span className="font-mono">{signature}</span>).
        </p>
      ) : (
        <div className="grid grid-cols-1 xl:grid-cols-2">
          <Table className="xl:border-r xl:border-zinc-800/70">
            <THead>
              <TH>Service</TH>
              <TH className="text-right">Spans</TH>
              <TH className="text-right">Avg</TH>
              <TH className="text-right">p95</TH>
              <TH className="text-right">Errors</TH>
            </THead>
            <tbody>
              {callers.services.map((s) => (
                <TR key={`${s.service}:${s.env ?? ''}`} onClick={() => navigate(servicePath(s.service))}>
                  <TD>
                    <span className="font-medium text-zinc-100">{s.service}</span>
                    {s.env && <span className="ml-2 text-xs text-zinc-500">{s.env}</span>}
                  </TD>
                  <TD className="tabular text-right text-zinc-200">{formatNumber(s.spans)}</TD>
                  <TD className="tabular text-right text-zinc-200">{formatMs(s.avgMs)}</TD>
                  <TD className="tabular text-right text-zinc-200">{formatMs(s.p95Ms)}</TD>
                  <TD className={clsx('tabular text-right', s.errors ? 'text-rose-300' : 'text-zinc-500')}>{formatNumber(s.errors)}</TD>
                </TR>
              ))}
            </tbody>
          </Table>
          <div className="min-w-0 border-t border-zinc-800/70 xl:border-t-0">
            <div className="px-4 pt-2.5 pb-1 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Slowest traces</div>
            <ul className="divide-y divide-zinc-800/50">
              {callers.traces.slice(0, 8).map((tr) => (
                <li key={tr.spanId}>
                  <Link to={tracePath(tr.traceId, tr.spanId)} className="flex items-center gap-3 px-4 py-2 text-[13px] hover:bg-zinc-800/25">
                    <span className={clsx('size-1.5 shrink-0 rounded-full', tr.error ? '' : 'bg-zinc-600')} style={tr.error ? { background: ERROR_COLOR } : undefined} />
                    <span className="min-w-0 flex-1 truncate">
                      <span className="text-zinc-200">{tr.service}</span>
                      <span className="text-zinc-500"> · {tr.resource}</span>
                    </span>
                    <span className="tabular shrink-0 text-zinc-200">{formatMs(tr.durationMs)}</span>
                    <Ago ts={tr.start} className="w-20 shrink-0 text-right text-xs text-zinc-500" />
                    <ExternalLink className="size-3 shrink-0 text-zinc-600" />
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}
    </SectionCard>
  );
}

// ------------------------------------------------------------------------------------------ samples

function SamplesCard({ samples }: { samples: DbmSample[] }) {
  const link = useDbmLink();
  return (
    <SectionCard
      title="Slowest executions"
      description="Sampled sessions running this query, longest first (literals masked as ?)"
      actions={
        samples.length > 0 ? (
          <Link to={link('/databases/activity', { instance: samples[0]!.instanceId, sig: samples[0]!.signature })} className="text-xs text-zinc-400 hover:text-zinc-200">
            Explore samples
          </Link>
        ) : undefined
      }
      bodyClassName=""
    >
      {samples.length ? (
        <Table>
          <THead>
            <TH>Time</TH>
            <TH className="text-right">Duration</TH>
            <TH>Wait</TH>
            <TH>Statement</TH>
            <TH>Client</TH>
          </THead>
          <tbody>
            {samples.map((s) => (
              <TR key={s.id}>
                <TD className="text-xs whitespace-nowrap text-zinc-400">
                  <Ago ts={s.ts} />
                </TD>
                <TD className="tabular text-right whitespace-nowrap text-zinc-200">{formatMs(s.durationMs)}</TD>
                <TD className="whitespace-nowrap">
                  <WaitLabel group={s.waitGroup} event={s.waitEvent} className="max-w-48 text-xs text-zinc-300" />
                </TD>
                <TD className="w-full max-w-0">
                  <SqlLine sql={s.query} />
                  <div className="mt-0.5 text-xs text-zinc-500">{caption(s.instanceName, s.database, s.user && `as ${s.user}`, `pid ${s.pid}`, s.state !== 'active' && s.state)}</div>
                </TD>
                <TD className="text-xs whitespace-nowrap text-zinc-400">{caption(s.application, s.client) ?? '—'}</TD>
              </TR>
            ))}
          </tbody>
        </Table>
      ) : (
        <p className="px-4 py-6 text-center text-xs text-zinc-500">No sessions were sampled running this query in this range.</p>
      )}
    </SectionCard>
  );
}
