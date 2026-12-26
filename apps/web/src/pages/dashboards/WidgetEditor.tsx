// The widget editor: a large modal with a live preview (the renderer the dashboard uses), the widget
// type, its queries (metrics, logs or APM spans, plus formulas) and the display options of its type.
import { clsx } from 'clsx';
import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  ChartArea,
  ChartColumn,
  ChartLine,
  Milestone,
  CircleAlert,
  CopyPlus,
  ExternalLink,
  Eye,
  EyeOff,
  Plus,
  ScrollText,
  Trash2,
  TriangleAlert,
  Waypoints,
  X,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import {
  ALERT_LIST_STATUSES,
  clampLayout,
  COMPARATORS,
  DASHBOARD_LIMITS,
  defaultReducer,
  defaultWidgetOptions,
  formulaKey,
  formulaSeriesName,
  isDataWidget,
  isDataWidgetType,
  isWorkspaceWidgetType,
  MONITOR_STATUSES,
  VALUE_REDUCERS,
  WIDGET_COLORS,
  WIDGET_META,
  WIDGET_TYPES,
  type AlertListOptions,
  type Comparator,
  type DataWidget,
  type LogStreamOptions,
  type MonitorSummaryOptions,
  type NoteOptions,
  type QueryValueOptions,
  type SloOptions,
  type TableOptions,
  type TimeseriesOptions,
  type ToplistOptions,
  type ValueReducer,
  type Widget,
  type WidgetColor,
  type WidgetFormula,
  type WidgetOptionsMap,
  type WidgetQuery,
  type WidgetType,
} from '@shared/dashboards';
import { tryParseMetricExpression } from '@shared/metrics-query';
import { FormulaError, formulaRefs, MEASURE_AGGS, parseFormula, QUERY_SOURCES, type MeasureAgg, type QuerySource } from '@shared/query';
import { tryParseSearch } from '@shared/search';
import { MONITOR_TYPES, type MonitorType } from '@shared/types';
import { Checkbox, Field, FormGrid, Input, MultiSelect, SegmentedControl, Select, Textarea, Toggle } from '../../components/form';
import { Modal } from '../../components/overlay';
import { MONITOR_TYPE_META, STATUS_META } from '../../components/status';
import { Button, IconButton } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { confirmDialog, usePendingConfirm } from '../../lib/confirm';
import { pluralize } from '../../lib/format';
import { useServices, useSlos } from '../../lib/hooks';
import { Keyword } from '../metrics/builder';
import { ErrorCaret } from '../metrics/parts';
import { QueryRowEditor, RowBadge } from '../metrics/QueryEditor';
import { nextQueryName } from '../metrics/state';
import { useCustomWidgetData } from './api';
import { autoTitle, COLOR_META, describeQuery, parseQueryError, SOURCE_LABEL } from './lib';
import { PluginOptionsEditor, SqlOptionsEditor, workspacePrompt } from './workspaceWidgets';
import { WIDGET_ICONS, WidgetCard, type WidgetContext } from './widgets';

// ---------------------------------------------------------------- validation (mirrors the API)

type Issue = { message: string; severity: 'incomplete' | 'invalid'; position?: number };
type Issues = Map<string, Issue>;

const FIELD_RE = /^@?[A-Za-z_][\w.\-/@]*$/;
const VARIABLE_RE = /\$[a-z][a-z0-9_]*/g;
/** Variables become same-length placeholders, so parse errors still point at the right character. */
const blankVariables = (text: string) => text.replace(VARIABLE_RE, (m) => 'x'.repeat(m.length));
const needsField = (agg: MeasureAgg) => agg !== 'count' && agg !== 'error_rate';

function queryIssue(q: WidgetQuery): Issue | null {
  if (q.source === 'metrics') {
    if (!q.query.trim()) return { message: 'Enter a metric query', severity: 'incomplete' };
    const r = tryParseMetricExpression(blankVariables(q.query));
    return r.ok ? null : { message: r.error, severity: 'invalid', position: r.position };
  }
  const r = tryParseSearch(blankVariables(q.query));
  return r.error ? { message: r.error.message, severity: 'invalid', position: r.error.position } : null;
}

function fieldIssue(q: WidgetQuery): Issue | null {
  if (q.source === 'metrics') return null;
  const m = q.measure ?? { agg: 'count' };
  const field = m.field?.trim() ?? '';
  if (needsField(m.agg) && !field) return { message: 'Choose the field to measure, such as @duration', severity: 'invalid' };
  if (needsField(m.agg) && !FIELD_RE.test(field)) return { message: `"${field}" is not a valid field name`, severity: 'invalid' };
  const bad = (q.groupBy ?? []).find((g) => !FIELD_RE.test(g.trim()));
  return bad === undefined ? null : { message: `"${bad}" is not a valid group-by field`, severity: 'invalid' };
}

function formulaIssue(text: string, names: ReadonlySet<string>): Issue | null {
  try {
    const refs = formulaRefs(parseFormula(text.trim()));
    if (!refs.length) return { message: 'Use at least one query, as in a * 100', severity: 'invalid' };
    const missing = refs.find((r) => !names.has(r));
    return missing ? { message: `There is no query named "${missing}"`, severity: 'invalid' } : null;
  } catch (err) {
    if (err instanceof FormulaError) return { message: err.message, severity: 'invalid' };
    throw err;
  }
}

/** Problems keyed by where they show: `q:<name>`, `field:<name>`, `f:<index>`, `log`, `slo` or `note`. */
function widgetIssues(w: Widget): Issues {
  const out: Issues = new Map();
  if (isDataWidget(w)) {
    const names = new Set(w.options.queries.map((q) => q.name));
    for (const q of w.options.queries) {
      const qi = queryIssue(q);
      if (qi) out.set(`q:${q.name}`, qi);
      const fi = fieldIssue(q);
      if (fi) out.set(`field:${q.name}`, fi);
    }
    w.options.formulas.forEach((f, i) => {
      const issue = f.formula.trim() ? formulaIssue(f.formula, names) : null;
      if (issue) out.set(`f:${i}`, issue);
    });
  } else if (isWorkspaceWidgetType(w.type)) {
    const message = workspacePrompt(w);
    if (message) out.set('workspace', { message, severity: 'incomplete' });
  } else if (w.type === 'log_stream') {
    const r = tryParseSearch(blankVariables(w.options.query));
    if (r.error) out.set('log', { message: r.error.message, severity: 'invalid', position: r.error.position });
  } else if (w.type === 'slo') {
    if (!w.options.sloId) out.set('slo', { message: 'Choose an SLO', severity: 'incomplete' });
  } else if (w.type === 'note') {
    if (w.options.text.length > DASHBOARD_LIMITS.note) out.set('note', { message: `Notes hold at most ${DASHBOARD_LIMITS.note.toLocaleString()} characters`, severity: 'invalid' });
  }
  return out;
}

// ---------------------------------------------------------------- cleaning (what is saved and previewed)

const clampInt = (n: number, min: number, max: number) => Math.min(max, Math.max(min, Math.round(n)));
const finite = (n: number | undefined) => (n !== undefined && Number.isFinite(n) ? n : undefined);
const trimmed = (s: string | undefined) => s?.trim() || undefined;

function cleanQuery(q: WidgetQuery): WidgetQuery {
  const out: WidgetQuery = { name: q.name, source: q.source, query: q.query.trim() };
  if (q.source !== 'metrics') {
    const agg = q.measure?.agg ?? 'count';
    const field = q.measure?.field?.trim();
    out.measure = needsField(agg) && field ? { agg, field } : { agg };
    const groupBy = (q.groupBy ?? []).map((g) => g.trim()).filter(Boolean).slice(0, 4);
    if (groupBy.length) out.groupBy = groupBy;
    if (q.source === 'spans' && q.entryOnly) out.entryOnly = true;
  }
  if (q.limit !== undefined && Number.isFinite(q.limit)) out.limit = clampInt(q.limit, 1, 500);
  if (q.hidden) out.hidden = true;
  return out;
}

/** The columns of a table: visible queries, then formulas (keys `f1`, `f2`… by position). */
function tableColumns(queries: WidgetQuery[], formulas: WidgetFormula[]) {
  const cols: Array<{ key: string; kind: 'query' | 'formula'; label: string }> = [];
  for (const q of queries) if (!q.hidden) cols.push({ key: q.name, kind: 'query', label: describeQuery(q) });
  formulas.forEach((f, i) => f.formula.trim() && cols.push({ key: formulaKey(i), kind: 'formula', label: formulaSeriesName(f) }));
  return cols;
}

