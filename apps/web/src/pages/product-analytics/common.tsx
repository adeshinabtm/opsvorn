// Shared building blocks of the product analytics pages: navigation, URL-backed query state,
// event / property / breakdown pickers, filter chips, saving analyses and CSV export.
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { clsx } from 'clsx';
import {
  BellRing,
  Bookmark,
  ChartLine,
  ChartPie,
  Check,
  Download,
  FlaskConical,
  Funnel,
  LayoutDashboard,
  ListFilter,
  Plug,
  Plus,
  Repeat,
  Route,
  Save,
  Tags,
  UserRound,
  Users,
  UsersRound,
  X,
  type LucideIcon,
} from 'lucide-react';
import { useCallback, useId, useMemo, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { Field, Input, Select, Textarea, Toggle } from '../../components/form';
import { Menu, Modal, Popover } from '../../components/overlay';
import type { TimeseriesMarker } from '../../components/timeseries';
import { Badge, Button, buttonClass } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { useAction, useDebounced } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import {
  RANGES,
  analyticsApi,
  useEventDefs,
  usePropDefs,
  useSegments,
  type Breakdown,
  type ChartMarker,
  type PropFilter,
  type PropOp,
  type RangeKey,
  type SavedAnalysis,
  type SavedKind,
} from './api';

export const BASE = '/product-analytics';

// ------------------------------------------------------------------------------------- navigation

export type PaTab = 'overview' | 'insights' | 'funnels' | 'retention' | 'paths' | 'experiments' | 'users' | 'segments' | 'events' | 'monitors' | 'saved' | 'setup';

const TABS: Array<{ value: PaTab; label: string; path: string; icon: LucideIcon }> = [
  { value: 'overview', label: 'Overview', path: '', icon: LayoutDashboard },
  { value: 'insights', label: 'Insights', path: 'insights', icon: ChartLine },
  { value: 'funnels', label: 'Funnels', path: 'funnels', icon: Funnel },
  { value: 'retention', label: 'Retention', path: 'retention', icon: Repeat },
  { value: 'paths', label: 'Paths', path: 'paths', icon: Route },
  { value: 'experiments', label: 'Experiments', path: 'experiments', icon: FlaskConical },
  { value: 'users', label: 'Users', path: 'users', icon: Users },
  { value: 'segments', label: 'Segments', path: 'segments', icon: UsersRound },
  { value: 'events', label: 'Events', path: 'events', icon: Tags },
  { value: 'monitors', label: 'Monitors', path: 'monitors', icon: BellRing },
  { value: 'saved', label: 'Saved', path: 'saved', icon: Bookmark },
  { value: 'setup', label: 'Sources', path: 'setup', icon: Plug },
];

export const paHref = (path = '') => (path ? `${BASE}/${path.replace(/^\//, '')}` : BASE);

/** Section header with the area's tabs; `actions` sit on the right of the tab row. */
export function PaHeader({ tab, actions, children }: { tab: PaTab; actions?: ReactNode; children?: ReactNode }) {
  return (
    <div className="mb-4 flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 border-b border-zinc-800">
        <div className="flex min-h-10 items-center gap-2 pb-2">
          <div className="flex size-7 items-center justify-center rounded-md border border-zinc-800 bg-zinc-900 text-zinc-300">
            <ChartPie className="size-4" />
          </div>
          <h1 className="text-lg font-semibold tracking-tight text-zinc-50">Product analytics</h1>
        </div>
        <nav className="-mb-px flex max-w-full items-center gap-0.5 self-end overflow-x-auto" aria-label="Product analytics views">
          {TABS.map((t) => {
            const active = t.value === tab;
            const Icon = t.icon;
            return (
              <Link
                key={t.value}
                to={paHref(t.path)}
                aria-current={active ? 'page' : undefined}
                className={clsx(
                  'flex shrink-0 items-center gap-1.5 border-b-2 px-2 pt-1 pb-2 text-[13px] font-medium transition-colors',
                  active ? 'border-accent-500 text-zinc-50' : 'border-transparent text-zinc-500 hover:text-zinc-200',
                )}
              >
                <Icon className="size-3.5" />
                {t.label}
              </Link>
            );
          })}
        </nav>
        {actions && <div className="ml-auto flex flex-wrap items-center gap-2 pb-2">{actions}</div>}
      </div>
      {children}
    </div>
  );
}

// ------------------------------------------------------------------------------------- query state

/**
 * An analysis definition kept in the URL (`?q=<json>`) so views can be shared, bookmarked and
 * navigated with back / forward. `?saved=<id>` loads a saved analysis until the query is edited.
 * `defaults` must be a stable (module-level) object.
 */
export function useAnalysisState<T extends object>(kind: SavedKind | null, defaults: T) {
  const [params, setParams] = useSearchParams();
  const raw = params.get('q');
  const savedId = params.get('saved');
  const saved = useQuery({
    queryKey: ['analytics', 'saved', savedId],
    queryFn: () => analyticsApi.savedOne(savedId!),
    enabled: Boolean(savedId),
    retry: false,
  });
  const fromUrl = useMemo(() => parseState<T>(raw), [raw]);
  const savedQuery = saved.data && (!kind || saved.data.kind === kind) ? (saved.data.query as Partial<T>) : null;
  const state = useMemo<T>(() => ({ ...defaults, ...(fromUrl ?? savedQuery ?? {}) }), [defaults, fromUrl, savedQuery]);
  const setState = useCallback(
    (patch: Partial<T> | ((prev: T) => T)) => {
      setParams(
        (prev) => {
          const base = { ...defaults, ...(parseState<T>(prev.get('q')) ?? savedQuery ?? {}) } as T;
          const next = typeof patch === 'function' ? patch(base) : { ...base, ...patch };
          const p = new URLSearchParams(prev);
          p.set('q', JSON.stringify(next));
          return p;
        },
        { replace: true },
      );
    },
    [setParams, defaults, savedQuery],
  );
  const setSavedId = useCallback(
    (id: string | null) => {
      setParams(
        (prev) => {
          const p = new URLSearchParams(prev);
          if (id) p.set('saved', id);
          else p.delete('saved');
          return p;
        },
        { replace: true },
      );
    },
    [setParams],
  );
  return { state, setState, saved: savedId ? (saved.data ?? null) : null, savedLoading: Boolean(savedId) && saved.isLoading, setSavedId };
}

function parseState<T>(raw: string | null): Partial<T> | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Partial<T>) : null;
  } catch {
    return null;
  }
}

