// One RUM session: who and what device, then a vertical timeline grouped by view (with vitals),
// holding the actions, errors, resources and long tasks of each view. Resources that started a
// backend trace link to the trace and its logs.
import { formatDuration, formatVital, type RumEvent, type RumSessionDetail, VITAL_KEYS, type VitalKey, vitalRating } from '@shared/rum';
import { clsx } from 'clsx';
import {
  ArrowLeft,
  ArrowLeftRight,
  Bug,
  ChevronRight,
  Eye,
  File,
  Hourglass,
  Logs,
  MousePointerClick,
  TriangleAlert,
  UserRound,
  Waypoints,
  type LucideIcon,
} from 'lucide-react';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { CopyField, DescriptionList, EmptyState, ErrorState, LoadingState, RelativeTime } from '../../components/data';
import { Avatar, Badge, ButtonLink, Card } from '../../components/ui';
import { formatBytes, formatCompact, formatDateTime, titleCase, countOf } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useRumSession } from './api';
import {
  countryFlag,
  countryName,
  DeviceIcon,
  loadingRating,
  pathOf,
  RATING_META,
  RumHeader,
  SOURCE_LABELS,
  StackTrace,
  traceHref,
  traceLogsHref,
  useBackHref,
  useBackState,
  userLabel,
} from './common';
import { PlayReplayButton, ReplayButtonIfRecorded, useRecorded } from './replay/common';

export default function RumSessionDetailPage() {
  const { id } = useParams();
  const [params] = useSearchParams();
  const app = params.get('app') ?? undefined;
  const focus = Number(params.get('event')) || undefined;
  const session = useRumSession(id, app);
  const back = useBackHref('/rum/sessions');
  useDocumentTitle(session.data ? `Session · ${userLabel(session.data.session)}` : 'RUM session');
  return (
    <div>
      <RumHeader tab="sessions" />
      <Link to={back} className="mb-3 inline-flex items-center gap-1 text-xs text-zinc-400 hover:text-zinc-100">
        <ArrowLeft className="size-3.5" /> All sessions
      </Link>
      {session.isLoading ? (
        <LoadingState />
      ) : session.error || !session.data ? (
        <ErrorState error={session.error ?? new Error('Session not found')} onRetry={() => void session.refetch()} />
      ) : (
        <SessionView detail={session.data} focus={focus} />
      )}
    </div>
  );
}

// ------------------------------------------------------------------------------------- model

type Filter = 'action' | 'error' | 'api' | 'asset' | 'long_task';

const FILTERS: Array<{ value: Filter; label: string }> = [
  { value: 'action', label: 'Actions' },
  { value: 'error', label: 'Errors' },
  { value: 'api', label: 'API calls' },
  { value: 'asset', label: 'Assets' },
  { value: 'long_task', label: 'Long tasks' },
];

function filterOf(e: RumEvent): Filter | null {
  if (e.type === 'resource') return e.kind === 'fetch' || e.kind === 'xhr' ? 'api' : 'asset';
  return e.type === 'view' ? null : e.type;
}

interface ViewGroup {
  key: string;
  view: RumEvent | null;
  start: number;
  events: RumEvent[];
}

/** Events grouped under their view, groups and events in time order. */
function groupByView(events: RumEvent[]): ViewGroup[] {
  const groups = new Map<string, ViewGroup>();
  for (const e of events) {
    if (e.type === 'view') {
      const key = e.viewId ?? `view-${e.id}`;
      const g = groups.get(key);
      if (g) {
        g.view = e;
        g.start = Math.min(g.start, Date.parse(e.ts));
      } else groups.set(key, { key, view: e, start: Date.parse(e.ts), events: [] });
    }
  }
  for (const e of events) {
    if (e.type === 'view') continue;
    const key = e.viewId ?? 'no-view';
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { key, view: null, start: Date.parse(e.ts), events: [] }));
    g.events.push(e);
  }
  return [...groups.values()].sort((a, b) => a.start - b.start);
}

