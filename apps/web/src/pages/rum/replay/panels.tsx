// The player's side panel: the session's events (RUM events plus what only the recording knows,
// such as dead clicks), console output, network requests with their backend traces, and a DOM
// inspector for the rendered page. Rows follow the playhead; clicking one seeks to it.
import type { ReplayTimeline } from '@shared/replay-player';
import { formatDuration, type RumEvent, type RumSessionDetail } from '@shared/rum';
import { clsx } from 'clsx';
import {
  ArrowLeftRight,
  Bug,
  ChevronRight,
  CircleX,
  Crosshair,
  Eye,
  EyeOff,
  Hourglass,
  Keyboard,
  ListTree,
  MousePointerClick,
  MousePointerBan,
  PanelsTopLeft,
  SquareTerminal,
  TriangleAlert,
  Waypoints,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { memo, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CopyButton, DescriptionList, EmptyState, Tabs } from '../../../components/data';
import { SegmentedControl } from '../../../components/form';
import { Badge, Button, ButtonLink } from '../../../components/ui';
import { formatBytes, titleCase } from '../../../lib/format';
import { pathOf, SOURCE_LABELS, useBackState } from '../common';
import { offsetText, presetCovering, TraceLinks } from './common';
import type { PlayerController, PlayerSnapshot } from './engine';
import { describe } from './Stage';

export type PanelTab = 'events' | 'console' | 'network' | 'inspect';

type RowKind = 'view' | 'action' | 'frustration' | 'error' | 'long_task' | 'dead' | 'rage' | 'input' | 'hidden' | 'visible' | 'tab';

export interface PanelRow {
  key: string;
  t: number;
  kind: RowKind;
  title: string;
  detail?: string | null;
  badges?: Array<{ tone: 'amber' | 'rose' | 'neutral' | 'accent' | 'orange'; text: string }>;
  event?: RumEvent;
  issueId?: string;
}

const ROW_STYLE: Record<RowKind, { icon: LucideIcon; color: string }> = {
  view: { icon: Eye, color: 'text-accent-300 bg-accent-500/15 border-accent-500/30' },
  action: { icon: MousePointerClick, color: 'text-violet-300 bg-violet-500/10 border-violet-500/25' },
  frustration: { icon: Zap, color: 'text-orange-300 bg-orange-500/10 border-orange-500/30' },
  rage: { icon: Zap, color: 'text-orange-300 bg-orange-500/10 border-orange-500/30' },
  dead: { icon: MousePointerBan, color: 'text-amber-300 bg-amber-500/10 border-amber-500/30' },
  error: { icon: Bug, color: 'text-rose-300 bg-rose-500/10 border-rose-500/30' },
  long_task: { icon: Hourglass, color: 'text-amber-300 bg-amber-500/10 border-amber-500/25' },
  input: { icon: Keyboard, color: 'text-zinc-300 bg-zinc-800/70 border-zinc-700' },
  hidden: { icon: EyeOff, color: 'text-zinc-400 bg-zinc-800/70 border-zinc-700' },
  visible: { icon: Eye, color: 'text-zinc-400 bg-zinc-800/70 border-zinc-700' },
  tab: { icon: PanelsTopLeft, color: 'text-sky-300 bg-sky-500/10 border-sky-500/25' },
};

const FRUSTRATION_LABEL: Record<string, string> = { rage_click: 'Rage click', error_click: 'Error click' };
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const attributeSummary = (attrs: Record<string, unknown>): string | null =>
  Object.entries(attrs)
    .filter(([, v]) => v !== null && v !== undefined && typeof v !== 'object')
    .slice(0, 4)
    .map(([k, v]) => `${k}: ${String(v)}`)
    .join(' · ') || null;

/** The rows of the Events tab, in time order. */
export function buildEventRows(tl: ReplayTimeline | null, rum: RumSessionDetail | null): PanelRow[] {
  const rows: PanelRow[] = [];
  const rumRages: number[] = [];
  if (rum) {
    for (const e of rum.events) {
      const t = Date.parse(e.ts);
      if (e.type === 'view') {
        rows.push({
          key: `rum-${e.id}`,
          t,
          kind: 'view',
          title: e.route ?? pathOf(e.url) ?? '/',
          detail: e.url,
          badges: [{ tone: 'accent', text: e.kind === 'initial_load' ? 'Page load' : 'Route change' }],
          event: e,
        });
      } else if (e.type === 'action') {
        const frustrations = (e.frustration ?? '').split(',').filter(Boolean);
        if (frustrations.includes('rage_click')) rumRages.push(t);
        const count = typeof e.attributes.count === 'number' && e.attributes.count > 1 ? ` ×${e.attributes.count}` : '';
        rows.push({
          key: `rum-${e.id}`,
          t,
          kind: frustrations.length ? 'frustration' : 'action',
          title: `${e.kind === 'custom' ? 'Action' : 'Click on'} ${e.name || str(e.attributes.target) || 'element'}${count}`,
          detail: e.kind === 'custom' ? attributeSummary(e.attributes) : str(e.attributes.target),
          badges: frustrations.map((f) => ({ tone: 'orange' as const, text: FRUSTRATION_LABEL[f] ?? titleCase(f) })),
          event: e,
        });
      } else if (e.type === 'error') {
        rows.push({
          key: `rum-${e.id}`,
          t,
          kind: 'error',
          title: `${str(e.attributes.type) ?? 'Error'}: ${e.name || '(no message)'}`,
          detail: SOURCE_LABELS[e.kind ?? ''] ?? e.kind,
          event: e,
          issueId: e.fingerprint ? rum.issues[e.fingerprint] : undefined,
        });
      } else if (e.type === 'long_task') {
        rows.push({ key: `rum-${e.id}`, t, kind: 'long_task', title: `Long task · ${formatDuration(e.durationMs)}`, detail: 'Blocked the main thread', event: e });
      }
    }
  }
  if (tl) {
    const typed = new Map<number, number>();
    tl.events.forEach((e, i) => {
      const key = `rp-${i}`;
      const label = e.label || 'element';
      if (e.kind === 'dead') rows.push({ key, t: e.t, kind: 'dead', title: `Dead click on ${label}`, detail: 'The page did not react', badges: [{ tone: 'amber', text: 'Dead click' }] });
      else if (e.kind === 'rage') {
        if (!rumRages.some((r) => Math.abs(r - e.t) < 2000)) rows.push({ key, t: e.t, kind: 'rage', title: `Rage click on ${label}`, badges: [{ tone: 'orange', text: 'Rage click' }] });
      } else if (e.kind === 'hidden') rows.push({ key, t: e.t, kind: 'hidden', title: 'Tab hidden', detail: 'The user switched away' });
      else if (e.kind === 'visible') rows.push({ key, t: e.t, kind: 'visible', title: 'Tab visible again' });
      else if (e.kind === 'tab') rows.push({ key, t: e.t, kind: 'tab', title: 'Switched to another tab', detail: e.label ?? null });
      else if (!rum && e.kind === 'click') rows.push({ key, t: e.t, kind: 'action', title: `Click on ${label}` });
      else if (!rum && e.kind === 'view') rows.push({ key, t: e.t, kind: 'view', title: pathOf(e.label) ?? e.label ?? 'View', detail: e.label ?? null });
      else if (!rum && e.kind === 'input' && e.id !== undefined) {
        const last = typed.get(e.id);
        typed.set(e.id, e.t);
        if (last === undefined || e.t - last > 5000) rows.push({ key, t: e.t, kind: 'input', title: `Typed in ${label}` });
      }
    });
  }
  return rows.sort((a, b) => a.t - b.t || (a.kind === 'view' ? -1 : b.kind === 'view' ? 1 : 0));
}

/** Index of the last row at or before `t`. */
function currentIndex(rows: Array<{ t: number }>, t: number): number {
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid]!.t <= t + 50) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