/** Link to an analysis page with a prefilled query. */
export function analysisHref(path: string, query: object): string {
  return `${paHref(path)}?q=${encodeURIComponent(JSON.stringify(query))}`;
}

export const savedHref = (s: Pick<SavedAnalysis, 'id' | 'kind'>) => `${paHref(KIND_PATH[s.kind])}?saved=${encodeURIComponent(s.id)}`;

export const KIND_PATH: Record<SavedKind, string> = { insight: 'insights', funnel: 'funnels', retention: 'retention', paths: 'paths', experiment: 'experiments' };
export const KIND_LABEL: Record<SavedKind, string> = { insight: 'Insight', funnel: 'Funnel', retention: 'Retention', paths: 'Paths', experiment: 'Experiment' };
export const KIND_ICON: Record<SavedKind, LucideIcon> = { insight: ChartLine, funnel: Funnel, retention: Repeat, paths: Route, experiment: FlaskConical };

// ------------------------------------------------------------------------------------- labels

const EVENT_LABELS: Record<string, string> = { $any: 'Any event', $pageview: 'Page view', $screen: 'Screen view', $identify: 'Identify' };

export const eventLabel = (name: string) => EVENT_LABELS[name] ?? name;

const PROP_LABELS: Record<string, string> = {
  $browser: 'Browser',
  $os: 'OS',
  $device: 'Device',
  $country: 'Country',
  $version: 'App version',
  $page: 'Page',
  $url: 'URL',
  $referrer: 'Referrer',
  $user_id: 'User ID',
  $group_id: 'Group ID',
  $identified: 'Identified',
  $initial_referring_domain: 'Initial referring domain',
  $initial_utm_source: 'Initial UTM source',
  $type: 'Call type',
};

export const propLabel = (key: string) => PROP_LABELS[key] ?? key;