/** Trims text, clamps numbers, drops empty formulas and fixes table keys: the widget as saved. */
export function cleanWidget(w: Widget): Widget {
  const base = { id: w.id, title: w.title.trim(), layout: clampLayout(w.layout, w.type) };
  if (isDataWidget(w)) {
    const o = w.options;
    const kept = o.formulas.flatMap((f, i) => (f.formula.trim() ? [{ f, i }] : []));
    const formulas = kept.map(({ f }) => (f.alias?.trim() ? { formula: f.formula.trim(), alias: f.alias.trim() } : { formula: f.formula.trim() }));
    const queries = o.queries.map(cleanQuery);
    const data = { queries, formulas };
    switch (w.type) {
      case 'timeseries': {
        const t = w.options;
        const markers = t.markers
          .filter((m) => Number.isFinite(m.value))
          .map((m) => ({ value: m.value, color: m.color, ...(m.label?.trim() ? { label: m.label.trim() } : {}) }));
        return { ...base, type: w.type, options: { ...t, ...data, unit: trimmed(t.unit), yMin: finite(t.yMin), yMax: finite(t.yMax), markers } };
      }
      case 'query_value': {
        const v = w.options;
        const conditionalFormats = v.conditionalFormats.filter((f) => Number.isFinite(f.value));
        return { ...base, type: w.type, options: { ...v, ...data, unit: trimmed(v.unit), precision: clampInt(v.precision, 0, 6), conditionalFormats } };
      }
      case 'toplist':
        return { ...base, type: w.type, options: { ...w.options, ...data, unit: trimmed(w.options.unit), limit: clampInt(w.options.limit, 1, 100) } };
      case 'table': {
        const t = w.options;
        // Formula keys follow positions, so dropping an empty formula renumbers the ones after it.
        const keyMap = new Map(kept.map(({ i }, j) => [formulaKey(i), formulaKey(j)]));
        const names = new Set(queries.map((q) => q.name));
        const remap = (key: string) => (names.has(key) ? key : (keyMap.get(key) ?? null));
        const columns = tableColumns(queries, formulas).map((c) => c.key);
        const by = remap(t.sort.by);
        const aliases: Record<string, string> = {};
        for (const [key, label] of Object.entries(t.aliases)) {
          const k = remap(key);
          if (k && columns.includes(k) && label.trim()) aliases[k] = label.trim();
        }
        const sort = { by: by && columns.includes(by) ? by : (columns[0] ?? queries[0]?.name ?? 'a'), order: t.sort.order };
        const reducers = Object.fromEntries(Object.entries(t.reducers ?? {}).filter(([name]) => names.has(name)));
        return { ...base, type: w.type, options: { ...t, ...data, unit: trimmed(t.unit), limit: clampInt(t.limit, 1, 500), sort, aliases, reducers } };
      }
    }
  }
  switch (w.type) {
    case 'log_stream':
      return { ...base, type: w.type, options: { ...w.options, query: w.options.query.trim(), limit: clampInt(w.options.limit, 1, 1000) } };
    case 'monitor_summary': {
      const m = w.options;
      return {
        ...base,
        type: w.type,
        options: { display: m.display, query: trimmed(m.query), types: m.types?.length ? m.types : undefined, statuses: m.statuses?.length ? m.statuses : undefined },
      };
    }
    case 'alert_list':
      return { ...base, type: w.type, options: { ...w.options, serviceId: w.options.serviceId || undefined, limit: clampInt(w.options.limit, 1, 100) } };
    default:
      return { ...w, ...base };
  }
}

// ---------------------------------------------------------------- switching type and source

/** Changes the queries of a widget; a reducer that was their default stays the default. */
function patchData(o: DataWidget['options'], patch: Partial<DataWidget['options']>): DataWidget['options'] {
  const next = { ...o, ...patch };
  if ('reducer' in next && next.reducer === defaultReducer(o.queries)) next.reducer = defaultReducer(next.queries);
  return next;
}

function convertType(w: Widget, type: WidgetType, stashed: unknown, isNew: boolean): Widget {
  let options = (stashed ? structuredClone(stashed) : defaultWidgetOptions(type)) as WidgetOptionsMap[WidgetType];
  if (isDataWidgetType(type)) {
    if (isDataWidget(w)) options = patchData(options as DataWidget['options'], { queries: w.options.queries, formulas: w.options.formulas });
    else if (w.type === 'log_stream' && w.options.query.trim() && !stashed)
      options = patchData(options as DataWidget['options'], { queries: [{ name: 'a', source: 'logs', query: w.options.query, measure: { agg: 'count' } }], formulas: [] });
  } else if (type === 'log_stream' && isDataWidget(w) && !stashed) {
    const logs = w.options.queries.find((q) => q.source === 'logs');
    if (logs) options = { ...(options as LogStreamOptions), query: logs.query };
  }
  const meta = WIDGET_META[type];
  const layout = isNew ? { x: 0, y: 0, w: meta.defW, h: meta.defH } : clampLayout(w.layout, type);
  return { ...w, type, options, layout } as Widget;
}

function emptyQuery(name: string, source: QuerySource, hidden?: boolean): WidgetQuery {
  const q: WidgetQuery = source === 'metrics' ? { name, source, query: '' } : { name, source, query: '', measure: { agg: 'count' } };
  if (hidden) q.hidden = true;
  return q;
}

// ---------------------------------------------------------------- small inputs

const codeClass =
  'block min-h-7 w-full resize-none rounded-md border bg-zinc-950/60 px-2 py-[5px] font-mono text-xs leading-4 text-zinc-100 [field-sizing:content] placeholder:text-zinc-600 focus:ring-2 focus:outline-none';
const codeTone = (bad: boolean) => (bad ? 'border-rose-500/50 focus:ring-rose-500/20' : 'border-zinc-800 hover:border-zinc-700 focus:border-accent-500/70 focus:ring-accent-500/20');
const chipBox =
  'relative flex min-h-7 flex-wrap items-center gap-1 rounded-md border border-zinc-800 bg-zinc-950/60 px-1 py-0.5 transition-colors hover:border-zinc-700 focus-within:border-accent-500/70 focus-within:ring-2 focus-within:ring-accent-500/20';

/**
 * A number field that lets people clear and retype freely: the draft only takes finite numbers,
 * out-of-range values are clamped on blur (and when saving). `onClear` makes the field optional.
 */
function NumField({
  value,
  onChange,
  onClear,
  min,
  max,
  int,
  placeholder,
  suffix,
  label,
  id,
  className,
}: {
  value: number | undefined;
  onChange: (v: number) => void;
  onClear?: () => void;
  min?: number;
  max?: number;
  int?: boolean;
  placeholder?: string;
  suffix?: string;
  label?: string;
  id?: string;
  className?: string;
}) {
  const [text, setText] = useState<string | null>(null);
  const normalize = (n: number) => {
    let v = int ? Math.round(n) : n;
    if (min !== undefined) v = Math.max(min, v);
    if (max !== undefined) v = Math.min(max, v);
    return v;
  };
  return (
    <div className={clsx('relative flex items-center', className)}>
      <Input
        id={id}
        type="number"
        inputMode="decimal"
        inputSize="sm"
        aria-label={label}
        value={text ?? (value === undefined ? '' : String(value))}
        min={min}
        max={max}
        step={int ? 1 : 'any'}
        placeholder={placeholder}
        className={clsx('tabular', suffix && 'pr-12')}
        onChange={(e) => {
          const raw = e.target.value;
          setText(raw);
          if (raw.trim() === '') return onClear?.();
          const n = Number(raw);
          if (Number.isFinite(n)) onChange(n);
        }}
        onBlur={() => {
          setText(null);
          if (value !== undefined && normalize(value) !== value) onChange(normalize(value));
        }}
      />
      {suffix && <span className="pointer-events-none absolute right-2.5 text-xs text-zinc-500">{suffix}</span>}
    </div>
  );
}