/** "+4.2s", "+3:05", "+1:02:03" from the session start. */
function offsetText(ms: number): string {
  const v = Math.max(0, ms);
  if (v < 60_000) return `+${(v / 1000).toFixed(1)}s`;
  const s = Math.floor(v / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const pad = (n: number) => String(n).padStart(2, '0');
  return h ? `+${h}:${pad(m)}:${pad(s % 60)}` : `+${m}:${pad(s % 60)}`;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

// ------------------------------------------------------------------------------------- page

function SessionView({ detail, focus }: { detail: RumSessionDetail; focus?: number }) {
  const { session: s, events, truncated } = detail;
  const start = Date.parse(s.startedAt);
  const groups = useMemo(() => groupByView(events), [events]);
  const counts = useMemo(() => {
    const out: Record<Filter, number> = { action: 0, error: 0, api: 0, asset: 0, long_task: 0 };
    for (const e of events) {
      const f = filterOf(e);
      if (f) out[f]++;
    }
    return out;
  }, [events]);
  const [hidden, setHidden] = useState<Set<Filter>>(() => new Set(counts.asset > 40 ? ['asset'] : []));
  const maxResource = useMemo(() => Math.max(1, ...events.filter((e) => e.type === 'resource').map((e) => e.durationMs ?? 0)), [events]);
  const toggle = (f: Filter) =>
    setHidden((prev) => {
      const next = new Set(prev);
      if (next.has(f)) next.delete(f);
      else next.add(f);
      return next;
    });
  const focused = focus !== undefined ? events.find((e) => e.id === focus) : undefined;
  const focusFilter = focused ? filterOf(focused) : null;
  useEffect(() => {
    // Make sure the event the user came to see is not filtered out.
    if (focusFilter) setHidden((prev) => (prev.has(focusFilter) ? new Set([...prev].filter((f) => f !== focusFilter)) : prev));
  }, [focusFilter]);

  return (
    <div className="flex flex-col gap-4">
      <SessionSummary detail={detail} />
      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_21rem]">
        <Card className="min-w-0">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-800/70 px-4 py-3">
            <div>
              <h3 className="text-[13px] font-semibold text-zinc-100">Timeline</h3>
              <p className="mt-0.5 text-xs text-zinc-500">
                {countOf(groups.filter((g) => g.view).length, 'view')} · times are relative to the session start
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Event types">
              {FILTERS.map((f) => {
                const on = !hidden.has(f.value);
                return (
                  <button
                    key={f.value}
                    type="button"
                    aria-pressed={on}
                    disabled={!counts[f.value]}
                    onClick={() => toggle(f.value)}
                    className={clsx(
                      'focus-ring inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-md border px-2 text-[11px] transition-colors disabled:cursor-default disabled:opacity-40',
                      on ? 'border-zinc-700 bg-zinc-800/70 text-zinc-100' : 'border-zinc-800 text-zinc-500 line-through hover:text-zinc-300',
                    )}
                  >
                    <span className={clsx('size-1.5 rounded-full', EVENT_STYLE[f.value].dot)} />
                    {f.label}
                    <span className="tabular text-zinc-500">{formatCompact(counts[f.value])}</span>
                  </button>
                );
              })}
            </div>
          </div>
          {truncated && (
            <div className="flex items-center gap-2 border-b border-zinc-800/70 bg-amber-500/5 px-4 py-2 text-xs text-amber-200">
              <TriangleAlert className="size-3.5" />
              This session has more events than the timeline shows; only the first {formatCompact(events.length)} are listed.
            </div>
          )}
          {groups.length === 0 ? (
            <EmptyState compact icon={<Eye />} title="No events recorded for this session" />
          ) : (
            <ol className="px-4 py-3">
              {groups.map((g) => (
                <ViewSection key={g.key} group={g} start={start} hidden={hidden} maxResource={maxResource} focus={focus} issues={detail.issues} />
              ))}
            </ol>
          )}
        </Card>
        <SidePanel detail={detail} />
      </div>
    </div>
  );
}

function SessionSummary({ detail }: { detail: RumSessionDetail }) {
  const s = detail.session;
  const known = Boolean(s.user.id || s.user.email || s.user.name);
  const stats: Array<[string, number, string?]> = [
    ['Views', s.viewCount],
    ['Actions', s.actionCount],
    ['Errors', s.errorCount, s.errorCount ? 'text-rose-300' : undefined],
    ['Frustration', s.frustrationCount, s.frustrationCount ? 'text-amber-300' : undefined],
    ['Resources', s.resourceCount],
    ['Long tasks', s.longTaskCount],
  ];
  return (
    <Card className="flex flex-wrap items-center justify-between gap-4 p-4">
      <div className="flex min-w-0 items-center gap-3">
        <Avatar name={known ? userLabel(s) : '?'} size="lg" className={clsx(!known && 'opacity-50')} />
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className={clsx('truncate text-base font-semibold', known ? 'text-zinc-50' : 'text-zinc-300 italic')}>{userLabel(s)}</h2>
            {s.active ? (
              <Badge tone="emerald" title="Events arrived in the last 15 minutes">
                <span className="size-1.5 animate-pulse rounded-full bg-emerald-400" />
                Live
              </Badge>
            ) : (
              <Badge tone="slate">Ended</Badge>
            )}
            {s.synthetic && (
              <Badge tone="violet" title="Recorded by a synthetic browser check">
                Synthetic
              </Badge>
            )}
          </div>
          <p className="mt-0.5 text-xs text-zinc-500">
            {formatDateTime(s.startedAt, { weekday: 'short', second: '2-digit' })} · {formatDuration(s.durationMs)} · {s.appName}
            {s.version ? ` ${s.version}` : ''}
          </p>
        </div>
      </div>
      <dl className="flex flex-wrap gap-x-6 gap-y-2">
        {stats.map(([label, n, tone]) => (
          <div key={label}>
            <dt className="text-[11px] text-zinc-500">{label}</dt>
            <dd className={clsx('tabular text-base font-semibold', tone ?? 'text-zinc-100')}>{formatCompact(n)}</dd>
          </div>
        ))}
      </dl>
      <ReplayButtonIfRecorded sessionId={s.id} appId={s.appId} size="sm" variant="primary" />
    </Card>
  );
}

// ------------------------------------------------------------------------------------- timeline

const EVENT_STYLE: Record<Filter | 'view', { icon: LucideIcon; ring: string; dot: string }> = {
  view: { icon: Eye, ring: 'border-accent-500/40 bg-accent-500/15 text-accent-200', dot: 'bg-accent-400' },
  action: { icon: MousePointerClick, ring: 'border-violet-500/30 bg-violet-500/10 text-violet-300', dot: 'bg-violet-400' },
  error: { icon: Bug, ring: 'border-rose-500/40 bg-rose-500/10 text-rose-300', dot: 'bg-rose-400' },
  api: { icon: ArrowLeftRight, ring: 'border-sky-500/30 bg-sky-500/10 text-sky-300', dot: 'bg-sky-400' },
  asset: { icon: File, ring: 'border-zinc-700 bg-zinc-800/60 text-zinc-400', dot: 'bg-zinc-500' },
  long_task: { icon: Hourglass, ring: 'border-amber-500/30 bg-amber-500/10 text-amber-300', dot: 'bg-amber-400' },
};

function ViewSection({
  group,
  start,
  hidden,
  maxResource,
  focus,
  issues,
}: {
  group: ViewGroup;
  start: number;
  hidden: Set<Filter>;
  maxResource: number;
  focus?: number;
  issues: Record<string, string>;
}) {
  const visible = group.events.filter((e) => {
    const f = filterOf(e);
    return f !== null && !hidden.has(f);
  });
  const v = group.view;
  const errors = group.events.filter((e) => e.type === 'error').length;
  return (
    <li className="relative pb-2">
      <div className="flex items-start gap-3">
        <TimelineIcon kind="view" big />
        <div className="min-w-0 flex-1 rounded-lg border border-zinc-800 bg-zinc-900/60 px-3 py-2.5">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="tabular w-16 shrink-0 font-mono text-[11px] text-zinc-500">{offsetText(group.start - start)}</span>
            <span className="min-w-0 truncate font-mono text-[13px] font-semibold text-zinc-50" title={v?.url ?? undefined}>
              {v ? (v.route ?? pathOf(v.url) ?? '/') : 'Events outside a recorded view'}
            </span>
            {v?.kind && <Badge tone={v.kind === 'initial_load' ? 'accent' : 'neutral'}>{v.kind === 'initial_load' ? 'Page load' : 'Route change'}</Badge>}
            {errors > 0 && <Badge tone="rose">{errors === 1 ? '1 error' : `${errors} errors`}</Badge>}
            {v?.durationMs !== null && v?.durationMs !== undefined && <span className="ml-auto text-[11px] text-zinc-500">{formatDuration(v.durationMs)} on view</span>}
            {v?.viewId && (
              <ReplayButtonIfRecorded sessionId={v.sessionId} appId={v.appId} viewId={v.viewId} variant="ghost">
                Play view
              </ReplayButtonIfRecorded>
            )}
          </div>
          {v && (
            <>
              <div className="mt-0.5 truncate pl-[4.5rem] text-[11px] text-zinc-500 max-sm:pl-0" title={v.url ?? undefined}>
                {v.url}
              </div>
              <VitalChips vitals={v.vitals} className="mt-2 pl-[4.5rem] max-sm:pl-0" />
            </>
          )}
        </div>
      </div>
      {visible.length > 0 && (
        <ol className="mt-1 ml-[0.875rem] border-l border-zinc-800 pl-[1.375rem]">
          {visible.map((e) => (
            <EventRow key={e.id} e={e} start={start} maxResource={maxResource} focused={e.id === focus} issueId={e.fingerprint ? issues[e.fingerprint] : undefined} />
          ))}
        </ol>
      )}
    </li>
  );
}

function TimelineIcon({ kind, big }: { kind: Filter | 'view'; big?: boolean }) {
  const style = EVENT_STYLE[kind];
  const Icon = style.icon;
  return (
    <span className={clsx('relative z-10 flex shrink-0 items-center justify-center rounded-full border', style.ring, big ? 'mt-1.5 size-7' : 'size-6')}>
      <Icon className={big ? 'size-3.5' : 'size-3'} />
    </span>
  );
}

function VitalChips({ vitals, className }: { vitals: RumEvent['vitals']; className?: string }) {
  const items: ReactNode[] = [];
  if (vitals.loading !== undefined) {
    const r = loadingRating(vitals.loading);
    items.push(<Chip key="loading" label="Loading" value={formatDuration(vitals.loading)} tone={r ? RATING_META[r].text : 'text-zinc-200'} />);
  }
  for (const k of VITAL_KEYS) {
    const value = vitals[k];
    if (value === undefined) continue;
    items.push(<VitalChip key={k} k={k} value={value} />);
  }
  if (!items.length) return null;
  return <div className={clsx('flex flex-wrap gap-1.5', className)}>{items}</div>;
}

function VitalChip({ k, value }: { k: VitalKey; value: number }) {
  const rating = vitalRating(k, value);
  return <Chip label={k.toUpperCase()} value={formatVital(k, value)} tone={rating ? RATING_META[rating].text : 'text-zinc-200'} />;
}

function Chip({ label, value, tone }: { label: string; value: string; tone: string }) {
  return (
    <span className="inline-flex h-5 items-center gap-1 rounded border border-zinc-800 bg-zinc-950/60 px-1.5 text-[11px]">
      <span className="text-zinc-500">{label}</span>
      <span className={clsx('tabular font-medium', tone)}>{value}</span>
    </span>
  );
}

function EventRow({ e, start, maxResource, focused, issueId }: { e: RumEvent; start: number; maxResource: number; focused: boolean; issueId?: string }) {
  const [open, setOpen] = useState(focused);
  const ref = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (!focused) return;
    setOpen(true);
    ref.current?.scrollIntoView({ block: 'center' });
  }, [focused]);
  const kind = filterOf(e) ?? 'asset';
  const t = Date.parse(e.ts);
  return (
    <li ref={ref} className="relative -ml-[2.125rem] py-0.5">
      <div className={clsx('rounded-lg transition-colors', focused && 'ring-1 ring-accent-500/50', open && 'bg-zinc-900/50')}>
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
          className="focus-ring flex w-full cursor-pointer items-center gap-3 rounded-lg py-1 pr-2 text-left hover:bg-zinc-900/60 max-sm:gap-2"
        >
          <TimelineIcon kind={kind} />
          <span className="tabular w-16 shrink-0 font-mono text-[11px] text-zinc-500 max-sm:w-11" title={formatDateTime(t, { second: '2-digit' })}>
            {offsetText(t - start)}
          </span>
          <span className="min-w-0 flex-1">
            <EventTitle e={e} />
          </span>
          <EventMeta e={e} maxResource={maxResource} />
          <ChevronRight className={clsx('size-3.5 shrink-0 text-zinc-600 transition-transform', open && 'rotate-90')} />
        </button>
        {open && (
          <div className="pt-1 pr-3 pb-3 pl-[7rem] max-sm:pl-3">
            <EventDetail e={e} issueId={issueId} />
          </div>
        )}
      </div>
    </li>
  );
}

