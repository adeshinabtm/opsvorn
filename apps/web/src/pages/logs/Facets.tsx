// Facet sidebar of the log explorer: top values per field with include/exclude toggles and
// numeric range filters. A facet with an active selection is counted without its own filter so
// other values stay visible for multi-select (as in "service:(web OR api)").
import { serviceLabel } from '@shared/apm';
import { LOG_DEFAULT_FACETS, type LogFacet, type LogFacetsResponse } from '@shared/logs';
import { keepPreviousData, useQueries } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { Check, ChevronRight, Hash, Info, Minus, Plus, X } from 'lucide-react';
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { NumberInput } from '../../components/form';
import { Button, Spinner } from '../../components/ui';
import { formatCompact, countOf } from '../../lib/format';
import { logsApi, useLogFacets } from './api';
import { formatLogTime, formatMeasure, statusMeta, statusRank, useStoredState } from './common';
import { FieldPickerModal } from './FieldPicker';
import { clearFacet, excludeFacetValue, facetRange, facetSelection, onlyFacetValue, setFacetRange, toggleFacetValue } from './query';

const DEFAULTS: readonly string[] = LOG_DEFAULT_FACETS;
const FACET_LIMIT = 25;
const VISIBLE_VALUES = 8;

const LABELS: Record<string, string> = { status: 'Status', service: 'Service', host: 'Host', source: 'Source', env: 'Environment' };

const hasSelection = (query: string, field: string) => {
  const s = facetSelection(query, field);
  return s.include.length > 0 || s.exclude.length > 0 || facetRange(query, field) !== null;
};

export function FacetSidebar({
  query,
  onQuery,
  from,
  to,
  className,
}: {
  query: string;
  onQuery: (q: string) => void;
  from: number;
  to: number;
  className?: string;
}) {
  const [stored, setStored] = useStoredState<string[]>('facets', []);
  const [collapsed, setCollapsed] = useStoredState<string[]>('collapsedFacets', []);
  const [picking, setPicking] = useState(false);
  const extras = useMemo(() => stored.filter((f) => !DEFAULTS.includes(f)), [stored]);
  const fields = useMemo(() => [...DEFAULTS, ...extras], [extras]);

  const main = useLogFacets({ query, from, to, facets: extras, limit: FACET_LIMIT });
  const unavailable = Boolean(main.error && (main.isPlaceholderData || !main.data));
  const selected = fields.filter((f) => hasSelection(query, f));
  const own = useQueries({
    queries: selected.map((field) => {
      const q = clearFacet(query, field);
      const facets = DEFAULTS.includes(field) ? [] : [field];
      return {
        queryKey: ['logs', 'facets', q, from, to, facets, FACET_LIMIT],
        queryFn: () => logsApi.facets({ query: q, from, to, facets, limit: FACET_LIMIT }),
        placeholderData: keepPreviousData,
      };
    }),
  });
  const byField = new Map<string, LogFacet>();
  for (const f of unavailable ? [] : main.data?.facets ?? []) byField.set(f.field, f);
  selected.forEach((field, i) => {
    const facet = (own[i]?.data as LogFacetsResponse | undefined)?.facets.find((f) => f.field === field);
    if (facet && !unavailable) byField.set(field, facet);
  });

  const toggleCollapsed = (field: string) => setCollapsed((prev) => (prev.includes(field) ? prev.filter((f) => f !== field) : [...prev, field]));

  return (
    <aside className={clsx('flex min-h-0 flex-col', className)}>
      <div className="flex items-center justify-between gap-2 px-1 pb-2">
        <span className="text-[11px] font-semibold tracking-wider text-zinc-500 uppercase">Facets</span>
        <span className="flex items-center gap-1.5">
          {main.isFetching && <Spinner className="size-3 text-zinc-600" />}
          <button
            type="button"
            onClick={() => setPicking(true)}
            className="inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
          >
            <Plus className="size-3" /> Add
          </button>
        </span>
      </div>
      {!unavailable && main.data?.sampled && (
        <p className="mx-1 mb-2 flex items-start gap-1.5 rounded-md border border-zinc-800 bg-zinc-900/60 px-2 py-1.5 text-[11px] leading-snug text-zinc-500">
          <Info className="mt-px size-3 shrink-0" />
          <span>
            Counts from the latest {countOf(main.data.total, 'log')}
            {main.data.sampleFrom ? ` (since ${formatLogTime(main.data.sampleFrom).replace(/\.\d+$/, '')})` : ''}.
          </span>
        </p>
      )}
      {unavailable && <p className="mx-1 mb-2 text-[11px] text-rose-300">Facets unavailable: {String((main.error as Error).message ?? main.error)}</p>}
      <div className="min-h-0 flex-1 overflow-y-auto pr-1">
        {fields.map((field) => (
          <FacetGroup
            key={field}
            field={field}
            facet={byField.get(field)}
            loading={!main.data && main.isLoading}
            unavailable={unavailable}
            query={query}
            onQuery={onQuery}
            collapsed={collapsed.includes(field)}
            onToggle={() => toggleCollapsed(field)}
            onRemove={DEFAULTS.includes(field) ? undefined : () => setStored((prev) => prev.filter((f) => f !== field))}
          />
        ))}
        <button
          type="button"
          onClick={() => setPicking(true)}
          className="mt-2 flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-md border border-dashed border-zinc-800 py-1.5 text-[11px] text-zinc-500 hover:border-zinc-700 hover:text-zinc-300"
        >
          <Plus className="size-3" /> Add facet
        </button>
      </div>
      <FieldPickerModal
        open={picking}
        onClose={() => setPicking(false)}
        title="Add facet"
        description="Facets count the values of a tag or attribute in the matching logs."
        from={from}
        to={to}
        exclude={fields}
        onPick={(f) => setStored((prev) => (prev.includes(f) ? prev : [...prev, f]))}
      />
    </aside>
  );
}