/** Compact chips for field lists (group-by, log columns); Enter or comma adds, Backspace removes. */
function ChipsInput({
  value,
  onChange,
  max,
  placeholder,
  suggestions = [],
  label,
  className,
}: {
  value: string[];
  onChange: (v: string[]) => void;
  max: number;
  placeholder: string;
  suggestions?: string[];
  label: string;
  className?: string;
}) {
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const listId = useId();
  const add = (raw: string) => {
    const v = raw.trim().replace(/,+$/, '').trim();
    if (!v) return;
    if (!FIELD_RE.test(v)) return setError(`"${v}" is not a valid field name`);
    setText('');
    setError(null);
    if (!value.includes(v) && value.length < max) onChange([...value, v]);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' || e.key === ',') {
      if (e.metaKey || e.ctrlKey) return add(text);
      e.preventDefault();
      add(text);
    } else if (e.key === 'Backspace' && !text && value.length) {
      onChange(value.slice(0, -1));
    }
  };
  return (
    <div className={clsx('flex min-w-0 flex-col gap-1', className)}>
      <div className={chipBox}>
        {value.map((v) => (
          <span key={v} className="inline-flex h-5 max-w-full items-center gap-0.5 rounded bg-zinc-800 pr-0.5 pl-1.5 font-mono text-[11px] text-zinc-200">
            <span className="truncate">{v}</span>
            <button
              type="button"
              aria-label={`Remove ${v}`}
              onClick={() => onChange(value.filter((x) => x !== v))}
              className="flex size-4 cursor-pointer items-center justify-center rounded text-zinc-500 hover:bg-zinc-700 hover:text-zinc-200"
            >
              <X className="size-3" />
            </button>
          </span>
        ))}
        {value.length < max && (
          <input
            list={listId}
            value={text}
            aria-label={label}
            maxLength={200}
            spellCheck={false}
            placeholder={value.length ? '' : placeholder}
            onChange={(e) => {
              setText(e.target.value);
              setError(null);
              // Picking a datalist suggestion adds it right away.
              const native = e.nativeEvent as InputEvent;
              if ((!native.inputType || native.inputType === 'insertReplacementText') && suggestions.includes(e.target.value)) add(e.target.value);
            }}
            onKeyDown={onKeyDown}
            onBlur={() => add(text)}
            className="h-6 min-w-16 flex-1 bg-transparent px-1 font-mono text-xs text-zinc-100 placeholder:text-zinc-600 focus:outline-none"
          />
        )}
        <datalist id={listId}>
          {suggestions
            .filter((s) => !value.includes(s))
            .map((s) => (
              <option key={s} value={s} />
            ))}
        </datalist>
      </div>
      {error && <p className="text-[11px] text-rose-300">{error}</p>}
    </div>
  );
}

export const NOTE_SWATCH: Record<NoteOptions['color'], { label: string; className: string }> = {
  none: { label: 'No background', className: 'bg-[linear-gradient(135deg,transparent_44%,#71717a_44%,#71717a_56%,transparent_56%)] ring-1 ring-zinc-600 ring-inset' },
  yellow: { label: 'Yellow', className: 'bg-amber-300/80' },
  blue: { label: 'Blue', className: 'bg-sky-400/80' },
  green: { label: 'Green', className: 'bg-emerald-400/80' },
  red: { label: 'Red', className: 'bg-rose-400/80' },
  gray: { label: 'Gray', className: 'bg-zinc-500' },
};

export function Swatches<T extends string>({ value, onChange, colors, label }: { value: T; onChange: (c: T) => void; colors: Array<{ value: T; label: string; className: string }>; label: string }) {
  return (
    <div role="radiogroup" aria-label={label} className="flex h-7 items-center gap-1.5">
      {colors.map((c) => (
        <button
          key={c.value}
          type="button"
          role="radio"
          aria-checked={value === c.value}
          aria-label={c.label}
          title={c.label}
          onClick={() => onChange(c.value)}
          className={clsx(
            'size-4.5 cursor-pointer rounded-full transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-400',
            c.className,
            value === c.value ? 'outline-2 outline-offset-2 outline-zinc-200' : 'opacity-60 hover:opacity-100',
          )}
        />
      ))}
    </div>
  );
}

const widgetColors = WIDGET_COLORS.map((c) => ({ value: c, label: COLOR_META[c].label, className: COLOR_META[c].dot }));

function ColorPicker({ value, onChange }: { value: WidgetColor; onChange: (c: WidgetColor) => void }) {
  return <Swatches value={value} onChange={onChange} colors={widgetColors} label="Color" />;
}

function AddLink({ onClick, disabled, children }: { onClick: () => void; disabled?: boolean; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="inline-flex w-fit cursor-pointer items-center gap-1 rounded px-1 py-0.5 text-xs font-medium text-accent-300 hover:text-accent-200 disabled:cursor-not-allowed disabled:opacity-50"
    >
      <Plus className="size-3.5" />
      {children}
    </button>
  );
}

function Section({ title, description, aside, children }: { title: string; description?: ReactNode; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-3 border-t border-zinc-800/70 pt-4">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <div className="min-w-0">
          <h3 className="text-[13px] font-semibold text-zinc-100">{title}</h3>
          {description && <p className="mt-0.5 text-xs text-zinc-500">{description}</p>}
        </div>
        {aside}
      </div>
      {children}
    </section>
  );
}

/** A problem under the input it is about; `data-editor-issue` lets Save scroll to the first one. */
function IssueText({ issue, text }: { issue: Issue; text?: string }) {
  if (issue.position !== undefined && text !== undefined)
    return (
      <div data-editor-issue>
        <ErrorCaret text={text} position={issue.position} error={issue.message} />
      </div>
    );
  return (
    <p data-editor-issue className={clsx('flex items-center gap-1 text-[11px]', issue.severity === 'invalid' ? 'text-rose-300' : 'text-amber-300')}>
      <CircleAlert className="size-3 shrink-0" />
      {issue.message}
    </p>
  );
}

function ServerIssue({ message }: { message: string }) {
  return (
    <p data-editor-issue className="flex items-start gap-1 text-[11px] text-rose-300">
      <CircleAlert className="mt-px size-3 shrink-0" />
      <span>
        <span className="font-medium">The query failed:</span> {message}
      </span>
    </p>
  );
}

// ---------------------------------------------------------------- queries

const SOURCE_ICON: Record<QuerySource, LucideIcon> = { metrics: ChartLine, logs: ScrollText, spans: Waypoints, events: Milestone };
const SOURCE_OPTIONS = QUERY_SOURCES.map((s) => {
  const Icon = SOURCE_ICON[s];
  return { value: s, label: SOURCE_LABEL[s], icon: <Icon /> };
});
const SOURCE_HINT: Record<QuerySource, string> = {
  metrics: 'A metric expression: aggregator, metric, tag filter and group-by',
  logs: 'Count or measure the logs matching a search',
  spans: 'Count or measure the spans matching a search',
  events: 'Count deployments, configuration and infrastructure events',
};

const AGG_LABEL: Record<MeasureAgg, string> = {
  count: 'Count',
  cardinality: 'Unique count',
  sum: 'Sum',
  avg: 'Average',
  min: 'Minimum',
  max: 'Maximum',
  p50: 'p50',
  p75: 'p75',
  p90: 'p90',
  p95: 'p95',
  p99: 'p99',
  error_rate: 'Error rate',
};
const AGG_OPTIONS = MEASURE_AGGS.map((a) => ({ value: a, label: AGG_LABEL[a] }));

const FIELDS: Record<Exclude<QuerySource, 'metrics'>, { measure: string[]; groupBy: string[] }> = {
  events: { measure: [], groupBy: ['kind', 'service', 'host', 'source', 'env', 'alert_type', 'version'] },
  logs: { measure: ['@duration', '@http.status_code', '@bytes', 'host', 'service'], groupBy: ['service', 'host', 'status', 'source', 'env', '@http.status_code'] },
  spans: { measure: ['@duration', '@http.status_code', 'resource', 'service'], groupBy: ['service', 'resource', 'operation', 'env', 'status', '@http.status_code'] },
};

function RowActions({ children }: { children: ReactNode }) {
  return <div className="flex h-7 shrink-0 items-center gap-0.5 opacity-60 transition-opacity group-hover/row:opacity-100 focus-within:opacity-100">{children}</div>;
}

