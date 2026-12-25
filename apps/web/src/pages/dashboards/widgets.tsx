// Dashboard widgets: one card (title, warnings, actions menu) around a renderer per widget type.
// Data widgets run their queries through the telemetry query seam; the others read monitors,
// SLOs and alerts through the existing hooks.
import { clsx } from 'clsx';
import {
  Activity,
  BellPlus,
  Braces,
  ChartBar,
  ChartLine,
  CircleCheck,
  CircleX,
  CopyPlus,
  Database,
  Ellipsis,
  ExternalLink,
  GripVertical,
  Hash,
  LayoutPanelLeft,
  LayoutPanelTop,
  LayoutTemplate,
  Maximize2,
  Pencil,
  PlugZap,
  ScrollText,
  Siren,
  StickyNote,
  Table2,
  Target,
  Trash2,
  TriangleAlert,
  type LucideIcon,
} from 'lucide-react';
import { useContext, useEffect, useMemo, useRef, useState, type HTMLAttributes, type ReactNode } from 'react';
import { Link } from 'react-router';
import {
  applyTitleVariables,
  applyVariables,
  formulaKey,
  formulaSeriesName,
  isDataWidget,
  primaryOutputKey,
  scalarOutputs,
  scalarTrend,
  WIDGET_META,
  type DataWidget,
  type ScalarSeries,
  type SortOrder,
  type TemplateVariable,
  type VariableValues,
  type Widget,
  type WidgetOf,
  type WidgetQuery,
  type WidgetType,
} from '@shared/dashboards';
import { metricChartScale } from '@shared/metrics';
import { groupKey, groupLabel, type Point, type QueryResponse, type QueryResultSeries } from '@shared/query';
import { Menu, Modal, type MenuItem } from '../../components/overlay';
import { AlertStatusBadge, MonitorTypeIcon, SeverityBadge, StatusDot, STATUS_META, uptimeColor } from '../../components/status';
import { TimeseriesChart, type TimeseriesMarker, type TimeseriesSeries } from '../../components/timeseries';
import { IconButton, Spinner } from '../../components/ui';
import { RelativeTime } from '../../components/data';
import { ApiError, errorMessage } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { lineColor } from '../../lib/colors';
import { formatLatency, formatPct } from '../../lib/format';
import { useAlerts, useMonitors, useSlo } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import type { MonitorListItem } from '../../lib/types';
import { BudgetBar, burnColor, formatBurn } from '../slos/parts';
import { useLogSearch, useWidgetQuery, type LogEntry } from './api';
import { BoardContext } from './board-context';
import { GroupBody } from './Group';
import {
  autoTitle,
  COLOR_META,
  describeQuery,
  effectiveUnit,
  EXPLORER_LABEL,
  explorerTargets,
  formatWidgetValue,
  groupColor,
  matchFormat,
  monitorHref,
  nearestTimeSync,
  parseQueryError,
  seriesKey,
  useElementSize,
  valueScale,
  widgetRequest,
  type Range,
} from './lib';
import { Markdown } from './markdown';
import { WorkspaceWidgetBody } from './workspaceWidgets';

export const WIDGET_ICONS: Record<WidgetType, LucideIcon> = {
  timeseries: ChartLine,
  query_value: Hash,
  toplist: ChartBar,
  table: Table2,
  log_stream: ScrollText,
  monitor_summary: Activity,
  slo: Target,
  alert_list: Siren,
  note: StickyNote,
  sql: Database,
  plugin_datasource: PlugZap,
  plugin_panel: LayoutPanelLeft,
  group: LayoutPanelTop,
};

/** What every widget on a dashboard shares: the time range and the template variables. */
export interface WidgetContext {
  range: Range;
  values: VariableValues;
  variables: TemplateVariable[];
  /** Sets several variables at once; an empty value restores the default. */
  setVariables?: (patch: VariableValues) => void;
  onZoom?: (from: number, to: number) => void;
  syncId?: string;
  tv?: boolean;
  /** Public shared dashboards and report renders: read-only, no links into the app. */
  shared?: boolean;
}

export interface WidgetActions {
  onEdit?: () => void;
  onDuplicate?: () => void;
  onDelete?: () => void;
}

type Size = { width: number; height: number };
type WidgetData = ReturnType<typeof useWidgetData>;

/** The width once it stops changing, so resizing a widget does not refetch on every frame. */
function useSettledWidth(width: number): number {
  const [settled, setSettled] = useState(width);
  useEffect(() => {
    if (width === settled) return;
    if (!settled || !width) return setSettled(width);
    const timer = setTimeout(() => setSettled(width), 400);
    return () => clearTimeout(timer);
  }, [width, settled]);
  return settled || width;
}

function useWidgetData(widget: Widget, ctx: WidgetContext, measured: number) {
  const width = useSettledWidth(measured);
  const plan = isDataWidget(widget) && width > 0 ? widgetRequest(widget, ctx.values, ctx.range, width) : null;
  const query = useWidgetQuery(plan?.request ?? null);
  return { pending: plan?.pending ?? null, query };
}

export function widgetTitle(widget: Widget, values: VariableValues): string {
  return applyTitleVariables(widget.title.trim() || autoTitle(widget), values);
}

const TONE: Record<WidgetOf<'note' | 'group'>['options']['color'], string> = {
  none: 'border-transparent bg-transparent',
  yellow: 'border-amber-400/20 bg-amber-300/[0.07]',
  blue: 'border-sky-400/20 bg-sky-400/[0.07]',
  green: 'border-emerald-400/20 bg-emerald-400/[0.07]',
  red: 'border-rose-400/20 bg-rose-400/[0.07]',
  gray: 'border-zinc-700/70 bg-zinc-800/60',
};

