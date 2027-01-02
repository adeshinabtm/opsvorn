import { useIsFetching, useQuery, useQueryClient } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { Activity, Ban, CircleCheck, Clock, EyeOff, KeyRound, LayoutGrid, Mail, RefreshCw, SearchX, Target, TriangleAlert, type LucideIcon } from 'lucide-react';
import { memo, useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useParams, useSearchParams } from 'react-router';
import { relativeRangeMs, type TemplateVariable, type Widget } from '@shared/dashboards';
import type { PublicAlertSnapshot, PublicMonitorSnapshot, PublicShare, PublicShareState, PublicSloSnapshot, PublicStatusSnapshot, ShareTheme } from '@shared/dashshare';
import { Field, Input, Select } from '../../components/form';
import { Logo } from '../../components/Logo';
import { ALERT_STATUS_META, AlertStatusBadge, SEVERITY_META, SeverityBadge, STATUS_META } from '../../components/status';
import { Badge, Button, IconButton, Spinner } from '../../components/ui';
import { ApiError, errorMessage } from '../../lib/api';
import { formatDateTime, formatDuration, formatLatency, formatPct, relativeTime } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import type { AlertStatus, Severity } from '../../lib/types';
import { WidgetDataProvider, type WidgetDataSource } from '../dashboards/api';
import { DashboardGrid } from '../dashboards/Grid';
import { variableParam } from '../dashboards/lib';
import { Loading, Placeholder, WidgetCard, WidgetError, widgetTitle, type WidgetContext } from '../dashboards/widgets';
import { BudgetBar, burnColor, formatBurn } from '../slos/parts';
import { publicApi, saveAccess } from './api';
import { rangeLabel, valueLabel } from './parts';

/** Status widgets read live app data: on shared pages they render from the share API's read-only snapshots. */
const STATUS_KINDS = new Set(['monitor_summary', 'slo', 'alert_list']);
/** Widget errors that mean the link or dashboard changed under the viewer: reload the share. */
const STALE_STATUSES = new Set([401, 403, 404, 409, 410]);
const MONITOR_ORDER = ['down', 'degraded', 'pending', 'maintenance', 'paused', 'up'];

interface PageFlags {
  /** `?embed=1`: no header, for iframes. */
  embed: boolean;
  /** `?tv=1`: big title and a clock, for wall screens. */
  tv: boolean;
  /** `?render=1`: a report or snapshot render (no controls; marks itself ready when the data settled). */
  render: boolean;
  /** `?single=1`: one widget filling the page (graph snapshots). */
  single: boolean;
}

// ---------------------------------------------------------------- theme

const PAGE_BG: Record<ShareTheme, string> = { dark: '#131218', light: '#f7f7f9' };

function ShareScope({ theme, children }: { theme: ShareTheme; children: ReactNode }) {
  // The page outside the scope (overscroll, short iframes) matches it too.
  useEffect(() => {
    const body = document.body.style;
    const prev = [body.backgroundColor, document.documentElement.style.colorScheme];
    body.backgroundColor = PAGE_BG[theme];
    document.documentElement.style.colorScheme = theme;
    return () => {
      body.backgroundColor = prev[0]!;
      document.documentElement.style.colorScheme = prev[1]!;
    };
  }, [theme]);
  return (
    <div data-share-theme={theme} className="vs-share min-h-screen bg-zinc-950 text-zinc-300">
      {children}
    </div>
  );
}

const parseTheme = (v: string | null): ShareTheme | null => (v === 'light' || v === 'dark' ? v : null);

// ---------------------------------------------------------------- page

/** Sign-in links are redeemed once, even when React runs the effect twice. */
const redeemed = new Map<string, Promise<void>>();
function redeemMagic(token: string, magic: string): Promise<void> {
  const key = `${token}\n${magic}`;
  let p = redeemed.get(key);
  if (!p) {
    p = publicApi.magic(token, magic).then((r) => saveAccess(token, r.access));
    redeemed.set(key, p);
  }
  return p;
}

