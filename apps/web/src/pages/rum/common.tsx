// Building blocks shared by the RUM pages: URL state (time range and filters), the section header
// with its tabs and filter bar, vital ratings and small renderers (devices, countries, sparklines).
import {
  formatVital,
  RUM_BREAKDOWNS,
  type RumBreakdown,
  type RumFacetValue,
  type RumIssueStatus,
  type RumSession,
  type VitalKey,
  type VitalRating,
  vitalRating,
  VITAL_BY_KEY,
} from '@shared/rum';
import { clsx } from 'clsx';
import {
  AppWindow,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Bot,
  Bug,
  ChevronDown,
  CircleCheck,
  CircleQuestionMark,
  Clapperboard,
  EyeOff,
  FunnelX,
  Gauge,
  LayoutList,
  Monitor,
  MonitorSmartphone,
  Network,
  Plus,
  Smartphone,
  Tablet,
  UsersRound,
  type LucideIcon,
} from 'lucide-react';
import { useCallback, useMemo, type ReactNode } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router';
import { CopyButton, EmptyState, ErrorState, LoadingState, TH } from '../../components/data';
import { TimeRangePicker, useTimeRange, type TimeRangeState } from '../../components/timerange';
import { ButtonLink, Card, type BadgeTone } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { RumGenerateMetricButton } from '../generated-metrics/links';
import { formatCompact, titleCase } from '../../lib/format';
import { type RumParams, useRumApps, useRumFacets } from './api';

// ------------------------------------------------------------------------------------- URL state

/** Filters every read endpoint accepts, kept in the URL under the same names. */
export const FILTER_KEYS = ['app', 'env', 'version', 'view', 'browser', 'os', 'device', 'country', 'synthetics'] as const;
export type FilterKey = (typeof FILTER_KEYS)[number];
export type RumFilterValues = Partial<Record<FilterKey, string>>;

const RANGE_KEYS = ['t', 'from', 'to'];

