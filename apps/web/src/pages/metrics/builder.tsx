// Query builder controls: metric picker, tag filter and group-by chip inputs with autocomplete,
// the space aggregator and the function pipeline (modifiers + functions with parameter editors).
import { clsx } from 'clsx';
import { Plus, Sigma, X } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { MetricKind } from '@shared/metrics';
import {
  BASIC_AGGREGATORS,
  FILL_MODES,
  METRIC_FUNCTIONS,
  PERCENTILE_AGGREGATORS,
  TIME_AGGREGATORS,
  defaultAggregator,
  filterTerms,
  formatDurationSeconds,
  formatTagFilter,
  formatTagValue,
  functionParams,
  isPercentileAggregator,
  parseDurationSeconds,
  tryParseMetricExpression,
  tryParseTagFilter,
  type BuilderFunction,
  type FillMode,
  type FunctionParamValue,
  type MetricFunctionCategory,
  type MetricFunctionParam,
  type QueryBuilderState,
  type SpaceAggregator,
  type TimeAggregator,
} from '@shared/metrics-query';
import { Field, Input, Select } from '../../components/form';
import { Popover } from '../../components/overlay';
import { useDebounced } from '../../lib/hooks';
import { useMetricNames, useMetricTagKeys, useMetricTagValues } from './api';
import { MetricTypeBadge } from './parts';

// ---------------------------------------------------------------- combobox plumbing

interface ComboItem {
  key: string;
  value: string;
  label: ReactNode;
  hint?: ReactNode;
}

function useCombo(count: number, resetKey: unknown, pick: (index: number) => void, opts: { onEnter?: () => void; onEscape?: () => void; onBackspaceEmpty?: () => void } = {}) {
  const [active, setActive] = useState(0);
  useEffect(() => setActive(0), [resetKey]);
  const current = Math.min(active, count - 1);
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown' && count) {
      e.preventDefault();
      setActive(Math.min(count - 1, current + 1));
    } else if (e.key === 'ArrowUp' && count) {
      e.preventDefault();
      setActive(Math.max(0, current - 1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (current >= 0) pick(current);
      else opts.onEnter?.();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      opts.onEscape?.();
    } else if (e.key === 'Backspace' && !e.currentTarget.value) {
      opts.onBackspaceEmpty?.();
    }
  };
  return { active: current, setActive, onKeyDown };
}