const FRUSTRATION_LABEL: Record<string, string> = { rage_click: 'Rage click', error_click: 'Error click' };

function EventTitle({ e }: { e: RumEvent }) {
  if (e.type === 'action') {
    const frustrations = (e.frustration ?? '').split(',').filter(Boolean);
    const count = typeof e.attributes.count === 'number' ? e.attributes.count : 0;
    return (
      <span className="flex min-w-0 items-center gap-1.5 text-[13px] max-sm:flex-wrap">
        <span className="shrink-0 text-zinc-500">{e.kind === 'custom' ? 'Action' : 'Click on'}</span>
        <span className="truncate text-zinc-100">{e.name || str(e.attributes.target) || 'element'}</span>
        {count > 1 && <span className="shrink-0 text-[11px] text-zinc-500">×{count}</span>}
        {frustrations.map((f) => (
          <Badge key={f} tone="amber" className="shrink-0">
            {FRUSTRATION_LABEL[f] ?? titleCase(f)}
          </Badge>
        ))}
      </span>
    );
  }
  if (e.type === 'error') {
    return (
      <span className="flex min-w-0 items-center gap-1.5 text-[13px]">
        <span className="shrink-0 font-mono text-xs font-semibold text-rose-300">{str(e.attributes.type) ?? 'Error'}</span>
        <span className="truncate text-zinc-100">{e.name || '(no message)'}</span>
        <Badge tone="neutral" className="shrink-0 max-sm:hidden">
          {SOURCE_LABELS[e.kind ?? ''] ?? e.kind ?? 'source'}
        </Badge>
      </span>
    );
  }
  if (e.type === 'resource') {
    const method = str(e.attributes.method);
    const api = e.kind === 'fetch' || e.kind === 'xhr';
    return (
      <span className="flex min-w-0 items-center gap-1.5 text-[13px]">
        {api && method && <span className="shrink-0 font-mono text-[11px] font-semibold text-sky-300">{method}</span>}
        <span className="truncate font-mono text-xs text-zinc-200" title={e.url ?? undefined}>
          {api ? (pathOf(e.url) ?? e.name) : (e.path ?? e.name)}
        </span>
        {!api && (
          <Badge tone="neutral" className="shrink-0">
            {e.kind}
          </Badge>
        )}
        {e.host && <span className="shrink-0 truncate text-[11px] text-zinc-600 max-md:hidden">{e.host}</span>}
      </span>
    );
  }
  return <span className="text-[13px] text-zinc-200">Long task blocked the main thread</span>;
}