/** Filters from the URL plus a setter that writes them back (with `replace`). */
export function useRumFilters() {
  const [params, setParams] = useSearchParams();
  const key = FILTER_KEYS.map((k) => params.get(k) ?? '').join('\u0000');
  const filters = useMemo(() => {
    const out: RumFilterValues = {};
    for (const k of FILTER_KEYS) {
      const v = params.get(k);
      if (v) out[k] = v;
    }
    return out;
    // `key` captures every filter value.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const setFilter = useCallback(
    (name: FilterKey, value: string | null) =>
      setParams(
        (prev) => {
          const p = new URLSearchParams(prev);
          if (value) p.set(name, value);
          else p.delete(name);
          p.delete('offset');
          return p;
        },
        { replace: true },
      ),
    [setParams],
  );
  const clearFilters = useCallback(
    (keep: FilterKey[] = []) =>
      setParams(
        (prev) => {
          const p = new URLSearchParams(prev);
          for (const k of FILTER_KEYS) if (!keep.includes(k)) p.delete(k);
          p.delete('offset');
          return p;
        },
        { replace: true },
      ),
    [setParams],
  );
  return { filters, setFilter, clearFilters };
}

/** The page's time range and filters, and the matching API parameters. */
export function useRumQuery(defaultPreset = '1d') {
  const range = useTimeRange(defaultPreset);
  const { filters, setFilter, clearFilters } = useRumFilters();
  const query = useMemo<RumParams>(() => ({ ...filters, from: range.from, to: range.to }), [filters, range.from, range.to]);
  return { range, filters, setFilter, clearFilters, query };
}

/** A URL parameter with a default, written with `replace` so it does not pile up history. */
export function useParam(name: string, fallback = ''): [string, (v: string | null) => void] {
  const [params, setParams] = useSearchParams();
  const value = params.get(name) ?? fallback;
  const set = useCallback(
    (v: string | null) =>
      setParams(
        (prev) => {
          const p = new URLSearchParams(prev);
          if (v === null || v === '' || v === fallback) p.delete(name);
          else p.set(name, v);
          if (name !== 'offset') p.delete('offset');
          return p;
        },
        { replace: true },
      ),
    [setParams, name, fallback],
  );
  return [value, set];
}

/** URL of a RUM page that keeps the current time range and filters. */
export function useRumHref() {
  const [params] = useSearchParams();
  return useCallback(
    (path: string, overrides: Record<string, string | null | undefined> = {}) => {
      const p = new URLSearchParams();
      for (const k of [...RANGE_KEYS, ...FILTER_KEYS]) {
        const v = params.get(k);
        if (v) p.set(k, v);
      }
      for (const [k, v] of Object.entries(overrides)) {
        if (v === null || v === undefined || v === '') p.delete(k);
        else p.set(k, v);
      }
      const s = p.toString();
      return s ? `${path}?${s}` : path;
    },
    [params],
  );
}

/** Router state for links into a detail page, so its back link returns to this exact list. */
export function useBackState(): { back: string } {
  const location = useLocation();
  return { back: `${location.pathname}${location.search}` };
}

/** Back link target of a detail page: the list the user came from, or `fallback`. */
export function useBackHref(fallback: string): string {
  const location = useLocation();
  const back = (location.state as { back?: unknown } | null)?.back;
  return typeof back === 'string' && back.startsWith('/rum') ? back : fallback;
}

/** URL of a session's timeline; `event` highlights one event. */
export function sessionHref(sessionId: string, appId: string, event?: number): string {
  const p = new URLSearchParams({ app: appId });
  if (event !== undefined) p.set('event', String(event));
  return `/rum/sessions/${encodeURIComponent(sessionId)}?${p.toString()}`;
}

// ------------------------------------------------------------------------------------- cross-links

/** Trace view of a backend trace started by a browser request. */
export function traceHref(traceId: string, spanId?: unknown): string {
  const span = typeof spanId === 'string' && spanId ? `?span=${encodeURIComponent(spanId)}` : '';
  return `/apm/traces/${encodeURIComponent(traceId)}${span}`;
}

/** Log Explorer filtered to the logs of one trace. */
export function traceLogsHref(traceId: string, at?: number): string {
  const p = new URLSearchParams({ q: `trace_id:${traceId}` });
  if (at !== undefined && Number.isFinite(at)) {
    p.set('from', String(Math.round(at - 15 * 60_000)));
    p.set('to', String(Math.round(at + 15 * 60_000)));
  }
  return `/logs?${p.toString()}`;
}

// ------------------------------------------------------------------------------------- header

export type RumTab = 'performance' | 'views' | 'errors' | 'sessions' | 'replay' | 'resources' | 'apps';

const TABS: Array<{ value: RumTab; label: string; path: string; icon: LucideIcon }> = [
  { value: 'performance', label: 'Performance', path: '/rum', icon: Gauge },
  { value: 'views', label: 'Views', path: '/rum/views', icon: LayoutList },
  { value: 'errors', label: 'Errors', path: '/rum/errors', icon: Bug },
  { value: 'sessions', label: 'Sessions', path: '/rum/sessions', icon: UsersRound },
  { value: 'replay', label: 'Replays', path: '/rum/replay', icon: Clapperboard },
  { value: 'resources', label: 'Resources', path: '/rum/resources', icon: Network },
  { value: 'apps', label: 'Applications', path: '/rum/apps', icon: AppWindow },
];

/**
 * Title row of the RUM section: name, tabs and actions. With a `range` it also shows the time
 * range picker and the filter bar (both kept in the URL).
 */
export function RumHeader({ tab, range, actions, filters = true }: { tab: RumTab; range?: TimeRangeState; actions?: ReactNode; filters?: boolean }) {
  const href = useRumHref();
  return (
    <div className="mb-4 flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 border-b border-zinc-800">
        <div className="flex min-h-10 items-center gap-2 pb-2">
          <div className="flex size-7 items-center justify-center rounded-md border border-zinc-800 bg-zinc-900 text-zinc-300">
            <MonitorSmartphone className="size-4" />
          </div>
          <h1 className="text-lg font-semibold tracking-tight text-zinc-50">RUM</h1>
        </div>
        <nav className="-mb-px flex max-w-full items-center gap-1 self-end overflow-x-auto" aria-label="RUM views">
          {TABS.map((t) => {
            const active = t.value === tab;
            const Icon = t.icon;
            return (
              <Link
                key={t.value}
                to={href(t.path)}
                aria-current={active ? 'page' : undefined}
                className={clsx(
                  'flex shrink-0 items-center gap-1.5 border-b-2 px-2.5 pt-1 pb-2 text-[13px] font-medium transition-colors',
                  active ? 'border-accent-500 text-zinc-50' : 'border-transparent text-zinc-500 hover:text-zinc-200',
                )}
              >
                <Icon className="size-3.5" />
                {t.label}
              </Link>
            );
          })}
        </nav>
        {(actions || range) && (
          <div className="ml-auto flex flex-wrap items-center gap-2 pb-2">
            {actions}
            {range && <RumGenerateMetricButton tab={tab} />}
            {range && <TimeRangePicker value={range} />}
          </div>
        )}
      </div>
      {range && filters && <RumFilterBar range={range} />}
    </div>
  );
}

// ------------------------------------------------------------------------------------- filter bar

export const DIMENSIONS: Record<RumBreakdown, { label: string; all: string }> = {
  view: { label: 'View', all: 'All views' },
  browser: { label: 'Browser', all: 'All browsers' },
  os: { label: 'OS', all: 'All systems' },
  device: { label: 'Device', all: 'All devices' },
  country: { label: 'Country', all: 'All countries' },
  version: { label: 'Version', all: 'All versions' },
  env: { label: 'Env', all: 'All envs' },
};

const FACET_ORDER: Array<Exclude<RumBreakdown, never>> = ['env', 'version', 'view', 'browser', 'os', 'device', 'country'];

const SYNTHETICS_OPTIONS = [
  { value: '', label: 'Excluded' },
  { value: 'include', label: 'Included' },
  { value: 'only', label: 'Only' },
];

/** A compact labelled native select ("Browser  Chrome ▾"), highlighted while it filters. */
export function FilterSelect({
  label,
  value,
  onChange,
  options,
  all,
  className,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  options: Array<{ value: string; label: string }>;
  all?: string;
  className?: string;
}) {
  const active = Boolean(value) && all !== undefined;
  const list = value && !options.some((o) => o.value === value) ? [{ value, label: value }, ...options] : options;
  return (
    <label
      className={clsx(
        'relative flex h-7 max-w-full min-w-0 items-center rounded-md border text-xs transition-colors focus-within:ring-2 focus-within:ring-accent-500/20',
        active ? 'border-accent-500/50 bg-accent-500/10' : 'border-zinc-800 bg-zinc-950/60 hover:border-zinc-700',
        className,
      )}
    >
      <span className={clsx('shrink-0 pl-2.5', active ? 'text-accent-200' : 'text-zinc-500')}>{label}</span>
      <select
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className={clsx('h-full min-w-0 cursor-pointer appearance-none truncate bg-transparent pr-7 pl-1.5 focus:outline-none', active ? 'text-zinc-50' : 'text-zinc-300')}
      >
        {all !== undefined && <option value="">{all}</option>}
        {list.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
      <ChevronDown className="pointer-events-none absolute right-2 size-3.5 text-zinc-500" />
    </label>
  );
}

function facetOptions(dim: RumBreakdown, values: RumFacetValue[] | undefined) {
  return (values ?? []).map((f) => ({ value: f.value, label: `${dimensionText(dim, f.value)} (${formatCompact(f.count)})` }));
}

/** Application, dimension and synthetic-traffic filters (all in the URL). */
export function RumFilterBar({ range }: { range: TimeRangeState }) {
  const { filters, setFilter, clearFilters } = useRumFilters();
  const apps = useRumApps().data?.apps ?? [];
  const query = useMemo<RumParams>(() => ({ ...filters, from: range.from, to: range.to }), [filters, range.from, range.to]);
  const facets = useRumFacets(query).data;
  const activeCount = FILTER_KEYS.filter((k) => filters[k]).length;
  return (
    <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Filters">
      <FilterSelect label="App" value={filters.app ?? ''} all="All applications" onChange={(v) => setFilter('app', v)} options={apps.map((a) => ({ value: a.id, label: a.name }))} />
      {FACET_ORDER.map((dim) => (
        <FilterSelect
          key={dim}
          label={DIMENSIONS[dim].label}
          value={filters[dim] ?? ''}
          all={DIMENSIONS[dim].all}
          onChange={(v) => setFilter(dim, v)}
          options={facetOptions(dim, facets?.[dim])}
          className={dim === 'view' ? 'max-w-72' : undefined}
        />
      ))}
      <FilterSelect label="Synthetic sessions" value={filters.synthetics ?? ''} onChange={(v) => setFilter('synthetics', v)} options={SYNTHETICS_OPTIONS} />
      {activeCount > 0 && (
        <button
          type="button"
          onClick={() => clearFilters()}
          className="focus-ring inline-flex h-7 cursor-pointer items-center gap-1 rounded-md px-2 text-xs text-zinc-400 transition-colors hover:bg-zinc-800/70 hover:text-zinc-100"
        >
          <FunnelX className="size-3.5" />
          Clear {activeCount > 1 ? `${activeCount} filters` : 'filter'}
        </button>
      )}
    </div>
  );
}

// ------------------------------------------------------------------------------------- setup gate

/**
 * Renders its children once at least one application exists; until then a setup prompt (RUM has
 * nothing to show before an app sends events).
 */
export function RumGate({ children }: { children: ReactNode }) {
  const apps = useRumApps();
  const canWrite = useCan('responder');
  if (apps.isLoading) return <LoadingState />;
  if (apps.error || !apps.data) return <ErrorState error={apps.error} onRetry={() => void apps.refetch()} />;
  if (!apps.data.apps.length) {
    return (
      <Card>
        <EmptyState
          icon={<MonitorSmartphone />}
          title="Monitor your users' real experience"
          description="Add a web application and paste a small script into its pages to see Core Web Vitals, page loads, JavaScript errors, API calls and user sessions, linked to backend traces and logs."
          action={
            canWrite ? (
              <ButtonLink to="/rum/apps?new=1" variant="primary" icon={<Plus />}>
                Add an application
              </ButtonLink>
            ) : (
              <ButtonLink to="/rum/apps">View applications</ButtonLink>
            )
          }
        />
      </Card>
    );
  }
  return <>{children}</>;
}

// ------------------------------------------------------------------------------------- sessions

/** Display name of a session's user. */
export function userLabel(s: Pick<RumSession, 'user'>): string {
  return s.user.name || s.user.email || s.user.id || 'Anonymous user';
}

/** Path and query of a URL (the whole value when it is not a valid URL). */
export function pathOf(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return `${u.pathname}${u.search}`;
  } catch {
    return url;
  }
}

// ------------------------------------------------------------------------------------- errors

export const SOURCE_LABELS: Record<string, string> = { source: 'Source', network: 'Network', console: 'Console', custom: 'Custom' };

export const STATUS_META: Record<RumIssueStatus, { label: string; tone: 'rose' | 'emerald' | 'slate'; icon: LucideIcon }> = {
  open: { label: 'Open', tone: 'rose', icon: Bug },
  resolved: { label: 'Resolved', tone: 'emerald', icon: CircleCheck },
  ignored: { label: 'Ignored', tone: 'slate', icon: EyeOff },
};

// ------------------------------------------------------------------------------------- vitals

export const RATING_META: Record<VitalRating, { label: string; text: string; bar: string; color: string; tone: BadgeTone }> = {
  good: { label: 'Good', text: 'text-emerald-300', bar: 'bg-emerald-400/90', color: '#34d399', tone: 'emerald' },
  needs_improvement: { label: 'Needs improvement', text: 'text-amber-300', bar: 'bg-amber-400/90', color: '#fbbf24', tone: 'amber' },
  poor: { label: 'Poor', text: 'text-rose-300', bar: 'bg-rose-400/90', color: '#fb7185', tone: 'rose' },
};

export function vitalThresholdText(key: VitalKey): string {
  const def = VITAL_BY_KEY[key];
  return `Good ≤ ${formatVital(key, def.good)} · poor > ${formatVital(key, def.poor)}`;
}

/** Loading time has no official thresholds; it is rated on the LCP scale (2.5 s / 4 s). */
export function loadingRating(ms: number | null | undefined): VitalRating | null {
  return vitalRating('lcp', ms);
}

/** A vital value colored by its rating. */
export function VitalValue({ k, value, className }: { k: VitalKey; value: number | null | undefined; className?: string }) {
  const rating = vitalRating(k, value);
  return (
    <span
      className={clsx('tabular', rating ? RATING_META[rating].text : 'text-zinc-600', className)}
      title={rating ? `${VITAL_BY_KEY[k].label} ${formatVital(k, value)}: ${RATING_META[rating].label.toLowerCase()} (${vitalThresholdText(k)})` : undefined}
    >
      {formatVital(k, value)}
    </span>
  );
}

/** Good / needs improvement / poor shares as one stacked bar. */
export function RatingBar({ good, needsImprovement, poor, className }: { good: number; needsImprovement: number; poor: number; className?: string }) {
  const parts: Array<[VitalRating, number]> = [
    ['good', good],
    ['needs_improvement', needsImprovement],
    ['poor', poor],
  ];
  const total = good + needsImprovement + poor;
  return (
    <div
      className={clsx('flex h-1.5 overflow-hidden rounded-full bg-zinc-800', className)}
      role="img"
      aria-label={parts.map(([r, v]) => `${RATING_META[r].label} ${Math.round(v * 100)}%`).join(', ')}
    >
      {total > 0 &&
        parts.map(([r, v]) => (v > 0 ? <div key={r} className={RATING_META[r].bar} style={{ width: `${(v / total) * 100}%` }} /> : null))}
    </div>
  );
}

// ------------------------------------------------------------------------------------- dimensions

const DEVICE_ICONS: Record<string, LucideIcon> = { desktop: Monitor, mobile: Smartphone, tablet: Tablet, bot: Bot };

export function DeviceIcon({ device, className }: { device: string | null | undefined; className?: string }) {
  const Icon = DEVICE_ICONS[device ?? ''] ?? CircleQuestionMark;
  return <Icon className={clsx('size-3.5 shrink-0 text-zinc-500', className)} aria-hidden />;
}

let regionNames: Intl.DisplayNames | null | undefined;
export function countryName(code: string): string {
  if (regionNames === undefined) {
    try {
      regionNames = new Intl.DisplayNames(undefined, { type: 'region' });
    } catch {
      regionNames = null;
    }
  }
  try {
    return regionNames?.of(code.toUpperCase()) ?? code;
  } catch {
    return code;
  }
}

export function countryFlag(code: string): string {
  if (!/^[A-Za-z]{2}$/.test(code)) return '';
  return String.fromCodePoint(...[...code.toUpperCase()].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65));
}