function FacetGroup({
  field,
  facet,
  loading,
  unavailable,
  query,
  onQuery,
  collapsed,
  onToggle,
  onRemove,
}: {
  field: string;
  facet: LogFacet | undefined;
  loading: boolean;
  unavailable: boolean;
  query: string;
  onQuery: (q: string) => void;
  collapsed: boolean;
  onToggle: () => void;
  onRemove?: () => void;
}) {
  const [more, setMore] = useState(false);
  const sel = facetSelection(query, field);
  const range = facetRange(query, field);
  const numeric = field !== 'status' && facet?.numeric ? facet.numeric : null;
  const values = useMemo(() => {
    const list = [...(facet?.values ?? [])];
    for (const v of [...sel.include, ...sel.exclude]) if (!list.some((x) => x.value === v)) list.push({ value: v, count: 0 });
    if (field === 'status') list.sort((a, b) => statusRank(a.value) - statusRank(b.value));
    return list;
  }, [facet, sel.include, sel.exclude, field]);
  const showValues = !numeric || (facet?.distinct ?? 0) <= 20;
  const shown = more ? values : values.slice(0, VISIBLE_VALUES);
  const active = sel.include.length > 0 || sel.exclude.length > 0 || range !== null;
  const label = LABELS[field] ?? field;

  return (
    <div className="border-b border-zinc-800/60 py-1">
      <div className="group flex items-center gap-1">
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={!collapsed}
          title={field}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-1 rounded px-0.5 py-1 text-left text-[12px] font-medium text-zinc-300 hover:text-zinc-50"
        >
          <ChevronRight className={clsx('size-3.5 shrink-0 text-zinc-500 transition-transform', !collapsed && 'rotate-90')} />
          <span className={clsx('truncate', !LABELS[field] && 'font-mono text-[11.5px]')}>{label}</span>
          {numeric && <Hash className="size-3 shrink-0 text-zinc-600" />}
          {active && <span className="size-1.5 shrink-0 rounded-full bg-accent-400" />}
        </button>
        {active && (
          <button type="button" onClick={() => onQuery(clearFacet(query, field))} className="cursor-pointer rounded px-1 text-[11px] text-zinc-500 hover:text-zinc-200">
            Clear
          </button>
        )}
        {onRemove && (
          <button
            type="button"
            aria-label={`Remove facet ${field}`}
            title="Remove facet"
            onClick={onRemove}
            className="hidden cursor-pointer rounded p-0.5 text-zinc-600 group-hover:block hover:bg-zinc-800 hover:text-zinc-300"
          >
            <X className="size-3" />
          </button>
        )}
      </div>
      {!collapsed && (
        <div className="pb-1">
          {loading && !facet ? (
            <div className="space-y-1 px-1 py-1">
              {[0, 1, 2].map((i) => (
                <div key={i} className="h-4 animate-pulse rounded bg-zinc-800/60" style={{ width: `${80 - i * 15}%` }} />
              ))}
            </div>
          ) : (
            <>
              {numeric && <RangeFilter field={field} numeric={numeric} range={range} query={query} onQuery={onQuery} />}
              {showValues &&
                shown.map((v) => (
                  <FacetValueRow
                    key={v.value}
                    field={field}
                    value={v.value}
                    count={unavailable ? undefined : v.count}
                    state={sel.include.includes(v.value) ? 'include' : sel.exclude.includes(v.value) ? 'exclude' : null}
                    query={query}
                    onQuery={onQuery}
                  />
                ))}
              {showValues && values.length > VISIBLE_VALUES && (
                <button type="button" onClick={() => setMore((m) => !m)} className="cursor-pointer px-6 py-0.5 text-[11px] text-zinc-500 hover:text-zinc-300">
                  {more ? 'Show less' : `Show ${values.length - VISIBLE_VALUES} more`}
                </button>
              )}
              {facet && values.length === 0 && !numeric && <p className="px-6 py-1 text-[11px] text-zinc-600">No values</p>}
            </>
          )}
        </div>
      )}
    </div>
  );
}