export function ReplayPanels({
  c,
  snap,
  tl,
  rum,
  rows,
  tab,
  onTab,
  className,
}: {
  c: PlayerController;
  snap: PlayerSnapshot;
  tl: ReplayTimeline | null;
  rum: RumSessionDetail | null;
  rows: PanelRow[];
  tab: PanelTab;
  onTab: (t: PanelTab) => void;
  className?: string;
}) {
  const start = tl?.start ?? 0;
  const requests = useMemo(() => (rum?.events ?? []).filter((e) => e.type === 'resource'), [rum]);
  const logs = tl?.logs ?? [];
  const seek = useCallback((t: number) => c.seek(t - 1000), [c]);
  return (
    <div className={clsx('flex min-h-0 flex-col overflow-hidden rounded-xl border border-zinc-800 bg-zinc-900/40', className)}>
      <Tabs<PanelTab>
        className="shrink-0 px-2"
        value={tab}
        onChange={(v) => {
          onTab(v);
          if (v !== 'inspect' && c.picking) c.setPicking(false);
        }}
        tabs={[
          { value: 'events', label: 'Events', count: rows.length, icon: <ListTree /> },
          { value: 'console', label: 'Console', count: logs.length, icon: <SquareTerminal /> },
          { value: 'network', label: 'Network', count: requests.length, icon: <ArrowLeftRight /> },
          { value: 'inspect', label: 'Inspect', icon: <Crosshair /> },
        ]}
      />
      <div className="min-h-0 flex-1">
        {tab === 'events' && <EventsPanel rows={rows} t={snap.t} playing={snap.playing} start={start} onSeek={seek} hasRum={Boolean(rum)} />}
        {tab === 'console' && <ConsolePanel logs={logs} t={snap.t} start={start} onSeek={seek} />}
        {tab === 'network' && <NetworkPanel requests={requests} t={snap.t} start={start} onSeek={seek} hasRum={Boolean(rum)} />}
        {tab === 'inspect' && <InspectPanel c={c} snap={snap} />}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------------------------- events

type EventFilter = 'all' | 'errors' | 'frustration';

function EventsPanel({ rows, t, playing, start, onSeek, hasRum }: { rows: PanelRow[]; t: number; playing: boolean; start: number; onSeek: (t: number) => void; hasRum: boolean }) {
  const [filter, setFilter] = useState<EventFilter>('all');
  const shown = useMemo(
    () =>
      filter === 'all'
        ? rows
        : rows.filter((r) => (filter === 'errors' ? r.kind === 'error' : r.kind === 'frustration' || r.kind === 'rage' || r.kind === 'dead')),
    [rows, filter],
  );
  const current = currentIndex(shown, t);
  const list = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState<string | null>(null);

  useEffect(() => {
    if (!playing || current < 0) return;
    const el = list.current?.querySelector<HTMLElement>(`[data-row="${current}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [current, playing]);

  return (
    <div className="flex h-full flex-col">
      <div className="flex shrink-0 items-center justify-between gap-2 px-3 py-2">
        <SegmentedControl<EventFilter>
          size="sm"
          value={filter}
          onChange={setFilter}
          options={[
            { value: 'all', label: 'All' },
            { value: 'errors', label: 'Errors', count: rows.filter((r) => r.kind === 'error').length },
            { value: 'frustration', label: 'Frustration', count: rows.filter((r) => r.kind === 'frustration' || r.kind === 'rage' || r.kind === 'dead').length },
          ]}
        />
        {!hasRum && <span className="text-[11px] text-zinc-500">From the recording only</span>}
      </div>
      <div ref={list} className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-2">
        {shown.length === 0 ? (
          <EmptyState compact title={filter === 'all' ? 'No events yet' : 'Nothing here'} description={filter === 'all' ? 'Events appear as the session is recorded.' : 'No matching events in this session.'} />
        ) : (
          shown.map((r, i) => (
            <EventRowView
              key={r.key}
              index={i}
              row={r}
              start={start}
              state={i === current ? 'current' : i < current ? 'past' : 'future'}
              open={open === r.key}
              onToggle={setOpen}
              onSeek={onSeek}
            />
          ))
        )}
      </div>
    </div>
  );
}

const EventRowView = memo(function EventRowView({
  row,
  index,
  start,
  state,
  open,
  onToggle,
  onSeek,
}: {
  row: PanelRow;
  index: number;
  start: number;
  state: 'past' | 'current' | 'future';
  open: boolean;
  onToggle: (key: string | null) => void;
  onSeek: (t: number) => void;
}) {
  const style = ROW_STYLE[row.kind];
  const Icon = style.icon;
  const expandable = row.kind === 'error' || Boolean(row.event?.traceId);
  return (
    <div data-row={index} className={clsx('rounded-lg', state === 'current' && 'bg-accent-500/10 ring-1 ring-accent-500/40 ring-inset', open && state !== 'current' && 'bg-zinc-900/70')}>
      <div className="flex items-start gap-1">
        <button
          type="button"
          onClick={() => onSeek(row.t)}
          title="Play from here"
          className={clsx('focus-ring flex min-w-0 flex-1 cursor-pointer items-start gap-2.5 rounded-lg px-1.5 py-1.5 text-left hover:bg-zinc-800/50', state === 'future' && 'opacity-55')}
        >
          <span className="tabular mt-0.5 w-12 shrink-0 font-mono text-[10.5px] text-zinc-500">{offsetText(row.t - start)}</span>
          <span className={clsx('mt-px flex size-5 shrink-0 items-center justify-center rounded-full border [&_svg]:size-2.5', style.color)}>
            <Icon />
          </span>
          <span className="min-w-0 flex-1">
            <span className={clsx('block truncate text-[12.5px]', row.kind === 'error' ? 'text-rose-200' : row.kind === 'view' ? 'font-mono font-medium text-zinc-50' : 'text-zinc-200')}>
              {row.title}
            </span>
            {Boolean(row.detail || row.badges?.length) && (
              <span className="mt-0.5 flex min-w-0 items-center gap-1.5">
                {row.badges?.map((b) => (
                  <Badge key={b.text} tone={b.tone}>
                    {b.text}
                  </Badge>
                ))}
                {row.detail && <span className="truncate text-[11px] text-zinc-500">{row.detail}</span>}
              </span>
            )}
          </span>
        </button>
        {expandable && (
          <button
            type="button"
            aria-label={open ? 'Hide details' : 'Show details'}
            aria-expanded={open}
            onClick={() => onToggle(open ? null : row.key)}
            className="focus-ring mt-1 mr-1 flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
          >
            <ChevronRight className={clsx('size-3.5 transition-transform', open && 'rotate-90')} />
          </button>
        )}
      </div>
      {open && row.event && <RowDetail row={row} event={row.event} />}
    </div>
  );
});

function RowDetail({ row, event: e }: { row: PanelRow; event: RumEvent }) {
  const here = useBackState();
  const t = Date.parse(e.ts);
  const stack = str(e.attributes.stack);
  return (
    <div className="flex flex-col gap-2 px-2 pt-0.5 pb-2.5 pl-[4.6rem]">
      {row.kind === 'error' && <p className="text-xs break-words text-zinc-300">{e.name}</p>}
      {stack && <pre className="max-h-40 overflow-auto rounded-md bg-zinc-950/80 p-2 font-mono text-[10.5px] leading-relaxed text-zinc-400">{stack}</pre>}
      <div className="flex flex-wrap gap-1.5">
        {row.issueId && (
          <ButtonLink to={`/rum/errors/${encodeURIComponent(row.issueId)}?t=${presetCovering(t)}`} state={here} size="xs" variant="secondary" icon={<Bug />}>
            Error issue
          </ButtonLink>
        )}
        {e.traceId && <TraceLinks traceId={e.traceId} spanId={e.attributes.spanId} t={t} />}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------------------------- console

function ConsolePanel({ logs, t, start, onSeek }: { logs: ReplayTimeline['logs']; t: number; start: number; onSeek: (t: number) => void }) {
  const current = currentIndex(logs, t);
  if (!logs.length)
    return <EmptyState compact icon={<SquareTerminal />} title="No console output" description="console.warn and console.error calls made during the session appear here." className="mt-6" />;
  return (
    <div className="h-full overflow-y-auto py-1 font-mono text-[11px]">
      {logs.map((l, i) => {
        const Icon = l.level === 'error' ? CircleX : TriangleAlert;
        return (
          <button
            key={`${l.t}-${i}`}
            type="button"
            onClick={() => onSeek(l.t)}
            className={clsx(
              'focus-ring flex w-full cursor-pointer items-start gap-2 border-b px-3 py-1.5 text-left hover:brightness-125',
              l.level === 'error' ? 'border-rose-500/10 bg-rose-500/[0.06] text-rose-200' : 'border-amber-500/10 bg-amber-500/[0.05] text-amber-100',
              i > current && 'opacity-55',
              i === current && 'ring-1 ring-accent-500/50 ring-inset',
            )}
          >
            <Icon className={clsx('mt-px size-3.5 shrink-0', l.level === 'error' ? 'text-rose-400' : 'text-amber-400')} />
            <span className="line-clamp-4 min-w-0 flex-1 break-words whitespace-pre-wrap">{l.message}</span>
            <span className="tabular shrink-0 text-[10px] text-zinc-500">{offsetText(l.t - start)}</span>
          </button>
        );
      })}
    </div>
  );
}

// ------------------------------------------------------------------------------------- network

type NetFilter = 'all' | 'api' | 'failed';

const isApi = (e: RumEvent) => e.kind === 'fetch' || e.kind === 'xhr';
const failed = (e: RumEvent) => e.status !== null && (e.status >= 400 || e.status === 0);

function NetworkPanel({ requests, t, start, onSeek, hasRum }: { requests: RumEvent[]; t: number; start: number; onSeek: (t: number) => void; hasRum: boolean }) {
  const [filter, setFilter] = useState<NetFilter>(() => (requests.some(isApi) ? 'api' : 'all'));
  const [open, setOpen] = useState<number | null>(null);
  const shown = useMemo(() => requests.filter((e) => (filter === 'api' ? isApi(e) : filter === 'failed' ? failed(e) : true)), [requests, filter]);
  const rows = useMemo(() => shown.map((e) => ({ t: Date.parse(e.ts), e })), [shown]);
  const current = currentIndex(rows, t);
  const max = Math.max(1, ...shown.map((e) => e.durationMs ?? 0));
  if (!hasRum)
    return <EmptyState compact icon={<ArrowLeftRight />} title="No network data" description="Requests come from the RUM session, which was not found for this recording." className="mt-6" />;
  return (
    <div className="flex h-full flex-col">
      <div className="shrink-0 px-3 py-2">
        <SegmentedControl<NetFilter>
          size="sm"
          value={filter}
          onChange={setFilter}
          options={[
            { value: 'all', label: 'All', count: requests.length },
            { value: 'api', label: 'API', count: requests.filter(isApi).length },
            { value: 'failed', label: 'Failed', count: requests.filter(failed).length },
          ]}
        />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-2">
        {!rows.length && <EmptyState compact title="No requests" description="No matching requests were recorded." />}
        {rows.map(({ t: at, e }, i) => {
          const bad = failed(e);
          const method = str(e.attributes.method);
          return (
            <div key={e.id} className={clsx('rounded-lg', i === current && 'bg-accent-500/10 ring-1 ring-accent-500/40 ring-inset', open === e.id && 'bg-zinc-900/70')}>
              <button
                type="button"
                onClick={() => {
                  onSeek(at);
                  setOpen(open === e.id ? null : e.id);
                }}
                className={clsx('focus-ring flex w-full cursor-pointer items-center gap-2 rounded-lg px-1.5 py-1.5 text-left hover:bg-zinc-800/50', i > current && 'opacity-55')}
              >
                <span className="tabular w-12 shrink-0 font-mono text-[10.5px] text-zinc-500">{offsetText(at - start)}</span>
                <span className={clsx('w-9 shrink-0 font-mono text-[10.5px] font-semibold', isApi(e) ? 'text-sky-300' : 'text-zinc-500')}>{isApi(e) ? (method ?? 'GET') : e.kind}</span>
                <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-zinc-200" title={e.url ?? undefined}>
                  {pathOf(e.url) ?? e.name}
                </span>
                {e.traceId && <Waypoints className="size-3 shrink-0 text-accent-300" aria-label="Has a backend trace" />}
                {e.status !== null && <span className={clsx('tabular w-7 shrink-0 text-right font-mono text-[10.5px]', bad ? 'font-semibold text-rose-300' : 'text-zinc-500')}>{e.status || 'ERR'}</span>}
                <span className="relative hidden h-1 w-10 shrink-0 overflow-hidden rounded-full bg-zinc-800 sm:block" aria-hidden>
                  <span className={clsx('absolute inset-y-0 left-0 rounded-full', bad ? 'bg-rose-400/80' : 'bg-sky-400/70')} style={{ width: `${Math.max(4, ((e.durationMs ?? 0) / max) * 100)}%` }} />
                </span>
                <span className="tabular w-12 shrink-0 text-right text-[10.5px] text-zinc-400">{formatDuration(e.durationMs)}</span>
              </button>
              {open === e.id && (
                <div className="flex flex-col gap-2.5 px-2 pt-0.5 pb-3 pl-[4.2rem]">
                  <DescriptionList
                    className="grid-cols-[72px_1fr] gap-y-1.5 text-[11.5px]"
                    items={[
                      ['URL', <span className="font-mono break-all">{e.url}</span>],
                      e.status !== null && ['Status', e.status || 'Failed (network error or blocked)'],
                      ['Duration', formatDuration(e.durationMs)],
                      e.sizeBytes !== null && ['Size', formatBytes(e.sizeBytes)],
                      e.traceId && ['Trace', <span className="font-mono break-all">{e.traceId}</span>],
                    ]}
                  />
                  {e.traceId && (
                    <div className="flex flex-wrap gap-1.5">
                      <TraceLinks traceId={e.traceId} spanId={e.attributes.spanId} t={at} />
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------------------------- inspector

/** A CSS selector for an element in the rendered page. */
export function selectorOf(el: Element): string {
  const parts: string[] = [];
  for (let n: Element | null = el; n && n.nodeType === 1 && !/^html$/i.test(n.tagName); n = n.parentElement) {
    const tag = n.tagName.toLowerCase();
    if (n.id && /^[A-Za-z][\w-]*$/.test(n.id)) {
      parts.unshift(`${tag}#${n.id}`);
      break;
    }
    let part = tag;
    const cls = typeof n.className === 'string' ? n.className.trim().split(/\s+/).filter((c) => /^[A-Za-z_][\w-]*$/.test(c)).slice(0, 2) : [];
    if (cls.length) part += `.${cls.join('.')}`;
    const parent = n.parentElement;
    if (parent) {
      const same = [...parent.children].filter((s) => s.tagName === n!.tagName);
      if (same.length > 1) part += `:nth-of-type(${same.indexOf(n) + 1})`;
    }
    parts.unshift(part);
  }
  return parts.join(' > ');
}

const STYLE_KEYS = ['display', 'position', 'width', 'height', 'margin', 'padding', 'color', 'background-color', 'font-family', 'font-size', 'font-weight', 'z-index', 'opacity', 'visibility'];

function InspectPanel({ c, snap }: { c: PlayerController; snap: PlayerSnapshot }) {
  const el = snap.selected?.isConnected ? snap.selected : null;
  const id = el ? c.renderer?.idOf(el) : null;
  return (
    <div className="flex h-full flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-zinc-800/80 px-3 py-2">
        <Button size="xs" variant={snap.picking ? 'primary' : 'secondary'} icon={<Crosshair />} onClick={() => c.setPicking(!snap.picking)} disabled={!snap.ready}>
          {snap.picking ? 'Click an element…' : 'Pick an element'}
        </Button>
        <span className="text-[11px] text-zinc-500">{snap.picking ? 'Esc to cancel' : 'Playback pauses while picking.'}</span>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {el ? (
          <ElementDetail el={el} recordedId={id ?? null} />
        ) : (
          <p className="px-3 py-3 text-xs text-zinc-500">Pick an element on the page or in the tree below to see its attributes, box and styles as recorded.</p>
        )}
        <div className="border-t border-zinc-800/80 px-1 py-2">
          <div className="px-2 pb-1 text-[10.5px] font-medium tracking-wide text-zinc-500 uppercase">Document</div>
          {snap.ready && c.doc?.documentElement ? <DomTree c={c} rev={snap.rev} selected={el} hover={snap.hover} /> : <p className="px-2 text-xs text-zinc-500">Nothing rendered yet.</p>}
        </div>
      </div>
    </div>
  );
}

function ElementDetail({ el, recordedId }: { el: Element; recordedId: number | null }) {
  const b = el.getBoundingClientRect();
  const selector = selectorOf(el);
  const view = el.ownerDocument.defaultView;
  const styles = view ? view.getComputedStyle(el) : null;
  const attrs = [...el.attributes].filter((a) => a.name !== 'style').slice(0, 30);
  const text = (el.textContent ?? '').trim().replace(/\s+/g, ' ');
  return (
    <div className="flex flex-col gap-3 px-3 py-3">
      <div className="flex items-start gap-2">
        <code className="min-w-0 flex-1 font-mono text-[12px] break-all text-sky-200">{describe(el)}</code>
        <CopyButton text={selector} label="Selector" size="xs" />
      </div>
      <code className="block rounded-md bg-zinc-950/70 px-2 py-1.5 font-mono text-[10.5px] break-all text-zinc-400">{selector}</code>
      <DescriptionList
        className="grid-cols-[84px_1fr] gap-y-1.5 text-[11.5px]"
        items={[
          ['Box', <span className="tabular font-mono">{`${Math.round(b.width)} × ${Math.round(b.height)} at ${Math.round(b.left)}, ${Math.round(b.top)}`}</span>],
          recordedId !== null && ['Recorded id', <span className="font-mono">#{recordedId}</span>],
          text && ['Text', <span className="line-clamp-3 break-words">{text.slice(0, 300)}</span>],
          ...attrs.map((a): [ReactNode, ReactNode] => [<span className="font-mono">{a.name}</span>, <span className="font-mono break-all text-zinc-300">{a.value.slice(0, 300) || '""'}</span>]),
        ]}
      />
      {styles && (
        <details className="group rounded-md border border-zinc-800 bg-zinc-950/40">
          <summary className="cursor-pointer px-2 py-1.5 text-[11px] font-medium text-zinc-400 select-none hover:text-zinc-200">Computed styles</summary>
          <div className="grid grid-cols-[110px_1fr] gap-x-3 gap-y-1 px-2 pb-2 font-mono text-[10.5px]">
            {STYLE_KEYS.map((k) => (
              <div key={k} className="contents">
                <span className="text-zinc-500">{k}</span>
                <span className="truncate text-zinc-300" title={styles.getPropertyValue(k)}>
                  {styles.getPropertyValue(k) || '—'}
                </span>
              </div>
            ))}
          </div>
        </details>
      )}
    </div>
  );
}

const nodeKeys = new WeakMap<Element, number>();
let nextKey = 1;
const keyOf = (el: Element) => {
  let k = nodeKeys.get(el);
  if (k === undefined) nodeKeys.set(el, (k = nextKey++));
  return k;
};

function DomTree({ c, rev, selected, hover }: { c: PlayerController; rev: number; selected: Element | null; hover: Element | null }) {
  const [open, setOpen] = useState<WeakSet<Element>>(() => new WeakSet());
  const [, force] = useState(0);
  const root = c.doc?.documentElement ?? null;

  useEffect(() => {
    if (!root) return;
    setOpen((prev) => {
      const next = new WeakSet<Element>();
      // Keep what was open; html and body start open.
      next.add(root);
      const body = root.ownerDocument.body;
      if (body) next.add(body);
      for (let p = selected?.parentElement ?? null; p; p = p.parentElement) next.add(p);
      return mergeOpen(prev, next, root);
    });
  }, [root, selected]);

  const toggle = useCallback((el: Element) => {
    setOpen((prev) => {
      if (prev.has(el)) prev.delete(el);
      else prev.add(el);
      return prev;
    });
    force((n) => n + 1);
  }, []);

  if (!root) return null;
  return (
    <div className="font-mono text-[11px] leading-5" data-rev={rev}>
      <TreeNode el={root} depth={0} open={open} toggle={toggle} c={c} selected={selected} hover={hover} />
    </div>
  );
}

function mergeOpen(prev: WeakSet<Element>, next: WeakSet<Element>, root: Element): WeakSet<Element> {
  // WeakSets cannot be enumerated: walk the live tree for elements open before.
  const walk = (el: Element, depth: number) => {
    if (depth > 64) return;
    if (prev.has(el)) next.add(el);
    for (const k of el.children) walk(k, depth + 1);
  };
  walk(root, 0);
  return next;
}

function TreeNode({
  el,
  depth,
  open,
  toggle,
  c,
  selected,
  hover,
}: {
  el: Element;
  depth: number;
  open: WeakSet<Element>;
  toggle: (el: Element) => void;
  c: PlayerController;
  selected: Element | null;
  hover: Element | null;
}) {
  const kids = [...el.children].filter((k) => !/^(?:script|style|link|meta|noscript|base)$/i.test(k.tagName));
  const isOpen = open.has(el) && kids.length > 0;
  const tag = el.tagName.toLowerCase();
  const text = kids.length === 0 ? (el.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 48) : '';
  const cls = typeof el.className === 'string' ? el.className.trim() : '';
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (selected === el) ref.current?.scrollIntoView({ block: 'nearest' });
  }, [selected, el]);
  return (
    <>
      <div
        ref={ref}
        role="treeitem"
        aria-selected={selected === el}
        aria-expanded={kids.length ? isOpen : undefined}
        style={{ paddingLeft: 4 + depth * 12 }}
        onMouseEnter={() => c.setHover(el)}
        onMouseLeave={() => c.setHover(null)}
        onClick={() => c.select(el)}
        className={clsx(
          'flex cursor-default items-center gap-0.5 rounded pr-2 whitespace-nowrap',
          selected === el ? 'bg-accent-500/25' : hover === el ? 'bg-zinc-800/80' : 'hover:bg-zinc-800/50',
        )}
      >
        {kids.length > 0 ? (
          <button
            type="button"
            aria-label={isOpen ? 'Collapse' : 'Expand'}
            onClick={(e) => {
              e.stopPropagation();
              toggle(el);
            }}
            className="flex size-4 shrink-0 cursor-pointer items-center justify-center text-zinc-500 hover:text-zinc-200"
          >
            <ChevronRight className={clsx('size-3 transition-transform', isOpen && 'rotate-90')} />
          </button>
        ) : (
          <span className="w-4 shrink-0" />
        )}
        <span className="truncate">
          <span className="text-sky-300">&lt;{tag}</span>
          {el.id && (
            <span className="text-amber-200">
              {' '}
              id=&quot;{el.id}&quot;
            </span>
          )}
          {cls && (
            <span className="text-emerald-300/90">
              {' '}
              class=&quot;{cls.length > 40 ? `${cls.slice(0, 39)}…` : cls}&quot;
            </span>
          )}
          <span className="text-sky-300">&gt;</span>
          {text && <span className="text-zinc-400">{text}</span>}
          {!isOpen && kids.length > 0 && <span className="text-zinc-600">…</span>}
        </span>
      </div>
      {isOpen &&
        kids.slice(0, 300).map((k) => <TreeNode key={keyOf(k)} el={k} depth={depth + 1} open={open} toggle={toggle} c={c} selected={selected} hover={hover} />)}
      {isOpen && kids.length > 300 && <div className="pl-8 text-zinc-600">… {kids.length - 300} more</div>}
    </>
  );
}