function SearchQueryRow({
  q,
  issues,
  canRemove,
  canDuplicate,
  onPatch,
  onRemove,
  onDuplicate,
}: {
  q: WidgetQuery;
  issues: ReactNode;
  canRemove: boolean;
  canDuplicate: boolean;
  onPatch: (fn: (q: WidgetQuery) => WidgetQuery) => void;
  onRemove: () => void;
  onDuplicate: () => void;
}) {
  const source = q.source === 'metrics' ? 'logs' : q.source;
  const m = q.measure ?? { agg: 'count' as const };
  const listId = useId();
  const badSearch = tryParseSearch(blankVariables(q.query)).error !== null;
  return (
    <div className="group/row flex flex-col gap-1 rounded-lg px-2 py-1.5 transition-colors hover:bg-zinc-800/25">
      <div className="flex items-start gap-2">
        <div className="flex h-7 shrink-0 items-center gap-1">
          <RowBadge name={q.name} kind="query" dim={q.hidden} />
          <IconButton
            size="sm"
            label={q.hidden ? 'Show on graph' : 'Hide from graph'}
            onClick={() => onPatch((c) => ({ ...c, hidden: !c.hidden || undefined }))}
            className={q.hidden ? 'text-zinc-600' : 'text-zinc-400'}
          >
            {q.hidden ? <EyeOff /> : <Eye />}
          </IconButton>
        </div>
        <div className={clsx('flex min-w-0 flex-1 flex-col gap-1.5', q.hidden && 'opacity-60')}>
          <textarea
            value={q.query}
            rows={1}
            spellCheck={false}
            aria-label={`Search for query ${q.name}`}
            aria-invalid={badSearch || undefined}
            placeholder={source === 'events' ? 'kind:deployment service:checkout env:$env' : source === 'spans' ? 'service:checkout resource:"POST /pay" env:$env — empty matches every span' : 'service:web status:error env:$env — empty matches every log'}
            onChange={(e) => {
              const query = e.target.value.replace(/\n/g, ' ');
              onPatch((c) => ({ ...c, query }));
            }}
            onKeyDown={(e) => e.key === 'Enter' && !(e.metaKey || e.ctrlKey) && e.preventDefault()}
            className={clsx(codeClass, codeTone(badSearch))}
          />
          <div className="flex flex-wrap items-center gap-1.5">
            <Keyword>show</Keyword>
            <Select
              inputSize="sm"
              aria-label={`Measure for query ${q.name}`}
              value={m.agg}
              options={source === 'events' ? AGG_OPTIONS.filter((a) => a.value === 'count') : AGG_OPTIONS}
              className="w-32"
              onChange={(e) => {
                const agg = e.target.value as MeasureAgg;
                onPatch((c) => {
                  const field = c.measure?.field?.trim() || (c.source === 'spans' ? '@duration' : '');
                  return { ...c, measure: needsField(agg) ? { agg, field } : { agg } };
                });
              }}
            />
            {needsField(m.agg) && (
              <>
                <Keyword>of</Keyword>
                <input
                  list={listId}
                  value={m.field ?? ''}
                  spellCheck={false}
                  maxLength={200}
                  aria-label={`Field for query ${q.name}`}
                  placeholder="@duration"
                  onChange={(e) => {
                    const field = e.target.value;
                    onPatch((c) => ({ ...c, measure: { agg: c.measure?.agg ?? 'count', field } }));
                  }}
                  className={clsx('h-7 w-40 rounded-md border bg-zinc-950/60 px-2 font-mono text-xs text-zinc-100 placeholder:text-zinc-600 focus:ring-2 focus:outline-none', codeTone(false))}
                />
                <datalist id={listId}>
                  {FIELDS[source].measure.map((f) => (
                    <option key={f} value={f} />
                  ))}
                </datalist>
              </>
            )}
            <Keyword>by</Keyword>
            <ChipsInput
              value={q.groupBy ?? []}
              max={4}
              label={`Group query ${q.name} by`}
              placeholder="everything (add a field)"
              suggestions={FIELDS[source].groupBy}
              onChange={(groupBy) => onPatch((c) => ({ ...c, groupBy }))}
              className="min-w-44 flex-1"
            />
            <Keyword>top</Keyword>
            <NumField
              label={`Maximum groups for query ${q.name}`}
              value={q.limit}
              int
              min={1}
              max={500}
              placeholder="auto"
              className="w-20"
              onChange={(limit) => onPatch((c) => ({ ...c, limit }))}
              onClear={() => onPatch(({ limit: _limit, ...c }) => c)}
            />
            {source === 'spans' && (
              <Checkbox
                checked={Boolean(q.entryOnly)}
                onChange={(entryOnly) => onPatch((c) => ({ ...c, entryOnly: entryOnly || undefined }))}
                label={<span className="text-xs">Entry spans only</span>}
                className="ml-1"
              />
            )}
          </div>
        </div>
        <RowActions>
          <IconButton size="sm" label="Duplicate query" onClick={onDuplicate} disabled={!canDuplicate}>
            <CopyPlus />
          </IconButton>
          <IconButton size="sm" label="Remove query" onClick={onRemove} disabled={!canRemove} className="hover:text-rose-300">
            <Trash2 />
          </IconButton>
        </RowActions>
      </div>
      {issues && <div className="flex flex-col gap-1 pl-[3.75rem]">{issues}</div>}
    </div>
  );
}

function MetricQueryRow({
  q,
  canRemove,
  canDuplicate,
  onPatch,
  onRemove,
  onDuplicate,
}: {
  q: WidgetQuery;
  canRemove: boolean;
  canDuplicate: boolean;
  onPatch: (fn: (q: WidgetQuery) => WidgetQuery) => void;
  onRemove: () => void;
  onDuplicate: () => void;
}) {
  const parse = useMemo(() => (q.query.trim() ? tryParseMetricExpression(q.query) : null), [q.query]);
  return (
    <QueryRowEditor
      row={{ name: q.name, text: q.query }}
      parse={parse}
      hidden={Boolean(q.hidden)}
      canRemove={canRemove}
      canDuplicate={canDuplicate}
      onChange={(text) => onPatch((c) => ({ ...c, query: text }))}
      onToggleHidden={() => onPatch((c) => ({ ...c, hidden: !c.hidden || undefined }))}
      onRemove={onRemove}
      onDuplicate={onDuplicate}
    />
  );
}

function FormulaRow({
  index,
  formula,
  issues,
  placeholder,
  onChange,
  onRemove,
}: {
  index: number;
  formula: WidgetFormula;
  issues: ReactNode;
  placeholder: string;
  onChange: (f: WidgetFormula) => void;
  onRemove: () => void;
}) {
  const bad = Boolean(issues);
  return (
    <div className="group/row flex flex-col gap-1 rounded-lg px-2 py-1.5 transition-colors hover:bg-zinc-800/25">
      <div className="flex items-start gap-2">
        <div className="flex h-7 w-[3.25rem] shrink-0 items-center">
          <RowBadge name={formulaKey(index)} kind="formula" />
        </div>
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <input
            value={formula.formula}
            spellCheck={false}
            maxLength={1000}
            aria-label={`Formula ${formulaKey(index)}`}
            aria-invalid={bad || undefined}
            placeholder={placeholder}
            onChange={(e) => onChange({ ...formula, formula: e.target.value })}
            className={clsx(codeClass, 'h-7 min-w-48 flex-1 py-0', codeTone(bad))}
          />
          <Keyword>as</Keyword>
          <input
            value={formula.alias ?? ''}
            spellCheck={false}
            maxLength={100}
            aria-label={`Alias for formula ${formulaKey(index)}`}
            placeholder="alias (optional)"
            onChange={(e) => onChange({ ...formula, alias: e.target.value })}
            className="h-7 w-44 shrink-0 rounded-md border border-zinc-800 bg-zinc-950/60 px-2 text-xs text-zinc-100 placeholder:text-zinc-600 hover:border-zinc-700 focus:border-accent-500/70 focus:ring-2 focus:ring-accent-500/20 focus:outline-none"
          />
        </div>
        <RowActions>
          <IconButton size="sm" label="Remove formula" onClick={onRemove} className="hover:text-rose-300">
            <Trash2 />
          </IconButton>
        </RowActions>
      </div>
      {issues && <div className="flex flex-col gap-1 pl-[3.75rem]">{issues}</div>}
    </div>
  );
}

// ---------------------------------------------------------------- options per type

const REDUCER_OPTIONS: Array<{ value: ValueReducer; label: string }> = VALUE_REDUCERS.map((r) => ({
  value: r,
  label: { avg: 'Average', sum: 'Sum', min: 'Minimum', max: 'Maximum', last: 'Last value', overall: 'Overall value' }[r],
}));
const ORDER_OPTIONS = [
  { value: 'desc' as const, label: 'Highest first' },
  { value: 'asc' as const, label: 'Lowest first' },
];

/** Metrics have no overall value of their own: their average stands for it. */
const reducerOptions = (queries: WidgetQuery[]) => (queries.every((q) => q.source === 'metrics') ? REDUCER_OPTIONS.filter((o) => o.value !== 'overall') : REDUCER_OPTIONS);

function ReducerField({
  queries,
  value,
  onChange,
  label = 'Reduce each series by',
}: {
  queries: WidgetQuery[];
  value: ValueReducer;
  onChange: (r: ValueReducer) => void;
  label?: string;
}) {
  const id = useId();
  return (
    <Field label={label} htmlFor={id}>
      <Select id={id} inputSize="sm" value={value} options={reducerOptions(queries)} onChange={(e) => onChange(e.target.value as ValueReducer)} />
    </Field>
  );
}

function UnitField({ value, onChange }: { value: string | undefined; onChange: (u: string | undefined) => void }) {
  const id = useId();
  return (
    <Field label="Unit" htmlFor={id} hint="Overrides the unit the data reports (ms, %, bytes, req/s…)">
      <Input id={id} inputSize="sm" value={value ?? ''} maxLength={50} placeholder="auto" onChange={(e) => onChange(e.target.value || undefined)} />
    </Field>
  );
}