/** Plain-text label of a dimension value (used in native selects and titles). */
export function dimensionText(dim: RumBreakdown, value: string): string {
  if (!value) return 'Unknown';
  if (dim === 'device') return titleCase(value);
  if (dim === 'country') return `${countryFlag(value)} ${countryName(value)}`.trim();
  return value;
}

/** Rich label of a dimension value. */
export function DimensionValue({ dim, value }: { dim: RumBreakdown; value: string }) {
  if (!value) return <span className="text-zinc-500 italic">Unknown</span>;
  if (dim === 'device')
    return (
      <span className="inline-flex items-center gap-1.5">
        <DeviceIcon device={value} />
        {titleCase(value)}
      </span>
    );
  if (dim === 'country')
    return (
      <span className="inline-flex items-center gap-1.5">
        <span aria-hidden>{countryFlag(value)}</span>
        {countryName(value)}
      </span>
    );
  if (dim === 'view') return <span className="font-mono text-xs text-zinc-200">{value}</span>;
  return <>{value}</>;
}

export const isBreakdown = (v: string): v is RumBreakdown => (RUM_BREAKDOWNS as readonly string[]).includes(v);

// ------------------------------------------------------------------------------------- small renderers

/** Tiny bar sparkline. */
export function Sparkline({ values, color = '#fb7185', width = 96, height = 22, className }: { values: number[]; color?: string; width?: number; height?: number; className?: string }) {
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

/** Thin horizontal bar showing a share (0-1). */
export function ShareBar({ value, className, color = 'bg-accent-400/70' }: { value: number; className?: string; color?: string }) {
  return (
    <div className={clsx('h-1 overflow-hidden rounded-full bg-zinc-800', className)}>
      <div className={clsx('h-full rounded-full', color)} style={{ width: `${Math.max(0, Math.min(1, value)) * 100}%` }} />
    </div>
  );
}

/** Sortable column header. `dir` is omitted for columns that only sort one way. */
export function SortTH<K extends string>({
  label,
  k,
  sort,
  dir,
  onSort,
  className,
  title,
}: {
  label: ReactNode;
  k: K;
  sort: string;
  dir?: 'asc' | 'desc';
  onSort: (k: K) => void;
  className?: string;
  title?: string;
}) {
  const active = sort === k;
  const Icon = !active ? ArrowUpDown : dir === 'asc' ? ArrowUp : ArrowDown;
  return (
    <TH className={className} aria-sort={active ? (dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
      <button
        type="button"
        title={title}
        onClick={() => onSort(k)}
        className={clsx('group focus-ring inline-flex cursor-pointer items-center gap-1 rounded uppercase transition-colors', active ? 'text-zinc-200' : 'hover:text-zinc-300')}
      >
        {label}
        <Icon className={clsx('size-3', active ? 'text-accent-300' : 'opacity-0 group-hover:opacity-60')} />
      </button>
    </TH>
  );
}

/** Value / count rows with a share bar, for small top-N breakdowns. */
export function BarList({
  dim,
  items,
  total,
  onPick,
  empty = 'No data',
}: {
  dim: RumBreakdown;
  items: RumFacetValue[];
  total?: number;
  onPick?: (value: string) => void;
  empty?: string;
}) {
  if (!items.length) return <p className="py-2 text-xs text-zinc-500">{empty}</p>;
  const sum = total ?? items.reduce((s, i) => s + i.count, 0);
  return (
    <ul className="flex flex-col gap-1">
      {items.map((item) => {
        const share = sum ? item.count / sum : 0;
        const body = (
          <>
            <div className="flex items-center justify-between gap-3 text-xs">
              <span className="min-w-0 truncate text-zinc-200" title={dimensionText(dim, item.value)}>
                <DimensionValue dim={dim} value={item.value} />
              </span>
              <span className="tabular shrink-0 text-zinc-400">
                {formatCompact(item.count)} <span className="text-zinc-600">· {Math.round(share * 100)}%</span>
              </span>
            </div>
            <ShareBar value={share} className="mt-1" />
          </>
        );
        return (
          <li key={item.value || '(unknown)'}>
            {onPick && item.value ? (
              <button type="button" onClick={() => onPick(item.value)} className="focus-ring block w-full cursor-pointer rounded-md px-2 py-1.5 text-left transition-colors hover:bg-zinc-800/50">
                {body}
              </button>
            ) : (
              <div className="px-2 py-1.5">{body}</div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

const CHROME_FRAME = /^at (?:(.*?) \((.*)\)|(.*))$/;
const GECKO_FRAME = /^(.*?)@(.*:\d+(?::\d+)?)$/;

function parseFrame(line: string): { fn: string; loc: string } | null {
  const t = line.trim();
  let m = CHROME_FRAME.exec(t);
  if (m) return m[3] !== undefined ? { fn: '', loc: m[3] } : { fn: m[1] ?? '', loc: m[2] ?? '' };
  m = GECKO_FRAME.exec(t);
  if (m) return { fn: m[1] ?? '', loc: m[2] ?? '' };
  return null;
}

/** Strips the origin of same-looking script URLs so frames stay readable. */
function shortLocation(loc: string): string {
  try {
    const u = new URL(loc);
    return `${u.pathname}${u.search}`;
  } catch {
    return loc;
  }
}

/** A JavaScript stack trace with frames split into function and location. */
export function StackTrace({ stack, className }: { stack: string; className?: string }) {
  const lines = stack.split('\n').filter((l) => l.trim());
  return (
    <div className={clsx('group relative rounded-lg border border-zinc-800 bg-zinc-950', className)}>
      <div className="max-h-[28rem] overflow-auto p-3 pr-10 font-mono text-xs leading-relaxed">
        {lines.map((line, i) => {
          const f = parseFrame(line);
          if (!f) {
            return (
              <div key={i} className="break-words whitespace-pre-wrap text-rose-300">
                {line.trim()}
              </div>
            );
          }
          return (
            <div key={i} className="flex min-w-0 gap-1.5 whitespace-nowrap">
              <span className="text-zinc-600">at</span>
              {f.fn && <span className="text-zinc-200">{f.fn}</span>}
              <span className="truncate text-zinc-500" title={f.loc}>
                {f.fn ? `(${shortLocation(f.loc)})` : shortLocation(f.loc)}
              </span>
            </div>
          );
        })}
      </div>
      <div className="absolute top-1.5 right-1.5">
        <CopyButton text={stack} size="xs" />
      </div>
    </div>
  );
}