function EventMeta({ e, maxResource }: { e: RumEvent; maxResource: number }) {
  if (e.type === 'resource') {
    const failed = e.status !== null && (e.status >= 400 || e.status === 0);
    return (
      <span className="flex shrink-0 items-center gap-2.5">
        {e.traceId && (
          <span title="Linked to a backend trace" className="text-accent-300 max-sm:hidden">
            <Waypoints className="size-3.5" />
          </span>
        )}
        {e.status !== null && <span className={clsx('tabular w-8 text-right font-mono text-[11px]', failed ? 'font-semibold text-rose-300' : 'text-zinc-500')}>{e.status || 'ERR'}</span>}
        <span className="relative hidden h-1.5 w-20 overflow-hidden rounded-full bg-zinc-800 sm:block" aria-hidden>
          <span className={clsx('absolute inset-y-0 left-0 rounded-full', failed ? 'bg-rose-400/80' : 'bg-sky-400/70')} style={{ width: `${Math.max(3, ((e.durationMs ?? 0) / maxResource) * 100)}%` }} />
        </span>
        <span className="tabular w-16 text-right text-[11px] text-zinc-300 max-sm:w-12">{formatDuration(e.durationMs)}</span>
      </span>
    );
  }
  if (e.type === 'long_task') return <span className="tabular shrink-0 text-[11px] text-amber-300">{formatDuration(e.durationMs)}</span>;
  return null;
}

