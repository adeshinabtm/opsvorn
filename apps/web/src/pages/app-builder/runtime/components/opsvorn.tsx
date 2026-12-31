// Opsvorn components: alerts, monitors, logs and who is on call, fed by the matching providers.
import { clsx } from 'clsx';
import { ArrowUpRight, BellOff, Users } from 'lucide-react';
import { Link } from 'react-router';
import { Avatar, Badge } from '../../../../components/ui';
import { formatMs, relativeTime } from '../../../../lib/format';
import { safeUrl } from '../actions';
import { asDate, asList, asNumber, asText, badgeTone, toneOf } from '../props';
import type { AppRuntime } from '../store';
import type { RenderProps } from '../types';
import type { ReactNode } from 'react';

type Row = Record<string, unknown>;
const rows = (v: unknown) => asList(v).filter((r): r is Row => Boolean(r) && typeof r === 'object' && !Array.isArray(r));

function pick(rt: AppRuntime, id: string, kind: string, item: Row, index: number) {
  rt.setUi(id, { selected: item, selectedIndex: index });
  void rt.fire(id, 'select', { item, index, [kind]: item });
}

function OpenLink({ url, design }: { url: unknown; design: boolean }) {
  const target = safeUrl(url);
  if (!target || design) return null;
  const cls = 'shrink-0 rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200';
  return target.external ? (
    <a href={target.href} target="_blank" rel="noopener noreferrer" className={cls} aria-label="Open" onClick={(e) => e.stopPropagation()}>
      <ArrowUpRight className="size-3.5" />
    </a>
  ) : (
    <Link to={target.href} className={cls} aria-label="Open" onClick={(e) => e.stopPropagation()}>
      <ArrowUpRight className="size-3.5" />
    </Link>
  );
}

const ago = (v: unknown) => {
  const d = asDate(v);
  return d ? relativeTime(d) : '';
};

function Empty({ text, icon }: { text: string; icon?: ReactNode }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-zinc-800 text-xs text-zinc-500">
      {icon}
      {text}
    </div>
  );
}

export function AlertListView({ comp, props, rt, design }: RenderProps) {
  const list = rows(props.data).slice(0, 500);
  const selected = rt.ui[comp.id]?.selectedIndex;
  if (!list.length) return <Empty text={asText(props.emptyText) || 'No alerts'} icon={<BellOff className="size-5 text-zinc-600" />} />;
  return (
    <ul className="h-full divide-y divide-zinc-800/70 overflow-auto rounded-lg border border-zinc-800 bg-zinc-900/40">
      {list.map((a, i) => {
        const repeats = asNumber(a.dedupCount);
        return (
          <li key={asText(a.id) || i}>
            <div
              role="button"
              tabIndex={0}
              onClick={() => pick(rt, comp.id, 'alert', a, i)}
              onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), pick(rt, comp.id, 'alert', a, i))}
              className={clsx('flex cursor-pointer items-center gap-3 px-3 py-2 hover:bg-zinc-800/50', selected === i && 'bg-accent-500/10')}
            >
              <Badge tone={badgeTone(toneOf(a.severity))} className="shrink-0 uppercase">
                {asText(a.severity) || 'alert'}
              </Badge>
              <div className="min-w-0 flex-1">
                <div className="truncate text-[13px] text-zinc-100">{asText(a.summary) || asText(a.title) || asText(a.id)}</div>
                <div className="flex items-center gap-1.5 truncate text-[11px] text-zinc-500">
                  {props.showService !== false && asText(a.serviceName) && <span className="truncate">{asText(a.serviceName)}</span>}
                  {repeats !== null && repeats > 0 && <span title="Events merged into this alert">×{repeats + 1}</span>}
                  <span>{ago(a.createdAt ?? a.lastEventAt)}</span>
                </div>
              </div>
              <Badge tone={badgeTone(toneOf(a.status))}>{asText(a.status)}</Badge>
              <OpenLink url={a.url} design={design} />
            </div>
          </li>
        );
      })}
    </ul>
  );
}

const DOT: Record<string, string> = { success: 'bg-emerald-400', danger: 'bg-rose-500', warning: 'bg-amber-400', info: 'bg-sky-400', muted: 'bg-zinc-600', default: 'bg-zinc-500' };

