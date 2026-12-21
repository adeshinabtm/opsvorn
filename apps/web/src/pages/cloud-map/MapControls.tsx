import { clsx } from 'clsx';
import { ArrowDown, ArrowUp, ChevronDown, CircleDollarSign, Cpu, HeartPulse, History, Layers, ListFilter as ListFilterIcon, ShieldAlert, Tag, X } from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';
import {
  CATEGORY_LABELS,
  DEFAULT_GROUP_BY,
  GROUP_LEVEL_LABELS,
  GROUP_LEVELS,
  GROUP_PRESETS,
  HOST_METRIC_INFO,
  HOST_METRICS,
  isGroupLevel,
  providerLabel,
  type GroupLevel,
  type HostMetric,
  type OverlayKind,
  type ResourceCategory,
} from '@shared/cloudmap';
import { Button, IconButton } from '../../components/ui';
import { Checkbox, Input, MultiSelect, SegmentedControl, Select, TagInput, type MultiOption } from '../../components/form';
import { Popover } from '../../components/overlay';
import { formatNumber } from '../../lib/format';
import { useResources, useTimeline } from './api';
import { CATEGORY_COLORS, TypeIcon, typeLabel } from './parts';
import { activeFilterCount, EMPTY_MAP_STATE, LIST_FILTERS, type ListFilter, type MapState } from './state';

type Update = (patch: Partial<MapState>, opts?: { push?: boolean }) => void;
type Filters = MapState['filters'];

// ---------------------------------------------------------------- grouping

/** A group level for people: built-in levels by name, tag levels as `#key`. */
export const levelLabel = (l: string) => (l.startsWith('tag:') ? `#${l.slice(4)}` : (GROUP_LEVEL_LABELS[l as GroupLevel] ?? l));

/** The levels a map state groups by (the server's rule: explicit levels, else the preset's, else the view's default). */
export function effectiveGroupBy(s: MapState): string[] {
  if (s.view === 'service') return [];
  if (s.groupBy?.length) return s.groupBy;
  const preset = s.preset ? GROUP_PRESETS.find((p) => p.id === s.preset) : undefined;
  return preset?.groupBy ?? DEFAULT_GROUP_BY[s.view];
}

const MAX_LEVELS = 6;

function move<T>(list: T[], i: number, by: number): T[] {
  const next = [...list];
  const [item] = next.splice(i, 1);
  next.splice(i + by, 0, item!);
  return next;
}

export function GroupByControl({ state, update }: { state: MapState; update: Update }) {
  const levels = effectiveGroupBy(state);
  return (
    <Popover
      width="w-80"
      trigger={({ open, toggle }) => (
        <Button size="sm" icon={<Layers />} onClick={toggle} aria-expanded={open} aria-haspopup="dialog" title="Group the map">
          <span className="text-zinc-500">Group</span>
          <span className="max-w-[15rem] truncate">{levels.map(levelLabel).join(' › ')}</span>
          <ChevronDown className="size-3.5 text-zinc-500" />
        </Button>
      )}
    >
      <GroupByPanel state={state} update={update} />
    </Popover>
  );
}