function EventDetail({ e, issueId }: { e: RumEvent; issueId?: string }) {
  const here = useBackState();
  const t = Date.parse(e.ts);
  const replayApp = useRecorded([e.sessionId], e.appId)(e.sessionId);
  const time: [ReactNode, ReactNode] = ['Time', formatDateTime(t, { second: '2-digit', fractionalSecondDigits: 3 } as Intl.DateTimeFormatOptions)];
  const extra = Object.entries(e.attributes).filter(([k]) => !HIDDEN_ATTRS.has(k));
  if (e.type === 'error') {
    const stack = str(e.attributes.stack);
    const resource = obj(e.attributes.resource);
    return (
      <div className="flex flex-col gap-3">
        {stack && <StackTrace stack={stack} />}
        <DescriptionList
          className="text-xs"
          items={[
            time,
            ['Message', <span className="break-words">{e.name}</span>],
            str(e.attributes.culprit) && ['Culprit', <span className="font-mono">{str(e.attributes.culprit)}</span>],
            str(e.attributes.handling) && ['Handling', titleCase(str(e.attributes.handling)!)],
            resource && [
              'Request',
              <span className="font-mono break-all">
                {str(resource.method) ?? 'GET'} {str(resource.url)} → {typeof resource.status === 'number' && resource.status ? resource.status : 'failed'}
              </span>,
            ],
            e.traceId && ['Trace id', <span className="font-mono break-all">{e.traceId}</span>],
            ...extra.map(([k, v]): [ReactNode, ReactNode] => [k, attrText(v)]),
          ]}
        />
        {(issueId || e.traceId || replayApp) && (
          <div className="flex flex-wrap gap-2">
            {replayApp && (
              <PlayReplayButton sessionId={e.sessionId} appId={replayApp} at={t - 5000}>
                Replay this moment
              </PlayReplayButton>
            )}
            {issueId && (
              <ButtonLink to={`/rum/errors/${encodeURIComponent(issueId)}?t=${presetCovering(t)}`} state={here} size="xs" variant="secondary" icon={<Bug />}>
                Open error issue
              </ButtonLink>
            )}
            {e.traceId && <TraceLinks traceId={e.traceId} spanId={e.attributes.spanId} t={t} />}
          </div>
        )}
      </div>
    );
  }
  if (e.type === 'resource') {
    return (
      <div className="flex flex-col gap-3">
        <DescriptionList
          className="text-xs"
          items={[
            time,
            ['URL', <span className="font-mono break-all">{e.url}</span>],
            ['Type', e.kind],
            e.status !== null && ['Status', e.status || 'Failed (network error or blocked)'],
            ['Duration', formatDuration(e.durationMs)],
            e.sizeBytes !== null && ['Size', formatBytes(e.sizeBytes)],
            e.traceId && ['Trace id', <span className="font-mono break-all">{e.traceId}</span>],
            ...extra.map(([k, v]): [ReactNode, ReactNode] => [k, attrText(v)]),
          ]}
        />
        {e.traceId && (
          <div className="flex flex-wrap gap-2">
            <TraceLinks traceId={e.traceId} spanId={e.attributes.spanId} t={t} />
          </div>
        )}
      </div>
    );
  }
  if (e.type === 'action') {
    return (
      <DescriptionList
        className="text-xs"
        items={[
          time,
          ['Name', e.name],
          str(e.attributes.target) && ['Target', <span className="font-mono break-all">{str(e.attributes.target)}</span>],
          e.frustration && ['Frustration', e.frustration.split(',').map((f) => FRUSTRATION_LABEL[f] ?? f).join(', ')],
          ...extra.map(([k, v]): [ReactNode, ReactNode] => [k, attrText(v)]),
        ]}
      />
    );
  }
  return (
    <DescriptionList
      className="text-xs"
      items={[time, ['Duration', formatDuration(e.durationMs)], ['Why it matters', 'Tasks over 50 ms block input handling and delay rendering; they are the usual cause of poor INP.']]}
    />
  );
}