/** `/share/d/:token`: a dashboard shared by link, outside the app (no signed-in user). */
export default function PublicDashboard() {
  const { token = '' } = useParams();
  const [params, setParams] = useSearchParams();
  const flags: PageFlags = {
    embed: params.get('embed') === '1',
    tv: params.get('tv') === '1',
    render: params.get('render') === '1',
    single: params.get('single') === '1',
  };
  const magic = params.get('magic');
  const [redeeming, setRedeeming] = useState(Boolean(magic));
  const [magicError, setMagicError] = useState<string | null>(null);

  useEffect(() => {
    if (!magic) return;
    let live = true;
    setRedeeming(true);
    redeemMagic(token, magic)
      .catch((err) => live && setMagicError(errorMessage(err)))
      .finally(() => {
        if (!live) return;
        setRedeeming(false);
        // The sign-in link works once: keep it out of the address bar and history.
        setParams(
          (prev) => {
            const next = new URLSearchParams(prev);
            next.delete('magic');
            return next;
          },
          { replace: true },
        );
      });
    return () => {
      live = false;
    };
  }, [magic, token, setParams]);

  const share = useQuery({
    queryKey: ['public-share', token],
    queryFn: () => publicApi.load(token),
    enabled: Boolean(token) && !redeeming,
    retry: (n, err) => n < 2 && !(err instanceof ApiError && err.status > 0 && err.status < 500),
    refetchOnWindowFocus: false,
    // Picks up dashboard edits and revoked links on screens that stay open.
    refetchInterval: flags.render ? false : 5 * 60_000,
    staleTime: Infinity,
  });
  const reload = useCallback(() => void share.refetch(), [share]);
  const data = share.data;
  const theme = parseTheme(params.get('theme')) ?? data?.theme ?? 'light';

  let body: ReactNode;
  if (!token) body = <StateScreen state="not_found" />;
  else if (redeeming || (share.isPending && !data)) body = <CenterSpinner label={redeeming ? 'Signing you in…' : 'Loading dashboard…'} />;
  else if (!data) body = <ErrorScreen error={share.error} onRetry={reload} retrying={share.isFetching} />;
  else if (!data.ok) {
    if (data.state === 'password') body = <PasswordGate token={token} onGranted={reload} />;
    else if (data.state === 'invite') body = <InviteGate token={token} notice={magicError} onGranted={reload} />;
    else body = <StateScreen state={data.state} message={data.error} />;
  } else body = <SharedDashboard token={token} share={data} flags={flags} onReload={reload} />;

  return <ShareScope theme={theme}>{body}</ShareScope>;
}

// ---------------------------------------------------------------- dashboard

/** True once the data settled (and charts finished animating), or after 15 s: the renderer waits for it. */
function useSettled(): boolean {
  const fetching = useIsFetching();
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (ready) return;
    const t = setTimeout(() => setReady(true), 15_000);
    return () => clearTimeout(t);
  }, [ready]);
  useEffect(() => {
    if (ready || fetching > 0) return;
    const t = setTimeout(() => setReady(true), 1600);
    return () => clearTimeout(t);
  }, [ready, fetching]);
  return ready;
}