export const OPS: Array<{ value: PropOp; label: string; short: string }> = [
  { value: 'eq', label: 'is', short: '=' },
  { value: 'neq', label: 'is not', short: '≠' },
  { value: 'in', label: 'is one of', short: 'in' },
  { value: 'not_in', label: 'is not one of', short: 'not in' },
  { value: 'contains', label: 'contains', short: '~' },
  { value: 'not_contains', label: "doesn't contain", short: '!~' },
  { value: 'gt', label: 'greater than', short: '>' },
  { value: 'gte', label: 'at least', short: '≥' },
  { value: 'lt', label: 'less than', short: '<' },
  { value: 'lte', label: 'at most', short: '≤' },
  { value: 'set', label: 'is set', short: 'is set' },
  { value: 'not_set', label: 'is not set', short: 'is not set' },
];
const OP_LABEL = Object.fromEntries(OPS.map((o) => [o.value, o.label])) as Record<PropOp, string>;
const NO_VALUE_OPS: PropOp[] = ['set', 'not_set'];
const LIST_OPS: PropOp[] = ['in', 'not_in'];
const NUMERIC_OPS: PropOp[] = ['gt', 'gte', 'lt', 'lte'];

export function filterText(f: PropFilter): string {
  const value = NO_VALUE_OPS.includes(f.op) ? '' : ` ${Array.isArray(f.value) ? f.value.join(', ') : String(f.value ?? '')}`;
  return `${f.scope === 'user' ? 'User ' : ''}${propLabel(f.key)} ${OP_LABEL[f.op] ?? f.op}${value}`;
}

export const RANGE_LABELS: Record<RangeKey, string> = {
  '24h': 'Last 24 hours',
  '7d': 'Last 7 days',
  '14d': 'Last 14 days',
  '30d': 'Last 30 days',
  '90d': 'Last 90 days',
  '180d': 'Last 180 days',
};

export function RangeSelect({ value, onChange, className }: { value: RangeKey; onChange: (v: RangeKey) => void; className?: string }) {
  return (
    <Select
      aria-label="Date range"
      inputSize="sm"
      className={clsx('w-36', className)}
      value={value}
      onChange={(e) => onChange(e.target.value as RangeKey)}
      options={RANGES.map((r) => ({ value: r, label: RANGE_LABELS[r] }))}
    />
  );
}

// ------------------------------------------------------------------------------------- pickers

/** Select of known events (by volume) plus page and screen views; keeps unknown current values. */
export function EventSelect({
  value,
  onChange,
  any = false,
  className,
  placeholder,
  label = 'Event',
}: {
  value: string;
  onChange: (v: string) => void;
  any?: boolean;
  className?: string;
  placeholder?: string;
  label?: string;
}) {
  const defs = useEventDefs();
  const options = useMemo(() => {
    const list: Array<{ value: string; label: string }> = [];
    if (any) list.push({ value: '$any', label: 'Any event' });
    list.push({ value: '$pageview', label: 'Page view' }, { value: '$screen', label: 'Screen view' });
    for (const e of defs.data?.events ?? []) if (!list.some((o) => o.value === e.name) && e.name !== '$identify') list.push({ value: e.name, label: eventLabel(e.name) });
    if (value && !list.some((o) => o.value === value)) list.push({ value, label: eventLabel(value) });
    return list;
  }, [defs.data, any, value]);
  return (
    <Select
      aria-label={label}
      inputSize="sm"
      className={clsx('min-w-40', className)}
      value={value}
      placeholder={placeholder}
      onChange={(e) => onChange(e.target.value)}
      options={options}
    />
  );
}

const keyOf = (scope: 'event' | 'user', key: string) => `${scope}:${key}`;
const splitKey = (v: string): { scope: 'event' | 'user'; key: string } | null => {
  const i = v.indexOf(':');
  if (i < 0) return null;
  const scope = v.slice(0, i);
  return scope === 'event' || scope === 'user' ? { scope, key: v.slice(i + 1) } : null;
};