/** The smallest relative time range that still includes `ts`. */
function TraceLinks({ traceId, spanId, t }: { traceId: string; spanId: unknown; t: number }) {
  return (
    <>
      <ButtonLink to={traceHref(traceId, spanId)} size="xs" variant="secondary" icon={<Waypoints />}>
        View trace
      </ButtonLink>
      <ButtonLink to={traceLogsHref(traceId, t)} size="xs" variant="secondary" icon={<Logs />}>
        View logs
      </ButtonLink>
    </>
  );
}

function presetCovering(ts: number): string {
  const age = Date.now() - ts;
  return age < 86_400_000 ? '1d' : age < 2 * 86_400_000 ? '2d' : age < 7 * 86_400_000 ? '7d' : '30d';
}

const HIDDEN_ATTRS = new Set(['stack', 'type', 'culprit', 'handling', 'resource', 'target', 'count', 'method', 'spanId', 'pageUrl', 'referrer']);

function attrText(v: unknown): ReactNode {
  if (v === null || v === undefined) return <span className="text-zinc-500">null</span>;
  if (typeof v === 'object') return <span className="font-mono break-all">{JSON.stringify(v)}</span>;
  return String(v);
}

// ------------------------------------------------------------------------------------- side panel

function SidePanel({ detail }: { detail: RumSessionDetail }) {
  const s = detail.session;
  const context = Object.entries(s.context ?? {});
  return (
    <div className="flex min-w-0 flex-col gap-4 xl:sticky xl:top-4 xl:self-start">
      <Panel title="User" icon={<UserRound />}>
        {s.user.id || s.user.email || s.user.name ? (
          <DescriptionList
            className="text-xs"
            items={[s.user.name && ['Name', s.user.name], s.user.email && ['Email', s.user.email], s.user.id && ['User id', <span className="font-mono break-all">{s.user.id}</span>]]}
          />
        ) : (
          <p className="text-xs text-zinc-500">
            Anonymous. Call <code className="font-mono text-zinc-300">OpsvornRum.setUser()</code> after sign-in to identify users.
          </p>
        )}
      </Panel>
      <Panel title="Device">
        <DescriptionList
          className="text-xs"
          items={[
            ['Browser', [s.browser, s.browserVersion].filter(Boolean).join(' ') || '—'],
            ['OS', [s.os, s.osVersion].filter(Boolean).join(' ') || '—'],
            [
              'Device',
              <span className="inline-flex items-center gap-1.5">
                <DeviceIcon device={s.device} />
                {s.device ? titleCase(s.device) : '—'}
              </span>,
            ],
            ['Country', s.country ? `${countryFlag(s.country)} ${countryName(s.country)}` : '—'],
          ]}
        />
      </Panel>
      <Panel title="Session">
        <DescriptionList
          className="text-xs"
          items={[
            ['Id', <CopyField value={s.id} />],
            [
              'Application',
              <Link to={`/rum/apps?id=${encodeURIComponent(s.appId)}`} className="text-accent-300 hover:text-accent-200">
                {s.appName}
              </Link>,
            ],
            s.service && ['Service', <span className="font-mono">{s.service}</span>],
            s.env && ['Environment', s.env],
            s.version && ['Version', s.version],
            ['Started', formatDateTime(s.startedAt, { second: '2-digit', year: 'numeric' })],
            ['Last activity', <RelativeTime value={s.lastSeenAt} />],
            s.firstUrl && ['Entry page', <span className="font-mono break-all">{s.firstUrl}</span>],
            s.lastUrl && s.lastUrl !== s.firstUrl && ['Exit page', <span className="font-mono break-all">{s.lastUrl}</span>],
          ]}
        />
      </Panel>
      {context.length > 0 && (
        <Panel title="Context">
          <DescriptionList className="text-xs" items={context.map(([k, v]): [ReactNode, ReactNode] => [<span className="font-mono">{k}</span>, attrText(v)])} />
        </Panel>
      )}
    </div>
  );
}

function Panel({ title, icon, children }: { title: string; icon?: ReactNode; children: ReactNode }) {
  return (
    <Card>
      <div className="flex items-center gap-2 border-b border-zinc-800/70 px-4 py-2.5">
        {icon && <span className="text-zinc-500 [&_svg]:size-3.5">{icon}</span>}
        <h3 className="text-[13px] font-semibold text-zinc-100">{title}</h3>
      </div>
      <div className="p-4">{children}</div>
    </Card>
  );
}