function SharedDashboard({ token, share, flags, onReload }: { token: string; share: PublicShare; flags: PageFlags; onReload: () => void }) {
  const d = share.dashboard;
  useDocumentTitle(d.title.trim() || 'Shared dashboard');
  const [params, setParams] = useSearchParams();
  const qc = useQueryClient();
  const ready = useSettled();

  const requested = params.get('t');
  const rangeKey = requested && share.ranges.includes(requested) ? requested : share.range.value;
  const refreshSec = share.refreshSec || (flags.tv ? 60 : 0);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (share.fixedRange || !refreshSec) return;
    const t = setInterval(() => {
      if (document.visibilityState !== 'hidden') setNow(Date.now());
    }, refreshSec * 1000);
    return () => clearInterval(t);
  }, [share.fixedRange, refreshSec]);
  const fixed = share.fixedRange;
  const range = useMemo(() => fixed ?? { from: now - (relativeRangeMs(rangeKey) ?? 3_600_000), to: now }, [fixed, now, rangeKey]);

  const valueKey = JSON.stringify(
    d.variables.map((v) => {
      const picked = params.get(variableParam(v.name));
      return [v.name, picked !== null && v.values.includes(picked) ? picked : v.default];
    }),
  );
  const values = useMemo<Record<string, string>>(() => Object.fromEntries(JSON.parse(valueKey) as Array<[string, string]>), [valueKey]);
  const variables = useMemo<TemplateVariable[]>(() => d.variables.map((v) => ({ name: v.name, tag: v.name, source: 'metrics', default: v.default })), [d.variables]);

  const ctx = useMemo<WidgetContext>(
    () => ({ range, values, variables, shared: true, tv: flags.tv, syncId: `share-${share.linkId}` }),
    [range, values, variables, flags.tv, share.linkId],
  );

  const setParam = (key: string, value: string | null) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (value === null) next.delete(key);
        else next.set(key, value);
        return next;
      },
      { replace: true },
    );

  const refresh = () => {
    setNow(Date.now());
    void qc.invalidateQueries({ queryKey: ['public-share-snapshot', token] });
  };

  const lastReload = useRef(0);
  const onWidgetError = useCallback(
    (err: unknown) => {
      if (!(err instanceof ApiError) || !STALE_STATUSES.has(err.status)) return;
      if (Date.now() - lastReload.current < 30_000) return;
      lastReload.current = Date.now();
      onReload();
    },
    [onReload],
  );

  const rangeText = fixed ? `${formatDateTime(fixed.from)} – ${formatDateTime(fixed.to)}` : rangeLabel(rangeKey);
  const itemLabel = useCallback((w: Widget) => widgetTitle(w, values), [values]);
  const renderItem = useCallback(
    (w: Widget) => <SharedWidget widget={w} ctx={ctx} token={token} linkId={share.linkId} refreshMs={fixed ? 0 : refreshSec * 1000} onError={onWidgetError} />,
    [ctx, token, share.linkId, fixed, refreshSec, onWidgetError],
  );

  if (flags.single) {
    const w = d.widgets[0];
    return (
      <div className="p-3" data-share-ready={ready ? 'true' : 'false'}>
        <div className={w?.type === 'group' ? undefined : 'h-[420px]'}>{w ? renderItem(w) : <EmptyDashboard />}</div>
      </div>
    );
  }

  const pickable = d.variables.filter((v) => v.values.length > 1);
  const locked = d.variables.filter((v) => v.values.length <= 1);

  return (
    <div
      className={clsx('mx-auto flex min-h-screen w-full flex-col', flags.embed ? 'p-3' : flags.tv ? 'px-6 py-5' : 'max-w-[1800px] px-4 py-5 sm:px-6 lg:px-8')}
      data-share-ready={ready ? 'true' : 'false'}
    >
      {!flags.embed && (
        <header className="mb-5 flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
          <div className="flex min-w-0 items-start gap-3">
            <Logo className={clsx('mt-0.5 shrink-0', flags.tv ? 'size-9' : 'size-7')} />
            <div className="min-w-0">
              <h1 className={clsx('truncate font-semibold tracking-tight text-zinc-50', flags.tv ? 'text-3xl' : 'text-xl')}>{d.title}</h1>
              {d.description && !flags.tv && <p className="mt-1 max-w-3xl text-[13px] leading-relaxed whitespace-pre-line text-zinc-500">{d.description}</p>}
              {(flags.render || flags.tv) && (
                <p className="mt-1 text-xs text-zinc-500">
                  {rangeText}
                  {locked.length > 0 && ` · ${locked.map((v) => `${v.name}: ${valueLabel(v.default)}`).join(' · ')}`}
                </p>
              )}
            </div>
          </div>
          {flags.tv ? (
            <TvClock />
          ) : flags.render ? (
            <p className="shrink-0 text-xs text-zinc-500">Rendered {formatDateTime(Date.now(), { year: 'numeric' })}</p>
          ) : (
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              {locked.map((v) => (
                <Badge key={v.name} title="Set by the person who shared this dashboard">
                  <span className="text-zinc-500">{v.name}</span> {valueLabel(v.default)}
                </Badge>
              ))}
              {pickable.map((v) => (
                <label key={v.name} className="flex items-center gap-1.5 text-xs text-zinc-500">
                  {v.name}
                  <Select
                    inputSize="sm"
                    aria-label={`Variable ${v.name}`}
                    value={values[v.name] ?? v.default}
                    onChange={(e) => setParam(variableParam(v.name), e.target.value === v.default ? null : e.target.value)}
                    options={v.values.map((x) => ({ value: x, label: valueLabel(x) }))}
                    className="min-w-28"
                  />
                </label>
              ))}
              {share.ranges.length > 0 ? (
                <Select
                  inputSize="sm"
                  aria-label="Time range"
                  value={rangeKey}
                  onChange={(e) => {
                    setParam('t', e.target.value === share.range.value ? null : e.target.value);
                    setNow(Date.now());
                  }}
                  options={share.ranges.map((k) => ({ value: k, label: rangeLabel(k) }))}
                  className="w-40"
                />
              ) : (
                <Badge icon={<Clock />} title="The time range is set by the person who shared this dashboard">
                  {rangeText}
                </Badge>
              )}
              <RefreshButton refreshSec={refreshSec} onRefresh={refresh} />
            </div>
          )}
        </header>
      )}

      <div className="flex-1">
        {d.widgets.length ? <DashboardGrid widgets={d.widgets} editing={false} itemLabel={itemLabel} renderItem={renderItem} /> : <EmptyDashboard />}
      </div>

      <footer
        className={clsx(
          'flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-[11px] text-zinc-500',
          flags.embed ? 'mt-2' : 'mt-6 border-t border-zinc-800/70 pt-3',
        )}
      >
        <span className="truncate">
          {flags.embed ? `${d.title} · ${rangeText}` : share.viewer ? `Signed in as ${share.viewer}` : 'Read-only shared dashboard'}
          {!flags.embed && !flags.render && share.expiresAt && ` · Link expires ${relativeTime(share.expiresAt)}`}
        </span>
        <span className="inline-flex items-center gap-1.5">
          <Logo className="size-3.5" />
          Powered by Opsvorn
        </span>
      </footer>
    </div>
  );
}

