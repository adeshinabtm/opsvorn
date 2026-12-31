// What a notebook cell shows: Markdown and images, and data cells drawn from live render results or
// frozen snapshots. Charts reuse the dashboard widget bodies; the rest are notebook-specific.
import { useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import clsx from 'clsx';
import { CircleCheck, CloudOff, FileQuestion, ImageOff, Milestone, ScrollText, Snowflake, Users } from 'lucide-react';
import { applyTitleVariables, type TemplateVariable, type VariableValues } from '@shared/dashboards';
import { cellToWidget, type Cell, type CellData, type CellOf, type NotebookTime, type WidgetCell } from '@shared/notebooks';
import { STATE_META, STATUS_LABEL, type IncidentSeverity, type IncidentState, type IncidentStatus } from '@shared/incidents';
import type { ChangeEventKind } from '@shared/insights';
import { RelativeTime } from '../../components/data';
import { AlertStatusBadge, MonitorTypeIcon, SeverityBadge, StatusDot, STATUS_META, uptimeColor } from '../../components/status';
import type { TimeseriesMarker } from '../../components/timeseries';
import { Badge } from '../../components/ui';
import { inkColor } from '../../lib/colors';
import { formatDateTime, formatDuration, formatLatency, formatPct, formatTime, pluralize } from '../../lib/format';
import type { MonitorStatus, Severity } from '../../lib/types';
import { SpanTable } from '../apm/spans';
import { useElementSize } from '../dashboards/lib';
import {
  hasPoints,
  LOG_STATUS_TONE,
  Loading,
  logColumn,
  MONITOR_ORDER,
  Placeholder,
  QueryValueBody,
  TableBody,
  TimeseriesBody,
  ToplistBody,
  WidgetError,
  type WidgetContext,
} from '../dashboards/widgets';
import { EVENT_KIND_COLORS, EVENT_KIND_ICONS, eventKindLabel } from '../events/api';
import { SeverityChip, StateBadge, incidentHref } from '../incidents/common';
import { BudgetBar, burnColor, formatBurn } from '../slos/parts';
import { useCellRender } from './api';
import { CELL_ICONS, cellHeight, cellSize, FIXED_HEIGHT_TYPES } from './lib';
import { Inline, NotebookMarkdown } from './markdown';

type DataOf<K extends CellData['kind']> = Extract<CellData, { kind: K }>;
type LogLine = DataOf<'logs'>['logs'][number];

export interface CellRenderCtx {
  time: NotebookTime;
  variables: TemplateVariable[];
  values: VariableValues;
  /** Crosshair sync between the notebook's charts. */
  syncId: string;
  onZoom?: (from: number, to: number) => void;
  paused?: boolean;
}

/** Lists and summaries grow to their content up to this height, then scroll. */
const LIST_MAX_PX = { s: 220, m: 380, l: 640 } as const;

const MARK_COLOR = '#fb7185';

/** The body of a cell. `anchors` are the outline ids of a Markdown cell's headings. */
export function CellContent({ cell, ctx, anchors, onEmptyText }: { cell: Cell; ctx: CellRenderCtx; anchors?: string[]; onEmptyText?: () => void }) {
  if (cell.type === 'markdown') {
    const text = cell.options.text;
    if (!text.trim())
      return onEmptyText ? (
        <button type="button" onClick={onEmptyText} className="w-full py-1 text-left text-sm text-zinc-600 italic hover:text-zinc-400">
          Empty text. Click to write, or type / for a cell.
        </button>
      ) : null;
    return <NotebookMarkdown text={applyTitleVariables(text, ctx.values)} anchors={anchors} />;
  }
  if (cell.type === 'image') return <ImageContent cell={cell} />;
  return <DataCell cell={cell} ctx={ctx} />;
}

function ImageContent({ cell }: { cell: CellOf<'image'> }) {
  const [failed, setFailed] = useState(false);
  const o = cell.options;
  if (!o.src) return <Placeholder icon={<ImageOff />} text="No image yet. Edit the cell to upload one." className="py-8" />;
  return (
    <figure className="flex flex-col items-center gap-2">
      {failed ? (
        <Placeholder icon={<ImageOff />} title="The image could not be loaded" text={o.alt || undefined} className="py-8" />
      ) : (
        <img
          src={o.src}
          alt={o.alt}
          loading="lazy"
          onError={() => setFailed(true)}
          className="max-w-full rounded-md border border-zinc-800 bg-zinc-950/40"
          style={{ maxHeight: LIST_MAX_PX[cellSize(cell)] * 1.6 }}
        />
      )}
      {o.caption && <figcaption className="text-center text-xs text-zinc-500">{o.caption}</figcaption>}
    </figure>
  );
}

/** A data cell: its snapshot if it has one, live data otherwise. */
function DataCell({ cell, ctx }: { cell: Cell; ctx: CellRenderCtx }) {
  const [ref, size] = useElementSize<HTMLDivElement>();
  const render = useCellRender(cell, { time: ctx.time, variables: ctx.variables, values: ctx.values, width: size.width, paused: ctx.paused });
  const fixed = FIXED_HEIGHT_TYPES.has(cell.type);
  const height = cellHeight(cell);
  const result = cell.snapshot ? { from: cell.snapshot.from, to: cell.snapshot.to, data: cell.snapshot.data } : render.data;
  let body: ReactNode;
  if (result) body = <CellDataView cell={cell} data={result.data} from={result.from} to={result.to} ctx={ctx} width={size.width} height={height} />;
  else if (render.error) body = <WidgetError error={render.error} />;
  else body = <Loading />;
  const bare = result && isNotice(result.data);
  return (
    <div
      ref={ref}
      className={clsx('relative min-w-0', !fixed && !bare && 'overflow-auto', render.isFetching && result && !cell.snapshot && 'opacity-90')}
      style={fixed || !result ? { height: bare ? Math.min(height, 160) : height } : { maxHeight: LIST_MAX_PX[cellSize(cell)] }}
    >
      {body}
    </div>
  );
}

const isNotice = (d: CellData) => d.kind === 'pending' || d.kind === 'unavailable' || d.kind === 'missing' || d.kind === 'error';

export function CellDataView({
  cell,
  data,
  from,
  to,
  ctx,
  width,
  height,
}: {
  cell: Cell;
  data: CellData;
  from: number;
  to: number;
  ctx: CellRenderCtx;
  width: number;
  height: number;
}) {
  const Icon = CELL_ICONS[cell.type];
  switch (data.kind) {
    case 'pending':
      return <Placeholder icon={<Icon />} text={data.message} />;
    case 'unavailable':
      return <Placeholder icon={<CloudOff />} title="Not available" text={data.message} />;
    case 'missing':
      return <Placeholder icon={<FileQuestion />} title="Not found" text={data.message} />;
    case 'error':
      return <WidgetError error={new Error(data.message)} />;
    case 'none':
      return null;
    case 'query':
      return <QueryCell cell={cell as WidgetCell} data={data} from={from} to={to} ctx={ctx} width={width} height={height} />;
    case 'logs':
      return <LogTable logs={data.logs} columns={cell.type === 'log_stream' ? cell.options.columns : []} from={from} to={to} />;
    case 'spans':
      return (
        <SpanTable
          spans={data.spans}
          compact
          className="[&_thead]:sticky [&_thead]:top-0 [&_thead]:z-[1] [&_thead]:bg-zinc-900"
          empty={<Placeholder text="No spans match in this time range" className="py-10" />}
        />
      );
    case 'events':
      return <EventList events={data.events} />;
    case 'monitors':
      return <MonitorSummary data={data} display={cell.type === 'monitor_summary' ? cell.options.display : 'both'} />;
    case 'slo':
      return <SloSummary data={data} title={cell.title} />;
    case 'alerts':
      return <AlertList data={data} status={cell.type === 'alert_list' ? cell.options.status : 'open'} />;
    case 'alert':
      return <AlertSummary alert={data.alert} />;
    case 'incident':
      return <IncidentSummary incident={data.incident} />;
  }
}

function QueryCell({ cell, data, from, to, ctx, width, height }: { cell: WidgetCell; data: DataOf<'query'>; from: number; to: number; ctx: CellRenderCtx; width: number; height: number }) {
  const widget = useMemo(() => cellToWidget(cell), [cell]);
  const wctx = useMemo<WidgetContext>(
    () => ({ range: { from, to }, values: ctx.values, variables: ctx.variables, onZoom: ctx.onZoom, syncId: ctx.syncId }),
    [from, to, ctx.values, ctx.variables, ctx.onZoom, ctx.syncId],
  );
  const markers = useMemo<TimeseriesMarker[] | undefined>(
    () => cell.marks?.filter((m) => m.at >= from && m.at <= to).map((m) => ({ at: m.at, label: m.label, color: MARK_COLOR })),
    [cell.marks, from, to],
  );
  const response = data.response;
  if (widget.type !== 'table' && !hasPoints(response.series)) return <Placeholder text="No data in this time range" />;
  switch (widget.type) {
    case 'timeseries':
      return <TimeseriesBody widget={widget} response={response} ctx={wctx} markers={markers} />;
    case 'query_value':
      return <QueryValueBody widget={widget} response={response} size={{ width, height }} />;
    case 'toplist':
      return <ToplistBody widget={widget} response={response} ctx={wctx} />;
    case 'table':
      return <TableBody widget={widget} response={response} ctx={wctx} />;
    default:
      return null;
  }
}

// ---------------------------------------------------------------- logs

function LogTable({ logs, columns, from, to }: { logs: LogLine[]; columns: string[]; from: number; to: number }) {
  if (!logs.length) return <Placeholder icon={<ScrollText />} text="No logs match in this time range" className="py-10" />;
  const days = to - from > 20 * 3600_000;
  const fmt = (ts: string | number) =>
    new Date(ts).toLocaleString(undefined, days ? { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' } : { hour: 'numeric', minute: '2-digit', second: '2-digit' });
  return (
    <table className="w-full border-collapse text-left font-mono text-[11px]">
      <thead className="sticky top-0 z-[1] bg-zinc-900 font-sans text-[10px] font-medium tracking-wide text-zinc-500 uppercase">
        <tr>
          <th className="px-3 py-1.5 font-medium">Time</th>
          <th className="px-2 py-1.5 font-medium">Status</th>
          {columns.map((c) => (
            <th key={c} className={clsx('px-2 py-1.5 font-medium whitespace-nowrap', c.startsWith('@') && 'normal-case')}>
              {c}
            </th>
          ))}
          <th className="w-full px-2 py-1.5 font-medium">Message</th>
        </tr>
      </thead>
      <tbody>
        {logs.map((l) => (
          <tr key={l.id} className="border-t border-zinc-800/50 hover:bg-zinc-800/30">
            <td className="px-3 py-1 whitespace-nowrap text-zinc-500" title={new Date(l.timestamp).toISOString()}>
              {fmt(l.timestamp)}
            </td>
            <td className={clsx('px-2 py-1 whitespace-nowrap uppercase', LOG_STATUS_TONE[l.status.toLowerCase()] ?? 'text-zinc-400')}>{l.status}</td>
            {columns.map((c) => (
              <td key={c} className="max-w-40 truncate px-2 py-1 text-zinc-400">
                {logColumn(l as unknown as Parameters<typeof logColumn>[0], c)}
              </td>
            ))}
            <td className="max-w-0 truncate px-2 py-1 text-zinc-200" title={l.message}>
              {l.message}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

// ---------------------------------------------------------------- events

function EventList({ events }: { events: DataOf<'events'>['events'] }) {
  if (!events.length) return <Placeholder icon={<Milestone />} text="No events match in this time range" className="py-10" />;
  return (
    <ul className="divide-y divide-zinc-800/60">
      {events.map((e) => {
        const kind = e.kind as ChangeEventKind;
        const Icon = EVENT_KIND_ICONS[kind] ?? Milestone;
        const color = EVENT_KIND_COLORS[kind] ?? EVENT_KIND_COLORS.custom;
        return (
          <li key={e.id}>
            <Link to={`/events?event=${encodeURIComponent(e.id)}`} className="flex items-start gap-3 px-3 py-2 hover:bg-zinc-800/30">
              <span className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full" style={{ background: `${color}1f`, color: inkColor(color) }}>
                <Icon className="size-3.5" />
              </span>
              <div className="min-w-0 flex-1">
                <div className="truncate text-[13px] text-zinc-100">{e.title}</div>
                <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-zinc-500">
                  <span style={{ color: inkColor(color) }}>{eventKindLabel(kind)}</span>
                  {e.service && <span className="text-zinc-400">{e.service}</span>}
                  {e.env && <span>{e.env}</span>}
                  {e.version && <span className="font-mono">{e.version}</span>}
                  {e.author && <span>by {e.author}</span>}
                </div>
              </div>
              <span className="shrink-0 pt-0.5 text-[11px] whitespace-nowrap text-zinc-500" title={formatDateTime(e.ts, { second: '2-digit' })}>
                {formatDateTime(e.ts)}
              </span>
            </Link>
          </li>
        );
      })}
    </ul>
  );
}

// ---------------------------------------------------------------- monitors

function MonitorSummary({ data, display }: { data: DataOf<'monitors'>; display: 'counts' | 'list' | 'both' }) {
  const list = useMemo(
    () => [...data.monitors].sort((a, b) => MONITOR_ORDER.indexOf(a.status as never) - MONITOR_ORDER.indexOf(b.status as never) || a.name.localeCompare(b.name)),
    [data.monitors],
  );
  if (!list.length) return <Placeholder text={data.total ? 'No monitors match this cell’s filters' : 'No monitors yet'} className="py-10" />;
  const counts = new Map<string, number>();
  for (const m of list) counts.set(m.status, (counts.get(m.status) ?? 0) + 1);
  const tiles = MONITOR_ORDER.filter((s) => s === 'up' || s === 'down' || counts.get(s));
  return (
    <div className="flex flex-col gap-2 p-3">
      {display !== 'list' && (
        <div className="grid gap-2" style={{ gridTemplateColumns: `repeat(${tiles.length}, minmax(0, 1fr))` }}>
          {tiles.map((s) => {
            const n = counts.get(s) ?? 0;
            return (
              <div key={s} className="flex min-w-0 flex-col items-center justify-center rounded-md border border-zinc-800/70 bg-zinc-950/40 px-1 py-2.5">
                <span className={clsx('tabular text-2xl leading-none font-semibold', n ? STATUS_META[s].text : 'text-zinc-600')}>{n}</span>
                <span className="mt-1 flex items-center gap-1 truncate text-[10px] tracking-wide text-zinc-500 uppercase">
                  <span className={clsx('size-1.5 rounded-full', STATUS_META[s].dot)} />
                  {STATUS_META[s].label}
                </span>
              </div>
            );
          })}
        </div>
      )}
      {display !== 'counts' && (
        <div className="-mx-1">
          {list.map((m) => (
            <Link key={m.id} to={`/monitors/${m.id}`} className="flex h-7 items-center gap-2 rounded px-1 text-xs hover:bg-zinc-800/40">
              <StatusDot status={m.status as MonitorStatus} pulse={false} />
              <MonitorTypeIcon type={m.type as never} className="size-3.5" />
              <span className="min-w-0 flex-1 truncate text-zinc-200">{m.name}</span>
              <span className="tabular shrink-0 text-zinc-500">{formatLatency(m.lastLatencyMs)}</span>
              <span className={clsx('tabular w-16 shrink-0 text-right', uptimeColor(m.uptime))} title="Uptime in this time range">
                {formatPct(m.uptime)}
              </span>
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- SLO

function SloSummary({ data, title }: { data: DataOf<'slo'>; title: string }) {
  const s = data.slo;
  const st = s.status;
  const meeting = st.sli !== null && st.sli >= s.target;
  const named = title.trim().toLowerCase() === s.name.trim().toLowerCase();
  return (
    <div className="flex flex-wrap items-end gap-x-8 gap-y-3 p-3">
      <div className="min-w-0">
        <div className="flex items-baseline gap-2 text-[11px]">
          <Link to={`/slos/${s.id}`} className="truncate text-zinc-400 hover:text-zinc-100">
            {named ? 'View SLO →' : s.name}
          </Link>
          <span className="shrink-0 text-zinc-500">
            {s.target}% · {s.windowDays}d
          </span>
        </div>
        <div className="mt-1.5 flex items-end gap-2">
          <span className={clsx('tabular text-3xl leading-none font-semibold tracking-tight', st.sli === null ? 'text-zinc-500' : meeting ? 'text-emerald-300' : 'text-rose-300')}>
            {formatPct(st.sli, 3)}
          </span>
          <span className="pb-0.5 text-[11px] text-zinc-500">{st.sli === null ? 'no data yet' : meeting ? 'meeting target' : 'below target'}</span>
        </div>
      </div>
      <div className="min-w-48 flex-1">
        <div className="mb-1 text-[10px] tracking-wide text-zinc-500 uppercase">Error budget left</div>
        <BudgetBar remaining={st.budgetRemaining} />
      </div>
      <div className="flex gap-4 text-[11px] text-zinc-500">
        <span>
          Burn 1h <span className={clsx('tabular font-medium', burnColor(st.burnRate1h, s.pageBurnRate))}>{formatBurn(st.burnRate1h)}</span>
        </span>
        <span>
          Burn 6h <span className={clsx('tabular font-medium', burnColor(st.burnRate6h, s.pageBurnRate))}>{formatBurn(st.burnRate6h)}</span>
        </span>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- alerts

function AlertList({ data, status }: { data: DataOf<'alerts'>; status: string }) {
  if (!data.alerts.length)
    return <Placeholder icon={<CircleCheck className="text-emerald-400" />} title={`No ${status === 'open' ? 'open' : status} alerts`} text="All quiet in this time range." className="py-8" />;
  return (
    <div className="p-1.5">
      {data.alerts.map((a) => (
        <Link key={a.id} to={`/alerts/${a.id}`} className="flex items-center gap-2 rounded px-1.5 py-1.5 hover:bg-zinc-800/40">
          <SeverityBadge severity={a.severity as Severity} />
          <div className="min-w-0 flex-1">
            <div className="truncate text-xs text-zinc-200">{a.summary}</div>
            <div className="truncate text-[11px] text-zinc-500">
              {a.monitorName ?? a.serviceName ?? a.source} · <RelativeTime value={a.createdAt} />
            </div>
          </div>
          <AlertStatusBadge status={a.status} />
        </Link>
      ))}
      {data.total > data.alerts.length && (
        <Link to={`/alerts?status=${status}`} className="block px-1.5 pt-1 text-[11px] text-zinc-500 hover:text-zinc-300">
          {data.total - data.alerts.length} more…
        </Link>
      )}
    </div>
  );
}

const EVENT_VERB: Record<string, string> = {
  created: 'Triggered',
  acknowledged: 'Acknowledged',
  resolved: 'Resolved',
  escalated: 'Escalated',
  escalation_requested: 'Escalation requested',
  escalation_stopped: 'Escalation stopped',
  notified: 'Notified',
  notification_failed: 'Notification failed',
  note: 'Note',
  maintenance: 'Maintenance',
};

function AlertSummary({ alert: a }: { alert: DataOf<'alert'>['alert'] }) {
  const [all, setAll] = useState(false);
  const logs = all ? a.logs : a.logs.slice(-6);
  return (
    <div className="space-y-3 p-3">
      <div className="flex items-start gap-2.5">
        <SeverityBadge severity={a.severity as Severity} />
        <div className="min-w-0 flex-1">
          <Link to={`/alerts/${a.id}`} className="text-sm font-medium text-zinc-100 hover:underline">
            {a.summary}
          </Link>
          <div className="mt-0.5 flex flex-wrap gap-x-2 text-[11px] text-zinc-500">
            <span>#{a.id}</span>
            <span>{a.monitorName ?? a.serviceName ?? a.source}</span>
            <span>opened {formatDateTime(a.createdAt)}</span>
            {a.dedupCount > 0 && <span>{a.dedupCount + 1} events merged</span>}
          </div>
        </div>
        <AlertStatusBadge status={a.status} />
      </div>
      {a.details.trim() && <pre className="max-h-40 overflow-auto rounded-md border border-zinc-800 bg-zinc-950/60 px-2.5 py-2 font-mono text-[11px] whitespace-pre-wrap text-zinc-300">{a.details}</pre>}
      {(a.acknowledgedAt || a.resolvedAt) && (
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-zinc-500">
          {a.acknowledgedAt && (
            <span>
              Acknowledged {a.acknowledgedBy ? `by ${a.acknowledgedBy} ` : ''}after {formatDuration((Date.parse(a.acknowledgedAt) - Date.parse(a.createdAt)) / 1000)}
            </span>
          )}
          {a.resolvedAt && (
            <span>
              Resolved {a.resolvedBy ? `by ${a.resolvedBy} ` : ''}after {formatDuration((Date.parse(a.resolvedAt) - Date.parse(a.createdAt)) / 1000)}
            </span>
          )}
        </div>
      )}
      {a.logs.length > 0 && (
        <ol className="relative space-y-1.5 border-l border-zinc-800 pl-4">
          {logs.map((l, i) => (
            <li key={i} className="relative text-xs">
              <span className="absolute top-1.5 -left-[19px] size-1.5 rounded-full bg-zinc-600 ring-2 ring-zinc-900" />
              <span className="text-zinc-500">{formatDateTime(l.at, { second: '2-digit' })}</span> <span className="font-medium text-zinc-300">{EVENT_VERB[l.event] ?? l.event}</span>
              {l.user && <span className="text-zinc-400"> · {l.user}</span>}
              {l.message && <span className="text-zinc-400"> · {l.message}</span>}
            </li>
          ))}
          {a.logs.length > logs.length && (
            <li>
              <button type="button" onClick={() => setAll(true)} className="text-[11px] text-zinc-500 hover:text-zinc-300">
                Show all {pluralize(a.logs.length, 'entry', 'entries')}
              </button>
            </li>
          )}
        </ol>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- incident

function IncidentSummary({ incident: i }: { incident: DataOf<'incident'>['incident'] }) {
  const [all, setAll] = useState(false);
  const end = i.resolvedAt ? Date.parse(i.resolvedAt) : Date.now();
  const start = Date.parse(i.impactStartedAt ?? i.detectedAt ?? i.declaredAt);
  const timeline = all ? i.timeline : i.timeline.slice(-5);
  const state = i.state as IncidentState;
  return (
    <div className="space-y-3 p-3">
      <div className="flex flex-wrap items-start gap-2.5">
        <SeverityChip severity={i.severity as IncidentSeverity} />
        <div className="min-w-0 flex-1">
          <Link to={incidentHref(i.key)} className="text-sm font-medium text-zinc-100 hover:underline">
            <span className="font-mono text-zinc-400">{i.key}</span> {i.title}
          </Link>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-zinc-500">
            <span>{STATUS_LABEL[i.status as IncidentStatus] ?? i.status}</span>
            {i.commander && (
              <span className="inline-flex items-center gap-1">
                <Users className="size-3" />
                {i.commander}
              </span>
            )}
            {i.services.map((s) => (
              <Link key={s.id} to={`/services/${s.id}`} className="text-zinc-400 hover:text-zinc-200">
                {s.name}
              </Link>
            ))}
            {i.customerImpact && <Badge tone="rose">Customer impact</Badge>}
          </div>
        </div>
        {STATE_META[state] ? <StateBadge state={state} /> : <Badge>{i.state}</Badge>}
      </div>
      <dl className="grid grid-cols-2 gap-x-6 gap-y-1.5 text-xs sm:grid-cols-4">
        <Fact label="Declared" value={formatDateTime(i.declaredAt)} />
        <Fact label="Impact" value={i.impactStartedAt ? formatSpan(i.impactStartedAt, i.impactEndedAt) : '—'} />
        <Fact label={i.resolvedAt ? 'Resolved' : 'Open for'} value={i.resolvedAt ? formatDateTime(i.resolvedAt) : formatDuration((end - Date.parse(i.declaredAt)) / 1000)} />
        <Fact label="Duration" value={Number.isFinite(start) ? formatDuration(Math.max(0, end - start) / 1000) : '—'} />
      </dl>
      {(i.summary.trim() || i.rootCause.trim()) && (
        <div className="grid gap-3 sm:grid-cols-2">
          {i.summary.trim() && <TextBlock label="Summary" text={i.summary} />}
          {i.rootCause.trim() && <TextBlock label="Root cause" text={i.rootCause} />}
        </div>
      )}
      {i.updates.length > 0 && (
        <div>
          <div className="mb-1 text-[10px] tracking-wide text-zinc-500 uppercase">Latest update</div>
          <div className="rounded-md border border-zinc-800/70 bg-zinc-950/40 px-2.5 py-2 text-xs">
            <span className="font-medium text-zinc-200">{STATUS_LABEL[i.updates[0]!.status as IncidentStatus] ?? i.updates[0]!.status}</span>
            <span className="text-zinc-500"> · {formatDateTime(i.updates[0]!.at)}</span>
            <p className="mt-1 whitespace-pre-wrap text-zinc-300">{i.updates[0]!.message}</p>
          </div>
        </div>
      )}
      {i.timeline.length > 0 && (
        <div>
          <div className="mb-1 text-[10px] tracking-wide text-zinc-500 uppercase">Timeline</div>
          <ol className="relative space-y-1.5 border-l border-zinc-800 pl-4">
            {i.timeline.length > timeline.length && (
              <li>
                <button type="button" onClick={() => setAll(true)} className="text-[11px] text-zinc-500 hover:text-zinc-300">
                  Show {i.timeline.length - timeline.length} earlier entries
                </button>
              </li>
            )}
            {timeline.map((t, n) => (
              <li key={n} className="relative text-xs">
                <span className="absolute top-1.5 -left-[19px] size-1.5 rounded-full bg-zinc-600 ring-2 ring-zinc-900" />
                <span className="text-zinc-500">{formatDateTime(t.at)}</span>
                {t.author && <span className="text-zinc-400"> · {t.author}</span>}
                <span className="text-zinc-300">
                  {' · '}
                  <Inline text={t.body} />
                </span>
              </li>
            ))}
          </ol>
        </div>
      )}
    </div>
  );
}

/** "Dec 8, 07:53 AM – 08:38 AM" within a day, both dates otherwise. */
function formatSpan(from: string, to: string | null): string {
  if (!to) return `${formatDateTime(from)} – ongoing`;
  const sameDay = new Date(from).toDateString() === new Date(to).toDateString();
  return `${formatDateTime(from)} – ${sameDay ? formatTime(to) : formatDateTime(to)}`;
}

function Fact({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-[10px] tracking-wide text-zinc-500 uppercase">{label}</dt>
      <dd className="text-zinc-200 [overflow-wrap:anywhere]">{value}</dd>
    </div>
  );
}

function TextBlock({ label, text }: { label: string; text: string }) {
  return (
    <div className="min-w-0">
      <div className="mb-1 text-[10px] tracking-wide text-zinc-500 uppercase">{label}</div>
      <NotebookMarkdown text={text} compact />
    </div>
  );
}

/** Shown in the cell header when the cell shows frozen data. */
export function SnapshotNote({ cell }: { cell: Cell }) {
  if (!cell.snapshot) return null;
  const s = cell.snapshot;
  return (
    <span
      className="inline-flex shrink-0 items-center gap-1 rounded-full bg-sky-500/10 px-1.5 py-px text-[10px] font-medium text-sky-300 ring-1 ring-sky-500/25 ring-inset"
      title={`Data from ${formatDateTime(s.from)} – ${formatDateTime(s.to)}, frozen ${formatDateTime(s.takenAt)}${s.takenBy ? ` by ${s.takenBy}` : ''}`}
    >
      <Snowflake className="size-3" />
      Snapshot
    </span>
  );
}