/**
 * A widget with its header. `actions` adds the ⋯ menu (left out in previews); `handleProps` turn the
 * header into the drag handle in edit mode.
 */
export function WidgetCard({
  widget,
  ctx,
  editing = false,
  actions,
  handleProps,
  header = true,
  className,
  onQueryError,
}: {
  widget: Widget;
  ctx: WidgetContext;
  editing?: boolean;
  actions?: WidgetActions;
  handleProps?: HTMLAttributes<HTMLDivElement>;
  header?: boolean;
  className?: string;
  /** Reports the query error (or null) so the widget editor can show it next to the failing query. */
  onQueryError?: (error: unknown) => void;
}) {
  const [bodyRef, size] = useElementSize<HTMLDivElement>();
  const data = useWidgetData(widget, ctx, size.width);
  const queryError: unknown = data.query.error ?? null;
  const reportError = useRef(onQueryError);
  reportError.current = onQueryError;
  useEffect(() => reportError.current?.(queryError), [queryError]);
  const [expanded, setExpanded] = useState(false);
  const canEdit = useCan('responder');
  const title = widgetTitle(widget, ctx.values);
  const isNote = widget.type === 'note';
  const isGroup = widget.type === 'group';
  const showHeader = header && (!isNote || editing || Boolean(widget.title.trim()));
  const warnings = data.query.data?.warnings ?? [];
  const menu = actions ? <WidgetMenu widget={widget} ctx={ctx} canEdit={canEdit} actions={canEdit ? actions : {}} onExpand={() => setExpanded(true)} /> : null;

  return (
    <div
      className={clsx(
        'group/widget relative flex h-full min-h-0 flex-col rounded-lg border transition-colors',
        isNote || (isGroup && widget.options.color !== 'none') ? TONE[widget.options.color] : isGroup ? 'border-zinc-800/80' : 'border-zinc-800/80 bg-zinc-900/60',
        isNote && editing && widget.options.color === 'none' && 'border-dashed border-zinc-700/80',
        className,
      )}
    >
      {showHeader && (
        <div
          {...handleProps}
          className={clsx('flex h-8 shrink-0 items-center gap-1 pr-1 pl-3', editing && 'cursor-grab touch-none active:cursor-grabbing', handleProps?.className)}
        >
          {editing && <GripVertical className="-ml-1.5 size-3.5 shrink-0 text-zinc-600" aria-hidden />}
          {isGroup && widget.options.packId && !ctx.shared && (
            <span title={widget.options.packName ? `Powerpack “${widget.options.packName}”` : 'Powerpack'} className="mr-0.5 inline-flex shrink-0">
              <LayoutTemplate className="size-3.5 text-accent-300" aria-label="Powerpack" />
            </span>
          )}
          <h3 className={clsx('min-w-0 flex-1 truncate font-medium', ctx.tv ? 'text-sm' : 'text-[13px]', title ? 'text-zinc-200' : 'text-zinc-500')} title={title}>
            {title || WIDGET_META[widget.type].label}
          </h3>
          {warnings.length > 0 && <WarningsTip warnings={warnings} />}
          {menu}
        </div>
      )}
      {!showHeader && menu && (
        <div className="absolute top-1 right-1 z-10 opacity-0 transition-opacity group-hover/widget:opacity-100 focus-within:opacity-100 has-[[role=menu]]:opacity-100">{menu}</div>
      )}
      <div ref={bodyRef} className={clsx('relative min-h-0 flex-1', !isGroup && 'overflow-hidden', showHeader ? 'rounded-b-lg' : 'rounded-lg')}>
        <WidgetBody widget={widget} ctx={ctx} data={data} size={size} />
      </div>
      {expanded && (
        <Modal open onClose={() => setExpanded(false)} title={title || WIDGET_META[widget.type].label} size="full">
          <BoardContext value={null}>
            <div className={isGroup ? 'min-h-80' : 'h-[68vh] min-h-80'}>
              <WidgetCard widget={widget} ctx={{ ...ctx, syncId: undefined }} header={false} className="border-zinc-800/60" />
            </div>
          </BoardContext>
        </Modal>
      )}
    </div>
  );
}

function WarningsTip({ warnings }: { warnings: string[] }) {
  return (
    <span data-no-drag className="group/warn relative inline-flex p-1" tabIndex={0} aria-label={`${warnings.length} query warning${warnings.length === 1 ? '' : 's'}`}>
      <TriangleAlert className="size-3.5 text-amber-400" />
      <span
        role="tooltip"
        className="pointer-events-none invisible absolute top-full right-0 z-40 mt-1 w-72 rounded-md border border-zinc-700/80 bg-zinc-900 p-2 text-[11px] leading-relaxed text-zinc-300 opacity-0 shadow-xl shadow-black/60 transition-opacity group-hover/warn:visible group-hover/warn:opacity-100 group-focus/warn:visible group-focus/warn:opacity-100"
      >
        {warnings.map((w, i) => (
          <span key={i} className="block not-first:mt-1">
            {w}
          </span>
        ))}
      </span>
    </span>
  );
}

