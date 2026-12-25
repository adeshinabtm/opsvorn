import { clsx } from 'clsx';
import { Activity as ActivityIcon, Clock, History, Lock, Search, X } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';
import { WAIT_GROUPS, type DbmActivity, type DbmBlockingNode, type DbmInstance, type DbmSample } from '@shared/dbm';
import { EmptyState, PageHeader, QueryState, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { SearchInput, SegmentedControl, Select } from '../../components/form';
import { TimeRangePicker, useTimeRange, type TimeRangeState } from '../../components/timerange';
import { TimeseriesChart } from '../../components/timeseries';
import { Badge, Button, Card, type BadgeTone } from '../../components/ui';
import { formatDateTime } from '../../lib/format';
import { useDebounced, useDocumentTitle } from '../../lib/hooks';
import { ChartCard } from '../apm/charts';
import { useDbmActivity, useDbmInstances, useDbmSamples } from './api';
import {
  caption,
  DBM_RANGE,
  DbmNav,
  formatMs,
  InstancePicker,
  NoInstances,
  Pager,
  PctBar,
  queryPath,
  SqlLine,
  useDbmLink,
  useDbmParam,
  WaitLabel,
  busiestInstance,
  formatCount,
  waitColor,
} from './util';

export default function Activity() {
  useDocumentTitle('Activity · Database Monitoring');
  const range = useTimeRange(DBM_RANGE);
  const instances = useDbmInstances();
  const [instanceParam, setInstance] = useDbmParam('instance');
  const list = instances.data ?? [];
  const instance = list.find((i) => i.id === instanceParam) ?? busiestInstance(list);
  return (
    <>
      <PageHeader
        icon={<ActivityIcon />}
        title="Activity"
        description="Sessions sampled every 10 seconds: what is running, what it waits on, and who is blocking whom."
        actions={
          <>
            {list.length > 0 && <InstancePicker instances={list} value={instance?.id ?? ''} onChange={setInstance} allowAll={false} />}
            <TimeRangePicker value={range} />
          </>
        }
      />
      <DbmNav />
      <QueryState query={instances}>
        {() =>
          instance ? (
            <ActivityBody key={instance.id} instance={instance} range={range} />
          ) : (
            <Card>
              <NoInstances />
            </Card>
          )
        }
      </QueryState>
    </>
  );
}

function ActivityBody({ instance, range }: { instance: DbmInstance; range: TimeRangeState }) {
  const [atParam, setAtParam] = useDbmParam('at');
  const at = atParam ? Number(atParam) : null;
  const activity = useDbmActivity({ instanceId: instance.id, from: range.from, to: range.to, at });
  return (
    <QueryState query={activity}>
      {(a) => (
        <div className="space-y-5">
          <Charts a={a} range={range} snapshotAt={at ? a.current.at : null} />
          <Snapshot a={a} instance={instance} at={at} setAt={(v) => setAtParam(v === null ? null : String(Math.round(v)))} />
          <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
            <SessionsList
              title="Long-running queries"
              description={`Statements running longer than ${instance.options.longRunningSec}s`}
              icon={<Clock />}
              sessions={a.longRunning}
              metric={(s) => s.durationMs}
              empty="No statement ran longer than the threshold in this snapshot."
            />
            <SessionsList
              title="Idle in transaction"
              description={`Sessions idle inside a transaction for more than ${instance.options.idleInTransactionSec}s`}
              icon={<History />}
              sessions={a.idleInTransaction}
              metric={(s) => s.durationMs}
              empty="No session sat idle in a transaction longer than the threshold in this snapshot."
            />
          </div>
          <TopWaits waits={a.waits} />
          <SamplesExplorer instance={instance} range={range} />
        </div>
      )}
    </QueryState>
  );
}

// ------------------------------------------------------------------------------------------ charts

function Charts({ a, range, snapshotAt }: { a: DbmActivity; range: TimeRangeState; snapshotAt: number | null }) {
  const series = useMemo(() => {
    const order = new Map<string, number>(WAIT_GROUPS.map((g, i) => [g, i]));
    return [...a.series]
      .sort((x, y) => (order.get(x.key) ?? 99) - (order.get(y.key) ?? 99))
      .map((s) => ({ key: s.key, label: s.key, points: s.points, color: waitColor(s.key) }));
  }, [a.series]);
  const markers = snapshotAt ? [{ at: snapshotAt, label: 'Snapshot', color: 'var(--color-zinc-300)' }] : undefined;
  // The narrow connections chart keeps the line but drops the label, which would cover the max_connections label.
  const lineOnly = markers?.map((m) => ({ ...m, label: '' }));
  return (
    <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
      <ChartCard title="Active sessions by wait event" value="Average sessions in each wait group (database load)" className="xl:col-span-2">
        <TimeseriesChart
          series={series}
          type="bars"
          stacked
          height={200}
          from={range.from}
          to={range.to}
          onZoom={range.setAbsolute}
          markers={markers}
          syncId="dbm-activity"
          format={formatCount}
          emptyLabel={a.connections.some((p) => p[1] !== null) ? 'No active sessions in this range: the server was idle' : 'No session samples in this range'}
        />
      </ChartCard>
      <ChartCard title="Connections" value={a.maxConnections ? `max_connections = ${a.maxConnections}` : undefined}>
        <TimeseriesChart
          series={[{ key: 'conns', label: 'Connections', points: a.connections, color: '#818cf8' }]}
          type="area"
          height={200}
          from={range.from}
          to={range.to}
          onZoom={range.setAbsolute}
          markers={lineOnly}
          syncId="dbm-activity"
          thresholds={a.maxConnections ? [{ value: a.maxConnections, label: 'max', color: '#fb7185', extendDomain: true }] : undefined}
          format={formatCount}
        />
      </ChartCard>
    </div>
  );
}

// ------------------------------------------------------------------------------------------ snapshot

type Filter = 'all' | 'active' | 'waiting' | 'idle' | 'blocked';

const isIdleTx = (s: DbmSample) => s.state.startsWith('idle in transaction');
const isWaiting = (s: DbmSample) => s.state === 'active' && s.waitGroup !== 'CPU';

const STATE_TONE: Record<string, BadgeTone> = { active: 'emerald', 'idle in transaction': 'amber', 'idle in transaction (aborted)': 'rose' };

function StateBadge({ state }: { state: string }) {
  return <Badge tone={STATE_TONE[state] ?? 'neutral'}>{state === 'idle in transaction' ? 'idle in tx' : state === 'idle in transaction (aborted)' ? 'aborted tx' : state}</Badge>;
}

function Snapshot({ a, instance, at, setAt }: { a: DbmActivity; instance: DbmInstance; at: number | null; setAt: (v: number | null) => void }) {
  const [filter, setFilter] = useState<Filter>('all');
  const sessions = a.current.sessions;
  const counts = useMemo(
    () => ({
      all: sessions.length,
      active: sessions.filter((s) => s.state === 'active').length,
      waiting: sessions.filter(isWaiting).length,
      idle: sessions.filter(isIdleTx).length,
      blocked: sessions.filter((s) => s.blockedBy.length > 0).length,
    }),
    [sessions],
  );
  const shown = useMemo(() => {
    const f =
      filter === 'active'
        ? sessions.filter((s) => s.state === 'active')
        : filter === 'waiting'
          ? sessions.filter(isWaiting)
          : filter === 'idle'
            ? sessions.filter(isIdleTx)
            : filter === 'blocked'
              ? sessions.filter((s) => s.blockedBy.length > 0)
              : sessions;
    return [...f].sort((x, y) => (y.durationMs ?? y.xactMs ?? 0) - (x.durationMs ?? x.xactMs ?? 0));
  }, [sessions, filter]);

  return (
    <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
      <SectionCard
        className="min-w-0 xl:col-span-2"
        title={a.current.at ? <>Sessions at {formatDateTime(a.current.at, { second: '2-digit' })}</> : 'Sessions'}
        description={at ? 'Last snapshot at or before the time you picked' : 'Latest snapshot'}
        icon={<ActivityIcon />}
        bodyClassName=""
      >
        <TimeTravel a={a} at={at} setAt={setAt} />
        <div className="border-b border-zinc-800/70 px-4 py-2">
          <SegmentedControl<Filter>
            size="sm"
            value={filter}
            onChange={setFilter}
            options={[
              { value: 'all', label: 'All', count: counts.all },
              { value: 'active', label: 'Active', count: counts.active },
              { value: 'waiting', label: 'Waiting', count: counts.waiting },
              { value: 'blocked', label: 'Blocked', count: counts.blocked },
              { value: 'idle', label: 'Idle in transaction', count: counts.idle },
            ]}
          />
        </div>
        {shown.length ? (
          <SessionTable sessions={shown} />
        ) : (
          <p className="px-4 py-8 text-center text-xs text-zinc-500">
            {a.current.at ? 'No sessions match.' : `No snapshot for ${instance.name} in this range yet. Session samples are taken every 10 seconds.`}
          </p>
        )}
      </SectionCard>
      <BlockingCard nodes={a.blocking} />
    </div>
  );
}

function TimeTravel({ a, at, setAt }: { a: DbmActivity; at: number | null; setAt: (v: number | null) => void }) {
  const [value, setValue] = useState(at ?? a.to);
  const debounced = useDebounced(value, 250);
  useEffect(() => setValue(at ?? a.to), [at, a.to]);
  useEffect(() => {
    if (debounced === (at ?? a.to)) return;
    setAt(debounced >= a.to - a.step / 2 ? null : debounced);
  }, [debounced]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="flex items-center gap-3 border-b border-zinc-800/70 px-4 py-2.5">
      <History className="size-3.5 shrink-0 text-zinc-500" />
      <input
        type="range"
        aria-label="Snapshot time"
        min={a.from}
        max={a.to}
        step={10_000}
        value={value}
        onChange={(e) => setValue(Number(e.target.value))}
        className="h-1 min-w-0 flex-1 cursor-pointer accent-accent-500"
      />
      <span className="tabular w-36 shrink-0 text-right text-xs text-zinc-400">{at ? formatDateTime(value, { second: '2-digit' }) : 'Live'}</span>
      <Button size="xs" variant="ghost" disabled={!at} onClick={() => setAt(null)}>
        Latest
      </Button>
    </div>
  );
}

function SessionTable({ sessions }: { sessions: DbmSample[] }) {
  const navigate = useNavigate();
  const link = useDbmLink();
  return (
    <Table>
      <THead>
        <TH>PID</TH>
        <TH>State</TH>
        <TH>Wait</TH>
        <TH className="text-right">Running</TH>
        <TH>Statement</TH>
        <TH>Blocked by</TH>
      </THead>
      <tbody>
        {sessions.map((s) => (
          <TR key={`${s.pid}:${s.ts}`} onClick={s.signature ? () => navigate(link(queryPath(s.signature!), { instance: s.instanceId })) : undefined}>
            <TD className="tabular font-mono text-xs text-zinc-300">{s.pid}</TD>
            <TD className="whitespace-nowrap">
              <StateBadge state={s.state} />
            </TD>
            <TD className="whitespace-nowrap">
              <WaitLabel group={s.waitGroup} event={s.waitEvent} className="max-w-44 text-xs text-zinc-300" />
            </TD>
            <TD className="tabular text-right whitespace-nowrap text-zinc-200">
              {formatMs(s.durationMs)}
              {s.xactMs !== null && s.xactMs > (s.durationMs ?? 0) + 1000 && <div className="text-[11px] text-zinc-500">tx {formatMs(s.xactMs)}</div>}
            </TD>
            <TD className="w-full max-w-0">
              <SqlLine sql={s.query || '<no statement>'} />
              <div className="mt-0.5 truncate text-xs text-zinc-500">{caption(s.user, s.database, s.application, s.client)}</div>
            </TD>
            <TD className="tabular font-mono text-xs whitespace-nowrap">
              {s.blockedBy.length ? <span className="text-rose-300">{s.blockedBy.join(', ')}</span> : <span className="text-zinc-600">—</span>}
            </TD>
          </TR>
        ))}
      </tbody>
    </Table>
  );
}

// ------------------------------------------------------------------------------------------ blocking

function BlockingCard({ nodes }: { nodes: DbmBlockingNode[] }) {
  const total = nodes.reduce((s, n) => s + n.totalBlocked, 0);
  return (
    <SectionCard
      title="Blocking"
      description={nodes.length ? `${nodes.length} blocker${nodes.length === 1 ? '' : 's'} holding up ${total} session${total === 1 ? '' : 's'}` : 'Lock waits in this snapshot'}
      icon={<Lock />}
      className="min-w-0"
      bodyClassName={nodes.length ? 'px-3 py-2' : undefined}
    >
      {nodes.length ? (
        <BlockingTree nodes={nodes} />
      ) : (
        <p className="py-4 text-center text-xs text-zinc-500">No session is waiting on another session’s lock.</p>
      )}
    </SectionCard>
  );
}

function BlockingTree({ nodes, depth = 0 }: { nodes: DbmBlockingNode[]; depth?: number }) {
  const link = useDbmLink();
  return (
    <ul className={clsx(depth > 0 && 'ml-3 border-l border-zinc-800 pl-3')}>
      {nodes.map((n) => {
        const s = n.session;
        return (
          <li key={s.pid} className="py-1.5">
            <div className="flex items-center gap-2 text-xs">
              <span className={clsx('size-1.5 shrink-0 rounded-full', depth === 0 ? 'bg-rose-400' : 'bg-amber-400')} />
              <span className="font-mono text-zinc-200">pid {s.pid}</span>
              <StateBadge state={s.state} />
              <span className="tabular text-zinc-400">{formatMs(s.durationMs ?? s.xactMs)}</span>
              {n.totalBlocked > 0 && <span className="ml-auto shrink-0 text-rose-300">blocks {n.totalBlocked}</span>}
            </div>
            {s.signature ? (
              <Link to={link(queryPath(s.signature), { instance: s.instanceId })} className="mt-1 block pl-3.5 hover:opacity-80">
                <SqlLine sql={s.query || '<no statement>'} />
              </Link>
            ) : (
              <SqlLine sql={s.query || '<no statement>'} className="mt-1 pl-3.5" />
            )}
            <div className="mt-0.5 truncate pl-3.5 text-[11px] text-zinc-500">{caption(s.user, s.application, s.waitEvent && `waiting on ${s.waitEvent}`)}</div>
            {n.blocked.length > 0 && <BlockingTree nodes={n.blocked} depth={depth + 1} />}
          </li>
        );
      })}
    </ul>
  );
}

// ------------------------------------------------------------------------------------------ lists

function SessionsList({
  title,
  description,
  icon,
  sessions,
  metric,
  empty,
}: {
  title: string;
  description: string;
  icon: ReactNode;
  sessions: DbmSample[];
  metric: (s: DbmSample) => number | null;
  empty: string;
}) {
  const link = useDbmLink();
  return (
    <SectionCard title={title} description={description} icon={icon} className="min-w-0" bodyClassName="">
      {sessions.length ? (
        <ul className="divide-y divide-zinc-800/60">
          {sessions.slice(0, 8).map((s) => (
            <li key={`${s.pid}:${s.ts}`} className="flex items-center gap-3 px-4 py-2">
              <span className="tabular w-16 shrink-0 text-right text-[13px] font-medium text-amber-200">{formatMs(metric(s))}</span>
              <div className="min-w-0 flex-1">
                {s.signature ? (
                  <Link to={link(queryPath(s.signature), { instance: s.instanceId })} className="block hover:opacity-80">
                    <SqlLine sql={s.query || '<no statement>'} />
                  </Link>
                ) : (
                  <SqlLine sql={s.query || '<no statement>'} />
                )}
                <div className="mt-0.5 truncate text-xs text-zinc-500">{caption(`pid ${s.pid}`, s.user, s.application, s.waitGroup !== 'CPU' && s.waitGroup)}</div>
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <p className="px-4 py-6 text-center text-xs text-zinc-500">{empty}</p>
      )}
    </SectionCard>
  );
}

function TopWaits({ waits }: { waits: DbmActivity['waits'] }) {
  const top = waits.filter((w) => w.group !== 'CPU').slice(0, 10);
  const max = Math.max(1, ...top.map((w) => w.samples));
  const total = waits.reduce((s, w) => s + w.samples, 0);
  if (!top.length) return null;
  return (
    <SectionCard title="Top wait events" description="Where sessions spent time waiting in this range" bodyClassName="px-4 py-3">
      <ul className="grid grid-cols-1 gap-x-8 gap-y-2 lg:grid-cols-2">
        {top.map((w) => (
          <li key={`${w.group}:${w.event}`} className="grid grid-cols-[minmax(0,1fr)_6rem_3.5rem] items-center gap-3 text-[13px]">
            <WaitLabel group={w.group} event={w.event} className="text-zinc-200" />
            <PctBar pct={(w.samples / max) * 100} color={waitColor(w.group)} />
            <span className="tabular text-right text-xs text-zinc-400">{total ? `${Math.round((w.samples / total) * 100)}%` : '—'}</span>
          </li>
        ))}
      </ul>
    </SectionCard>
  );
}

// ------------------------------------------------------------------------------------------ samples explorer

const SAMPLE_LIMIT = 25;
const STATES = ['active', 'idle in transaction', 'idle in transaction (aborted)'];

function SamplesExplorer({ instance, range }: { instance: DbmInstance; range: TimeRangeState }) {
  const navigate = useNavigate();
  const link = useDbmLink();
  const [sig, setSig] = useDbmParam('sig');
  const [wait, setWait] = useDbmParam('wait');
  const [state, setState] = useDbmParam('state');
  const [sort, setSort] = useDbmParam('ssort', 'time');
  const [q, setQ] = useDbmParam('sq');
  const [search, setSearch] = useState(q);
  const debounced = useDebounced(search, 300);
  useEffect(() => {
    if (debounced.trim() !== q) setQ(debounced.trim());
  }, [debounced]); // eslint-disable-line react-hooks/exhaustive-deps
  const [offset, setOffset] = useState(0);
  useEffect(() => setOffset(0), [sig, wait, state, sort, q, range.from, range.to]);
  const samples = useDbmSamples({
    from: range.from,
    to: range.to,
    instanceId: instance.id,
    signature: sig || undefined,
    waitGroup: wait || undefined,
    state: state || undefined,
    search: q || undefined,
    sort: sort === 'duration' ? 'duration' : 'time',
    limit: SAMPLE_LIMIT,
    offset,
  });
  return (
    <SectionCard
      title="Session samples"
      description="Every sampled session in the range, with its statement (literals masked as ?)"
      icon={<Search />}
      bodyClassName=""
      actions={
        <SegmentedControl
          size="sm"
          value={sort === 'duration' ? 'duration' : 'time'}
          onChange={(v) => setSort(v)}
          options={[
            { value: 'time', label: 'Newest' },
            { value: 'duration', label: 'Slowest' },
          ]}
        />
      }
    >
      <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800/70 px-4 py-2.5">
        <SearchInput value={search} onChange={setSearch} placeholder="Search statement, user, application, client…" className="w-full max-w-xs" />
        <Select
          aria-label="Wait group"
          inputSize="sm"
          className="w-40"
          value={wait}
          onChange={(e) => setWait(e.target.value)}
          placeholder="Any wait"
          options={WAIT_GROUPS.map((g) => ({ value: g, label: g }))}
        />
        <Select
          aria-label="State"
          inputSize="sm"
          className="w-48"
          value={state}
          onChange={(e) => setState(e.target.value)}
          placeholder="Any state"
          options={STATES.map((s) => ({ value: s, label: s }))}
        />
        {sig && (
          <Badge tone="accent" className="gap-1.5">
            query <span className="font-mono">{sig.slice(0, 10)}</span>
            <button type="button" aria-label="Clear query filter" onClick={() => setSig(null)} className="text-accent-200 hover:text-zinc-50">
              <X className="size-3" />
            </button>
          </Badge>
        )}
      </div>
      <QueryState query={samples}>
        {(data) =>
          data.rows.length ? (
            <>
              <Table>
                <THead>
                  <TH>Time</TH>
                  <TH className="text-right">Duration</TH>
                  <TH>Wait</TH>
                  <TH>Statement</TH>
                  <TH>PID</TH>
                </THead>
                <tbody>
                  {data.rows.map((s) => (
                    <TR key={s.id} onClick={s.signature ? () => navigate(link(queryPath(s.signature!), { instance: s.instanceId })) : undefined}>
                      <TD className="text-xs whitespace-nowrap text-zinc-400">{formatDateTime(s.ts, { second: '2-digit' })}</TD>
                      <TD className="tabular text-right whitespace-nowrap text-zinc-200">{formatMs(s.durationMs)}</TD>
                      <TD className="whitespace-nowrap">
                        <WaitLabel group={s.waitGroup} event={s.waitEvent} className="max-w-44 text-xs text-zinc-300" />
                      </TD>
                      <TD className="w-full max-w-0">
                        <SqlLine sql={s.query || '<no statement>'} />
                        <div className="mt-0.5 truncate text-xs text-zinc-500">{caption(s.state !== 'active' && s.state, s.user, s.database, s.application, s.client)}</div>
                      </TD>
                      <TD className="tabular font-mono text-xs text-zinc-400">{s.pid}</TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
              <Pager offset={offset} limit={SAMPLE_LIMIT} total={data.total} onOffset={setOffset} />
            </>
          ) : (
            <EmptyState compact icon={<Search />} title="No samples match" description="Widen the time range or clear a filter." />
          )
        }
      </QueryState>
    </SectionCard>
  );
}

