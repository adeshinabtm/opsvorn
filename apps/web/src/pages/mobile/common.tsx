// Building blocks shared by the mobile pages: URL state (time range and version filter), the section
// header (app switcher, tabs, time range), platform icons, and badges for release health,
// symbolication, crash kinds and issue status.
import {
  CRASH_KIND_LABELS,
  type CrashKind,
  HEALTH,
  type HealthBadge,
  type MobileApp,
  type MobileAppsResponse,
  type MobileIssueStatus,
  MOBILE_PLATFORM_LABELS,
  type MobilePlatform,
  type SymbolicationState,
} from '@shared/mobile';
import { clsx } from 'clsx';
import {
  Apple,
  Atom,
  Bot,
  Box,
  Bug,
  ChevronDown,
  CircleCheck,
  Component,
  EyeOff,
  Feather,
  FileArchive,
  Gauge,
  LayoutDashboard,
  type LucideIcon,
  Rocket,
  Settings2,
  Siren,
  Smartphone,
} from 'lucide-react';
import { type ReactNode, useCallback, useMemo } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { EmptyState, ErrorState, LoadingState } from '../../components/data';
import { TimeRangePicker, type TimeRangeState, useTimeRange } from '../../components/timerange';
import { Badge, type BadgeTone, ButtonLink, Card } from '../../components/ui';
import { type MobileParams, useMobileApps } from './api';

/** Relative ranges offered on mobile pages (release health is about days, not minutes). */
export const MOBILE_PRESETS = ['1h', '4h', '1d', '2d', '7d', '14d', '30d', '90d'];

// ------------------------------------------------------------------------------------- URL state

const KEEP_KEYS = ['t', 'from', 'to', 'version'];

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
          return p;
        },
        { replace: true },
      ),
    [setParams, name, fallback],
  );
  return [value, set];
}

/** The page's time range and version filter, and the matching API parameters. */
export function useMobileQuery(defaultPreset = '7d') {
  const range = useTimeRange(defaultPreset);
  const [version, setVersion] = useParam('version');
  const query = useMemo<MobileParams>(() => ({ from: range.from, to: range.to, version: version || undefined }), [range.from, range.to, version]);
  return { range, version, setVersion, query };
}