function IntField({ label, value, onChange, min, max, hint }: { label: string; value: number; onChange: (n: number) => void; min: number; max: number; hint?: string }) {
  const id = useId();
  return (
    <Field label={label} htmlFor={id} hint={hint ?? `${min}–${max}`}>
      <NumField id={id} value={value} onChange={onChange} int min={min} max={max} />
    </Field>
  );
}

function TimeseriesOptionsEditor({ o, set }: { o: TimeseriesOptions; set: (p: Partial<TimeseriesOptions>) => void }) {
  const patchMarker = (i: number, p: Partial<TimeseriesOptions['markers'][number]>) => set({ markers: o.markers.map((m, j) => (j === i ? { ...m, ...p } : m)) });
  const ids = { legend: useId(), min: useId(), max: useId() };
  return (
    <>
      <FormGrid cols={3}>
        <Field label="Display">
          <SegmentedControl
            value={o.display}
            onChange={(display) => set({ display })}
            options={[
              { value: 'line', label: 'Lines', icon: <ChartLine /> },
              { value: 'area', label: 'Areas', icon: <ChartArea /> },
              { value: 'bars', label: 'Bars', icon: <ChartColumn /> },
            ]}
          />
        </Field>
        <Field label="Stacking">
          <div className="flex h-7 items-center">
            <Toggle size="sm" checked={o.stacked} onChange={(stacked) => set({ stacked })} label="Stack series on top of each other" />
          </div>
        </Field>
        <Field label="Legend" htmlFor={ids.legend}>
          <Select
            id={ids.legend}
            inputSize="sm"
            value={o.legend}
            onChange={(e) => set({ legend: e.target.value as TimeseriesOptions['legend'] })}
            options={[
              { value: 'auto', label: 'Automatic (several series)' },
              { value: 'bottom', label: 'Always' },
              { value: 'hidden', label: 'Hidden' },
            ]}
          />
        </Field>
        <UnitField value={o.unit} onChange={(unit) => set({ unit })} />
        <Field label="Y-axis minimum" htmlFor={ids.min} hint="Empty fits the data">
          <NumField id={ids.min} value={o.yMin} placeholder="auto" onChange={(yMin) => set({ yMin })} onClear={() => set({ yMin: undefined })} />
        </Field>
        <Field label="Y-axis maximum" htmlFor={ids.max} hint="Empty fits the data">
          <NumField id={ids.max} value={o.yMax} placeholder="auto" onChange={(yMax) => set({ yMax })} onClear={() => set({ yMax: undefined })} />
        </Field>
      </FormGrid>
      <Field label="Markers" hint="Horizontal lines at fixed values, such as a target or a limit">
        <div className="flex flex-col gap-1.5">
          {o.markers.map((m, i) => (
            <div key={i} className="flex flex-wrap items-center gap-2">
              <Keyword>at</Keyword>
              <NumField label={`Marker ${i + 1} value`} value={m.value} onChange={(value) => patchMarker(i, { value })} className="w-28" />
              <Input
                inputSize="sm"
                aria-label={`Marker ${i + 1} label`}
                value={m.label ?? ''}
                maxLength={100}
                placeholder="Label (optional)"
                onChange={(e) => patchMarker(i, { label: e.target.value })}
                className="w-56"
              />
              <ColorPicker value={m.color} onChange={(color) => patchMarker(i, { color })} />
              <IconButton size="sm" label="Remove marker" onClick={() => set({ markers: o.markers.filter((_, j) => j !== i) })} className="hover:text-rose-300">
                <Trash2 />
              </IconButton>
            </div>
          ))}
          <AddLink disabled={o.markers.length >= DASHBOARD_LIMITS.markers} onClick={() => set({ markers: [...o.markers, { value: 0, color: 'red' }] })}>
            Add marker
          </AddLink>
        </div>
      </Field>
    </>
  );
}

function QueryValueOptionsEditor({ o, set }: { o: QueryValueOptions; set: (p: Partial<QueryValueOptions>) => void }) {
  const patchFormat = (i: number, p: Partial<QueryValueOptions['conditionalFormats'][number]>) =>
    set({ conditionalFormats: o.conditionalFormats.map((f, j) => (j === i ? { ...f, ...p } : f)) });
  return (
    <>
      <FormGrid cols={4}>
        <ReducerField label="Reduce each query by" queries={o.queries} value={o.reducer} onChange={(reducer) => set({ reducer })} />
        <UnitField value={o.unit} onChange={(unit) => set({ unit })} />
        <IntField label="Decimals" value={o.precision} min={0} max={6} hint="For values without a unit" onChange={(precision) => set({ precision })} />
        <Field label="Sparkline">
          <div className="flex h-7 items-center">
            <Toggle size="sm" checked={o.sparkline} onChange={(sparkline) => set({ sparkline })} label="Show the trend" />
          </div>
        </Field>
      </FormGrid>
      <Field label="Conditional colors" hint="The first rule the value meets colors it">
        <div className="flex flex-col gap-1.5">
          {o.conditionalFormats.map((f, i) => (
            <div key={i} className="flex flex-wrap items-center gap-2">
              <Keyword>when the value is</Keyword>
              <Select
                inputSize="sm"
                aria-label={`Rule ${i + 1} comparison`}
                value={f.comparator}
                options={COMPARATORS.map((c) => ({ value: c, label: c }))}
                onChange={(e) => patchFormat(i, { comparator: e.target.value as Comparator })}
                className="w-20"
              />
              <NumField label={`Rule ${i + 1} value`} value={f.value} onChange={(value) => patchFormat(i, { value })} className="w-28" />
              <Keyword>show it in</Keyword>
              <ColorPicker value={f.color} onChange={(color) => patchFormat(i, { color })} />
              <IconButton size="sm" label="Remove rule" onClick={() => set({ conditionalFormats: o.conditionalFormats.filter((_, j) => j !== i) })} className="hover:text-rose-300">
                <Trash2 />
              </IconButton>
            </div>
          ))}
          <AddLink
            disabled={o.conditionalFormats.length >= DASHBOARD_LIMITS.conditionalFormats}
            onClick={() => set({ conditionalFormats: [...o.conditionalFormats, { comparator: '>', value: 0, color: 'red' }] })}
          >
            Add rule
          </AddLink>
        </div>
      </Field>
    </>
  );
}

function ToplistOptionsEditor({ o, set }: { o: ToplistOptions; set: (p: Partial<ToplistOptions>) => void }) {
  return (
    <FormGrid cols={4}>
      <ReducerField label="Reduce each group by" queries={o.queries} value={o.reducer} onChange={(reducer) => set({ reducer })} />
      <IntField label="Groups shown" value={o.limit} min={1} max={100} onChange={(limit) => set({ limit })} />
      <Field label="Order">
        <SegmentedControl value={o.order} onChange={(order) => set({ order })} options={ORDER_OPTIONS} />
      </Field>
      <UnitField value={o.unit} onChange={(unit) => set({ unit })} />
    </FormGrid>
  );
}

function TableOptionsEditor({ o, set }: { o: TableOptions; set: (p: Partial<TableOptions>) => void }) {
  const columns = tableColumns(o.queries, o.formulas);
  const sortBy = columns.some((c) => c.key === o.sort.by) ? o.sort.by : (columns[0]?.key ?? '');
  const sortId = useId();
  const formulaColumns = columns.filter((c) => c.kind === 'formula');
  return (
    <>
      <FormGrid cols={4}>
        <IntField label="Rows shown" value={o.limit} min={1} max={500} onChange={(limit) => set({ limit })} />
        <Field label="Sort by" htmlFor={sortId}>
          <div className="flex gap-1.5">
            <Select
              id={sortId}
              inputSize="sm"
              value={sortBy}
              disabled={!columns.length}
              options={columns.map((c) => ({ value: c.key, label: `${c.key} · ${c.label}` }))}
              onChange={(e) => set({ sort: { ...o.sort, by: e.target.value } })}
              className="min-w-0 flex-1"
            />
          </div>
        </Field>
        <Field label="Order">
          <SegmentedControl value={o.sort.order} onChange={(order) => set({ sort: { by: sortBy, order } })} options={ORDER_OPTIONS} />
        </Field>
        <UnitField value={o.unit} onChange={(unit) => set({ unit })} />
      </FormGrid>
      <Field label="Columns" hint="Each query is reduced over the time range by its own reducer; formulas use the reduced values. Empty headers use the query or formula.">
        <div className="grid grid-cols-1 gap-1.5 md:grid-cols-2">
          {o.queries.map((q) => (
            <div key={q.name} className="flex min-w-0 items-center gap-2">
              <RowBadge name={q.name} kind="query" dim={q.hidden} />
              {q.hidden ? (
                <span className="min-w-0 flex-1 truncate text-xs text-zinc-500">Hidden, used by formulas</span>
              ) : (
                <Input
                  inputSize="sm"
                  aria-label={`Header for ${q.name}`}
                  value={o.aliases[q.name] ?? ''}
                  maxLength={100}
                  placeholder={describeQuery(q)}
                  onChange={(e) => set({ aliases: { ...o.aliases, [q.name]: e.target.value } })}
                  className="min-w-0 flex-1"
                />
              )}
              <Select
                inputSize="sm"
                aria-label={`Reduce ${q.name} by`}
                title={`How ${q.name} is reduced over the time range`}
                value={o.reducers?.[q.name] ?? (o.reducer === 'overall' && q.source === 'metrics' ? 'avg' : o.reducer)}
                options={reducerOptions([q])}
                onChange={(e) => set({ reducers: { ...o.reducers, [q.name]: e.target.value as ValueReducer } })}
                className="w-32 shrink-0"
              />
            </div>
          ))}
          {formulaColumns.map((c) => (
            <div key={c.key} className="flex min-w-0 items-center gap-2">
              <RowBadge name={c.key} kind="formula" />
              <Input
                inputSize="sm"
                aria-label={`Header for ${c.key}`}
                value={o.aliases[c.key] ?? ''}
                maxLength={100}
                placeholder={c.label}
                onChange={(e) => set({ aliases: { ...o.aliases, [c.key]: e.target.value } })}
                className="min-w-0 flex-1"
              />
            </div>
          ))}
        </div>
      </Field>
    </>
  );
}