export function MonitorGridView({ comp, props, rt, design }: RenderProps) {
  const list = rows(props.data).slice(0, 500);
  const cols = Math.max(1, Math.min(8, asNumber(props.columns) ?? 3));
  const selected = rt.ui[comp.id]?.selectedIndex;
  if (!list.length) return <Empty text="No monitors" />;
  return (
    <div className="grid h-full content-start gap-2 overflow-auto" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
      {list.map((m, i) => {
        const status = m.enabled === false ? 'paused' : asText(m.status) || 'unknown';
        const latency = asNumber(m.latencyMs);
        return (
          <div
            key={asText(m.id) || i}
            role="button"
            tabIndex={0}
            onClick={() => pick(rt, comp.id, 'monitor', m, i)}
            onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), pick(rt, comp.id, 'monitor', m, i))}
            className={clsx(
              'flex min-w-0 cursor-pointer items-center gap-2.5 rounded-lg border bg-zinc-900/50 px-3 py-2 hover:border-zinc-600',
              selected === i ? 'border-accent-500/60' : 'border-zinc-800',
            )}
          >
            <span className={clsx('size-2.5 shrink-0 rounded-full', DOT[toneOf(status)])} title={status} />
            <div className="min-w-0 flex-1">
              <div className="truncate text-[13px] text-zinc-100">{asText(m.name)}</div>
              <div className="truncate text-[11px] text-zinc-500">
                {asText(m.type)}
                {latency !== null && ` · ${formatMs(latency)}`}
                {asText(m.lastCheckAt) && ` · ${ago(m.lastCheckAt)}`}
              </div>
            </div>
            <OpenLink url={m.url} design={design} />
          </div>
        );
      })}
    </div>
  );
}

const LEVEL: Record<string, string> = { error: 'text-rose-300', critical: 'text-rose-300', fatal: 'text-rose-300', warn: 'text-amber-300', warning: 'text-amber-300', info: 'text-sky-300', debug: 'text-zinc-500' };

export function LogsViewerView({ comp, props, rt }: RenderProps) {
  const list = rows(props.data).slice(0, 2000);
  const selected = rt.ui[comp.id]?.selectedIndex;
  if (!list.length) return <Empty text="No log lines" />;
  return (
    <div className="h-full overflow-auto rounded-lg border border-zinc-800 bg-zinc-950/70 font-mono text-[11px] leading-5">
      {list.map((l, i) => {
        const status = asText(l.status ?? l.level).toLowerCase();
        const d = asDate(l.timestamp ?? l.time);
        return (
          <div
            key={asText(l.id) || i}
            role="button"
            tabIndex={0}
            onClick={() => pick(rt, comp.id, 'log', l, i)}
            onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), pick(rt, comp.id, 'log', l, i))}
            className={clsx('flex cursor-pointer gap-2 px-2 hover:bg-zinc-800/50', selected === i && 'bg-accent-500/10', props.wrap === true ? 'whitespace-pre-wrap' : 'whitespace-nowrap')}
          >
            <span className="shrink-0 text-zinc-600 tabular">{d ? d.toLocaleTimeString(undefined, { hour12: false }) : ''}</span>
            <span className={clsx('w-10 shrink-0 uppercase', LEVEL[status] ?? 'text-zinc-400')}>{status.slice(0, 5)}</span>
            {asText(l.service) && <span className="max-w-32 shrink-0 truncate text-violet-300">{asText(l.service)}</span>}
            <span className={clsx('min-w-0 text-zinc-300', props.wrap === true ? 'break-all' : 'truncate')}>{asText(l.message)}</span>
          </div>
        );
      })}
    </div>
  );
}

export function OnCallView({ comp, props, rt }: RenderProps) {
  const list = rows(props.data).slice(0, 200);
  const selected = rt.ui[comp.id]?.selectedIndex;
  if (!list.length) return <Empty text="No schedules" icon={<Users className="size-5 text-zinc-600" />} />;
  return (
    <ul className="h-full space-y-1.5 overflow-auto">
      {list.map((s, i) => {
        const users = rows(s.users);
        return (
          <li key={asText(s.id) || i}>
            <button
              type="button"
              onClick={() => pick(rt, comp.id, 'schedule', s, i)}
              className={clsx('flex w-full cursor-pointer items-center gap-3 rounded-lg border bg-zinc-900/50 px-3 py-2 text-left hover:border-zinc-600', selected === i ? 'border-accent-500/60' : 'border-zinc-800')}
            >
              <div className="min-w-0 flex-1">
                <div className="truncate text-[13px] text-zinc-100">{asText(s.name)}</div>
                <div className="truncate text-[11px] text-zinc-500">{users.length ? users.map((u) => asText(u.name) || asText(u.email)).join(', ') : 'Nobody on call'}</div>
              </div>
              <div className="flex -space-x-1.5">
                {users.slice(0, 4).map((u, j) => (
                  <Avatar key={asText(u.id) || j} name={asText(u.name) || asText(u.email) || '?'} size="sm" />
                ))}
              </div>
            </button>
          </li>
        );
      })}
    </ul>
  );
}