/** URL of a mobile page that keeps the current time range and version filter. */
export function useMobileHref() {
  const [params] = useSearchParams();
  return useCallback(
    (path: string, overrides: Record<string, string | null | undefined> = {}) => {
      const p = new URLSearchParams();
      for (const k of KEEP_KEYS) {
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

/** Link to a crash issue, optionally opened on one crash. */
export function issueHref(appId: string, issueId: string, crashId?: string | null): string {
  const base = `/mobile/${encodeURIComponent(appId)}/crashes/${encodeURIComponent(issueId)}`;
  return crashId ? `${base}?crash=${encodeURIComponent(crashId)}` : base;
}

// ------------------------------------------------------------------------------------- app route

/** Resolves the `:appId` route parameter against the app list. */
export function AppRoute({ children }: { children: (app: MobileApp, data: MobileAppsResponse) => ReactNode }) {
  const { appId } = useParams();
  const apps = useMobileApps();
  if (apps.isLoading) return <LoadingState />;
  if (apps.error || !apps.data) return <ErrorState error={apps.error} onRetry={() => void apps.refetch()} />;
  const app = apps.data.apps.find((a) => a.id === appId);
  if (!app) {
    return (
      <Card>
        <EmptyState
          icon={<Smartphone />}
          title="App not found"
          description="This mobile app does not exist or was deleted."
          action={<ButtonLink to="/mobile">All mobile apps</ButtonLink>}
        />
      </Card>
    );
  }
  return <>{children(app, apps.data)}</>;
}

// ------------------------------------------------------------------------------------- header

export type MobileTab = 'overview' | 'crashes' | 'vitals' | 'releases' | 'monitors' | 'setup' | 'apps' | 'symbols';

const APP_TABS: Array<{ value: MobileTab; label: string; path: string; icon: LucideIcon }> = [
  { value: 'overview', label: 'Overview', path: '', icon: LayoutDashboard },
  { value: 'crashes', label: 'Crashes', path: '/crashes', icon: Bug },
  { value: 'vitals', label: 'Vitals', path: '/vitals', icon: Gauge },
  { value: 'releases', label: 'Releases', path: '/releases', icon: Rocket },
  { value: 'monitors', label: 'Monitors', path: '/monitors', icon: Siren },
  { value: 'setup', label: 'Setup', path: '/setup', icon: Settings2 },
];

const TOP_TABS: Array<{ value: MobileTab; label: string; path: string; icon: LucideIcon }> = [
  { value: 'apps', label: 'Applications', path: '/mobile', icon: Smartphone },
  { value: 'symbols', label: 'Symbol files', path: '/mobile/symbols', icon: FileArchive },
];

function tabPath(tab: MobileTab): string {
  return APP_TABS.find((t) => t.value === tab)?.path ?? '';
}

/** Switches to the same tab of another app (keeping the time range, dropping the version). */
function AppSwitcher({ app, apps, tab }: { app: MobileApp; apps: MobileApp[]; tab: MobileTab }) {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  return (
    <label className="relative flex h-8 min-w-0 items-center gap-2 rounded-md border border-zinc-800 bg-zinc-900/60 pr-7 pl-2 transition-colors focus-within:ring-2 focus-within:ring-accent-500/20 hover:border-zinc-700">
      <PlatformIcon platform={app.platform} size="xs" />
      <select
        aria-label="Mobile app"
        value={app.id}
        onChange={(e) => {
          if (!e.target.value) return navigate('/mobile');
          const p = new URLSearchParams();
          for (const k of ['t', 'from', 'to']) {
            const v = params.get(k);
            if (v) p.set(k, v);
          }
          const qs = p.toString();
          navigate(`/mobile/${encodeURIComponent(e.target.value)}${tabPath(tab)}${qs ? `?${qs}` : ''}`);
        }}
        className="absolute inset-0 cursor-pointer appearance-none opacity-0"
      >
        {apps.map((a) => (
          <option key={a.id} value={a.id}>
            {a.name} ({MOBILE_PLATFORM_LABELS[a.platform]})
          </option>
        ))}
        <option value="">All apps…</option>
      </select>
      <span className="max-w-56 truncate text-[13px] font-medium text-zinc-100">{app.name}</span>
      <ChevronDown className="pointer-events-none absolute right-2 size-3.5 text-zinc-500" />
    </label>
  );
}

/**
 * Title row of the mobile section: name, app switcher, tabs and actions. With a `range` it also
 * shows the time range picker; `versions` adds the version filter below.
 */
export function MobileHeader({
  tab,
  app,
  apps,
  range,
  actions,
  versions,
  filters,
}: {
  tab: MobileTab;
  app?: MobileApp;
  apps?: MobileApp[];
  range?: TimeRangeState;
  actions?: ReactNode;
  versions?: string[];
  /** Extra controls for the filter row (status, kind, search…). */
  filters?: ReactNode;
}) {
  const href = useMobileHref();
  const [version, setVersion] = useParam('version');
  const tabs = app ? APP_TABS.map((t) => ({ ...t, path: `/mobile/${encodeURIComponent(app.id)}${t.path}` })) : TOP_TABS;
  return (
    <div className="mb-4 flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-zinc-800">
        <div className="flex min-h-10 items-center gap-2 pb-2">
          <Link to="/mobile" className="flex items-center gap-2 rounded-md focus-visible:ring-2 focus-visible:ring-accent-500/40 focus-visible:outline-none">
            <span className="flex size-7 items-center justify-center rounded-md border border-zinc-800 bg-zinc-900 text-zinc-300">
              <Smartphone className="size-4" />
            </span>
            <h1 className="text-lg font-semibold tracking-tight text-zinc-50">Mobile</h1>
          </Link>
          {app && apps && (
            <>
              <span className="text-zinc-700">/</span>
              <AppSwitcher app={app} apps={apps} tab={tab} />
            </>
          )}
        </div>
        <nav className="-mb-px flex max-w-full items-center gap-1 self-end overflow-x-auto" aria-label="Mobile views">
          {tabs.map((t) => {
            const active = t.value === tab;
            const Icon = t.icon;
            return (
              <Link
                key={t.value}
                to={t.value === 'setup' || t.value === 'monitors' || t.value === 'apps' || t.value === 'symbols' ? t.path : href(t.path)}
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
        {(actions || range) && (
          <div className="ml-auto flex flex-wrap items-center gap-2 pb-2">
            {actions}
            {range && <TimeRangePicker value={range} presets={MOBILE_PRESETS} />}
          </div>
        )}
      </div>
      {(versions || filters) && (
        <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Filters">
          {versions && (
            <FilterSelect
              label="Version"
              value={version}
              all="All versions"
              onChange={(v) => setVersion(v || null)}
              options={versions.map((v) => ({ value: v, label: v }))}
            />
          )}
          {filters}
        </div>
      )}
    </div>
  );
}

/** A compact labelled native select ("Version  4.12.0 ▾"), highlighted while it filters. */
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

// ------------------------------------------------------------------------------------- platforms

export const PLATFORM_META: Record<MobilePlatform, { icon: LucideIcon; text: string; bg: string }> = {
  ios: { icon: Apple, text: 'text-zinc-100', bg: 'bg-zinc-100/10 border-zinc-500/30' },
  android: { icon: Bot, text: 'text-emerald-300', bg: 'bg-emerald-400/10 border-emerald-500/30' },
  'react-native': { icon: Atom, text: 'text-sky-300', bg: 'bg-sky-400/10 border-sky-500/30' },
  flutter: { icon: Feather, text: 'text-cyan-300', bg: 'bg-cyan-400/10 border-cyan-500/30' },
  kmp: { icon: Component, text: 'text-violet-300', bg: 'bg-violet-400/10 border-violet-500/30' },
  unity: { icon: Box, text: 'text-zinc-300', bg: 'bg-zinc-400/10 border-zinc-600/40' },
  other: { icon: Smartphone, text: 'text-zinc-300', bg: 'bg-zinc-400/10 border-zinc-600/40' },
};

const ICON_SIZES = { xs: 'size-5 rounded [&_svg]:size-3', sm: 'size-7 rounded-md [&_svg]:size-3.5', md: 'size-9 rounded-lg [&_svg]:size-[18px]', lg: 'size-11 rounded-xl [&_svg]:size-5' };

export function PlatformIcon({ platform, size = 'md', className }: { platform: MobilePlatform; size?: keyof typeof ICON_SIZES; className?: string }) {
  const meta = PLATFORM_META[platform];
  const Icon = meta.icon;
  return (
    <span className={clsx('flex shrink-0 items-center justify-center border', ICON_SIZES[size], meta.bg, meta.text, className)} title={MOBILE_PLATFORM_LABELS[platform]}>
      <Icon />
    </span>
  );
}

// ------------------------------------------------------------------------------------- badges

export const HEALTH_META: Record<HealthBadge, { label: string; tone: BadgeTone; description: string }> = {
  healthy: { label: 'Healthy', tone: 'emerald', description: `Crash-free sessions at or above ${HEALTH.healthy}%` },
  degraded: { label: 'Degraded', tone: 'amber', description: `Crash-free sessions between ${HEALTH.degraded}% and ${HEALTH.healthy}%` },
  failing: { label: 'Failing', tone: 'rose', description: `Crash-free sessions below ${HEALTH.degraded}%` },
  insufficient: { label: 'Low traffic', tone: 'slate', description: `Fewer than ${HEALTH.minSessions} sessions: not enough to judge` },
};

export function HealthBadgeView({ health, className }: { health: HealthBadge; className?: string }) {
  const meta = HEALTH_META[health];
  return (
    <Badge tone={meta.tone} title={meta.description} className={className}>
      {meta.label}
    </Badge>
  );
}

/** Text colour of a crash-free percentage, by the release health thresholds. */
export function crashFreeText(v: number | null | undefined): string {
  if (v === null || v === undefined) return 'text-zinc-500';
  if (v >= HEALTH.healthy) return 'text-emerald-300';
  if (v >= HEALTH.degraded) return 'text-amber-300';
  return 'text-rose-300';
}

export function crashFreeTone(v: number | null | undefined): 'emerald' | 'amber' | 'rose' | 'neutral' {
  if (v === null || v === undefined) return 'neutral';
  if (v >= HEALTH.healthy) return 'emerald';
  if (v >= HEALTH.degraded) return 'amber';
  return 'rose';
}

/** Crash-free percentage with enough precision to tell 99.95% from 99.5%. */
export function formatCrashFree(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  if (v === 100) return '100%';
  if (v >= 99.99) return `${(Math.floor(v * 1000) / 1000).toFixed(3)}%`;
  return `${(Math.floor(v * 100) / 100).toFixed(2)}%`;
}

export const SYMBOLICATION_META: Record<SymbolicationState, { label: string; tone: BadgeTone; description: string }> = {
  full: { label: 'Symbolicated', tone: 'emerald', description: 'Every app frame was resolved from uploaded symbols' },
  partial: { label: 'Partly symbolicated', tone: 'amber', description: 'Some frames could not be resolved: symbols are missing for an image or bundle' },
  missing: { label: 'Missing symbols', tone: 'rose', description: 'No uploaded symbols matched this crash: upload dSYMs, mapping files or source maps' },
  not_needed: { label: 'Readable', tone: 'slate', description: 'The stack trace was readable as reported' },
};

export function SymbolicationBadge({ state, className }: { state: SymbolicationState; className?: string }) {
  const meta = SYMBOLICATION_META[state];
  return (
    <Badge tone={meta.tone} title={meta.description} className={className}>
      {meta.label}
    </Badge>
  );
}

export const ISSUE_STATUS_META: Record<MobileIssueStatus, { label: string; tone: BadgeTone; icon: LucideIcon }> = {
  open: { label: 'Open', tone: 'rose', icon: Bug },
  resolved: { label: 'Resolved', tone: 'emerald', icon: CircleCheck },
  ignored: { label: 'Ignored', tone: 'slate', icon: EyeOff },
};

export function IssueStatusBadge({ status }: { status: MobileIssueStatus }) {
  const meta = ISSUE_STATUS_META[status];
  const Icon = meta.icon;
  return (
    <Badge tone={meta.tone} icon={<Icon />}>
      {meta.label}
    </Badge>
  );
}

const KIND_TONES: Record<CrashKind, BadgeTone> = { crash: 'rose', anr: 'amber', app_hang: 'amber', watchdog: 'orange' };

export function CrashKindBadge({ kind }: { kind: CrashKind }) {
  return <Badge tone={KIND_TONES[kind]}>{CRASH_KIND_LABELS[kind]}</Badge>;
}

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

/** Key / count rows with a share bar (versions, OS versions, devices). */
export function CountList({ items, empty = 'No data', onPick }: { items: Array<{ key: string; count: number }>; empty?: string; onPick?: (key: string) => void }) {
  if (!items.length) return <p className="py-2 text-xs text-zinc-500">{empty}</p>;
  const sum = items.reduce((s, i) => s + i.count, 0);
  return (
    <ul className="flex flex-col gap-1">
      {items.map((item) => {
        const share = sum ? item.count / sum : 0;
        const body = (
          <>
            <div className="flex items-center justify-between gap-3 text-xs">
              <span className="min-w-0 truncate text-zinc-200" title={item.key}>
                {item.key || 'Unknown'}
              </span>
              <span className="tabular shrink-0 text-zinc-400">
                {item.count.toLocaleString()} <span className="text-zinc-600">· {Math.round(share * 100)}%</span>
              </span>
            </div>
            <ShareBar value={share} className="mt-1" />
          </>
        );
        return (
          <li key={item.key || '(unknown)'}>
            {onPick && item.key ? (
              <button type="button" onClick={() => onPick(item.key)} className="focus-ring block w-full cursor-pointer rounded-md px-2 py-1.5 text-left transition-colors hover:bg-zinc-800/50">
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

/** Change against the previous period, coloured by whether it is good news. */
export function Delta({
  value,
  previous,
  higherIsBetter = true,
  format,
  against = 'previous',
}: {
  value: number | null;
  previous: number | null;
  higherIsBetter?: boolean;
  format: (v: number) => string;
  against?: string;
}) {
  if (value === null || previous === null) return null;
  const diff = value - previous;
  if (Math.abs(diff) < 1e-9) return <span className="text-zinc-500">no change</span>;
  const good = higherIsBetter ? diff > 0 : diff < 0;
  return (
    <span className={good ? 'text-emerald-400' : 'text-rose-400'}>
      {diff > 0 ? '+' : '−'}
      {format(Math.abs(diff))} vs {against}
    </span>
  );
}
