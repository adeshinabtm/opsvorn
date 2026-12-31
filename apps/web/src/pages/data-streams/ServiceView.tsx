import { ArrowUpRight, Server, Waypoints } from 'lucide-react';
import { useNavigate } from 'react-router';
import { EmptyState, ErrorState, LoadingState, PageHeader, SectionCard, Stat, TD, TH, THead, TR, Table } from '../../components/data';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import { ButtonLink } from '../../components/ui';
import { formatBytes } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { servicePath, useParam } from '../apm/util';
import { useDsmFilters, useDsmMap, useDsmService } from './api';
import { StreamMap } from './Map';
import {
  DsmFiltersBar,
  DsmNav,
  LagValue,
  SystemBadge,
  TrendBadge,
  drainLabel,
  formatLagSeconds,
  formatMessages,
  formatP,
  formatRate,
  lagTone,
  queuePath,
  useDsmLink,
} from './util';

/** /data-streams?service=x: the streams a service consumes and produces, with its neighbourhood of the map. */
export default function ServiceView({ service }: { service: string }) {
  useDocumentTitle(`${service} · Data streams`);
  const range = useTimeRange('1h');
  const link = useDsmLink();
  const navigate = useNavigate();
  const [env, setEnv] = useParam('env');
  const [, setService] = useParam('service');
  const filters = useDsmFilters({ from: range.from, to: range.to });
  const r = { from: range.from, to: range.to, env, service };
  const q = useDsmService(service, r);
  const map = useDsmMap(r);

  const inbound = q.data?.inbound ?? [];
  const outbound = q.data?.outbound ?? [];
  const maxLag = Math.max(0, ...inbound.map((s) => s.lag?.lagSeconds ?? 0));
  const hasLag = inbound.some((s) => s.lag);

  return (
    <>
      <DsmNav />
      <PageHeader
        back={{ to: link('/data-streams', { service: null, node: null }), label: 'Data streams map' }}
        icon={<Server />}
        title={service}
        description="Queues and topics this service consumes from and produces to, with time in queue, end-to-end latency and consumer lag."
        actions={
          <>
            <DsmFiltersBar filters={filters.data} env={env} setEnv={setEnv} service={service} setService={(v) => (v ? setService(v) : navigate(link('/data-streams', { service: null, node: null })))} />
            <TimeRangePicker value={range} />
          </>
        }
        className="mb-4"
      />
      {q.isLoading ? (
        <LoadingState label="Loading the service's streams…" />
      ) : q.error || !q.data ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : !q.data.known ? (
        <EmptyState
          icon={<Waypoints />}
          title={`No data streams for ${service}`}
          description="This service has not produced or consumed any messages Opsvorn knows about. Data streams come from OpenTelemetry messaging spans (Kafka, RabbitMQ, SQS…) or compatible pipeline stats."
          action={
            <ButtonLink to={link('/data-streams/setup')} size="sm">
              Set up Data Streams
            </ButtonLink>
          }
        />
      ) : (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
            <Stat label="Consumes from" value={inbound.length} sub={formatRate(inbound.reduce((s, x) => s + x.rate, 0))} />
            <Stat label="Produces to" value={outbound.length} sub={formatRate(outbound.reduce((s, x) => s + x.rate, 0))} />
            <Stat
              label="Max consumer lag"
              value={hasLag ? formatLagSeconds(maxLag) : '—'}
              tone={!hasLag ? 'neutral' : lagTone(maxLag) === 'crit' ? 'rose' : lagTone(maxLag) === 'warn' ? 'amber' : 'emerald'}
            />
            <Stat
              label="Consume errors"
              value={formatMessages(inbound.reduce((s, x) => s + x.errors, 0))}
              tone={inbound.some((x) => x.errors > 0) ? 'rose' : 'neutral'}
            />
            <Stat label="Pathways" value={q.data.pathways} to={link('/data-streams/pathways', { service })} />
            <Stat label="APM" value={<span className="inline-flex items-center gap-1 text-sm">Service page <ArrowUpRight className="size-3.5" /></span>} to={link(servicePath(service))} />
          </div>

          {map.data && map.data.nodes.length > 0 && <StreamMap data={map.data} fixedHeight={360} focus={`svc:${service}`} />}

          <SectionCard title="Consumes from" description="Time in queue is from the producer's publish to this service's consume; end-to-end is from the start of the pathway." bodyClassName="p-0">
            {inbound.length ? (
              <Table>
                <THead>
                  <TH>Queue</TH>
                  <TH>Group</TH>
                  <TH>Producers</TH>
                  <TH className="text-right">Throughput</TH>
                  <TH className="text-right">Time in queue p95</TH>
                  <TH className="text-right">End-to-end p95</TH>
                  <TH className="text-right">Lag</TH>
                  <TH>Trend</TH>
                  <TH className="text-right">Time to drain</TH>
                  <TH className="text-right">Errors</TH>
                </THead>
                <tbody>
                  {inbound.map((s) => (
                    <TR key={`${s.system}/${s.topic}/${s.group}`} onClick={() => navigate(link(queuePath(s.system, s.topic)))}>
                      <TD>
                        <span className="flex min-w-0 items-center gap-2">
                          <SystemBadge system={s.system} />
                          <span className="truncate font-mono text-xs text-zinc-100">{s.topic}</span>
                        </span>
                      </TD>
                      <TD className="font-mono text-xs text-zinc-400">{s.group || '—'}</TD>
                      <TD className="text-xs text-zinc-300">{s.producers.length ? s.producers.join(', ') : <span className="text-zinc-600">not traced</span>}</TD>
                      <TD className="tabular text-right">{formatRate(s.rate)}</TD>
                      <TD className="tabular text-right">{formatP(s.queueLatency)}</TD>
                      <TD className="tabular text-right">{formatP(s.e2e)}</TD>
                      <TD className="text-right">
                        {s.lag ? (
                          <span className="inline-flex flex-col items-end">
                            <LagValue seconds={s.lag.lagSeconds} />
                            <span className="tabular text-[11px] text-zinc-500">{formatMessages(s.lag.lag)} msgs</span>
                          </span>
                        ) : (
                          <span className="text-zinc-600">—</span>
                        )}
                      </TD>
                      <TD>
                        <TrendBadge trend={s.lag?.trend} />
                      </TD>
                      <TD className="tabular text-right text-xs text-zinc-300">{drainLabel(s.lag)}</TD>
                      <TD className={s.errors ? 'tabular text-right text-rose-300' : 'tabular text-right text-zinc-500'}>{formatMessages(s.errors)}</TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            ) : (
              <p className="px-4 py-6 text-sm text-zinc-500">This service does not consume from any queue in this time range.</p>
            )}
          </SectionCard>

          <SectionCard title="Produces to" description="Service time is from the message this service consumed to the message it produced (only for services in the middle of a pathway)." bodyClassName="p-0">
            {outbound.length ? (
              <Table>
                <THead>
                  <TH>Queue</TH>
                  <TH>Consumers</TH>
                  <TH className="text-right">Throughput</TH>
                  <TH className="text-right">Service time p95</TH>
                  <TH className="text-right">Avg payload</TH>
                  <TH className="text-right">Errors</TH>
                </THead>
                <tbody>
                  {outbound.map((s) => (
                    <TR key={`${s.system}/${s.topic}`} onClick={() => navigate(link(queuePath(s.system, s.topic)))}>
                      <TD>
                        <span className="flex min-w-0 items-center gap-2">
                          <SystemBadge system={s.system} />
                          <span className="truncate font-mono text-xs text-zinc-100">{s.topic}</span>
                        </span>
                      </TD>
                      <TD className="text-xs text-zinc-300">
                        {s.consumers.length ? (
                          s.consumers.map((c) => (
                            <span key={`${c.service}/${c.group}`} className="mr-3 inline-flex items-center gap-1 whitespace-nowrap">
                              {c.service}
                              {c.group && <span className="font-mono text-[11px] text-zinc-500">({c.group})</span>}
                              <span className="tabular text-[11px] text-zinc-500">· {formatP(c.queueLatency)}</span>
                            </span>
                          ))
                        ) : (
                          <span className="text-zinc-600">no traced consumers</span>
                        )}
                      </TD>
                      <TD className="tabular text-right">{formatRate(s.rate)}</TD>
                      <TD className="tabular text-right">{formatP(s.serviceTime)}</TD>
                      <TD className="tabular text-right">{s.payloadAvg !== null ? formatBytes(s.payloadAvg) : '—'}</TD>
                      <TD className={s.errors ? 'tabular text-right text-rose-300' : 'tabular text-right text-zinc-500'}>{formatMessages(s.errors)}</TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            ) : (
              <p className="px-4 py-6 text-sm text-zinc-500">This service does not produce to any queue in this time range.</p>
            )}
          </SectionCard>
        </div>
      )}
    </>
  );
}