function LogStreamOptionsEditor({ o, set, issue }: { o: LogStreamOptions; set: (p: Partial<LogStreamOptions>) => void; issue?: Issue }) {
  const id = useId();
  return (
    <>
      <Field label="Search" htmlFor={id} hint={issue ? undefined : 'The Opsvorn search language; empty shows every log. Variables such as $env work here too.'}>
        <textarea
          id={id}
          value={o.query}
          rows={1}
          spellCheck={false}
          aria-invalid={Boolean(issue) || undefined}
          placeholder="service:checkout status:error env:$env"
          onChange={(e) => set({ query: e.target.value.replace(/\n/g, ' ') })}
          onKeyDown={(e) => e.key === 'Enter' && !(e.metaKey || e.ctrlKey) && e.preventDefault()}
          className={clsx(codeClass, codeTone(Boolean(issue)))}
        />
        {issue && <IssueText issue={issue} text={o.query} />}
      </Field>
      <FormGrid cols={3}>
        <Field label="Columns" hint="Shown between the status and the message" className="sm:col-span-2">
          <ChipsInput
            value={o.columns}
            max={DASHBOARD_LIMITS.logColumns}
            label="Log columns"
            placeholder="service, host, @http.status_code…"
            suggestions={['service', 'host', 'source', 'env', '@http.status_code', '@duration']}
            onChange={(columns) => set({ columns })}
          />
        </Field>
        <IntField label="Lines shown" value={o.limit} min={1} max={1000} onChange={(limit) => set({ limit })} />
      </FormGrid>
    </>
  );
}

const TYPE_OPTIONS = MONITOR_TYPES.map((t: MonitorType) => {
  const meta = MONITOR_TYPE_META[t];
  const Icon = meta.icon;
  return { value: t, label: meta.label, icon: <Icon className="size-3.5" /> };
});
const STATUS_OPTIONS = MONITOR_STATUSES.map((s) => ({ value: s, label: STATUS_META[s].label, icon: <span className={clsx('size-2 rounded-full', STATUS_META[s].dot)} /> }));

function MonitorSummaryOptionsEditor({ o, set }: { o: MonitorSummaryOptions; set: (p: Partial<MonitorSummaryOptions>) => void }) {
  const id = useId();
  return (
    <FormGrid cols={2}>
      <Field label="Name or tag contains" htmlFor={id} hint="Empty includes every monitor">
        <Input id={id} inputSize="sm" value={o.query ?? ''} maxLength={200} placeholder="checkout" onChange={(e) => set({ query: e.target.value || undefined })} />
      </Field>
      <Field label="Show">
        <SegmentedControl
          value={o.display}
          onChange={(display) => set({ display })}
          options={[
            { value: 'counts', label: 'Counts' },
            { value: 'list', label: 'List' },
            { value: 'both', label: 'Both' },
          ]}
        />
      </Field>
      <Field label="Monitor types">
        <MultiSelect options={TYPE_OPTIONS} value={o.types ?? []} placeholder="All types" onChange={(types) => set({ types: types.length ? types : undefined })} />
      </Field>
      <Field label="Statuses">
        <MultiSelect options={STATUS_OPTIONS} value={o.statuses ?? []} placeholder="All statuses" onChange={(statuses) => set({ statuses: statuses.length ? statuses : undefined })} />
      </Field>
    </FormGrid>
  );
}

function SloOptionsEditor({ o, set, issue }: { o: SloOptions; set: (p: Partial<SloOptions>) => void; issue?: Issue }) {
  const slos = useSlos();
  const id = useId();
  const list = slos.data ?? [];
  if (slos.data && !list.length)
    return (
      <p className="flex items-center gap-1.5 text-xs text-zinc-400">
        There are no SLOs yet.
        <a href="/slos" target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-accent-300 hover:text-accent-200">
          Create one <ExternalLink className="size-3" />
        </a>
        then pick it here.
      </p>
    );
  return (
    <Field label="SLO" htmlFor={id} required error={issue ? issue.message : undefined}>
      <Select
        id={id}
        inputSize="sm"
        value={o.sloId}
        disabled={!slos.data}
        placeholder={slos.data ? 'Choose an SLO' : 'Loading SLOs…'}
        options={list.map((s) => ({ value: s.id, label: `${s.name} — ${s.target}% over ${pluralize(s.windowDays, 'day')}` }))}
        onChange={(e) => set({ sloId: e.target.value })}
        className="max-w-xl"
      />
    </Field>
  );
}

function AlertListOptionsEditor({ o, set }: { o: AlertListOptions; set: (p: Partial<AlertListOptions>) => void }) {
  const services = useServices();
  const id = useId();
  return (
    <FormGrid cols={3}>
      <Field label="Status">
        <SegmentedControl
          value={o.status}
          onChange={(status) => set({ status })}
          options={ALERT_LIST_STATUSES.map((s) => ({ value: s, label: `${s[0]!.toUpperCase()}${s.slice(1)}` }))}
        />
      </Field>
      <Field label="Service" htmlFor={id}>
        <Select
          id={id}
          inputSize="sm"
          value={o.serviceId ?? ''}
          options={[{ value: '', label: 'All services' }, ...(services.data ?? []).map((s) => ({ value: s.id, label: s.name }))]}
          onChange={(e) => set({ serviceId: e.target.value || undefined })}
        />
      </Field>
      <IntField label="Alerts shown" value={o.limit} min={1} max={100} onChange={(limit) => set({ limit })} />
    </FormGrid>
  );
}

function NoteOptionsEditor({ o, set, issue }: { o: NoteOptions; set: (p: Partial<NoteOptions>) => void; issue?: Issue }) {
  const id = useId();
  return (
    <>
      <Field
        label="Text"
        htmlFor={id}
        error={issue?.message}
        aside={<span className="tabular text-[11px] text-zinc-600">{`${o.text.length.toLocaleString()} / ${DASHBOARD_LIMITS.note.toLocaleString()}`}</span>}
        hint="Markdown: # headings, **bold**, _italic_, `code`, [links](https://…), lists, > quotes and ``` code blocks"
      >
        <Textarea id={id} mono rows={10} value={o.text} maxLength={DASHBOARD_LIMITS.note} placeholder="## Runbook&#10;&#10;- Check the [checkout service](/services)…" onChange={(e) => set({ text: e.target.value })} />
      </Field>
      <FormGrid cols={2}>
        <Field label="Alignment">
          <SegmentedControl
            value={o.align}
            onChange={(align) => set({ align })}
            options={[
              { value: 'left', label: 'Left', icon: <AlignLeft /> },
              { value: 'center', label: 'Center', icon: <AlignCenter /> },
              { value: 'right', label: 'Right', icon: <AlignRight /> },
            ]}
          />
        </Field>
        <Field label="Background">
          <Swatches
            value={o.color}
            onChange={(color) => set({ color })}
            label="Background"
            colors={(Object.keys(NOTE_SWATCH) as Array<NoteOptions['color']>).map((c) => ({ value: c, ...NOTE_SWATCH[c] }))}
          />
        </Field>
      </FormGrid>
    </>
  );
}

// ---------------------------------------------------------------- the editor