function ComboList({
  items,
  active,
  onPick,
  onHover,
  empty,
  loading,
  className,
}: {
  items: ComboItem[];
  active: number;
  onPick: (index: number) => void;
  onHover: (index: number) => void;
  empty: ReactNode;
  loading?: boolean;
  className?: string;
}) {
  const list = useRef<HTMLDivElement>(null);
  const [flip, setFlip] = useState(false);
  useEffect(() => {
    list.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [active]);
  useLayoutEffect(() => {
    const el = list.current;
    if (!el || flip) return;
    if (el.getBoundingClientRect().right > window.innerWidth - 12) setFlip(true);
  });
  return (
    <div
      ref={list}
      role="listbox"
      className={clsx(
        'absolute top-full z-40 mt-1 max-h-72 w-max max-w-full min-w-full animate-pop-in overflow-y-auto rounded-lg border border-zinc-700/80 bg-zinc-900 p-1 shadow-2xl shadow-black/60 sm:max-w-[30rem]',
        flip ? 'right-0' : 'left-0',
        className,
      )}
    >
      {items.map((it, i) => (
        <button
          key={it.key}
          type="button"
          role="option"
          data-index={i}
          aria-selected={i === active}
          onMouseDown={(e) => e.preventDefault()}
          onMouseEnter={() => onHover(i)}
          onClick={() => onPick(i)}
          className={clsx(
            'flex w-full cursor-pointer items-center gap-3 rounded-md px-2 py-1 text-left text-xs',
            i === active ? 'bg-zinc-800 text-zinc-50' : 'text-zinc-300',
          )}
        >
          <span className="min-w-0 flex-1 truncate font-mono">{it.label}</span>
          {it.hint && <span className="shrink-0 text-[10px] text-zinc-500">{it.hint}</span>}
        </button>
      ))}
      {items.length === 0 && <div className="px-2 py-1.5 text-xs text-zinc-500">{loading ? 'Loading…' : empty}</div>}
    </div>
  );
}

/** Opens a popover of `widthPx` towards the side of its trigger that has room in the viewport. */
function useAutoAlign(widthPx: number) {
  const ref = useRef<HTMLSpanElement>(null);
  const [align, setAlign] = useState<'left' | 'right'>('left');
  const measure = () => {
    const r = ref.current?.getBoundingClientRect();
    if (r) setAlign(r.left + widthPx > window.innerWidth - 12 && r.right - widthPx >= 12 ? 'right' : 'left');
  };
  return { ref, align, measure };
}

const CHIP_TONES = {
  filter: 'bg-sky-500/10 text-sky-200 ring-sky-500/25',
  negated: 'bg-rose-500/10 text-rose-200 ring-rose-500/25',
  group: 'bg-violet-500/10 text-violet-200 ring-violet-500/25',
  modifier: 'bg-zinc-800 text-zinc-200 ring-zinc-700',
  function: 'bg-amber-500/10 text-amber-200 ring-amber-500/25',
} as const;

function Chip({
  tone,
  children,
  onClick,
  onRemove,
  title,
}: {
  tone: keyof typeof CHIP_TONES;
  children: ReactNode;
  onClick?: () => void;
  onRemove?: () => void;
  title?: string;
}) {
  return (
    <span className={clsx('inline-flex h-6 max-w-[min(20rem,100%)] shrink-0 items-center rounded-md font-mono text-[11px] ring-1 ring-inset', CHIP_TONES[tone], onRemove ? 'pr-0.5 pl-1.5' : 'px-1.5')}>
      {onClick ? (
        <button type="button" onClick={onClick} title={title} className="min-w-0 cursor-pointer truncate hover:underline">
          {children}
        </button>
      ) : (
        <span className="min-w-0 truncate" title={title}>
          {children}
        </span>
      )}
      {onRemove && (
        <button type="button" aria-label="Remove" onClick={onRemove} className="ml-0.5 cursor-pointer rounded p-0.5 opacity-70 hover:bg-white/10 hover:opacity-100">
          <X className="size-3" />
        </button>
      )}
    </span>
  );
}

const boxClass =
  'relative flex min-h-7 flex-wrap items-center gap-1 rounded-md border border-zinc-800 bg-zinc-950/60 px-1 py-0.5 transition-colors hover:border-zinc-700 focus-within:border-accent-500/70 focus-within:ring-2 focus-within:ring-accent-500/20';
const bareInput = 'h-6 min-w-16 flex-1 bg-transparent px-1 font-mono text-xs text-zinc-100 placeholder:text-zinc-600 focus:outline-none';

export function Keyword({ children }: { children: ReactNode }) {
  return <span className="px-0.5 text-[11px] font-medium text-zinc-500">{children}</span>;
}

// ---------------------------------------------------------------- metric picker

function isMetricName(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  const r = tryParseMetricExpression(`${t}{*}`);
  return r.ok && r.expr.type === 'query' && r.expr.metric === t;
}

export function MetricPicker({ value, onChange, autoFocus }: { value: string; onChange: (name: string) => void; autoFocus?: boolean }) {
  const [draft, setDraft] = useState(value);
  const [open, setOpen] = useState(false);
  useEffect(() => setDraft(value), [value]);
  const q = useDebounced(draft === value ? '' : draft.trim(), 120);
  const names = useMetricNames(q, open);
  const items: ComboItem[] = useMemo(() => {
    if (!open) return [];
    const list = names.data ?? [];
    const exact = list.filter((n) => n.name === draft.trim());
    return [...exact, ...list.filter((n) => n.name !== draft.trim())].map((n) => ({
      key: n.name,
      value: n.name,
      label: n.name,
      hint: (
        <span className="flex items-center gap-1.5">
          {n.unit && <span>{n.unit}</span>}
          <MetricTypeBadge type={n.type} className="h-4 px-1 text-[10px]" />
        </span>
      ),
    }));
  }, [names.data, draft, open]);
  const commit = (name: string) => {
    setOpen(false);
    setDraft(name);
    if (name !== value) onChange(name);
  };
  const combo = useCombo(items.length, `${q}|${open}`, (i) => commit(items[i].value), {
    onEnter: () => isMetricName(draft) && commit(draft.trim()),
    onEscape: () => {
      setDraft(value);
      setOpen(false);
    },
  });
  return (
    <div className="relative max-w-full max-sm:w-full">
      <input
        value={draft}
        autoFocus={autoFocus}
        spellCheck={false}
        aria-label="Metric"
        placeholder="Search metrics…"
        onChange={(e) => {
          setDraft(e.target.value);
          setOpen(true);
        }}
        onFocus={(e) => {
          setOpen(true);
          e.currentTarget.select();
        }}
        onBlur={() => {
          setOpen(false);
          if (draft.trim() !== value) {
            if (isMetricName(draft)) onChange(draft.trim());
            else setDraft(value);
          }
        }}
        onKeyDown={combo.onKeyDown}
        className={clsx(
          'h-7 w-full rounded-md border bg-zinc-950/60 px-2 font-mono text-xs text-zinc-100 placeholder:text-zinc-600 focus:border-accent-500/70 focus:ring-2 focus:ring-accent-500/20 focus:outline-none sm:w-64',
          value ? 'border-zinc-800 hover:border-zinc-700' : 'border-accent-500/40',
        )}
      />
      {open && (
        <ComboList
          items={items}
          active={combo.active}
          onPick={(i) => commit(items[i].value)}
          onHover={combo.setActive}
          loading={names.isLoading}
          empty={draft.trim() ? 'No metric matches — press Enter to use this name' : 'No metrics reported in the last 24 hours'}
          className="sm:min-w-80"
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------- tag filters ("from")

/** Parses one or more simple filter terms ("env:prod", "!host:db-*", "service IN (a, b)") into canonical text. */
function simpleTerms(text: string): { ok: true; terms: string[] } | { ok: false; error: string } {
  const r = tryParseTagFilter(text);
  if (!r.ok) return { ok: false, error: r.error };
  if (!r.filter) return { ok: false, error: 'Type a tag filter such as env:prod' };
  const terms = filterTerms(r.filter);
  if (!terms) return { ok: false, error: 'OR and grouped filters need the code editor' };
  return { ok: true, terms: terms.map((t) => formatTagFilter(t)) };
}

export function TagFilterInput({ metric, value, onChange, disabled }: { metric: string; value: string[]; onChange: (v: string[]) => void; disabled?: boolean }) {
  const [draft, setDraft] = useState('');
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const neg = draft.startsWith('!');
  const body = neg ? draft.slice(1) : draft;
  const colon = /\sIN\s*\(/i.test(body) ? -1 : body.indexOf(':');
  const key = colon > 0 ? body.slice(0, colon).trim() : null;
  const valueQ = useDebounced(key ? body.slice(colon + 1).trim() : '', 150);
  const keys = useMetricTagKeys(metric, open && !disabled);
  const values = useMetricTagValues(open && key ? metric : undefined, key, valueQ);

  const items: ComboItem[] = useMemo(() => {
    if (!open) return [];
    const prefix = neg ? '!' : '';
    const typed = draft.trim();
    const typedTerms = typed ? simpleTerms(typed) : null;
    let list: ComboItem[];
    if (key === null) {
      const q = body.trim().toLowerCase();
      if (/\sIN\s*\(/i.test(body)) list = [];
      else
        list = (keys.data?.keys ?? [])
          .filter((k) => k.key.toLowerCase().includes(q))
          .slice(0, 60)
          .map((k) => ({ key: `k:${k.key}`, value: `${prefix}${k.key}:`, label: `${prefix}${k.key}:`, hint: `${k.values} value${k.values === 1 ? '' : 's'}` }));
    } else {
      list = (values.data?.values ?? []).map((v) => {
        const term = `${prefix}${key}:${formatTagValue(v.value)}`;
        return { key: `v:${v.value}`, value: term, label: term, hint: `${v.series} series` };
      });
    }
    const glob = /[*?]/.test(body) || /\sIN\s*\(/i.test(body);
    if (typedTerms?.ok && !list.some((i) => i.value === typed) && (glob || list.length === 0)) {
      list.unshift({ key: 'typed', value: typed, label: typed, hint: 'add filter' });
    }
    return list;
  }, [open, draft, neg, body, key, keys.data, values.data]);

  const add = (text: string) => {
    const r = simpleTerms(text);
    if (!r.ok) {
      setError(r.error);
      return;
    }
    onChange([...value, ...r.terms.filter((t) => !value.includes(t))]);
    setDraft('');
    setError(null);
  };
  const pick = (i: number) => {
    const it = items[i];
    if (!it) return;
    if (it.value.endsWith(':')) {
      setDraft(it.value);
      setError(null);
      input.current?.focus();
    } else add(it.value);
  };
  const combo = useCombo(items.length, `${draft}|${open}|${items.length}`, pick, {
    onEnter: () => draft.trim() && add(draft.trim()),
    onEscape: () => {
      setOpen(false);
      input.current?.blur();
    },
    onBackspaceEmpty: () => value.length && onChange(value.slice(0, -1)),
  });

  return (
    <div className={clsx(boxClass, 'w-auto max-w-[min(40rem,100%)] min-w-44 max-sm:w-full', disabled && 'pointer-events-none opacity-50')}>
      {value.map((t) => (
        <Chip
          key={t}
          tone={t.startsWith('!') || /\sNOT IN\s/i.test(t) ? 'negated' : 'filter'}
          title="Click to edit"
          onClick={() => {
            onChange(value.filter((x) => x !== t));
            setDraft(t);
            setOpen(true);
            input.current?.focus();
          }}
          onRemove={() => onChange(value.filter((x) => x !== t))}
        >
          {t}
        </Chip>
      ))}
      <input
        ref={input}
        value={draft}
        spellCheck={false}
        aria-label="Tag filter"
        placeholder={value.length ? 'filter…' : 'everywhere'}
        disabled={disabled}
        onChange={(e) => {
          setDraft(e.target.value);
          setOpen(true);
          setError(null);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => {
          setOpen(false);
          if (draft.trim() && simpleTerms(draft.trim()).ok) add(draft.trim());
        }}
        onKeyDown={combo.onKeyDown}
        className={clsx(bareInput, 'w-24')}
      />
      {open && (
        <ComboList
          items={items}
          active={combo.active}
          onPick={pick}
          onHover={combo.setActive}
          loading={keys.isLoading || values.isFetching}
          empty={error ?? (key ? `No values of ${key} match` : 'No tag keys — type key:value')}
          className="sm:min-w-72"
        />
      )}
      {error && !open && <div className="absolute top-full left-0 z-30 mt-1 rounded bg-zinc-900 px-2 py-1 text-[11px] whitespace-nowrap text-rose-300 ring-1 ring-rose-500/30">{error}</div>}
    </div>
  );
}

// ---------------------------------------------------------------- group by

const TAG_KEY = /^[A-Za-z0-9_.\-/@]+$/;

export function GroupByInput({ metric, value, onChange, disabled }: { metric: string; value: string[]; onChange: (v: string[]) => void; disabled?: boolean }) {
  const [draft, setDraft] = useState('');
  const [open, setOpen] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const keys = useMetricTagKeys(metric, open && !disabled);
  const items: ComboItem[] = useMemo(() => {
    if (!open) return [];
    const q = draft.trim().toLowerCase();
    const list: ComboItem[] = (keys.data?.keys ?? [])
      .filter((k) => !value.includes(k.key) && k.key.toLowerCase().includes(q))
      .slice(0, 60)
      .map((k) => ({ key: k.key, value: k.key, label: k.key, hint: `${k.values} value${k.values === 1 ? '' : 's'}` }));
    if (q && TAG_KEY.test(draft.trim()) && !list.some((i) => i.value === draft.trim()) && !value.includes(draft.trim())) {
      list.push({ key: '__typed', value: draft.trim(), label: draft.trim(), hint: 'group by this tag' });
    }
    return list;
  }, [open, draft, keys.data, value]);
  const add = (k: string) => {
    if (!TAG_KEY.test(k) || value.includes(k)) return;
    onChange([...value, k]);
    setDraft('');
  };
  const combo = useCombo(items.length, `${draft}|${open}`, (i) => add(items[i].value), {
    onEnter: () => add(draft.trim()),
    onEscape: () => {
      setOpen(false);
      input.current?.blur();
    },
    onBackspaceEmpty: () => value.length && onChange(value.slice(0, -1)),
  });
  return (
    <div className={clsx(boxClass, 'w-auto max-w-[min(28rem,100%)] min-w-32 max-sm:w-full', disabled && 'pointer-events-none opacity-50')}>
      {value.map((k) => (
        <Chip key={k} tone="group" onRemove={() => onChange(value.filter((x) => x !== k))}>
          {k}
        </Chip>
      ))}
      <input
        ref={input}
        value={draft}
        spellCheck={false}
        aria-label="Group by"
        placeholder={value.length ? '' : 'everything'}
        disabled={disabled}
        onChange={(e) => {
          setDraft(e.target.value);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => {
          setOpen(false);
          setDraft('');
        }}
        onKeyDown={combo.onKeyDown}
        className={clsx(bareInput, 'w-20')}
      />
      {open && (
        <ComboList
          items={items}
          active={combo.active}
          onPick={(i) => add(items[i].value)}
          onHover={combo.setActive}
          loading={keys.isLoading}
          empty={value.length ? 'No more tag keys' : 'No tag keys'}
          className="sm:min-w-56"
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------- aggregator

export function AggregatorSelect({
  value,
  kind,
  onChange,
  disabled,
}: {
  value: SpaceAggregator | null;
  kind: MetricKind | null | undefined;
  onChange: (v: SpaceAggregator) => void;
  disabled?: boolean;
}) {
  const current = value ?? defaultAggregator(kind);
  const options: string[] = [...BASIC_AGGREGATORS];
  if (kind === 'distribution' || isPercentileAggregator(current)) options.push(...PERCENTILE_AGGREGATORS);
  if (!options.includes(current)) options.push(current);
  return (
    <Select
      inputSize="sm"
      aria-label="Space aggregation"
      title="How series are combined (space aggregation)"
      disabled={disabled}
      value={current}
      onChange={(e) => onChange(e.target.value as SpaceAggregator)}
      options={options.map((o) => ({ value: o, label: o }))}
      className="w-24 font-mono"
    />
  );
}

// ---------------------------------------------------------------- functions & modifiers

const CATEGORY_LABEL: Record<MetricFunctionCategory | 'modifier', string> = {
  modifier: 'Modifiers',
  arithmetic: 'Arithmetic',
  rate: 'Rate',
  exclusion: 'Exclusion',
  interpolation: 'Interpolation',
  smoothing: 'Smoothing',
  rank: 'Rank',
  timeshift: 'Timeshift',
  algorithms: 'Algorithms',
  count: 'Across series',
};

type Modifier = 'as_count' | 'as_rate' | 'rollup' | 'fill';

const MODIFIERS: { name: Modifier; description: string }[] = [
  { name: 'rollup', description: 'Time aggregation: how points are combined into each interval (avg, sum, min, max, count, last) and the interval length.' },
  { name: 'as_count', description: 'Counts per interval (for count and rate metrics).' },
  { name: 'as_rate', description: 'Per-second rate (for count and rate metrics).' },
  { name: 'fill', description: 'Fill gaps with null, zero, the last value or a linear interpolation.' },
];

/** Sensible starting values for parameters without a default. */
const DEFAULT_PARAMS: Record<string, FunctionParamValue[]> = {
  clamp_min: [0],
  clamp_max: [100],
  cutoff_min: [0],
  cutoff_max: [100],
  moving_rollup: [300, 'avg'],
  timeshift: [-86_400],
  histogram_quantile: [0.95],
  combine: ['max'],
};

const FUNCTION_ORDER: MetricFunctionCategory[] = ['arithmetic', 'rate', 'exclusion', 'interpolation', 'smoothing', 'rank', 'timeshift', 'algorithms', 'count'];

/** Drops trailing parameters equal to their defaults so expressions stay short: top(q) instead of top(q, 10, 'mean', 'desc'). */
function trimDefaults(name: string, params: FunctionParamValue[]): FunctionParamValue[] {
  const specs = METRIC_FUNCTIONS[name]?.params ?? [];
  const out = [...params];
  while (out.length && specs[out.length - 1]?.default !== undefined && out[out.length - 1] === specs[out.length - 1].default) out.pop();
  return out;
}

function paramText(spec: MetricFunctionParam | undefined, v: FunctionParamValue): string {
  if (spec?.type === 'duration' && typeof v === 'number') return formatDurationSeconds(v);
  return String(v);
}

function functionLabel(fn: BuilderFunction): string {
  const def = METRIC_FUNCTIONS[fn.name];
  if (!def?.params.length) return `${fn.name}()`;
  const params = functionParams(fn.name, fn.params);
  return `${fn.name}(${params.map((v, i) => paramText(def.params[i], v)).filter(Boolean).join(', ')})`;
}

function AddFunctionMenu({ state, onAdd }: { state: QueryBuilderState; onAdd: (entry: { modifier: Modifier } | { fn: string }) => void }) {
  const [q, setQ] = useState('');
  const groups = useMemo(() => {
    const s = q.trim().toLowerCase();
    const match = (name: string, description: string) => !s || name.includes(s) || description.toLowerCase().includes(s);
    const modifiers = MODIFIERS.filter((m) => {
      if (m.name === 'rollup' && state.rollup) return false;
      if (m.name === 'fill' && state.fill) return false;
      if ((m.name === 'as_count' || m.name === 'as_rate') && state.as) return false;
      return match(m.name, m.description);
    }).map((m) => ({ key: `m:${m.name}`, name: m.name, description: m.description, entry: { modifier: m.name } as const }));
    const out: { category: string; items: { key: string; name: string; description: string; entry: { modifier: Modifier } | { fn: string } }[] }[] = [];
    if (modifiers.length) out.push({ category: CATEGORY_LABEL.modifier, items: modifiers });
    for (const cat of FUNCTION_ORDER) {
      const items = Object.values(METRIC_FUNCTIONS)
        .filter((f) => f.category === cat && match(f.name, f.description))
        .map((f) => ({ key: `f:${f.name}`, name: f.name, description: f.description, entry: { fn: f.name } }));
      if (items.length) out.push({ category: CATEGORY_LABEL[cat], items });
    }
    return out;
  }, [q, state.rollup, state.fill, state.as]);

  const place = useAutoAlign(416);
  return (
    <Popover
      width="w-[26rem]"
      align={place.align}
      className="p-0!"
      trigger={({ toggle, open }) => (
        <span ref={place.ref} className="inline-flex">
          <button
            type="button"
            onClick={() => {
              place.measure();
              toggle();
            }}
            title="Add a function or modifier"
            className={clsx(
              'inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-1.5 text-[11px] font-medium ring-1 ring-inset transition-colors',
              open ? 'bg-accent-500/15 text-accent-200 ring-accent-500/30' : 'text-zinc-400 ring-zinc-800 hover:bg-zinc-800/60 hover:text-zinc-100',
            )}
          >
            <Sigma className="size-3.5" />
            <Plus className="-ml-0.5 size-3" />
          </button>
        </span>
      )}
    >
      {(close) => (
        <div className="flex flex-col">
          <div className="border-b border-zinc-800 p-2">
            <input
              autoFocus
              value={q}
              onChange={(e) => setQ(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  const first = groups[0]?.items[0];
                  if (first) {
                    onAdd(first.entry);
                    close();
                  }
                }
              }}
              placeholder="Search functions…"
              className="h-7 w-full rounded bg-zinc-950/70 px-2 text-xs text-zinc-100 placeholder:text-zinc-600 focus:outline-none"
            />
          </div>
          <div className="max-h-80 overflow-y-auto p-1">
            {groups.length === 0 && <div className="px-2 py-3 text-center text-xs text-zinc-500">No function matches “{q}”</div>}
            {groups.map((g) => (
              <div key={g.category}>
                <div className="px-2 pt-2 pb-1 text-[10px] font-semibold tracking-wider text-zinc-500 uppercase">{g.category}</div>
                {g.items.map((it) => (
                  <button
                    key={it.key}
                    type="button"
                    onClick={() => {
                      onAdd(it.entry);
                      close();
                    }}
                    className="flex w-full cursor-pointer items-baseline gap-3 rounded-md px-2 py-1.5 text-left hover:bg-zinc-800"
                  >
                    <span className="w-28 shrink-0 font-mono text-xs text-zinc-100">{it.name}</span>
                    <span className="min-w-0 flex-1 text-[11px] leading-snug text-zinc-500">{it.description}</span>
                  </button>
                ))}
              </div>
            ))}
          </div>
        </div>
      )}
    </Popover>
  );
}

function TagsParam({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  const [draft, setDraft] = useState(value);
  return (
    <Field label={label}>
      <Input
        inputSize="sm"
        mono
        value={draft}
        placeholder="All series together"
        onChange={(e) => {
          setDraft(e.target.value);
          onChange(e.target.value.split(/[\s,]+/).filter(Boolean).join(','));
        }}
      />
    </Field>
  );
}

function NumberParam({
  label,
  value,
  spec,
  onChange,
  allowEmpty,
  placeholder,
}: {
  label: string;
  value: number | null;
  spec: Pick<MetricFunctionParam, 'type' | 'min' | 'max'>;
  onChange: (v: number | null) => void;
  allowEmpty?: boolean;
  placeholder?: string;
}) {
  const show = (v: number | null) => (v === null ? '' : spec.type === 'duration' ? formatDurationSeconds(v) : String(v));
  const [draft, setDraft] = useState(show(value));
  const parse = (text: string): { v: number | null; error: string | null } => {
    const t = text.trim();
    if (!t) return allowEmpty ? { v: null, error: null } : { v: null, error: 'Required' };
    const v = spec.type === 'duration' ? parseDurationSeconds(t) : Number(t);
    if (v === null || !Number.isFinite(v)) return { v: null, error: spec.type === 'duration' ? 'Use a duration such as 60, 5m, 1h or -1d' : 'Not a number' };
    if (spec.type === 'integer' && !Number.isInteger(v)) return { v: null, error: 'Use a whole number' };
    if (spec.min !== undefined && v < spec.min) return { v: null, error: `At least ${show(spec.min)}` };
    if (spec.max !== undefined && v > spec.max) return { v: null, error: `At most ${show(spec.max)}` };
    return { v, error: null };
  };
  const { error } = parse(draft);
  return (
    <Field label={label} error={error}>
      <Input
        inputSize="sm"
        mono
        value={draft}
        placeholder={placeholder}
        aria-invalid={Boolean(error)}
        onChange={(e) => {
          setDraft(e.target.value);
          const r = parse(e.target.value);
          if (!r.error) onChange(r.v);
        }}
      />
    </Field>
  );
}

function FunctionEditor({ fn, onChange }: { fn: BuilderFunction; onChange: (params: FunctionParamValue[]) => void }) {
  const def = METRIC_FUNCTIONS[fn.name];
  const params = functionParams(fn.name, fn.params);
  if (!def) return null;
  return (
    <div className="flex flex-col gap-2.5">
      <div>
        <div className="font-mono text-xs font-medium text-zinc-100">{fn.name}()</div>
        <p className="mt-0.5 text-[11px] leading-snug text-zinc-500">{def.description}</p>
      </div>
      {def.params.map((p, i) => {
        const set = (v: FunctionParamValue) => {
          const next = [...params];
          next[i] = v;
          onChange(next);
        };
        if (p.type === 'enum')
          return (
            <Field key={p.name} label={p.name}>
              <Select inputSize="sm" value={String(params[i])} onChange={(e) => set(e.target.value)} options={(p.options ?? []).map((o) => ({ value: o, label: o }))} />
            </Field>
          );
        if (p.type === 'tags') return <TagsParam key={p.name} label={p.name} value={String(params[i])} onChange={set} />;
        return <NumberParam key={p.name} label={p.name} spec={p} value={Number(params[i])} onChange={(v) => v !== null && set(v)} />;
      })}
    </div>
  );
}

function EditableChip({ tone, label, onRemove, children }: { tone: keyof typeof CHIP_TONES; label: string; onRemove: () => void; children?: ReactNode }) {
  const place = useAutoAlign(256);
  if (!children) return <Chip tone={tone} onRemove={onRemove}>{label}</Chip>;
  return (
    <Popover
      width="w-64"
      align={place.align}
      trigger={({ toggle }) => (
        <span ref={place.ref} className="inline-flex">
          <Chip
            tone={tone}
            onClick={() => {
              place.measure();
              toggle();
            }}
            onRemove={onRemove}
            title="Edit parameters"
          >
            {label}
          </Chip>
        </span>
      )}
    >
      {children}
    </Popover>
  );
}

/** Modifiers (.rollup/.as_count/.fill) and the function pipeline, as removable, editable chips. */
export function FunctionPipeline({ state, onChange, disabled }: { state: QueryBuilderState; onChange: (s: QueryBuilderState) => void; disabled?: boolean }) {
  const add = (entry: { modifier: Modifier } | { fn: string }) => {
    if ('modifier' in entry) {
      if (entry.modifier === 'as_count') onChange({ ...state, as: 'count' });
      else if (entry.modifier === 'as_rate') onChange({ ...state, as: 'rate' });
      else if (entry.modifier === 'rollup') onChange({ ...state, rollup: { method: 'avg', seconds: 60 } });
      else onChange({ ...state, fill: { mode: 'zero', limit: null } });
    } else {
      onChange({ ...state, functions: [...state.functions, { name: entry.fn, params: trimDefaults(entry.fn, functionParams(entry.fn, DEFAULT_PARAMS[entry.fn] ?? [])) }] });
    }
  };
  return (
    <div className={clsx('flex flex-wrap items-center gap-1', disabled && 'pointer-events-none opacity-50')}>
      {state.rollup && (
        <EditableChip
          tone="modifier"
          label={`rollup(${state.rollup.method}${state.rollup.seconds ? `, ${formatDurationSeconds(state.rollup.seconds)}` : ''})`}
          onRemove={() => onChange({ ...state, rollup: null })}
        >
          <div className="flex flex-col gap-2.5">
            <p className="text-[11px] leading-snug text-zinc-500">{MODIFIERS[0].description}</p>
            <Field label="Method">
              <Select
                inputSize="sm"
                value={state.rollup.method}
                onChange={(e) => onChange({ ...state, rollup: { method: e.target.value as TimeAggregator, seconds: state.rollup?.seconds ?? null } })}
                options={TIME_AGGREGATORS.map((m) => ({ value: m, label: m }))}
              />
            </Field>
            <NumberParam
              label="Interval"
              allowEmpty
              placeholder="auto"
              spec={{ type: 'duration', min: 1, max: 400 * 86_400 }}
              value={state.rollup.seconds}
              onChange={(v) => onChange({ ...state, rollup: { method: state.rollup?.method ?? 'avg', seconds: v } })}
            />
          </div>
        </EditableChip>
      )}
      {state.as && (
        <Chip
          tone="modifier"
          title="Click to switch between count and rate"
          onClick={() => onChange({ ...state, as: state.as === 'count' ? 'rate' : 'count' })}
          onRemove={() => onChange({ ...state, as: null })}
        >
          {`as_${state.as}()`}
        </Chip>
      )}
      {state.fill && (
        <EditableChip
          tone="modifier"
          label={`fill(${state.fill.mode}${state.fill.limit ? `, ${formatDurationSeconds(state.fill.limit)}` : ''})`}
          onRemove={() => onChange({ ...state, fill: null })}
        >
          <div className="flex flex-col gap-2.5">
            <p className="text-[11px] leading-snug text-zinc-500">{MODIFIERS[3].description}</p>
            <Field label="Mode">
              <Select
                inputSize="sm"
                value={state.fill.mode}
                onChange={(e) => onChange({ ...state, fill: { mode: e.target.value as FillMode, limit: state.fill?.limit ?? null } })}
                options={FILL_MODES.map((m) => ({ value: m, label: m }))}
              />
            </Field>
            <NumberParam
              label="Max gap"
              allowEmpty
              placeholder="default"
              spec={{ type: 'duration', min: 1, max: 400 * 86_400 }}
              value={state.fill.limit}
              onChange={(v) => onChange({ ...state, fill: { mode: state.fill?.mode ?? 'zero', limit: v } })}
            />
          </div>
        </EditableChip>
      )}
      {state.functions.map((fn, i) => (
        <EditableChip
          key={`${fn.name}-${i}`}
          tone="function"
          label={functionLabel(fn)}
          onRemove={() => onChange({ ...state, functions: state.functions.filter((_, j) => j !== i) })}
        >
          {METRIC_FUNCTIONS[fn.name]?.params.length ? (
            <FunctionEditor
              fn={fn}
              onChange={(params) => onChange({ ...state, functions: state.functions.map((f, j) => (j === i ? { ...f, params: trimDefaults(f.name, params) } : f)) })}
            />
          ) : undefined}
        </EditableChip>
      ))}
      <AddFunctionMenu state={state} onAdd={add} />
    </div>
  );
}