function GroupByPanel({ state, update }: { state: MapState; update: Update }) {
  const levels = effectiveGroupBy(state);
  const custom = Boolean(state.groupBy?.length);
  const active = custom ? null : (state.preset ?? 'default');
  const [adding, setAdding] = useState(false);
  const [tagKey, setTagKey] = useState('');
  const listId = useId();
  // Tag keys only matter once someone groups by a tag.
  const tagKeys = useResources({ limit: 1 }).data?.facets.tagKeys ?? [];
  const set = (next: string[]) => update({ groupBy: next, preset: null, expand: [] });
  const key = tagKey.trim();
  const tagLevel = `tag:${key}`;
  const tagError = !key ? null : !isGroupLevel(tagLevel) ? 'Letters, digits and . : / _ - only' : levels.includes(tagLevel) ? 'Already a level' : null;
  const addTag = () => {
    if (!key || tagError) return;
    set([...levels, tagLevel]);
    setTagKey('');
    setAdding(false);
  };
  const unused = GROUP_LEVELS.filter((l) => !levels.includes(l));
  const networkView = state.view === 'blueprint' || state.view === 'isometric';

  return (
    <div className="space-y-3.5 text-xs">
      <div>
        <div className="mb-1.5 font-medium text-zinc-300">Presets</div>
        <div className="flex flex-wrap gap-1">
          {[{ id: 'default', label: 'Default' }, ...GROUP_PRESETS].map((p) => (
            <button
              key={p.id}
              type="button"
              aria-pressed={active === p.id}
              onClick={() => update({ groupBy: null, preset: p.id === 'default' ? null : p.id, expand: [] })}
              className={clsx(
                'focus-ring h-6 cursor-pointer rounded-md border px-2 text-[11px] font-medium transition-colors',
                active === p.id ? 'border-accent-500/60 bg-accent-500/15 text-accent-200' : 'border-zinc-800 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200',
              )}
            >
              {p.label}
            </button>
          ))}
          {custom && <span className="inline-flex h-6 items-center rounded-md border border-accent-500/60 bg-accent-500/15 px-2 text-[11px] font-medium text-accent-200">Custom</span>}
        </div>
      </div>

      <div>
        <div className="mb-1.5 flex items-baseline justify-between">
          <span className="font-medium text-zinc-300">Levels</span>
          <span className="text-[11px] text-zinc-600">Outermost first</span>
        </div>
        <ol className="space-y-1">
          {levels.map((l, i) => (
            <li key={l} className="flex h-8 items-center gap-2 rounded-md border border-zinc-800 bg-zinc-950/50 pr-1 pl-2.5">
              <span className="tabular w-3 text-[11px] text-zinc-600">{i + 1}</span>
              {l.startsWith('tag:') && <Tag className="size-3 shrink-0 text-zinc-500" aria-hidden />}
              <span className="min-w-0 flex-1 truncate text-zinc-200">{l.startsWith('tag:') ? l.slice(4) : levelLabel(l)}</span>
              {l.startsWith('tag:') && <span className="text-[10px] text-zinc-600">tag</span>}
              <IconButton size="sm" label={`Move ${levelLabel(l)} up`} disabled={i === 0} onClick={() => set(move(levels, i, -1))}>
                <ArrowUp />
              </IconButton>
              <IconButton size="sm" label={`Move ${levelLabel(l)} down`} disabled={i === levels.length - 1} onClick={() => set(move(levels, i, 1))}>
                <ArrowDown />
              </IconButton>
              <IconButton size="sm" label={`Remove ${levelLabel(l)}`} disabled={levels.length === 1} onClick={() => set(levels.filter((x) => x !== l))}>
                <X />
              </IconButton>
            </li>
          ))}
        </ol>
        {levels.length < MAX_LEVELS && (
          <div className="mt-2 space-y-1.5">
            <Select
              inputSize="sm"
              aria-label="Add a level"
              value={adding ? 'tag' : ''}
              placeholder="Add a level…"
              options={[...unused.map((l) => ({ value: l, label: GROUP_LEVEL_LABELS[l] })), { value: 'tag', label: 'Tag…' }]}
              onChange={(e) => {
                const v = e.target.value;
                if (v === 'tag') setAdding(true);
                else if (v) {
                  setAdding(false);
                  set([...levels, v]);
                } else setAdding(false);
              }}
            />
            {adding && (
              <div className="flex items-start gap-1.5">
                <div className="min-w-0 flex-1">
                  <Input
                    inputSize="sm"
                    list={listId}
                    autoFocus
                    value={tagKey}
                    placeholder="Tag key, e.g. env"
                    aria-label="Tag key"
                    aria-invalid={Boolean(tagError)}
                    onChange={(e) => setTagKey(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        addTag();
                      }
                    }}
                  />
                  <datalist id={listId}>
                    {tagKeys.map((t) => (
                      <option key={t.value} value={t.value}>
                        {`${formatNumber(t.count)} resources`}
                      </option>
                    ))}
                  </datalist>
                  {tagError && <p className="mt-1 text-[11px] text-rose-400">{tagError}</p>}
                </div>
                <Button size="sm" variant="primary" disabled={!key || Boolean(tagError)} onClick={addTag}>
                  Add
                </Button>
              </div>
            )}
          </div>
        )}
      </div>

      {networkView && (
        <div className="flex items-center justify-between gap-3 border-t border-zinc-800 pt-3">
          <div className="min-w-0">
            <div className="font-medium text-zinc-300">Workloads</div>
            <div className="text-[11px] leading-snug text-zinc-600">Pods, deployments and APM services. Auto shows them when grouped by cluster, namespace or service.</div>
          </div>
          <SegmentedControl
            size="sm"
            value={state.workloads === null ? 'auto' : state.workloads ? 'show' : 'hide'}
            onChange={(v) => update({ workloads: v === 'auto' ? null : v === 'show', expand: [] })}
            options={[
              { value: 'auto', label: 'Auto' },
              { value: 'show', label: 'Show' },
              { value: 'hide', label: 'Hide' },
            ]}
          />
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- filters

const FILTER_LABELS: Record<ListFilter, string> = { provider: 'Provider', category: 'Category', type: 'Type', region: 'Region', account: 'Account', owner: 'Team' };

function valueLabel(k: ListFilter, v: string): string {
  if (k === 'provider') return providerLabel(v);
  if (k === 'category') return CATEGORY_LABELS[v as ResourceCategory] ?? v;
  if (k === 'type') return typeLabel(v);
  return v;
}

function facetIcon(k: ListFilter, v: string): ReactNode {
  if (k === 'category') return <span className="size-2 shrink-0 rounded-full" style={{ background: CATEGORY_COLORS[v as ResourceCategory] ?? '#a1a1aa' }} />;
  if (k === 'type') return <TypeIcon type={v} size={13} />;
  return undefined;
}

const withList = (f: Filters, k: ListFilter, v: string[]): Filters => ({ ...f, [k]: v });

export function FilterControl({ filters, at, onChange }: { filters: Filters; at?: number; onChange(f: Filters): void }) {
  const n = activeFilterCount(filters);
  return (
    <Popover
      width="w-[34rem] max-w-[calc(100vw-2rem)]"
      trigger={({ open, toggle }) => (
        <Button size="sm" icon={<ListFilterIcon />} onClick={toggle} aria-expanded={open} aria-haspopup="dialog">
          Filters
          {n > 0 && <span className="tabular rounded bg-accent-500/20 px-1 text-[10px] text-accent-200">{n}</span>}
        </Button>
      )}
    >
      <FilterPanel filters={filters} at={at} onChange={onChange} />
    </Popover>
  );
}

function FilterPanel({ filters, at, onChange }: { filters: Filters; at?: number; onChange(f: Filters): void }) {
  // Facets are counted without their own filter, so the current filters give the right counts.
  const q = useResources({ ...filters, at, limit: 1 });
  const facets = q.data?.facets;
  const options = (k: ListFilter): MultiOption[] => {
    const list = facets?.[k] ?? [];
    const out: MultiOption[] = list.map((f) => ({ value: f.value, label: f.label, hint: formatNumber(f.count), icon: facetIcon(k, f.value) }));
    for (const v of filters[k]) if (!list.some((f) => f.value === v)) out.push({ value: v, label: valueLabel(k, v), hint: '0', icon: facetIcon(k, v) });
    return out;
  };
  const count = (n: number | undefined) => <span className="tabular text-zinc-600">{n === undefined ? '' : formatNumber(n)}</span>;

  return (
    <div className="space-y-3.5">
      <div className="grid grid-cols-2 gap-x-3 gap-y-2.5">
        {LIST_FILTERS.map((k) => (
          <div key={k} className="min-w-0">
            <div className="mb-1 text-[11px] font-medium text-zinc-400">{FILTER_LABELS[k]}</div>
            <MultiSelect options={options(k)} value={filters[k]} onChange={(v) => onChange(withList(filters, k, v))} placeholder="Any" emptyText={q.isPending ? 'Loading…' : 'Nothing here'} />
          </div>
        ))}
      </div>
      <div>
        <div className="mb-1 text-[11px] font-medium text-zinc-400">
          Tags <span className="font-normal text-zinc-600">key:value, or a key for any value</span>
        </div>
        <TagInput value={filters.tag} onChange={(tag) => onChange({ ...filters, tag })} placeholder="env:prod" suggestions={(facets?.tagKeys ?? []).map((t) => t.value)} />
      </div>
      <div className="flex flex-wrap items-center gap-5 text-xs text-zinc-300">
        <Checkbox checked={filters.untagged} onChange={(untagged) => onChange({ ...filters, untagged })} label={<>Untagged {count(q.data?.untagged)}</>} />
        <Checkbox checked={filters.noOwner} onChange={(noOwner) => onChange({ ...filters, noOwner })} label={<>No owning team {count(q.data?.noOwner)}</>} />
      </div>
      <div className="flex items-center justify-between border-t border-zinc-800 pt-3 text-xs">
        <span className="text-zinc-500">{q.data ? `${formatNumber(q.data.total)} matching resources` : 'Counting…'}</span>
        <Button size="xs" variant="ghost" disabled={!activeFilterCount(filters)} onClick={() => onChange(EMPTY_MAP_STATE.filters)}>
          Clear all
        </Button>
      </div>
    </div>
  );
}

/** The active filters as removable chips (the first few; the rest are counted). */
export function FilterChips({ filters, onChange, max = 3 }: { filters: Filters; onChange(f: Filters): void; max?: number }) {
  const chips: Array<{ key: string; label: string; next: () => Filters }> = [];
  for (const k of LIST_FILTERS)
    for (const v of filters[k])
      chips.push({
        key: `${k}=${v}`,
        label: `${FILTER_LABELS[k]}: ${valueLabel(k, v)}`,
        next: () =>
          withList(
            filters,
            k,
            filters[k].filter((x) => x !== v),
          ),
      });
  for (const t of filters.tag) chips.push({ key: `tag=${t}`, label: `Tag: ${t}`, next: () => ({ ...filters, tag: filters.tag.filter((x) => x !== t) }) });
  if (filters.untagged) chips.push({ key: 'untagged', label: 'Untagged', next: () => ({ ...filters, untagged: false }) });
  if (filters.noOwner) chips.push({ key: 'noOwner', label: 'No owning team', next: () => ({ ...filters, noOwner: false }) });
  if (!chips.length) return null;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1">
      {chips.slice(0, max).map((c) => (
        <span key={c.key} className="inline-flex h-6 max-w-52 items-center gap-0.5 rounded-md bg-accent-500/10 pr-0.5 pl-2 text-[11px] text-accent-200 ring-1 ring-accent-500/25">
          <span className="truncate" title={c.label}>
            {c.label}
          </span>
          <button type="button" aria-label={`Remove filter ${c.label}`} onClick={() => onChange(c.next())} className="focus-ring cursor-pointer rounded p-0.5 text-accent-300 hover:bg-accent-500/20 hover:text-zinc-50">
            <X className="size-3" />
          </button>
        </span>
      ))}
      {chips.length > max && <span className="px-1 text-[11px] text-zinc-500">+{chips.length - max} more</span>}
    </div>
  );
}

// ---------------------------------------------------------------- overlays

const OVERLAY_BUTTONS: Array<{ kind: OverlayKind; label: string; icon: ReactNode; title: string }> = [
  { kind: 'health', label: 'Health', icon: <HeartPulse />, title: 'Monitors, alerts and hosts that stopped reporting' },
  { kind: 'security', label: 'Security', icon: <ShieldAlert />, title: 'Open findings from security signals and posture checks' },
  { kind: 'changes', label: 'Changes', icon: <History />, title: 'Recently created or changed resources' },
  { kind: 'cost', label: 'Cost', icon: <CircleDollarSign />, title: 'Cost over the last 30 days' },
  { kind: 'metric', label: 'Metric', icon: <Cpu />, title: 'A host metric on each resource' },
];

const HOUR_OPTIONS = [1, 6, 24, 72, 168, 720];
export const hoursLabel = (h: number) => (h >= 48 && h % 24 === 0 ? `${h / 24}d` : `${h}h`);

function MetricSelect({ value, onChange }: { value: HostMetric; onChange(m: HostMetric): void }) {
  return (
    <Select
      inputSize="sm"
      className="w-44"
      aria-label="Metric"
      value={value}
      onChange={(e) => onChange(e.target.value as HostMetric)}
      options={HOST_METRICS.map((m) => ({ value: m, label: HOST_METRIC_INFO[m].label }))}
    />
  );
}

export function OverlayBar({ state, update }: { state: MapState; update: Update }) {
  if (state.view === 'hostmap')
    return (
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[11px] font-medium text-zinc-500">Color by</span>
        <SegmentedControl
          size="sm"
          value={state.fill}
          onChange={(fill) => update({ fill })}
          options={[
            { value: 'metric', label: 'Metric', icon: <Cpu /> },
            { value: 'health', label: 'Health', icon: <HeartPulse /> },
          ]}
        />
        {state.fill === 'metric' && <MetricSelect value={state.metric} onChange={(metric) => update({ metric })} />}
      </div>
    );
  const on = new Set(state.overlays);
  const toggle = (k: OverlayKind) => update({ overlays: on.has(k) ? state.overlays.filter((o) => o !== k) : [...state.overlays, k] });
  const hours = HOUR_OPTIONS.includes(state.hours) ? HOUR_OPTIONS : [...HOUR_OPTIONS, state.hours].sort((a, b) => a - b);
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <span className="mr-0.5 text-[11px] font-medium text-zinc-500">Overlays</span>
      {OVERLAY_BUTTONS.map((b) => (
        <button
          key={b.kind}
          type="button"
          aria-pressed={on.has(b.kind)}
          title={b.title}
          onClick={() => toggle(b.kind)}
          className={clsx(
            'focus-ring inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border px-2 text-xs font-medium transition-colors [&_svg]:size-3.5',
            on.has(b.kind) ? 'border-accent-500/50 bg-accent-500/15 text-accent-200' : 'border-zinc-800 text-zinc-500 hover:border-zinc-700 hover:text-zinc-200',
          )}
        >
          {b.icon}
          {b.label}
        </button>
      ))}
      {on.has('changes') && (
        <Select
          inputSize="sm"
          className="w-[5.5rem]"
          aria-label="Highlight changes from the last"
          title="Highlight changes from the last…"
          value={String(state.hours)}
          onChange={(e) => update({ hours: Number(e.target.value) })}
          options={hours.map((h) => ({ value: String(h), label: hoursLabel(h) }))}
        />
      )}
      {on.has('metric') && <MetricSelect value={state.metric} onChange={(metric) => update({ metric })} />}
    </div>
  );
}

// ---------------------------------------------------------------- time strip

/** A YYYY-MM-DD (UTC) day for people: "Mar 4". */
export const formatDay = (day: string) => new Date(`${day}T00:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });

const BAR_H = 18;

/** The last 30 days of changes; a day opens the map as it was at the end of that day. */
export function TimeStrip({ day, onDay }: { day: string | null; onDay(day: string | null): void }) {
  const q = useTimeline(30);
  const days = q.data?.days ?? [];
  const from = q.data?.historyFrom ?? null;
  const today = days.at(-1)?.day;
  const max = Math.max(1, ...days.map((d) => d.created + d.changed + d.deleted));
  const h = (v: number) => (v ? Math.max(2, Math.round((v / max) * BAR_H)) : 0);
  return (
    <div className="flex flex-wrap items-center gap-2.5">
      <div className="flex h-7 max-w-full items-end gap-0.5 rounded-md border border-zinc-800 bg-zinc-950/60 px-1.5 py-1" role="group" aria-label="Map history, last 30 days">
        {days.map((d) => {
          const isToday = d.day === today;
          const active = day ? d.day === day : isToday;
          const disabled = !isToday && (!from || d.day < from);
          const total = d.created + d.changed + d.deleted;
          const label = `${isToday ? 'Today (live)' : formatDay(d.day)}: ${total ? `${d.created} created, ${d.changed} changed, ${d.deleted} deleted` : 'no changes'}${disabled ? ' (before the first collection)' : ''}`;
          return (
            <button
              key={d.day}
              type="button"
              disabled={disabled}
              onClick={() => onDay(isToday ? null : d.day)}
              title={label}
              aria-label={label}
              aria-pressed={active}
              className={clsx(
                'flex h-full w-2 min-w-0 flex-col-reverse overflow-hidden rounded-[2px] transition-colors',
                active ? 'bg-accent-500/25 ring-1 ring-accent-400' : 'hover:bg-zinc-800',
                disabled ? 'cursor-not-allowed opacity-30' : 'cursor-pointer',
              )}
            >
              {total === 0 ? (
                <span className="h-px w-full shrink-0 bg-zinc-700" />
              ) : (
                <>
                  <span className="w-full shrink-0 bg-emerald-500/80" style={{ height: h(d.created) }} />
                  <span className="w-full shrink-0 bg-amber-400/80" style={{ height: h(d.changed) }} />
                  <span className="w-full shrink-0 bg-rose-500/80" style={{ height: h(d.deleted) }} />
                </>
              )}
            </button>
          );
        })}
      </div>
      {day ? (
        <span className="flex items-center gap-1 text-xs whitespace-nowrap text-amber-300">
          <History className="size-3.5" aria-hidden />
          As of {formatDay(day)}
          <Button size="xs" variant="ghost" onClick={() => onDay(null)}>
            Back to live
          </Button>
        </span>
      ) : (
        <span className="flex items-center gap-1.5 text-xs text-zinc-400" title="The map follows every collection">
          <span className="relative flex size-2">
            <span className="absolute inline-flex size-full animate-ping rounded-full bg-emerald-400 opacity-50" />
            <span className="relative inline-flex size-2 rounded-full bg-emerald-400" />
          </span>
          Live
        </span>
      )}
    </div>
  );
}
