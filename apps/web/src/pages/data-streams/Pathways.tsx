import { Waypoints } from 'lucide-react';
import { useNavigate } from 'react-router';
import type { Point } from '@shared/apm';
import { EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime, TD, TH, THead, TR, Table } from '../../components/data';
import { SearchInput, Toggle } from '../../components/form';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import { Badge, ButtonLink } from '../../components/ui';
import { useDocumentTitle } from '../../lib/hooks';
import { LATENCY_COLORS, Sparkline, useParam } from '../apm/util';
import { useDsmFilters, useDsmPathways, type PathwaySummary } from './api';
import { ChainLabel, DsmFiltersBar, DsmNav, SystemBadge, formatMessages, formatP, formatRate, pathwayPath, useDsmLink } from './util';

export function sparkPoints(p: Pick<PathwaySummary, 'spark'>, from: number, to: number): Point[] {
  const n = p.spark.length;
  const step = n > 1 ? (to - from) / n : 0;
  return p.spark.map((v, i) => [from + i * step, v]);
}

export const SOURCE_LABELS: Record<string, string> = { spans: 'Traces', dd: 'Datadog DSM', both: 'Traces + Datadog DSM' };

export default function Pathways() {
  useDocumentTitle('Pathways · Data streams');
  const range = useTimeRange('1h');
  const link = useDsmLink();
  const navigate = useNavigate();
  const [env, setEnv] = useParam('env');
  const [system, setSystem] = useParam('system');
  const [service, setService] = useParam('service');
  const [search, setSearch] = useParam('q');
  const [all, setAll] = useParam('all');
  const filters = useDsmFilters({ from: range.from, to: range.to });
  const q = useDsmPathways({ from: range.from, to: range.to, env, system, service, search, all: all === '1', limit: 300 });

  return (
    <>
      <DsmNav />
      <PageHeader
        title="Pathways"
        description="Every distinct route a message takes through your services and queues, from the producer that started it to each consumer, with end-to-end latency at the last hop."
        actions={
          <>
            <DsmFiltersBar filters={filters.data} env={env} setEnv={setEnv} system={system} setSystem={setSystem} service={service} setService={setService} />
            <TimeRangePicker value={range} />
          </>
        }
        className="mb-4"
      />
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <div className="w-72">
          <SearchInput value={search} onChange={(v) => setSearch(v)} placeholder="Filter by service, queue or group…" />
        </div>
        <Toggle checked={all === '1'} onChange={(v) => setAll(v ? '1' : null)} label="Include intermediate hops" size="sm" />
        {q.data && (
          <span className="ml-auto text-xs text-zinc-500">
            {q.data.pathways.length} of {q.data.total} pathways
          </span>
        )}
      </div>
      {q.isLoading ? (
        <LoadingState label="Loading pathways…" />
      ) : q.error || !q.data ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : !q.data.pathways.length ? (
        <EmptyState
          icon={<Waypoints />}
          title={search || service || system ? 'No pathways match these filters' : 'No pathways in this time range'}
          description="Pathways appear once a traced producer and consumer exchange messages, or when a Datadog tracer with DSM enabled reports pipeline stats."
          action={
            <ButtonLink to={link('/data-streams/setup')} size="sm">
              Set up Data Streams
            </ButtonLink>
          }
        />
      ) : (
        <div className="overflow-hidden rounded-lg border border-zinc-800 bg-zinc-900/30">
          <Table>
            <THead>
              <TH>Pathway</TH>
              <TH>System</TH>
              <TH className="text-right">Hops</TH>
              <TH className="text-right">Throughput</TH>
              <TH className="text-right">Errors</TH>
              <TH className="text-right">Last hop p95</TH>
              <TH className="text-right">End-to-end p50</TH>
              <TH className="text-right">End-to-end p95</TH>
              <TH>Trend (p95)</TH>
              <TH>Last seen</TH>
            </THead>
            <tbody>
              {q.data.pathways.map((p) => (
                <TR key={p.hash} onClick={() => navigate(link(pathwayPath(p.hash)))}>
                  <TD className="max-w-[520px]">
                    <div className="flex min-w-0 flex-col gap-1">
                      <ChainLabel chain={p.chain} className="text-[13px]" />
                      <span className="flex items-center gap-2 text-[11px] text-zinc-500">
                        <span className="font-mono">{p.hash}</span>
                        {p.group && <span>group {p.group}</span>}
                        {p.sources !== 'spans' && <Badge tone="violet">{SOURCE_LABELS[p.sources] ?? p.sources}</Badge>}
                      </span>
                    </div>
                  </TD>
                  <TD>
                    <SystemBadge system={p.system} />
                  </TD>
                  <TD className="tabular text-right text-zinc-400">{p.hops}</TD>
                  <TD className="tabular text-right">{formatRate(p.rate)}</TD>
                  <TD className={p.errors ? 'tabular text-right text-rose-300' : 'tabular text-right text-zinc-500'}>{formatMessages(p.errors)}</TD>
                  <TD className="tabular text-right text-zinc-300">{formatP(p.edge)}</TD>
                  <TD className="tabular text-right text-zinc-300">{formatP(p.e2e, 'p50')}</TD>
                  <TD className="tabular text-right font-medium text-zinc-100">{formatP(p.e2e)}</TD>
                  <TD>
                    <Sparkline points={sparkPoints(p, q.data.from, q.data.to)} color={LATENCY_COLORS.p95} />
                  </TD>
                  <TD className="text-xs whitespace-nowrap text-zinc-400">
                    <RelativeTime value={new Date(p.lastSeen).toISOString()} />
                  </TD>
                </TR>
              ))}
            </tbody>
          </Table>
        </div>
      )}
    </>
  );
}