function WidgetMenu({ widget, ctx, canEdit, actions, onExpand }: { widget: Widget; ctx: WidgetContext; canEdit: boolean; actions: WidgetActions; onExpand: () => void }) {
  const board = useContext(BoardContext);
  const items: MenuItem[] = [];
  if (actions.onEdit) items.push({ label: 'Edit', icon: <Pencil />, onClick: actions.onEdit });
  if (actions.onDuplicate) items.push({ label: 'Duplicate', icon: <CopyPlus />, onClick: actions.onDuplicate });
  if (canEdit && board) items.push(...board.menuFor(widget));
  items.push({ label: 'Expand', icon: <Maximize2 />, onClick: onExpand });
  const targets = explorerTargets(widget, ctx.values, ctx.range);
  const monitor = canEdit ? monitorHref(widget, ctx.values) : null;
  if (targets.length || monitor) items.push('divider');
  for (const t of targets)
    items.push({ label: targets.length > 1 ? `Open ${t.name} in ${EXPLORER_LABEL[t.source]}` : `View in ${EXPLORER_LABEL[t.source]}`, icon: <ExternalLink />, href: t.href });
  if (monitor) items.push({ label: 'Create monitor', icon: <BellPlus />, href: monitor });
  items.push('divider', {
    label: 'Copy JSON',
    icon: <Braces />,
    onClick: () => {
      navigator.clipboard.writeText(JSON.stringify(widget, null, 2)).then(
        () => toast.success('Widget JSON copied'),
        () => toast.error('Could not copy the widget', { description: 'The browser blocked clipboard access.' }),
      );
    },
  });
  if (actions.onDelete) items.push('divider', { label: 'Delete', icon: <Trash2 />, danger: true, onClick: actions.onDelete });
  return (
    <span data-no-drag className="inline-flex">
      <Menu
        width="w-64"
        items={items}
        trigger={({ open, toggle }) => (
          <IconButton size="sm" label="Widget actions" onClick={toggle} aria-expanded={open} className={clsx('text-zinc-500', open && 'bg-zinc-800 text-zinc-200')}>
            <Ellipsis />
          </IconButton>
        )}
      />
    </span>
  );
}

// ---------------------------------------------------------------- bodies

function WidgetBody({ widget, ctx, data, size }: { widget: Widget; ctx: WidgetContext; data: WidgetData; size: Size }) {
  switch (widget.type) {
    case 'timeseries':
      return <DataState data={data}>{(res) => <TimeseriesBody widget={widget} response={res} ctx={ctx} />}</DataState>;
    case 'query_value':
      return <DataState data={data}>{(res) => <QueryValueBody widget={widget} response={res} size={size} />}</DataState>;
    case 'toplist':
      return <DataState data={data}>{(res) => <ToplistBody widget={widget} response={res} ctx={ctx} />}</DataState>;
    case 'table':
      return <DataState data={data}>{(res) => <TableBody widget={widget} response={res} ctx={ctx} />}</DataState>;
    case 'log_stream':
      return <LogStreamBody widget={widget} ctx={ctx} />;
    case 'monitor_summary':
      return <MonitorSummaryBody widget={widget} />;
    case 'slo':
      return <SloBody widget={widget} />;
    case 'alert_list':
      return <AlertListBody widget={widget} />;
    case 'note':
      return <NoteBody widget={widget} values={ctx.values} />;
    case 'group':
      return <GroupBody widget={widget} ctx={ctx} />;
    case 'sql':
    case 'plugin_datasource':
    case 'plugin_panel':
      return ctx.shared ? <Placeholder title="Workspace only" /> : <WorkspaceWidgetBody key={widget.type} widget={widget} ctx={ctx} height={size.height} />;
  }
}

export function Placeholder({ icon, title, text, className }: { icon?: ReactNode; title?: ReactNode; text?: ReactNode; className?: string }) {
  return (
    <div className={clsx('flex h-full flex-col items-center justify-center gap-1.5 px-4 text-center', className)}>
      {icon && <span className="text-zinc-600 [&_svg]:size-5">{icon}</span>}
      {title && <p className="text-xs font-medium text-zinc-300">{title}</p>}
      {text && <p className="max-w-xs text-xs leading-relaxed text-zinc-500">{text}</p>}
    </div>
  );
}

export function Loading() {
  return (
    <div className="flex h-full items-center justify-center">
      <Spinner />
    </div>
  );
}

export function WidgetError({ error }: { error: unknown }) {
  const parsed = parseQueryError(errorMessage(error));
  const where = parsed.query ? `Query ${parsed.query}` : parsed.formula ? `Formula ${parsed.formula}` : null;
  return (
    <div className="flex h-full flex-col items-center justify-center gap-1.5 px-4 text-center" role="alert">
      <CircleX className="size-4 text-rose-400" />
      <p className="line-clamp-4 max-w-md text-xs leading-relaxed break-words text-rose-300">
        {where && <span className="font-medium text-rose-200">{where}: </span>}
        {parsed.message}
      </p>
    </div>
  );
}

export const hasPoints = (series: QueryResultSeries[]) => series.some((s) => s.points.some(([, v]) => v !== null));

function DataState({ data, children }: { data: WidgetData; children: (res: QueryResponse) => ReactNode }) {
  if (data.pending) return <Placeholder icon={<ChartLine />} text={data.pending} />;
  const q = data.query;
  if (q.error && !q.data) return <WidgetError error={q.error} />;
  if (!q.data) return <Loading />;
  if (!hasPoints(q.data.series)) return <Placeholder text="No data in this time range" />;
  return <>{children(q.data)}</>;
}

// ---------------------------------------------------------------- series naming

interface Output {
  /** Column key: the query name or `f1`, `f2`… */
  key: string;
  /** `QueryResultSeries.query` of its series. */
  series: string;
  label: string;
}

function shortQueryLabel(q: WidgetQuery): string {
  if (q.source !== 'metrics') return describeQuery({ ...q, query: '', groupBy: [] });
  const text = q.query.trim();
  const brace = text.indexOf('{');
  return (brace > 0 ? text.slice(0, brace) : text.split(/\s+by\s+/)[0]!) || q.name;
}