function FacetValueRow({
  field,
  value,
  count,
  state,
  query,
  onQuery,
}: {
  field: string;
  value: string;
  count: number | undefined;
  state: 'include' | 'exclude' | null;
  query: string;
  onQuery: (q: string) => void;
}) {
  return (
    <div className="group/value flex h-[22px] items-center gap-1 rounded pr-1 pl-1 text-[12px] hover:bg-zinc-800/60">
      <button
        type="button"
        onClick={() => onQuery(toggleFacetValue(query, field, value))}
        title={`${field}:${value}`}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
      >
        <span
          className={clsx(
            'flex size-3.5 shrink-0 items-center justify-center rounded-[3px] border',
            state === 'include' && 'border-accent-400 bg-accent-500 text-white',
            state === 'exclude' && 'border-rose-500/60 bg-rose-500/15 text-rose-300',
            state === null && 'border-zinc-700 group-hover/value:border-zinc-500',
          )}
        >
          {state === 'include' && <Check className="size-2.5" strokeWidth={3} />}
          {state === 'exclude' && <Minus className="size-2.5" strokeWidth={3} />}
        </span>
        {field === 'status' && <span className={clsx('size-2 shrink-0 rounded-full', statusMeta(value).bar)} />}
        <span className={clsx('truncate', state === 'exclude' ? 'text-zinc-500 line-through' : 'text-zinc-300')}>
          {field === 'status' ? statusMeta(value).label : value === '' ? '(empty)' : field === 'service' ? serviceLabel(value) : value}
        </span>
      </button>
      {count !== undefined && <span className="shrink-0 text-[11px] text-zinc-500 tabular-nums group-hover/value:hidden">{formatCompact(count)}</span>}
      <span className="hidden shrink-0 items-center group-hover/value:flex">
        <button
          type="button"
          onClick={() => onQuery(onlyFacetValue(query, field, value))}
          className="cursor-pointer rounded px-1 text-[10.5px] text-zinc-400 hover:bg-zinc-700 hover:text-zinc-50"
        >
          only
        </button>
        <button
          type="button"
          onClick={() => onQuery(excludeFacetValue(query, field, value))}
          className="cursor-pointer rounded px-1 text-[10.5px] text-zinc-400 hover:bg-zinc-700 hover:text-zinc-50"
        >
          {state === 'exclude' ? 'reset' : 'exclude'}
        </button>
      </span>
    </div>
  );
}

function RangeFilter({
  field,
  numeric,
  range,
  query,
  onQuery,
}: {
  field: string;
  numeric: { min: number; max: number };
  range: { min: string | null; max: string | null } | null;
  query: string;
  onQuery: (q: string) => void;
}) {
  const toNum = (v: string | null | undefined) => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  const [min, setMin] = useState<number | null>(toNum(range?.min));
  const [max, setMax] = useState<number | null>(toNum(range?.max));
  useEffect(() => {
    setMin(toNum(range?.min));
    setMax(toNum(range?.max));
  }, [range?.min, range?.max]);
  const dirty = min !== toNum(range?.min) || max !== toNum(range?.max);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    onQuery(setFacetRange(query, field, min, max));
  };
  return (
    <form onSubmit={submit} className="px-1 pt-0.5 pb-1.5">
      <div className="flex items-center gap-1">
        <NumberInput inputSize="sm" value={min} onChange={setMin} placeholder={formatMeasure(numeric.min)} className="min-w-0 flex-1" />
        <span className="text-zinc-600">–</span>
        <NumberInput inputSize="sm" value={max} onChange={setMax} placeholder={formatMeasure(numeric.max)} className="min-w-0 flex-1" />
      </div>
      {(dirty || range) && (
        <div className="mt-1.5 flex gap-1">
          {dirty && (
            <Button type="submit" size="xs" variant="secondary" className="flex-1">
              Apply
            </Button>
          )}
          {range && (
            <Button type="button" size="xs" variant="ghost" onClick={() => onQuery(setFacetRange(query, field, null, null))}>
              Reset
            </Button>
          )}
        </div>
      )}
    </form>
  );
}