const PREVIEW_SIZE: Record<WidgetType, string> = {
  timeseries: 'h-[260px]',
  query_value: 'h-[190px] max-w-sm',
  toplist: 'h-[260px] max-w-3xl',
  table: 'h-[260px]',
  log_stream: 'h-[280px]',
  monitor_summary: 'h-[250px] max-w-3xl',
  slo: 'h-[190px] max-w-md',
  alert_list: 'h-[260px] max-w-3xl',
  note: 'h-[200px] max-w-xl',
  sql: 'h-[280px]',
  plugin_datasource: 'h-[320px]',
  plugin_panel: 'h-[320px]',
  group: 'h-[320px]',
};

/** Groups have a small dialog of their own. */
const EDITOR_TYPES = WIDGET_TYPES.filter((t) => t !== 'group');

const SECTION_TITLE: Partial<Record<WidgetType, { title: string; description: string }>> = {
  log_stream: { title: 'Logs', description: 'Which logs to stream and the columns to show' },
  monitor_summary: { title: 'Monitors', description: 'Which monitors to count and list' },
  slo: { title: 'SLO', description: 'The service level objective to show' },
  alert_list: { title: 'Alerts', description: 'Which alerts to list' },
  note: { title: 'Note', description: 'Context, runbooks and links for the people reading the dashboard' },
  sql: { title: 'Data explorer', description: 'Queries run as a viewer. Dashboard variables fill matching {{parameters}}. SQL tables are excluded from public links, snapshots and reports.' },
  plugin_datasource: { title: 'Plugin data', description: 'Query an enabled data source. Use $name for dashboard variables. Do not enter credentials: the query is saved with the dashboard.' },
  plugin_panel: { title: 'Plugin panel', description: 'Only panels enabled for dashboards and available to your team are listed. Plugin widgets are excluded from public links, snapshots and reports.' },
};