/** Event and user property options (`scope:key`), built-ins first. */
function usePropertyOptions(event?: string | null) {
  const ev = usePropDefs('event', event && !event.startsWith('$any') ? event : undefined);
  const user = usePropDefs('user');
  return useMemo(() => {
    const sortKeys = (keys: string[]) => [...new Set(keys)].sort((a, b) => Number(!a.startsWith('$')) - Number(!b.startsWith('$')) || a.localeCompare(b));
    return {
      event: sortKeys((ev.data?.properties ?? []).map((p) => p.key)),
      user: sortKeys((user.data?.properties ?? []).map((p) => p.key)),
    };
  }, [ev.data, user.data]);
}

function PropertyOptions({ event, user }: { event: string[]; user: string[] }) {
  return (
    <>
      <optgroup label="Event properties">
        {event.map((k) => (
          <option key={`e${k}`} value={keyOf('event', k)}>
            {propLabel(k)}
          </option>
        ))}
      </optgroup>
      <optgroup label="User properties">
        {user.map((k) => (
          <option key={`u${k}`} value={keyOf('user', k)}>
            {propLabel(k)}
          </option>
        ))}
      </optgroup>
    </>
  );
}

export function BreakdownSelect({
  value,
  onChange,
  event,
  className,
}: {
  value: Breakdown | null | undefined;
  onChange: (v: Breakdown | null) => void;
  event?: string | null;
  className?: string;
}) {
  const opts = usePropertyOptions(event);
  const current = value ? keyOf(value.scope, value.key) : '';
  const has = !value || (value.scope === 'event' ? opts.event : opts.user).includes(value.key);
  return (
    <Select aria-label="Breakdown" inputSize="sm" className={clsx('w-44', className)} value={current} onChange={(e) => onChange(splitKey(e.target.value))}>
      <option value="">No breakdown</option>
      {!has && value && <option value={current}>{propLabel(value.key)}</option>}
      <PropertyOptions {...opts} />
    </Select>
  );
}

export function SegmentSelect({ value, onChange, className }: { value: string | null | undefined; onChange: (v: string | null) => void; className?: string }) {
  const segments = useSegments();
  return (
    <Select aria-label="Segment" inputSize="sm" className={clsx('w-44', className)} value={value ?? ''} onChange={(e) => onChange(e.target.value || null)}>
      <option value="">All users</option>
      {(segments.data?.segments ?? []).map((s) => (
        <option key={s.id} value={s.id}>
          {s.name}
        </option>
      ))}
      {value && !segments.data?.segments.some((s) => s.id === value) && <option value={value}>Unknown segment</option>}
    </Select>
  );
}

// ------------------------------------------------------------------------------------- filters

/** Removable filter chips plus an "Add filter" popover. */
export function FilterChips({
  value,
  onChange,
  event,
  label = 'Filter',
  scopes = ['event', 'user'],
  className,
}: {
  value: PropFilter[] | undefined;
  onChange: (v: PropFilter[]) => void;
  event?: string | null;
  label?: string;
  scopes?: Array<'event' | 'user'>;
  className?: string;
}) {
  const list = value ?? [];
  return (
    <div className={clsx('flex flex-wrap items-center gap-1.5', className)}>
      {list.map((f, i) => (
        <span key={i} className="inline-flex h-6 items-center gap-1 rounded-md border border-zinc-700/70 bg-zinc-800/60 pr-0.5 pl-2 text-xs text-zinc-200">
          {f.scope === 'user' && <UserRound className="size-3 text-zinc-500" />}
          <span className="max-w-72 truncate">{filterText(f)}</span>
          <button
            type="button"
            aria-label={`Remove filter ${filterText(f)}`}
            className="flex size-5 items-center justify-center rounded text-zinc-500 hover:bg-zinc-700 hover:text-zinc-100"
            onClick={() => onChange(list.filter((_, j) => j !== i))}
          >
            <X className="size-3" />
          </button>
        </span>
      ))}
      <Popover
        align="left"
        width="w-80"
        trigger={({ toggle }) => (
          <button type="button" onClick={toggle} className={buttonClass('ghost', 'xs', 'text-zinc-400')}>
            <ListFilter className="size-3.5" />
            {label}
          </button>
        )}
      >
        {(close) => (
          <FilterForm
            event={event}
            scopes={scopes}
            onCancel={close}
            onAdd={(f) => {
              onChange([...list, f]);
              close();
            }}
          />
        )}
      </Popover>
    </div>
  );
}

