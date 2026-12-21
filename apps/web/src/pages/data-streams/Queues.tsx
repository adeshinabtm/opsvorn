import { Inbox } from 'lucide-react';
import { useNavigate } from 'react-router';
import { EmptyState, ErrorState, LoadingState, PageHeader, TD, TH, THead, TR, Table } from '../../components/data';
import { SearchInput } from '../../components/form';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import { ButtonLink } from '../../components/ui';
import { useDocumentTitle } from '../../lib/hooks';
import { useParam } from '../apm/util';
import { useDsmFilters, useDsmQueues } from './api';
import { DsmFiltersBar, DsmNav, LagValue, RateValue, SystemBadge, TrendBadge, formatMessages, formatP, queuePath, useDsmLink } from './util';

export default function Queues() {
  useDocumentTitle('Queues · Data streams');
  const range = useTimeRange('1h');
  const link = useDsmLink();
  const navigate = useNavigate();
  const [env, setEnv] = useParam('env');
  const [system, setSystem] = useParam('system');
  const [search, setSearch] = useParam('q');
  const filters = useDsmFilters({ from: range.from, to: range.to });
  const q = useDsmQueues({ from: range.from, to: range.to, env, system, search });

  return (
    <>
      <DsmNav />
      <PageHeader
        title="Queues and topics"
        description="Every topic, queue and stream your services use, with producer and consumer throughput, time in queue and consumer lag in messages and seconds."
        actions={
          <>
            <DsmFiltersBar filters={filters.data} env={env} setEnv={setEnv} system={system} setSystem={setSystem} />
            <TimeRangePicker value={range} />
          </>
        }
        className="mb-4"
      />
      <div className="mb-3 flex items-center gap-3">
        <div className="w-72">
          <SearchInput value={search} onChange={(v) => setSearch(v)} placeholder="Filter by topic, service or group…" />
        </div>
        {q.data && <span className="ml-auto text-xs text-zinc-500">{q.data.queues.length} queues</span>}
      </div>
      {q.isLoading ? (
        <LoadingState label="Loading queues…" />
      ) : q.error || !q.data ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : !q.data.queues.length ? (
        <EmptyState
          icon={<Inbox />}
          title={search || system ? 'No queues match these filters' : 'No queues in this time range'}
          description="Queues appear when traced services produce or consume messages, when Datadog tracers report DSM backlogs, when consumer lag metrics arrive, or when Opsvorn polls a Kafka cluster."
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
              <TH>Queue</TH>
              <TH>Producers</TH>
              <TH>Consumer groups</TH>
              <TH className="text-right">Produced</TH>
              <TH className="text-right">Consumed</TH>
              <TH className="text-right">Time in queue p95</TH>
              <TH className="text-right">Lag</TH>
              <TH className="text-right">Lag (time)</TH>
              <TH>Trend</TH>
            </THead>
            <tbody>
              {q.data.queues.map((s) => (
                <TR key={`${s.system}/${s.topic}`} onClick={() => navigate(link(queuePath(s.system, s.topic)))}>
                  <TD className="max-w-[320px]">
                    <span className="flex min-w-0 items-center gap-2">
                      <SystemBadge system={s.system} />
                      <span className="truncate font-mono text-xs text-zinc-100" title={s.topic}>
                        {s.topic}
                      </span>
                    </span>
                  </TD>
                  <TD className="max-w-[200px] truncate text-xs text-zinc-300">{s.producers.length ? s.producers.join(', ') : <span className="text-zinc-600">—</span>}</TD>
                  <TD className="max-w-[260px] text-xs text-zinc-300">
                    {s.consumers.length ? (
                      <span className="flex flex-wrap gap-x-3 gap-y-0.5">
                        {s.consumers.map((c) => (
                          <span key={c.group} className="whitespace-nowrap">
                            {c.services.join(', ') || <span className="text-zinc-500">untraced</span>}
                            {c.group && <span className="ml-1 font-mono text-[11px] text-zinc-500">({c.group})</span>}
                          </span>
                        ))}
                      </span>
                    ) : (
                      <span className="text-zinc-600">—</span>
                    )}
                  </TD>
                  <TD className="tabular text-right">
                    <RateValue rate={s.inRate} fromOffsets={s.fromOffsets.inRate} what="produced" />
                  </TD>
                  <TD className="tabular text-right">
                    <RateValue rate={s.outRate} fromOffsets={s.fromOffsets.outRate} what="consumed" />
                  </TD>
                  <TD className="tabular whitespace-nowrap text-right">{formatP(s.queueLatency)}</TD>
                  <TD className="tabular text-right text-zinc-300">{s.lag !== null ? formatMessages(s.lag) : <span className="text-zinc-600">—</span>}</TD>
                  <TD className="text-right">
                    <LagValue seconds={s.maxLagSeconds} />
                  </TD>
                  <TD>
                    <TrendBadge trend={s.trend} />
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