export function WidgetEditor({
  widget,
  types = EDITOR_TYPES,
  isNew,
  ctx,
  rangeLabel,
  onClose,
  onSave,
}: {
  widget: Widget;
  types?: readonly WidgetType[];
  isNew: boolean;
  ctx: WidgetContext;
  rangeLabel: string;
  onClose: () => void;
  onSave: (w: Widget) => void;
}) {
  const [initial] = useState(() => JSON.stringify(widget));
  const [draft, setDraft] = useState<Widget>(widget);
  const [preview, setPreview] = useState<Widget>(() => cleanWidget(widget));
  const [showAll, setShowAll] = useState(false);
  const [scrollTick, setScrollTick] = useState(0);
  const [serverError, setServerError] = useState<unknown>(null);
  const typeStash = useRef(new Map<WidgetType, unknown>());
  const sourceStash = useRef(new Map<string, WidgetQuery>());
  const confirming = usePendingConfirm() !== null;
  const issues = useMemo(() => widgetIssues(draft), [draft]);
  const blocking = useMemo(() => [...issues.values()].some((i) => i.severity === 'invalid'), [issues]);
  const dirty = JSON.stringify(draft) !== initial;

  useEffect(() => {
    if (blocking) return;
    const t = setTimeout(() => setPreview(cleanWidget(draft)), 300);
    return () => clearTimeout(t);
  }, [draft, blocking]);

  useEffect(() => {
    if (!scrollTick) return;
    document.querySelector('[data-editor-issue]')?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [scrollTick]);

  const failure = useMemo(() => (serverError ? parseQueryError(errorMessage(serverError)) : null), [serverError]);
  const previewCtx = useMemo<WidgetContext>(() => ({ range: ctx.range, values: ctx.values, variables: ctx.variables }), [ctx.range, ctx.values, ctx.variables]);
  // Use the same query cache as the preview. Don't save an incomplete, stale or failed workspace query.
  const workspace = isWorkspaceWidgetType(draft.type);
  const verified = useCustomWidgetData(
    workspace && preview.type === draft.type && !issues.size && !workspacePrompt(preview) ? { widget: preview, ...ctx.range, values: ctx.values } : null,
  );
  const waitingForPreview = workspace && !issues.size && (!verified.isSuccess || JSON.stringify(cleanWidget(draft)) !== JSON.stringify(preview));

  const save = () => {
    if (waitingForPreview) return;
    if (issues.size) {
      setShowAll(true);
      setScrollTick((n) => n + 1);
      return;
    }
    onSave(cleanWidget(draft));
  };
  const requestClose = () => {
    if (!dirty) return onClose();
    void confirmDialog({
      title: 'Discard your changes?',
      message: isNew ? 'The widget will not be added.' : 'Your edits to this widget will be lost.',
      confirmLabel: 'Discard',
      cancelLabel: 'Keep editing',
      danger: true,
    }).then((ok) => ok && onClose());
  };

  const saveRef = useRef(save);
  saveRef.current = save;
  const confirmingRef = useRef(confirming);
  confirmingRef.current = confirming;
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey) || confirmingRef.current) return;
      e.preventDefault();
      // After the focused field has flushed its draft.
      setTimeout(() => saveRef.current(), 0);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // ---- updates
  const changeType = (type: WidgetType) => {
    if (type === draft.type) return;
    typeStash.current.set(draft.type, draft.options);
    setDraft(convertType(draft, type, typeStash.current.get(type), isNew));
  };
  const setOptions = <T extends WidgetType>(type: T) => (patch: Partial<WidgetOptionsMap[T]>) =>
    setDraft((d) => (d.type === type ? ({ ...d, options: { ...d.options, ...patch } } as Widget) : d));
  const setData = (fn: (o: DataWidget['options']) => Partial<DataWidget['options']>) =>
    setDraft((d) => (isDataWidget(d) ? ({ ...d, options: patchData(d.options, fn(d.options)) } as Widget) : d));
  const patchQuery = (name: string) => (fn: (q: WidgetQuery) => WidgetQuery) =>
    setData((o) => ({ queries: o.queries.map((q) => (q.name === name ? fn(q) : q)) }));
  const changeSource = (name: string, source: QuerySource) =>
    patchQuery(name)((q) => {
      if (q.source === source) return q;
      if (q.source !== 'metrics' && source !== 'metrics' && q.source !== 'events' && source !== 'events') {
        const { entryOnly, ...rest } = q;
        return source === 'spans' && entryOnly ? { ...rest, source, entryOnly } : { ...rest, source };
      }
      sourceStash.current.set(`${q.name}:${q.source}`, q);
      const stashed = sourceStash.current.get(`${q.name}:${source}`);
      if (stashed) return { ...stashed, hidden: q.hidden };
      return emptyQuery(q.name, source, q.hidden);
    });
  const addQuery = () =>
    setData((o) => {
      if (o.queries.length >= DASHBOARD_LIMITS.queries) return {};
      const source = o.queries[o.queries.length - 1]?.source ?? 'metrics';
      return { queries: [...o.queries, emptyQuery(nextQueryName(o.queries.map((q) => q.name)), source)] };
    });
  const duplicateQuery = (name: string) =>
    setData((o) => {
      const i = o.queries.findIndex((q) => q.name === name);
      if (i < 0 || o.queries.length >= DASHBOARD_LIMITS.queries) return {};
      const copy = { ...structuredClone(o.queries[i]!), name: nextQueryName(o.queries.map((q) => q.name)) };
      return { queries: [...o.queries.slice(0, i + 1), copy, ...o.queries.slice(i + 1)] };
    });
  const removeQuery = (name: string) => setData((o) => (o.queries.length > 1 ? { queries: o.queries.filter((q) => q.name !== name) } : {}));
  const addFormula = () => setData((o) => (o.formulas.length >= DASHBOARD_LIMITS.formulas ? {} : { formulas: [...o.formulas, { formula: '' }] }));

  const shown = (key: string) => {
    const issue = issues.get(key);
    return issue && (issue.severity === 'invalid' || showAll) ? issue : undefined;
  };
  const visibleIssues = [...issues.values()].filter((i) => i.severity === 'invalid' || showAll).length;
  const meta = WIDGET_META[draft.type];
  const TypeIcon = WIDGET_ICONS[draft.type];
  const auto = autoTitle(draft);
  const variableNames = ctx.variables.map((v) => `$${v.name}`);

  const onTypeKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const delta = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (!delta) return;
    e.preventDefault();
    const next = types[(types.indexOf(draft.type) + delta + types.length) % types.length]!;
    changeType(next);
    e.currentTarget.querySelector<HTMLElement>(`[data-type="${next}"]`)?.focus();
  };

  let body: ReactNode;
  if (isDataWidget(draft)) {
    const { queries, formulas } = draft.options;
    const names = queries.map((q) => q.name);
    body = (
      <>
        <Section
          title="Queries"
          description={
            variableNames.length
              ? `Each query reads metrics, logs, events or APM spans. ${variableNames.join(', ')} ${variableNames.length === 1 ? 'is' : 'are'} replaced by the selected ${variableNames.length === 1 ? 'value' : 'values'}.`
              : 'Each query reads metrics, logs, events or APM spans; formulas combine them by name.'
          }
        >
          <div className="flex flex-col gap-2">
            {queries.map((q) => {
              const qIssue = shown(`q:${q.name}`);
              const fIssue = shown(`field:${q.name}`);
              const server = failure?.query === q.name ? failure.message : null;
              // Metric parse errors already show under the metrics editor.
              const metricIssue = q.source === 'metrics' && qIssue?.severity === 'invalid' ? undefined : qIssue;
              const messages =
                metricIssue || fIssue || server ? (
                  <>
                    {metricIssue && <IssueText issue={metricIssue} text={q.query} />}
                    {fIssue && <IssueText issue={fIssue} />}
                    {server && !metricIssue && <ServerIssue message={server} />}
                  </>
                ) : null;
              const common = {
                q,
                canRemove: queries.length > 1,
                canDuplicate: queries.length < DASHBOARD_LIMITS.queries,
                onPatch: patchQuery(q.name),
                onRemove: () => removeQuery(q.name),
                onDuplicate: () => duplicateQuery(q.name),
              };
              return (
                <div key={q.name} className="rounded-lg border border-zinc-800 bg-zinc-950/30">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-zinc-800/70 px-3 py-1.5">
                    <SegmentedControl size="sm" value={q.source} onChange={(s) => changeSource(q.name, s)} options={SOURCE_OPTIONS} />
                    <span className="text-[11px] text-zinc-500">{SOURCE_HINT[q.source]}</span>
                  </div>
                  <div className="p-1">
                    {q.source === 'metrics' ? (
                      <>
                        <MetricQueryRow {...common} />
                        {messages && <div className="flex flex-col gap-1 pb-1.5 pl-[4.25rem]">{messages}</div>}
                      </>
                    ) : (
                      <SearchQueryRow {...common} issues={messages} />
                    )}
                  </div>
                </div>
              );
            })}
            {formulas.length > 0 && (
              <div className="rounded-lg border border-zinc-800 bg-zinc-950/30 p-1">
                {formulas.map((f, i) => {
                  const issue = shown(`f:${i}`);
                  const server = failure?.formula !== undefined && failure.formula === f.formula.trim() ? failure.message : null;
                  return (
                    <FormulaRow
                      key={i}
                      index={i}
                      formula={f}
                      placeholder={names.length > 1 ? `${names[0]} / ${names[1]} * 100` : `${names[0] ?? 'a'} * 100`}
                      issues={issue ? <IssueText issue={issue} /> : server ? <ServerIssue message={server} /> : null}
                      onChange={(next) => setData((o) => ({ formulas: o.formulas.map((x, j) => (j === i ? next : x)) }))}
                      onRemove={() => setData((o) => ({ formulas: o.formulas.filter((_, j) => j !== i) }))}
                    />
                  );
                })}
              </div>
            )}
            <div className="flex flex-wrap items-center gap-3">
              <AddLink onClick={addQuery} disabled={queries.length >= DASHBOARD_LIMITS.queries}>
                Add query
              </AddLink>
              <AddLink onClick={addFormula} disabled={formulas.length >= DASHBOARD_LIMITS.formulas}>
                Add formula
              </AddLink>
              {formulas.length > 0 && <span className="text-[11px] text-zinc-600">Formulas use + − × ÷, parentheses and functions such as per_minute(a), abs(a), max(a, b) and default_zero(a)</span>}
            </div>
          </div>
        </Section>
        <Section title="Display">
          {draft.type === 'timeseries' && <TimeseriesOptionsEditor o={draft.options} set={setOptions('timeseries')} />}
          {draft.type === 'query_value' && <QueryValueOptionsEditor o={draft.options} set={setOptions('query_value')} />}
          {draft.type === 'toplist' && <ToplistOptionsEditor o={draft.options} set={setOptions('toplist')} />}
          {draft.type === 'table' && <TableOptionsEditor o={draft.options} set={setOptions('table')} />}
        </Section>
      </>
    );
  } else {
    const section = SECTION_TITLE[draft.type]!;
    body = (
      <Section title={section.title} description={section.description}>
        {draft.type === 'log_stream' && <LogStreamOptionsEditor o={draft.options} set={setOptions('log_stream')} issue={shown('log')} />}
        {draft.type === 'monitor_summary' && <MonitorSummaryOptionsEditor o={draft.options} set={setOptions('monitor_summary')} />}
        {draft.type === 'slo' && <SloOptionsEditor o={draft.options} set={setOptions('slo')} issue={shown('slo')} />}
        {draft.type === 'alert_list' && <AlertListOptionsEditor o={draft.options} set={setOptions('alert_list')} />}
        {draft.type === 'note' && <NoteOptionsEditor o={draft.options} set={setOptions('note')} issue={shown('note')} />}
        {draft.type === 'sql' && <SqlOptionsEditor options={draft.options} set={setOptions('sql')} />}
        {(draft.type === 'plugin_datasource' || draft.type === 'plugin_panel') && <PluginOptionsEditor widget={draft} onChange={setDraft} />}
        {shown('workspace') && <IssueText issue={shown('workspace')!} />}
      </Section>
    );
  }

  return (
    <Modal
      open
      size="full"
      dismissable={!confirming}
      askBeforeClosing={false}
      onClose={requestClose}
      icon={<TypeIcon />}
      title={isNew ? `Add a ${meta.label.toLowerCase()} widget` : 'Edit widget'}
      description={meta.description}
      footer={
        <>
          <div className="mr-auto text-xs">
            {visibleIssues > 0 && showAll ? (
              <span className="flex items-center gap-1.5 text-rose-300">
                <CircleAlert className="size-3.5" />
                Fix {pluralize(visibleIssues, 'problem')} to save
              </span>
            ) : (
              <span className="text-zinc-600">⌘/Ctrl + Enter to save</span>
            )}
          </div>
          <Button variant="ghost" onClick={requestClose}>
            Cancel
          </Button>
          <Button variant="primary" onClick={save} disabled={waitingForPreview}>
            {isNew ? 'Add widget' : 'Save widget'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.6fr)]">
          <Field
            label="Title"
            hint={
              variableNames.length
                ? `Empty uses an automatic title. ${variableNames.slice(0, 3).join(', ')} show the selected values.`
                : 'Empty uses an automatic title'
            }
          >
            <Input data-autofocus value={draft.title} maxLength={DASHBOARD_LIMITS.widgetTitle} placeholder={auto || 'No title'} onChange={(e) => setDraft((d) => ({ ...d, title: e.target.value }))} />
          </Field>
          <Field label="Visualization">
            <div role="radiogroup" aria-label="Widget type" onKeyDown={onTypeKey} className="grid grid-cols-3 gap-1 sm:grid-cols-4 lg:grid-cols-6">
              {types.map((t) => {
                const Icon = WIDGET_ICONS[t];
                const active = draft.type === t;
                return (
                  <button
                    key={t}
                    type="button"
                    role="radio"
                    data-type={t}
                    aria-checked={active}
                    tabIndex={active ? 0 : -1}
                    title={`${WIDGET_META[t].label}: ${WIDGET_META[t].description}`}
                    onClick={() => changeType(t)}
                    className={clsx(
                      'focus-ring flex h-14 min-w-0 cursor-pointer flex-col items-center justify-center gap-1 rounded-md border px-1 text-[10.5px] leading-tight font-medium transition-colors',
                      active ? 'border-accent-500/60 bg-accent-500/10 text-accent-100' : 'border-zinc-800 bg-zinc-950/40 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200',
                    )}
                  >
                    <Icon className="size-4 shrink-0" />
                    <span className="w-full truncate text-center">{WIDGET_META[t].label}</span>
                  </button>
                );
              })}
            </div>
          </Field>
        </div>

        <div className="top-0 z-10 -mx-5 border-y border-zinc-800 bg-zinc-900 px-5 py-3 [@media(min-height:800px)]:sticky">
          <div className="mb-2 flex items-center gap-2 text-[11px]">
            <span className="font-semibold tracking-wider text-zinc-500 uppercase">Preview</span>
            <span className="text-zinc-600">·</span>
            <span className="text-zinc-500">{rangeLabel}</span>
            {blocking && (
              <span className="ml-auto inline-flex items-center gap-1 text-amber-300">
                <TriangleAlert className="size-3" />
                Showing the last valid version
              </span>
            )}
          </div>
          <div className="rounded-lg border border-zinc-800/60 bg-zinc-950/60 bg-[radial-gradient(circle,rgba(113,113,122,0.14)_1px,transparent_1px)] [background-size:14px_14px] p-3">
            <div className={clsx('mx-auto w-full', PREVIEW_SIZE[preview.type])}>
              <WidgetCard widget={preview} ctx={previewCtx} onQueryError={setServerError} className="bg-zinc-900" />
            </div>
          </div>
        </div>

        {body}
      </div>
    </Modal>
  );
}