function FilterForm({
  event,
  scopes,
  onAdd,
  onCancel,
}: {
  event?: string | null;
  scopes: Array<'event' | 'user'>;
  onAdd: (f: PropFilter) => void;
  onCancel: () => void;
}) {
  const opts = usePropertyOptions(event);
  const [prop, setProp] = useState('');
  const [op, setOp] = useState<PropOp>('eq');
  const [text, setText] = useState('');
  const listId = useId();
  const parsed = splitKey(prop);
  const q = useDebounced(text, 200);
  const values = useQuery({
    queryKey: ['analytics', 'values', parsed?.scope, parsed?.key, event ?? '', q],
    queryFn: () =>
      analyticsApi.propValues({ scope: parsed!.scope, key: parsed!.key, event: parsed!.scope === 'event' && event && event !== '$any' ? event : undefined, q, limit: 30 }),
    enabled: Boolean(parsed) && !NO_VALUE_OPS.includes(op),
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });
  const needsValue = !NO_VALUE_OPS.includes(op);
  const valid = parsed && (!needsValue || text.trim() !== '');
  const submit = () => {
    if (!parsed || !valid) return;
    let v: PropFilter['value'];
    if (!needsValue) v = undefined;
    else if (LIST_OPS.includes(op))
      v = text
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    else if (NUMERIC_OPS.includes(op) && Number.isFinite(Number(text))) v = Number(text);
    else v = text.trim();
    onAdd({ scope: parsed.scope, key: parsed.key, op, ...(v !== undefined ? { value: v } : {}) });
  };
  return (
    <form
      className="flex flex-col gap-2.5 p-3"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <Field label="Property">
        <Select aria-label="Property" inputSize="sm" value={prop} onChange={(e) => setProp(e.target.value)}>
          <option value="">Choose a property…</option>
          <PropertyOptions event={scopes.includes('event') ? opts.event : []} user={scopes.includes('user') ? opts.user : []} />
        </Select>
      </Field>
      <Field label="Condition">
        <Select aria-label="Operator" inputSize="sm" value={op} onChange={(e) => setOp(e.target.value as PropOp)} options={OPS.map((o) => ({ value: o.value, label: o.label }))} />
      </Field>
      {needsValue && (
        <Field label="Value" hint={LIST_OPS.includes(op) ? 'Separate values with commas' : undefined}>
          <Input inputSize="sm" aria-label="Value" list={listId} value={text} onChange={(e) => setText(e.target.value)} placeholder="Value" autoComplete="off" />
          <datalist id={listId}>
            {(values.data?.values ?? []).map((v) => (
              <option key={v.value} value={v.value}>
                {`${v.count}`}
              </option>
            ))}
          </datalist>
        </Field>
      )}
      <div className="flex justify-end gap-2 pt-1">
        <Button size="xs" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button size="xs" variant="primary" type="submit" disabled={!valid} icon={<Plus />}>
          Add filter
        </Button>
      </div>
    </form>
  );
}

// ------------------------------------------------------------------------------------- toolbar bits