function RefreshButton({ refreshSec, onRefresh }: { refreshSec: number; onRefresh: () => void }) {
  const fetching = useIsFetching() > 0;
  return (
    <IconButton label={refreshSec ? `Refresh now (updates every ${formatDuration(refreshSec)})` : 'Refresh now'} variant="secondary" onClick={onRefresh}>
      <RefreshCw className={clsx(fetching && 'animate-spin')} />
    </IconButton>
  );
}

function TvClock() {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  return (
    <div className="shrink-0 text-right">
      <div className="tabular text-3xl leading-none font-semibold text-zinc-100">{new Date(now).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}</div>
      <div className="mt-1 text-xs text-zinc-500">{new Date(now).toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' })}</div>
    </div>
  );
}

function EmptyDashboard() {
  return (
    <div className="flex h-56 flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-zinc-800 text-center">
      <LayoutGrid className="size-5 text-zinc-600" />
      <p className="text-[13px] font-medium text-zinc-300">Nothing to show</p>
      <p className="max-w-sm text-xs text-zinc-500">This shared dashboard has no widgets, or its owner left them out of the link.</p>
    </div>
  );
}

const SharedWidget = memo(function SharedWidget({
  widget,
  ctx,
  token,
  linkId,
  refreshMs,
  onError,
}: {
  widget: Widget;
  ctx: WidgetContext;
  token: string;
  linkId: string;
  refreshMs: number;
  onError: (err: unknown) => void;
}) {
  const values = ctx.values;
  // Every call names the top-level widget: the server runs only that widget's saved definition.
  const source = useMemo<WidgetDataSource>(
    () => ({
      key: `share:${linkId}:${widget.id}`,
      query: (req, signal) => publicApi.query(token, widget.id, req, values, signal),
      logs: (req, signal) => publicApi.logs(token, widget.id, req, values, signal),
      custom: (req, signal) => publicApi.data(token, widget.id, { widgetId: req.widget.id, from: req.from, to: req.to, values: req.values }, signal),
      card: (w) => (STATUS_KINDS.has(w.type) ? <StatusSnapshotCard widget={w} ctx={ctx} token={token} refreshMs={refreshMs} onError={onError} /> : null),
    }),
    [token, linkId, widget.id, values, ctx, refreshMs, onError],
  );
  return (
    <WidgetDataProvider source={source}>{source.card?.(widget) ?? <WidgetCard widget={widget} ctx={ctx} onQueryError={onError} />}</WidgetDataProvider>
  );
});

// ---------------------------------------------------------------- status widgets

function StatusSnapshotCard({
  widget,
  ctx,
  token,
  refreshMs,
  onError,
}: {
  widget: Widget;
  ctx: WidgetContext;
  token: string;
  refreshMs: number;
  onError: (err: unknown) => void;
}) {
  const snap = useQuery({
    queryKey: ['public-share-snapshot', token, widget.id],
    queryFn: () => publicApi.snapshot(token, widget.id),
    refetchInterval: refreshMs || false,
    retry: (n, err) => n < 2 && !(err instanceof ApiError && err.status > 0 && err.status < 500),
  });
  useEffect(() => {
    if (snap.error) onError(snap.error);
  }, [snap.error, onError]);
  const named = widget.title.trim();
  const title = named ? widgetTitle(widget, ctx.values) : snap.data?.type === 'slo' && snap.data.name ? snap.data.name : widgetTitle(widget, ctx.values);
  return (
    <div className="group/widget relative flex h-full min-h-0 flex-col rounded-lg border border-zinc-800/80 bg-zinc-900/60">
      <div className="flex h-8 shrink-0 items-center gap-1 pr-1 pl-3">
        <h3 className={clsx('min-w-0 flex-1 truncate font-medium text-zinc-200', ctx.tv ? 'text-sm' : 'text-[13px]')} title={title}>
          {title}
        </h3>
      </div>
      <div className="relative min-h-0 flex-1 overflow-hidden rounded-b-lg">
        {snap.error && !snap.data ? <WidgetError error={snap.error} /> : !snap.data ? <Loading /> : <SnapshotBody snap={snap.data} />}
      </div>
    </div>
  );
}

function SnapshotBody({ snap }: { snap: PublicStatusSnapshot }) {
  if (snap.type === 'monitor_summary') return <MonitorSnapshot snap={snap} />;
  if (snap.type === 'slo') return <SloSnapshot snap={snap} />;
  return <AlertSnapshot snap={snap} />;
}

const statusMeta = (s: string) => STATUS_META[s as keyof typeof STATUS_META] ?? { label: s, dot: 'bg-zinc-500', text: 'text-zinc-300' };

function MonitorSnapshot({ snap }: { snap: PublicMonitorSnapshot }) {
  if (!snap.total) return <Placeholder icon={<Activity />} text="No monitors match this widget" />;
  const tiles = MONITOR_ORDER.filter((s) => s === 'up' || s === 'down' || snap.counts[s]);
  return (
    <div className="flex h-full flex-col gap-2 px-3 pb-3">
      {snap.display !== 'list' && (
        <div className={clsx('grid shrink-0 gap-2', snap.display === 'counts' && 'flex-1')} style={{ gridTemplateColumns: `repeat(${tiles.length}, minmax(0, 1fr))` }}>
          {tiles.map((s) => {
            const n = snap.counts[s] ?? 0;
            const m = statusMeta(s);
            return (
              <div key={s} className="flex min-w-0 flex-col items-center justify-center rounded-md border border-zinc-800/70 bg-zinc-950/40 px-1 py-2">
                <span className={clsx('tabular leading-none font-semibold', snap.display === 'counts' ? 'text-3xl' : 'text-xl', n ? m.text : 'text-zinc-600')}>{n}</span>
                <span className="mt-1 flex items-center gap-1 truncate text-[10px] tracking-wide text-zinc-500 uppercase">
                  <span className={clsx('size-1.5 rounded-full', m.dot)} />
                  {m.label}
                </span>
              </div>
            );
          })}
        </div>
      )}
      {snap.display !== 'counts' && (
        <div className="-mx-1 min-h-0 flex-1 overflow-y-auto">
          {snap.monitors.map((m, i) => (
            <div key={`${m.name}-${i}`} className="flex h-7 items-center gap-2 rounded px-1 text-xs">
              <span className={clsx('size-2 shrink-0 rounded-full', statusMeta(m.status).dot)} title={statusMeta(m.status).label} />
              <span className="min-w-0 flex-1 truncate text-zinc-200">{m.name}</span>
              <span className="shrink-0 text-[11px] text-zinc-600">{m.type}</span>
              <span className="tabular w-16 shrink-0 text-right text-zinc-500">{formatLatency(m.latencyMs)}</span>
            </div>
          ))}
          {snap.total > snap.monitors.length && <p className="px-1 pt-1 text-[11px] text-zinc-500">{snap.total - snap.monitors.length} more…</p>}
        </div>
      )}
    </div>
  );
}

function SloSnapshot({ snap }: { snap: PublicSloSnapshot }) {
  if (snap.status === 'missing') return <Placeholder icon={<Target />} title="SLO not available" text="It may have been deleted." />;
  const meeting = snap.sli !== null && snap.target !== null && snap.sli >= snap.target;
  return (
    <div className="flex h-full flex-col justify-between gap-2 px-3 pb-3">
      <div className="flex items-baseline justify-between gap-2 text-[11px]">
        <span className="truncate text-zinc-400">{snap.name}</span>
        <span className="shrink-0 text-zinc-500">
          {snap.target}%{snap.window ? ` · ${snap.window}` : ''}
        </span>
      </div>
      <div className="flex items-end gap-2">
        <span className={clsx('tabular text-3xl leading-none font-semibold tracking-tight', snap.sli === null ? 'text-zinc-500' : meeting ? 'text-emerald-300' : 'text-rose-300')}>
          {formatPct(snap.sli, 3)}
        </span>
        <span className="pb-0.5 text-[11px] text-zinc-500">{snap.sli === null ? 'no data yet' : meeting ? 'meeting target' : 'below target'}</span>
      </div>
      <div>
        <div className="mb-1 text-[10px] tracking-wide text-zinc-500 uppercase">Error budget left</div>
        <BudgetBar remaining={snap.budgetRemaining} />
      </div>
      <div className="flex gap-4 text-[11px] text-zinc-500">
        <span>
          Burn 1h <span className={clsx('tabular font-medium', burnColor(snap.burnRate1h, 14.4))}>{formatBurn(snap.burnRate1h)}</span>
        </span>
        <span>
          Burn 6h <span className={clsx('tabular font-medium', burnColor(snap.burnRate6h, 14.4))}>{formatBurn(snap.burnRate6h)}</span>
        </span>
      </div>
    </div>
  );
}

function AlertSnapshot({ snap }: { snap: PublicAlertSnapshot }) {
  if (!snap.alerts.length) return <Placeholder icon={<CircleCheck className="text-emerald-400" />} title={`No ${snap.status === 'open' ? 'open' : snap.status} alerts`} text="All quiet." />;
  return (
    <div className="h-full overflow-y-auto px-2 pb-2">
      {snap.alerts.map((a, i) => (
        <div key={`${a.startedAt}-${i}`} className="flex items-center gap-2 rounded px-1.5 py-1.5">
          {a.severity in SEVERITY_META ? <SeverityBadge severity={a.severity as Severity} /> : <Badge>{a.severity}</Badge>}
          <div className="min-w-0 flex-1">
            <div className="truncate text-xs text-zinc-200">{a.title}</div>
            <div className="truncate text-[11px] text-zinc-500">
              {[a.monitor ?? a.service, relativeTime(a.startedAt)].filter(Boolean).join(' · ')}
            </div>
          </div>
          {a.status in ALERT_STATUS_META ? <AlertStatusBadge status={a.status as AlertStatus} /> : <Badge>{a.status}</Badge>}
        </div>
      ))}
      {snap.total > snap.alerts.length && <p className="px-1.5 pt-1 text-[11px] text-zinc-500">{snap.total - snap.alerts.length} more…</p>}
    </div>
  );
}

// ---------------------------------------------------------------- gates and states

function GateCard({ icon, title, description, children }: { icon: ReactNode; title: string; description?: ReactNode; children?: ReactNode }) {
  return (
    <div className="flex min-h-screen items-center justify-center px-4 py-12">
      <div className="w-full max-w-sm">
        <div className="mb-6 flex items-center justify-center gap-2 text-sm font-semibold text-zinc-200">
          <Logo className="size-7" />
          Opsvorn
        </div>
        <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/70 p-6 shadow-xl shadow-black/10">
          <div className="mb-4 flex size-10 items-center justify-center rounded-lg bg-zinc-800/80 text-zinc-300 [&_svg]:size-5">{icon}</div>
          <h1 className="text-base font-semibold text-zinc-100">{title}</h1>
          {description && <div className="mt-1.5 text-[13px] leading-relaxed text-zinc-400">{description}</div>}
          {children && <div className="mt-5">{children}</div>}
        </div>
        <p className="mt-6 text-center text-[11px] text-zinc-600">Shared with Opsvorn</p>
      </div>
    </div>
  );
}

function CenterSpinner({ label }: { label: string }) {
  return (
    <div className="flex min-h-screen flex-col items-center justify-center gap-3 text-xs text-zinc-500" role="status">
      <Spinner />
      {label}
    </div>
  );
}

const STATE_SCREENS: Record<Exclude<PublicShareState, 'password' | 'invite'>, { icon: LucideIcon; title: string; text: string }> = {
  not_found: { icon: SearchX, title: 'This link does not work', text: 'Check that you copied the whole link, or ask the person who shared the dashboard for a new one.' },
  expired: { icon: Clock, title: 'This link has expired', text: 'Shared links can be set to expire. Ask the person who shared the dashboard for a new link.' },
  revoked: { icon: Ban, title: 'This link was turned off', text: 'Its owner revoked it. Ask them for a new link if you still need the dashboard.' },
  disabled: { icon: EyeOff, title: 'Sharing is turned off', text: 'An administrator turned off this kind of shared link for the organization.' },
};

function StateScreen({ state, message }: { state: Exclude<PublicShareState, 'password' | 'invite'>; message?: string }) {
  const s = STATE_SCREENS[state];
  const Icon = s.icon;
  return <GateCard icon={<Icon />} title={s.title} description={state === 'disabled' && message ? message : s.text} />;
}

function ErrorScreen({ error, onRetry, retrying }: { error: unknown; onRetry: () => void; retrying: boolean }) {
  const limited = error instanceof ApiError && error.status === 429;
  return (
    <GateCard icon={<TriangleAlert />} title={limited ? 'Too many requests' : 'The dashboard did not load'} description={errorMessage(error)}>
      <Button variant="secondary" icon={<RefreshCw />} loading={retrying} onClick={onRetry} className="w-full">
        Try again
      </Button>
    </GateCard>
  );
}

function PasswordGate({ token, onGranted }: { token: string; onGranted: () => void }) {
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!password) return setError('Enter the password');
    setBusy(true);
    setError(null);
    try {
      const r = await publicApi.password(token, password);
      saveAccess(token, r.access);
      onGranted();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };
  return (
    <GateCard icon={<KeyRound />} title="This dashboard is password protected" description="Enter the password you were given with the link.">
      <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-3">
        <Field label="Password" error={error} htmlFor="share-password">
          <Input id="share-password" type="password" autoComplete="current-password" autoFocus value={password} onChange={(e) => setPassword(e.target.value)} />
        </Field>
        <Button type="submit" variant="primary" loading={busy} className="w-full">
          View dashboard
        </Button>
      </form>
    </GateCard>
  );
}