/** The visible queries and formulas of a widget, in display order. */
function widgetOutputs(w: DataWidget, aliases: Record<string, string> = {}): Output[] {
  const out: Output[] = [];
  for (const q of w.options.queries) if (!q.hidden) out.push({ key: q.name, series: q.name, label: aliases[q.name]?.trim() || shortQueryLabel(q) });
  w.options.formulas.forEach((f, i) => {
    if (!f.formula.trim()) return;
    const key = formulaKey(i);
    out.push({ key, series: formulaSeriesName(f), label: aliases[key]?.trim() || formulaSeriesName(f) });
  });
  return out;
}

function seriesLabel(s: QueryResultSeries, outputs: Output[]): string {
  const group = groupLabel(s.group);
  const output = outputs.find((o) => o.series === s.query);
  if (!group) return outputs.length > 1 ? (output?.label ?? s.label) : s.label || output?.label || s.query;
  return outputs.length > 1 ? `${output?.label ?? s.query} · ${group}` : group;
}

// ---------------------------------------------------------------- group click → variables

/** Variables whose tag appears in a series group, with the value to select. */
function groupTargets(group: Record<string, string>, ctx: WidgetContext): VariableValues {
  const out: VariableValues = {};
  if (!ctx.setVariables) return out;
  for (const v of ctx.variables) if (group[v.tag] !== undefined) out[v.name] = group[v.tag]!;
  return out;
}

/** Selects the group's values in the matching variables, or clears them when they are already selected. */
function selectGroup(targets: VariableValues, ctx: WidgetContext) {
  const names = Object.keys(targets);
  if (!names.length || !ctx.setVariables) return;
  const selected = names.every((n) => ctx.values[n] === targets[n]);
  ctx.setVariables(selected ? Object.fromEntries(names.map((n) => [n, ''])) : targets);
}

function groupHint(targets: VariableValues, ctx: WidgetContext): string | undefined {
  const names = Object.keys(targets);
  if (!names.length) return undefined;
  if (names.every((n) => ctx.values[n] === targets[n])) return 'Click to clear the dashboard filter';
  return `Click to set ${names.map((n) => `$${n} = ${targets[n]}`).join(', ')}`;
}

// ---------------------------------------------------------------- timeseries

function chartScale(series: Array<{ points: Point[] }>, unit: string | null, stacked: boolean) {
  let max = 0;
  const totals = new Map<number, number>();
  for (const s of series)
    for (const [t, v] of s.points) {
      if (v === null) continue;
      const size = stacked ? (totals.get(t) ?? 0) + Math.abs(v) : Math.abs(v);
      if (stacked) totals.set(t, size);
      if (size > max) max = size;
    }
  return metricChartScale(unit, max);
}