/** Labelled inline control used in the query builders ("Breakdown [select]"). */
export function Inline({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return (
    <div className={clsx('flex items-center gap-2', className)}>
      <span className="text-xs whitespace-nowrap text-zinc-500">{label}</span>
      {children}
    </div>
  );
}

/** Builder panel holding a query definition. */
export function BuilderCard({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={clsx('flex flex-col gap-3 rounded-xl border border-zinc-800/80 bg-zinc-900/40 p-4', className)}>{children}</div>;
}

export function Took({ ms }: { ms: number | undefined }) {
  if (ms === undefined) return null;
  return <span className="tabular text-[11px] text-zinc-600">{ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`}</span>;
}

// ------------------------------------------------------------------------------------- saving

/** Saves the current analysis (or updates the loaded saved analysis). */
export function SaveAnalysisButton({
  kind,
  query,
  saved,
  onSaved,
}: {
  kind: SavedKind;
  query: object;
  saved: SavedAnalysis | null;
  onSaved: (s: SavedAnalysis) => void;
}) {
  const canWrite = useCan('responder');
  const [open, setOpen] = useState(false);
  const update = useAction(() => analyticsApi.updateSaved(saved!.id, { query: query as Record<string, unknown> }), {
    invalidate: [['analytics', 'saved']],
    success: 'Saved analysis updated',
    onSuccess: onSaved,
  });
  if (!canWrite) return null;
  const changed = saved ? JSON.stringify(saved.query) !== JSON.stringify(query) : true;
  return (
    <>
      {saved ? (
        <div className="flex items-center">
          <Button size="sm" icon={<Save />} disabled={!changed} loading={update.isPending} onClick={() => update.mutate()} className="rounded-r-none">
            {changed ? 'Save changes' : 'Saved'}
          </Button>
          <Menu
            trigger={({ toggle }) => (
              <button type="button" onClick={toggle} aria-label="More save options" className={buttonClass('secondary', 'sm', '-ml-px rounded-l-none px-1.5')}>
                <Plus className="size-3.5" />
              </button>
            )}
            items={[{ label: 'Save as new…', icon: <Bookmark />, onClick: () => setOpen(true) }]}
          />
        </div>
      ) : (
        <Button size="sm" icon={<Bookmark />} onClick={() => setOpen(true)}>
          Save
        </Button>
      )}
      <SaveModal
        open={open}
        onClose={() => setOpen(false)}
        kind={kind}
        query={query}
        initialName={saved ? `${saved.name} (copy)` : ''}
        onSaved={(s) => {
          setOpen(false);
          onSaved(s);
        }}
      />
    </>
  );
}

function SaveModal({
  open,
  onClose,
  kind,
  query,
  initialName,
  onSaved,
}: {
  open: boolean;
  onClose: () => void;
  kind: SavedKind;
  query: object;
  initialName: string;
  onSaved: (s: SavedAnalysis) => void;
}) {
  const [name, setName] = useState(initialName);
  const [description, setDescription] = useState('');
  const [pinned, setPinned] = useState(false);
  const create = useAction(
    () => analyticsApi.createSaved({ kind, name: name.trim(), description: description.trim() || undefined, query: query as Record<string, unknown>, pinned }),
    { invalidate: [['analytics', 'saved']], success: (s) => `Saved “${s.name}”`, onSuccess: onSaved },
  );
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={`Save ${KIND_LABEL[kind].toLowerCase()}`}
      description="Saved analyses appear under Saved; pinned ones also appear on the overview."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" icon={<Check />} disabled={!name.trim()} loading={create.isPending} onClick={() => create.mutate()}>
            Save
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim()) create.mutate();
        }}
      >
        <Field label="Name" required>
          <Input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Checkout conversion" maxLength={200} />
        </Field>
        <Field label="Description">
          <Textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={2} maxLength={2000} />
        </Field>
        <Toggle checked={pinned} onChange={setPinned} label="Pin to overview" />
      </form>
    </Modal>
  );
}

/** "Saved analysis" badge shown in a builder loaded from a saved analysis. */
export function SavedBadge({ saved }: { saved: SavedAnalysis | null }) {
  if (!saved) return null;
  return (
    <Badge tone="accent" icon={<Bookmark />} title={saved.description || undefined}>
      {saved.name}
    </Badge>
  );
}

// ------------------------------------------------------------------------------------- export

type Cell = string | number | boolean | null | undefined;

export function toCsv(rows: Cell[][]): string {
  const esc = (v: Cell) => {
    if (v === null || v === undefined) return '';
    const s = String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return rows.map((r) => r.map(esc).join(',')).join('\n');
}

export function downloadCsv(filename: string, rows: Cell[][]) {
  const blob = new Blob([toCsv(rows)], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename.endsWith('.csv') ? filename : `${filename}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast.success('CSV downloaded');
}

export function CsvButton({ filename, rows, disabled }: { filename: string; rows: () => Cell[][]; disabled?: boolean }) {
  return (
    <Button size="sm" variant="ghost" icon={<Download />} disabled={disabled} onClick={() => downloadCsv(filename, rows())}>
      CSV
    </Button>
  );
}

// ------------------------------------------------------------------------------------- formatting

/** 0.4231 → "42.3%". */
export function pct(v: number | null | undefined, digits = 1): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const p = v * 100;
  if (p !== 0 && Math.abs(p) < 0.1) return p > 0 ? '<0.1%' : '>-0.1%';
  return `${Number(p.toFixed(digits))}%`;
}

/** Milliseconds as a short duration ("4m 12s", "2h 5m", "3d 4h"). */
export function shortDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 ? `${m}m ${s % 60}s` : `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d}d ${h % 24}h` : `${d}d`;
}

export const WINDOW_OPTIONS = [
  { value: '30', label: '30 minutes' },
  { value: '60', label: '1 hour' },
  { value: '1440', label: '1 day' },
  { value: '10080', label: '7 days' },
  { value: '20160', label: '14 days' },
  { value: '43200', label: '30 days' },
];

export function windowLabel(minutes: number): string {
  return WINDOW_OPTIONS.find((o) => Number(o.value) === minutes)?.label ?? shortDuration(minutes * 60_000);
}

/** Name of a person for lists: name, then email or user id, then a short anonymous id. */
export function personName(p: { name?: string | null; email?: string | null; userId?: string | null; personId: string }): string {
  return p.name || p.email || p.userId || `Anonymous ${p.personId.slice(0, 8)}`;
}

export const userHref = (p: { userId?: string | null; personId: string }) => paHref(`users/${encodeURIComponent(p.userId || p.personId)}`);

export const SERIES_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

const MARKER_COLORS: Record<ChartMarker['kind'], string> = { deploy: '#a78bfa', change: '#38bdf8', incident: '#fb7185', flag: '#fbbf24' };
const MARKER_LABEL_CHARS = 26;

/**
 * Deploys, flag changes and incidents as chart lines. Labels run right from their line, so only
 * markers with room before the next label and the right edge get one ("Deployed api v2 +3"); the
 * rest are plain lines.
 */
export function chartMarkers(markers: ChartMarker[], from: number | undefined, to: number | undefined): TimeseriesMarker[] {
  if (from === undefined || to === undefined || !markers.length) return [];
  const room = Math.max(1, to - from) * 0.17;
  const shown = markers.filter((m) => m.ts >= from && m.ts <= to).sort((a, b) => a.ts - b.ts);
  const out: TimeseriesMarker[] = shown.map((m) => ({ at: m.ts, label: '', color: MARKER_COLORS[m.kind] }));
  for (let i = 0; i < shown.length; ) {
    let j = i + 1;
    while (j < shown.length && shown[j]!.ts - shown[i]!.ts < room) j++;
    if (to - shown[i]!.ts >= room * 0.8) {
      const title = shown[i]!.title.length > MARKER_LABEL_CHARS ? `${shown[i]!.title.slice(0, MARKER_LABEL_CHARS - 1).trimEnd()}…` : shown[i]!.title;
      out[i]!.label = j - i > 1 ? `${title} +${j - i - 1}` : title;
    }
    i = j;
  }
  return out;
}

/** Vigil RUM session replay/detail page. */
export const rumSessionHref = (s: { id: string; appId: string }) => `/rum/sessions/${encodeURIComponent(s.id)}?app=${encodeURIComponent(s.appId)}`;

export function countryFlag(code: string | null | undefined): string {
  if (!code || !/^[A-Za-z]{2}$/.test(code)) return '';
  return String.fromCodePoint(...[...code.toUpperCase()].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65));
}

/** Tiny bar sparkline. */
export function Sparkline({ values, color = '#818cf8', width = 96, height = 22, className }: { values: number[]; color?: string; width?: number; height?: number; className?: string }) {
  const max = Math.max(1, ...values);
  const w = values.length ? width / values.length : width;
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} className={clsx('shrink-0', className)} aria-hidden>
      <line x1={0} x2={width} y1={height - 0.5} y2={height - 0.5} stroke="#27272a" />
      {values.map((v, i) => {
        if (!v) return null;
        const h = Math.max(1.5, (v / max) * (height - 2));
        return <rect key={i} x={i * w + 0.5} y={height - h} width={Math.max(1, w - 1)} height={h} rx={0.5} fill={color} fillOpacity={0.85} />;
      })}
    </svg>
  );
}

/** Renders a property value compactly (objects as JSON). */
export function propValueText(v: unknown): string {
  if (v === null || v === undefined) return '—';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}