function InviteGate({ token, notice, onGranted }: { token: string; notice: string | null; onGranted: () => void }) {
  const [step, setStep] = useState<'email' | 'code'>('email');
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(notice);
  const [busy, setBusy] = useState(false);

  const sendCode = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) return setError('Enter a valid email address');
    setBusy(true);
    setError(null);
    try {
      await publicApi.email(token, email.trim());
      setStep('code');
      setCode('');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  const verify = async (e: FormEvent) => {
    e.preventDefault();
    const digits = code.replace(/\s+/g, '');
    if (!/^\d{6}$/.test(digits)) return setError('Enter the 6-digit code from the email');
    setBusy(true);
    setError(null);
    try {
      const r = await publicApi.code(token, email.trim(), digits);
      saveAccess(token, r.access);
      onGranted();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };

  if (step === 'code')
    return (
      <GateCard
        icon={<Mail />}
        title="Check your email"
        description={
          <>
            If <span className="font-medium text-zinc-200">{email.trim()}</span> is invited, a 6-digit code and a sign-in link are on their way. They work for 15 minutes.
          </>
        }
      >
        <form onSubmit={(e) => void verify(e)} className="flex flex-col gap-3">
          <Field label="Code" error={error} htmlFor="share-code">
            <Input
              id="share-code"
              inputMode="numeric"
              autoComplete="one-time-code"
              autoFocus
              maxLength={7}
              placeholder="123456"
              mono
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/[^\d ]/g, ''))}
            />
          </Field>
          <Button type="submit" variant="primary" loading={busy} className="w-full">
            Verify and view
          </Button>
          <div className="flex items-center justify-between text-xs">
            <button type="button" className="cursor-pointer text-zinc-400 hover:text-zinc-100" onClick={() => setStep('email')}>
              Use another email
            </button>
            <button type="button" className="cursor-pointer text-zinc-400 hover:text-zinc-100 disabled:opacity-50" disabled={busy} onClick={() => void sendCode()}>
              Send a new code
            </button>
          </div>
        </form>
      </GateCard>
    );

  return (
    <GateCard icon={<Mail />} title="This dashboard is shared with invited people" description="Enter your email address. If it is on the invite list, we email you a code to sign in.">
      <form onSubmit={(e) => void sendCode(e)} className="flex flex-col gap-3">
        <Field label="Email" error={error} htmlFor="share-email">
          <Input id="share-email" type="email" autoComplete="email" autoFocus placeholder="you@example.com" value={email} onChange={(e) => setEmail(e.target.value)} />
        </Field>
        <Button type="submit" variant="primary" loading={busy} className="w-full">
          Email me a code
        </Button>
      </form>
    </GateCard>
  );
}