export function TimeseriesBody({
  widget,
  response,
  ctx,
  markers,
}: {
  widget: WidgetOf<'timeseries'>;
  response: QueryResponse;
  ctx: WidgetContext;
  /** Moments highlighted on the chart (deploys, an alert firing). */
  markers?: TimeseriesMarker[];
}) {
  const o = widget.options;
  const outputs = useMemo(() => widgetOutputs(widget), [widget]);
  const all = useMemo<TimeseriesSeries[]>(
    () => response.series.map((s, i) => ({ key: seriesKey(s), label: seriesLabel(s, outputs), points: s.points, color: groupColor(s.group, i) })),
    [response.series, outputs],
  );
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set());
  const visible = useMemo(() => all.filter((s) => !hidden.has(s.key)), [all, hidden]);
  const unit = effectiveUnit(o.unit, response.series) ?? null;
  const scale = useMemo(() => chartScale(visible, unit, o.stacked), [visible, unit, o.stacked]);
  const scaled = useMemo(
    () => (scale.factor === 1 ? visible : visible.map((s) => ({ ...s, points: s.points.map(([t, v]): Point => [t, v === null ? null : v * scale.factor]) }))),
    [visible, scale.factor],
  );
  const [chartRef, chart] = useElementSize<HTMLDivElement>();
  const showLegend = o.legend === 'bottom' || (o.legend === 'auto' && all.length > 1);
  const thresholds = o.markers.map((m) => ({ value: m.value * scale.factor, label: m.label, color: COLOR_META[m.color].hex, extendDomain: true }));

  const clickLegend = (key: string, toggle: boolean) =>
    setHidden((prev) => {
      if (toggle) {
        const next = new Set(prev);
        if (next.has(key)) next.delete(key);
        else next.add(key);
        return next;
      }
      const others = all.filter((s) => s.key !== key).map((s) => s.key);
      const isolated = !prev.has(key) && others.every((k) => prev.has(k));
      return isolated ? new Set() : new Set(others);
    });

  return (
    <div className="flex h-full flex-col px-2 pb-2">
      {scale.caption && <div className="-mt-1 pl-1 text-[10px] leading-4 text-zinc-500">{scale.caption}</div>}
      <div ref={chartRef} className="min-h-0 flex-1">
        {chart.height > 0 && (
          <TimeseriesChart
            series={scaled}
            type={o.display}
            stacked={o.stacked}
            height={chart.height}
            from={ctx.range.from}
            to={ctx.range.to}
            format={scale.format}
            onZoom={ctx.onZoom}
            thresholds={thresholds}
            markers={markers}
            legend="none"
            syncId={ctx.syncId}
            syncMethod={nearestTimeSync}
            yMin={o.yMin === undefined ? undefined : o.yMin * scale.factor}
            yMax={o.yMax === undefined ? undefined : o.yMax * scale.factor}
            emptyLabel={hidden.size ? 'Every series is hidden — click a legend item' : undefined}
          />
        )}
      </div>
      {showLegend && (
        <div className="mt-1.5 flex max-h-[3.75rem] shrink-0 flex-wrap gap-x-3 gap-y-0.5 overflow-y-auto pl-1 text-[11px]">
          {all.map((s) => {
            const off = hidden.has(s.key);
            return (
              <button
                key={s.key}
                type="button"
                data-no-drag
                title="Click to show only this series, ⌘/Ctrl-click to hide or show it"
                onClick={(e) => clickLegend(s.key, e.metaKey || e.ctrlKey || e.altKey)}
                className={clsx('inline-flex max-w-72 cursor-pointer items-center gap-1.5 leading-5', off ? 'text-zinc-600' : 'text-zinc-400 hover:text-zinc-100')}
              >
                <span className="size-2 shrink-0 rounded-sm" style={{ background: off ? 'var(--color-zinc-700)' : s.color }} />
                <span className="truncate">{s.label}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- query value

export function Sparkline({ points, color, className }: { points: Point[]; color: string; className?: string }) {
  const paths = useMemo(() => {
    const valid = points.filter(([, v]) => v !== null && Number.isFinite(v)) as Array<[number, number]>;
    if (valid.length < 2) return null;
    const t0 = points[0]![0];
    const t1 = points[points.length - 1]![0];
    let lo = Infinity;
    let hi = -Infinity;
    for (const [, v] of valid) {
      lo = Math.min(lo, v);
      hi = Math.max(hi, v);
    }
    const x = (t: number) => ((t - t0) / (t1 - t0 || 1)) * 100;
    const y = (v: number) => 38 - ((v - lo) / (hi - lo || 1)) * 34;
    let line = '';
    let area = '';
    let seg: Array<[number, number]> = [];
    const flush = () => {
      if (seg.length > 1) {
        const d = seg.map(([px, py], i) => `${i ? 'L' : 'M'}${px.toFixed(2)},${py.toFixed(2)}`).join('');
        line += d;
        area += `${d}L${seg[seg.length - 1]![0].toFixed(2)},40L${seg[0]![0].toFixed(2)},40Z`;
      }
      seg = [];
    };
    for (const [t, v] of points) {
      if (v === null || !Number.isFinite(v)) flush();
      else seg.push([x(t), y(v)]);
    }
    flush();
    return { line, area };
  }, [points]);
  if (!paths) return null;
  return (
    <svg viewBox="0 0 100 40" preserveAspectRatio="none" className={className} aria-hidden>
      <path d={paths.area} fill={color} fillOpacity={0.1} />
      <path d={paths.line} fill="none" stroke={lineColor(color)} strokeOpacity={0.55} strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

const REDUCER_LABEL = { avg: 'average', sum: 'sum', min: 'minimum', max: 'maximum', last: 'latest', overall: 'overall value' } as const;

export function QueryValueBody({ widget, response, size }: { widget: WidgetOf<'query_value'>; response: QueryResponse; size: Size }) {
  const o = widget.options;
  const { value, unit, error } = useMemo(() => {
    const key = primaryOutputKey(widget);
    const scalars = scalarOutputs(widget, response, () => o.reducer, true);
    const s = key ? scalars.outputs[key]?.[0] : undefined;
    return { value: s?.value ?? null, unit: o.unit?.trim() || s?.unit, error: scalars.error };
  }, [widget, response, o.reducer, o.unit]);
  const spark = useMemo(() => (o.sparkline ? scalarTrend(widget, response, o.reducer) : null), [o.sparkline, widget, response, o.reducer]);
  const text = formatWidgetValue(value, unit, o.precision);
  const format = matchFormat(value, o.conditionalFormats);
  const meta = format ? COLOR_META[format.color] : null;
  const fontSize = Math.round(Math.max(14, Math.min(size.height * 0.42, (size.width * 0.88) / Math.max(1, text.length * 0.6), 120)));
  if (error) return <WidgetError error={new Error(error)} />;
  if (value === null) return <Placeholder text="No data in this time range" />;
  return (
    <div className={clsx('relative flex h-full flex-col items-center justify-center', meta?.tint)} title={`${REDUCER_LABEL[o.reducer]} over the time range`}>
      {spark && size.height > 70 && <Sparkline points={spark} color={meta?.hex ?? '#818cf8'} className="pointer-events-none absolute inset-x-0 bottom-0 h-[38%] w-full" />}
      <div className={clsx('tabular relative leading-none font-semibold tracking-tight whitespace-nowrap', meta ? meta.text : 'text-zinc-50')} style={{ fontSize }}>
        {text}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- top list

export function ToplistBody({ widget, response, ctx }: { widget: WidgetOf<'toplist'>; response: QueryResponse; ctx: WidgetContext }) {
  const o = widget.options;
  const { rows, unit, error } = useMemo(() => {
    const key = primaryOutputKey(widget);
    const scalars = scalarOutputs(widget, response, () => o.reducer);
    const list = (key ? scalars.outputs[key] : undefined) ?? [];
    const ranked = list
      .filter((s): s is ScalarSeries & { value: number } => s.value !== null && Number.isFinite(s.value))
      .sort((a, b) => (o.order === 'desc' ? b.value - a.value : a.value - b.value))
      .slice(0, o.limit);
    return { rows: ranked, unit: o.unit?.trim() || list.find((s) => s.unit)?.unit, error: scalars.error };
  }, [widget, response, o.reducer, o.order, o.limit, o.unit]);
  if (error) return <WidgetError error={new Error(error)} />;
  if (!rows.length) return <Placeholder text="No data in this time range" />;
  const max = Math.max(...rows.map((r) => Math.abs(r.value))) || 1;
  const scale = valueScale(rows.map((r) => r.value));
  return (
    <div className="flex h-full flex-col gap-1 overflow-y-auto px-3 pb-3">
      {rows.map((s, i) => {
        const { value } = s;
        const targets = groupTargets(s.group, ctx);
        const clickable = Object.keys(targets).length > 0;
        const active = clickable && Object.keys(targets).every((n) => ctx.values[n] === targets[n]);
        const content = (
          <>
            <span
              className={clsx('absolute inset-y-0 left-0 rounded', active ? 'bg-accent-500/35' : 'bg-accent-500/[0.18]')}
              style={{ width: `${Math.max(1.5, (Math.abs(value) / max) * 100)}%` }}
            />
            <span className="relative w-4 shrink-0 text-right text-[10px] text-zinc-500 tabular-nums">{i + 1}</span>
            <span className="relative min-w-0 flex-1 truncate text-zinc-200">{groupLabel(s.group) || s.label}</span>
            <span className="tabular relative shrink-0 font-medium text-zinc-100">{formatWidgetValue(value, unit, undefined, scale)}</span>
          </>
        );
        const cls = 'relative flex h-7 shrink-0 items-center gap-2 overflow-hidden rounded px-2 text-left text-xs';
        return clickable ? (
          <button
            key={groupKey(s.group)}
            type="button"
            data-no-drag
            title={groupHint(targets, ctx)}
            aria-pressed={active}
            onClick={() => selectGroup(targets, ctx)}
            className={clsx(cls, 'cursor-pointer', active ? 'ring-1 ring-accent-400/70' : 'hover:ring-1 hover:ring-accent-400/40')}
          >
            {content}
          </button>
        ) : (
          <div key={groupKey(s.group)} className={cls}>
            {content}
          </div>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------- table

interface TableRow {
  key: string;
  group: Record<string, string>;
  values: Record<string, number | null>;
}

export function TableBody({ widget, response, ctx }: { widget: WidgetOf<'table'>; response: QueryResponse; ctx: WidgetContext }) {
  const o = widget.options;
  const [sort, setSort] = useState(o.sort);
  useEffect(() => setSort(o.sort), [o.sort]);
  const outputs = useMemo(() => widgetOutputs(widget, o.aliases), [widget, o.aliases]);
  const { tags, rows, units, error } = useMemo(() => {
    const scalars = scalarOutputs(widget, response, (name) => o.reducers?.[name] ?? o.reducer);
    const tagKeys: string[] = [];
    const byGroup = new Map<string, TableRow>();
    const unitByKey: Record<string, string | undefined> = {};
    for (const out of outputs)
      for (const s of scalars.outputs[out.key] ?? []) {
        for (const k of Object.keys(s.group)) if (!tagKeys.includes(k)) tagKeys.push(k);
        const gk = groupKey(s.group);
        let row = byGroup.get(gk);
        if (!row) byGroup.set(gk, (row = { key: gk, group: s.group, values: {} }));
        row.values[out.key] = s.value;
        unitByKey[out.key] ??= o.unit?.trim() || s.unit;
      }
    return { tags: tagKeys, rows: [...byGroup.values()], units: unitByKey, error: scalars.error };
  }, [widget, response, outputs, o.reducer, o.reducers, o.unit]);

  const sorted = useMemo(() => {
    const dir = sort.order === 'asc' ? 1 : -1;
    const isTag = tags.includes(sort.by);
    return [...rows]
      .sort((a, b) => {
        if (isTag) return dir * (a.group[sort.by] ?? '').localeCompare(b.group[sort.by] ?? '', undefined, { numeric: true });
        const av = a.values[sort.by] ?? null;
        const bv = b.values[sort.by] ?? null;
        if (av === null || bv === null) return av === bv ? 0 : av === null ? 1 : -1;
        return dir * (av - bv);
      })
      .slice(0, o.limit);
  }, [rows, sort, tags, o.limit]);

  if (error) return <WidgetError error={new Error(error)} />;
  const scales = Object.fromEntries(outputs.map((out) => [out.key, valueScale(sorted.map((r) => r.values[out.key]))]));
  const clickHeader = (by: string, isTag: boolean) =>
    setSort((s) => (s.by === by ? { by, order: s.order === 'asc' ? 'desc' : 'asc' } : { by, order: (isTag ? 'asc' : 'desc') as SortOrder }));
  const arrow = (key: string) => (sort.by === key ? (sort.order === 'asc' ? ' ↑' : ' ↓') : '');

  return (
    <div className="h-full overflow-auto">
      <table className="w-full border-collapse text-left text-xs">
        <thead className="sticky top-0 z-[1] bg-zinc-900 text-[11px] font-medium text-zinc-500">
          <tr>
            {tags.map((t) => (
              <th key={`tag:${t}`} className="px-3 py-1.5 font-medium whitespace-nowrap">
                <button type="button" data-no-drag className="cursor-pointer hover:text-zinc-300" onClick={() => clickHeader(t, true)}>
                  {t}
                  {arrow(t)}
                </button>
              </th>
            ))}
            {outputs.map((out) => (
              <th key={out.key} className="px-3 py-1.5 text-right font-medium whitespace-nowrap">
                <button type="button" data-no-drag className="cursor-pointer hover:text-zinc-300" title={out.label} onClick={() => clickHeader(out.key, false)}>
                  <span className="inline-block max-w-48 truncate align-bottom">{out.label}</span>
                  {arrow(out.key)}
                </button>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {sorted.map((row) => {
            const targets = groupTargets(row.group, ctx);
            const clickable = Object.keys(targets).length > 0;
            const active = clickable && Object.keys(targets).every((n) => ctx.values[n] === targets[n]);
            return (
              <tr
                key={row.key}
                title={groupHint(targets, ctx)}
                onClick={clickable ? () => selectGroup(targets, ctx) : undefined}
                className={clsx('border-t border-zinc-800/60', clickable && 'cursor-pointer hover:bg-zinc-800/40', active && 'bg-accent-500/10')}
              >
                {tags.map((t) => (
                  <td key={t} className="max-w-56 truncate px-3 py-1.5 text-zinc-200">
                    {row.group[t] ?? <span className="text-zinc-600">—</span>}
                  </td>
                ))}
                {outputs.map((out) => (
                  <td key={out.key} className="tabular px-3 py-1.5 text-right whitespace-nowrap text-zinc-100">
                    {formatWidgetValue(row.values[out.key], units[out.key], undefined, scales[out.key])}
                  </td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

// ---------------------------------------------------------------- log stream

export const LOG_STATUS_TONE: Record<string, string> = {
  emergency: 'text-rose-300',
  alert: 'text-rose-300',
  critical: 'text-rose-300',
  error: 'text-rose-300',
  warn: 'text-amber-300',
  warning: 'text-amber-300',
  notice: 'text-sky-300',
  info: 'text-sky-300',
  ok: 'text-emerald-300',
  debug: 'text-zinc-500',
  trace: 'text-zinc-500',
};

export function logColumn(entry: LogEntry, column: string): string {
  if (!column.startsWith('@')) {
    const v = (entry as unknown as Record<string, unknown>)[column];
    return v === null || v === undefined || v === '' ? '' : String(v);
  }
  const path = column.slice(1);
  let v: unknown = Object.prototype.hasOwnProperty.call(entry.attributes, path) ? entry.attributes[path] : undefined;
  if (v === undefined) {
    v = entry.attributes;
    for (const part of path.split('.')) v = v && typeof v === 'object' ? (v as Record<string, unknown>)[part] : undefined;
  }
  if (v === null || v === undefined) return '';
  return typeof v === 'object' ? JSON.stringify(v) : String(v);
}

function LogStreamBody({ widget, ctx }: { widget: WidgetOf<'log_stream'>; ctx: WidgetContext }) {
  const o = widget.options;
  const logs = useLogSearch({ query: applyVariables(o.query, 'logs', ctx.values), from: Math.round(ctx.range.from), to: Math.round(ctx.range.to), limit: o.limit, sort: 'desc' });
  if (logs.error instanceof ApiError && logs.error.status === 404)
    return <Placeholder icon={<ScrollText />} title="Logs are not available yet" text="This widget shows the latest log lines once logs arrive." />;
  if (logs.error && !logs.data) return <WidgetError error={logs.error} />;
  if (!logs.data) return <Loading />;
  if (!logs.data.logs.length) return <Placeholder text="No logs in this time range" />;
  return (
    <div className="h-full overflow-auto">
      <table className="w-full border-collapse text-left font-mono text-[11px]">
        <thead className="sticky top-0 z-[1] bg-zinc-900 font-sans text-[10px] font-medium tracking-wide text-zinc-500 uppercase">
          <tr>
            <th className="px-3 py-1.5 font-medium">Time</th>
            <th className="px-2 py-1.5 font-medium">Status</th>
            {o.columns.map((c) => (
              <th key={c} className={clsx('px-2 py-1.5 font-medium whitespace-nowrap', c.startsWith('@') && 'normal-case')}>
                {c}
              </th>
            ))}
            <th className="w-full px-2 py-1.5 font-medium">Message</th>
          </tr>
        </thead>
        <tbody>
          {logs.data.logs.map((l) => (
            <tr key={l.id} className="border-t border-zinc-800/50 hover:bg-zinc-800/30">
              <td className="px-3 py-1 whitespace-nowrap text-zinc-500" title={new Date(l.timestamp).toISOString()}>
                {new Date(l.timestamp).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' })}
              </td>
              <td className={clsx('px-2 py-1 whitespace-nowrap uppercase', LOG_STATUS_TONE[l.status.toLowerCase()] ?? 'text-zinc-400')}>{l.status}</td>
              {o.columns.map((c) => (
                <td key={c} className="max-w-40 truncate px-2 py-1 text-zinc-400">
                  {logColumn(l, c)}
                </td>
              ))}
              <td className="max-w-0 truncate px-2 py-1 text-zinc-200" title={l.message}>
                {l.message}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ---------------------------------------------------------------- monitor summary

export const MONITOR_ORDER = ['down', 'degraded', 'pending', 'maintenance', 'paused', 'up'] as const;

function MonitorSummaryBody({ widget }: { widget: WidgetOf<'monitor_summary'> }) {
  const o = widget.options;
  const monitors = useMonitors();
  const list = useMemo(() => {
    const q = o.query?.trim().toLowerCase();
    return (monitors.data ?? [])
      .filter(
        (m) =>
          (!q || m.name.toLowerCase().includes(q) || m.tags.some((t) => t.toLowerCase().includes(q))) &&
          (!o.types?.length || o.types.includes(m.type)) &&
          (!o.statuses?.length || o.statuses.includes(m.status)),
      )
      .sort((a, b) => MONITOR_ORDER.indexOf(a.status) - MONITOR_ORDER.indexOf(b.status) || a.name.localeCompare(b.name));
  }, [monitors.data, o.query, o.types, o.statuses]);
  if (monitors.error && !monitors.data) return <WidgetError error={monitors.error} />;
  if (!monitors.data) return <Loading />;
  if (!list.length) return <Placeholder icon={<Activity />} text={monitors.data.length ? 'No monitors match this widget’s filters' : 'No monitors yet'} />;
  const counts = new Map<string, number>();
  for (const m of list) counts.set(m.status, (counts.get(m.status) ?? 0) + 1);
  const tiles = MONITOR_ORDER.filter((s) => s === 'up' || s === 'down' || counts.get(s));
  return (
    <div className="flex h-full flex-col gap-2 px-3 pb-3">
      {o.display !== 'list' && (
        <div className={clsx('grid shrink-0 gap-2', o.display === 'counts' && 'flex-1')} style={{ gridTemplateColumns: `repeat(${tiles.length}, minmax(0, 1fr))` }}>
          {tiles.map((s) => {
            const n = counts.get(s) ?? 0;
            return (
              <div key={s} className="flex min-w-0 flex-col items-center justify-center rounded-md border border-zinc-800/70 bg-zinc-950/40 px-1 py-2">
                <span className={clsx('tabular leading-none font-semibold', o.display === 'counts' ? 'text-3xl' : 'text-xl', n ? STATUS_META[s].text : 'text-zinc-600')}>{n}</span>
                <span className="mt-1 flex items-center gap-1 truncate text-[10px] tracking-wide text-zinc-500 uppercase">
                  <span className={clsx('size-1.5 rounded-full', STATUS_META[s].dot)} />
                  {STATUS_META[s].label}
                </span>
              </div>
            );
          })}
        </div>
      )}
      {o.display !== 'counts' && (
        <div className="-mx-1 min-h-0 flex-1 overflow-y-auto">
          {list.map((m) => (
            <MonitorRow key={m.id} monitor={m} />
          ))}
        </div>
      )}
    </div>
  );
}

function MonitorRow({ monitor: m }: { monitor: MonitorListItem }) {
  return (
    <Link to={`/monitors/${m.id}`} data-no-drag className="flex h-7 items-center gap-2 rounded px-1 text-xs hover:bg-zinc-800/40">
      <StatusDot status={m.status} pulse={false} />
      <MonitorTypeIcon type={m.type} className="size-3.5" />
      <span className="min-w-0 flex-1 truncate text-zinc-200">{m.name}</span>
      <span className="tabular shrink-0 text-zinc-500">{formatLatency(m.lastLatencyMs)}</span>
      <span className={clsx('tabular w-16 shrink-0 text-right', uptimeColor(m.uptime24h))}>{formatPct(m.uptime24h)}</span>
    </Link>
  );
}

// ---------------------------------------------------------------- SLO

function SloBody({ widget }: { widget: WidgetOf<'slo'> }) {
  const id = widget.options.sloId;
  const slo = useSlo(id || undefined);
  if (!id) return <Placeholder icon={<Target />} text="Choose an SLO in the widget editor" />;
  if (slo.error instanceof ApiError && slo.error.status === 404) return <Placeholder icon={<Target />} title="SLO not found" text="It may have been deleted. Pick another SLO in the widget editor." />;
  if (slo.error && !slo.data) return <WidgetError error={slo.error} />;
  if (!slo.data) return <Loading />;
  const s = slo.data;
  const st = s.status;
  const meeting = st.sli !== null && st.sli >= s.target;
  // The title usually names the SLO already; then the link says where it goes instead.
  const named = widget.title.trim().toLowerCase() === s.name.trim().toLowerCase();
  return (
    <div className="flex h-full flex-col justify-between gap-2 px-3 pb-3">
      <div className="flex items-baseline justify-between gap-2 text-[11px]">
        <Link to={`/slos/${s.id}`} data-no-drag className="truncate text-zinc-400 hover:text-zinc-100">
          {named ? 'View SLO →' : s.name}
        </Link>
        <span className="shrink-0 text-zinc-500">
          {s.target}% · {s.windowDays}d
        </span>
      </div>
      <div className="flex items-end gap-2">
        <span className={clsx('tabular text-3xl leading-none font-semibold tracking-tight', st.sli === null ? 'text-zinc-500' : meeting ? 'text-emerald-300' : 'text-rose-300')}>
          {formatPct(st.sli, 3)}
        </span>
        <span className="pb-0.5 text-[11px] text-zinc-500">{st.sli === null ? 'no data yet' : meeting ? 'meeting target' : 'below target'}</span>
      </div>
      <div>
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

// ---------------------------------------------------------------- alert list

function AlertListBody({ widget }: { widget: WidgetOf<'alert_list'> }) {
  const o = widget.options;
  const alerts = useAlerts({ status: o.status, limit: o.limit, ...(o.serviceId ? { serviceId: o.serviceId } : {}) });
  if (alerts.error && !alerts.data) return <WidgetError error={alerts.error} />;
  if (!alerts.data) return <Loading />;
  if (!alerts.data.items.length)
    return <Placeholder icon={<CircleCheck className="text-emerald-400" />} title={`No ${o.status === 'open' ? 'open' : o.status} alerts`} text="All quiet." />;
  return (
    <div className="h-full overflow-y-auto px-2 pb-2">
      {alerts.data.items.map((a) => (
        <Link key={a.id} to={`/alerts/${a.id}`} data-no-drag className="flex items-center gap-2 rounded px-1.5 py-1.5 hover:bg-zinc-800/40">
          <SeverityBadge severity={a.severity} />
          <div className="min-w-0 flex-1">
            <div className="truncate text-xs text-zinc-200">{a.summary}</div>
            <div className="truncate text-[11px] text-zinc-500">
              {a.monitorName ?? a.serviceName ?? a.source} · <RelativeTime value={a.createdAt} />
            </div>
          </div>
          <AlertStatusBadge status={a.status} />
        </Link>
      ))}
      {alerts.data.total > alerts.data.items.length && (
        <Link to={`/alerts?status=${o.status}`} data-no-drag className="block px-1.5 pt-1 text-[11px] text-zinc-500 hover:text-zinc-300">
          {alerts.data.total - alerts.data.items.length} more…
        </Link>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- note

function NoteBody({ widget, values }: { widget: WidgetOf<'note'>; values: VariableValues }) {
  const o = widget.options;
  if (!o.text.trim()) return <Placeholder icon={<StickyNote />} text="Empty note — edit it to add Markdown text" />;
  return (
    <div className={clsx('h-full overflow-y-auto px-3 py-2', o.align === 'center' ? 'text-center' : o.align === 'right' ? 'text-right' : 'text-left')}>
      <Markdown text={applyTitleVariables(o.text, values)} />
    </div>
  );
}
