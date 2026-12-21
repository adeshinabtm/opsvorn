import { clsx } from 'clsx';
import { ExternalLink, Flag, Milestone, Rocket, Tag } from 'lucide-react';
import type { ReactNode } from 'react';
import { sourceLabel, type FlagChange, type TimelineItem } from '@shared/devtools';
import { EmptyState, Table, TD, TH, THead, TR } from '../../components/data';
import { Badge } from '../../components/ui';
import { formatDateTime, formatTime, relativeTime } from '../../lib/format';
import { ServiceChip, servicePath } from '../apm/util';
import { FailureBadge } from './Deployments';
import { DeployStatusBadge, fmtSpan } from './parts';
import { SourceLink } from './SourceLink';

export const CHANGE_COLORS = { deployment: '#a78bfa', flag: '#2dd4bf', release: '#38bdf8' } as const;

function actionTone(f: FlagChange): 'emerald' | 'rose' | 'neutral' | 'amber' {
  if (f.enabled === true) return 'emerald';
  if (f.enabled === false) return 'rose';
  return /delet|archiv/i.test(f.action) ? 'amber' : 'neutral';
}

export function FlagsTable({ flags }: { flags: FlagChange[] }) {
  if (!flags.length) {
    return (
      <EmptyState
        compact
        icon={<Flag />}
        title="No flag changes in this range"
        description="Connect LaunchDarkly, Unleash, Flagsmith, GrowthBook, ConfigCat or Split under Data sources → Dev tools to see who changed which flag, where and when."
      />
    );
  }
  return (
    <Table>
      <THead>
        <TH>When</TH>
        <TH>Flag</TH>
        <TH>Change</TH>
        <TH>Env</TH>
        <TH>Service</TH>
        <TH>By</TH>
        <TH>Source</TH>
      </THead>
      <tbody>
        {flags.map((f) => (
          <TR key={f.id}>
            <TD className="text-xs whitespace-nowrap text-zinc-400" title={formatDateTime(f.ts)}>
              {relativeTime(f.ts)}
            </TD>
            <TD className="max-w-72">
              <div className="flex min-w-0 flex-col">
                <span className="truncate text-zinc-100">{f.name ?? f.key}</span>
                <span className="truncate font-mono text-[11px] text-zinc-500">
                  {f.project ? `${f.project} / ` : ''}
                  {f.key}
                </span>
              </div>
            </TD>
            <TD className="max-w-80">
              <div className="flex min-w-0 flex-col gap-0.5">
                <Badge tone={actionTone(f)} className="w-fit">
                  {f.action}
                </Badge>
                {f.summary && f.summary !== f.action && <span className="truncate text-[11px] text-zinc-500">{f.summary}</span>}
              </div>
            </TD>
            <TD>{f.env ? <Badge>{f.env}</Badge> : <span className="text-zinc-600">—</span>}</TD>
            <TD className="max-w-40">{f.service ? <ServiceChip service={f.service} to={servicePath(f.service)} /> : <span className="text-zinc-600">—</span>}</TD>
            <TD className="max-w-36 truncate text-xs text-zinc-300">{f.author ?? '—'}</TD>
            <TD>
              {f.url ? (
                <a href={f.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-xs text-sky-300 hover:underline">
                  {sourceLabel(f.provider)}
                  <ExternalLink className="size-3" />
                </a>
              ) : (
                <span className="text-xs text-zinc-400">{sourceLabel(f.provider)}</span>
              )}
            </TD>
          </TR>
        ))}
      </tbody>
    </Table>
  );
}

function Dot({ color, children }: { color: string; children: ReactNode }) {
  return (
    <span className="relative z-10 flex size-7 shrink-0 items-center justify-center rounded-full ring-1 ring-inset [&_svg]:size-3.5" style={{ background: `${color}1f`, color, ['--tw-ring-color' as string]: `${color}55` }}>
      {children}
    </span>
  );
}

function dayLabel(ts: string): string {
  const d = new Date(ts);
  const today = new Date();
  const yesterday = new Date(Date.now() - 86_400_000);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
}

function TimelineRow({ item, onOpenDeployment }: { item: TimelineItem; onOpenDeployment: (id: string) => void }) {
  if (item.type === 'deployment') {
    const d = item.deployment;
    return (
      <button type="button" onClick={() => onOpenDeployment(d.id)} className="flex w-full min-w-0 cursor-pointer items-start gap-3 rounded-lg px-2 py-2 text-left hover:bg-zinc-800/30">
        <Dot color={CHANGE_COLORS.deployment}>
          <Rocket />
        </Dot>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-zinc-100">
            <span className="font-medium">{d.service ?? d.repo ?? 'Deployment'}</span>
            <span className="font-mono text-xs text-zinc-300">{d.version ?? d.sha?.slice(0, 7)}</span>
            <span className="text-zinc-500">to</span>
            <Badge>{d.env}</Badge>
            <DeployStatusBadge status={d.status} />
            <FailureBadge d={d} />
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-3 text-xs text-zinc-500">
            {d.author && <span>{d.author}</span>}
            <SourceLink repoUrl={d.repoUrl} sha={d.sha} />
            {d.leadTimeMs !== null && <span>lead time {fmtSpan(d.leadTimeMs)}</span>}
            <span>{sourceLabel(d.provider)}</span>
          </div>
        </div>
        <span className="shrink-0 text-xs text-zinc-500" title={formatDateTime(item.ts)}>
          {formatTime(item.ts)}
        </span>
      </button>
    );
  }
  if (item.type === 'flag') {
    const f = item.flag;
    return (
      <div className="flex min-w-0 items-start gap-3 px-2 py-2">
        <Dot color={CHANGE_COLORS.flag}>
          <Flag />
        </Dot>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-zinc-100">
            <span className="text-zinc-300">{f.author ?? 'Someone'}</span>
            <Badge tone={actionTone(f)}>{f.action}</Badge>
            <span className="font-medium">{f.name ?? f.key}</span>
            {f.env && <Badge>{f.env}</Badge>}
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-3 text-xs text-zinc-500">
            {f.service && <ServiceChip service={f.service} to={servicePath(f.service)} />}
            <span className="font-mono">{f.key}</span>
            {f.url ? (
              <a href={f.url} target="_blank" rel="noreferrer" className="text-sky-300 hover:underline">
                {sourceLabel(f.provider)}
              </a>
            ) : (
              <span>{sourceLabel(f.provider)}</span>
            )}
          </div>
        </div>
        <span className="shrink-0 text-xs text-zinc-500" title={formatDateTime(item.ts)}>
          {formatTime(item.ts)}
        </span>
      </div>
    );
  }
  const r = item.release;
  return (
    <div className="flex min-w-0 items-start gap-3 px-2 py-2">
      <Dot color={CHANGE_COLORS.release}>
        <Tag />
      </Dot>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-zinc-100">
          <span className="text-zinc-300">{r.author ?? 'Someone'}</span>
          <span className="text-zinc-500">published</span>
          {r.url ? (
            <a href={r.url} target="_blank" rel="noreferrer" className="font-medium hover:underline">
              {r.name ?? r.tag}
            </a>
          ) : (
            <span className="font-medium">{r.name ?? r.tag}</span>
          )}
          {r.prerelease && <Badge tone="amber">Pre-release</Badge>}
        </div>
        <div className="mt-0.5 flex flex-wrap items-center gap-x-3 text-xs text-zinc-500">
          <span className="font-mono">{r.repo}</span>
          <span className="font-mono">{r.tag}</span>
          {r.service && <ServiceChip service={r.service} to={servicePath(r.service)} />}
        </div>
      </div>
      <span className="shrink-0 text-xs text-zinc-500" title={formatDateTime(item.ts)}>
        {formatTime(item.ts)}
      </span>
    </div>
  );
}

export function Timeline({ items, onOpenDeployment }: { items: TimelineItem[]; onOpenDeployment: (id: string) => void }) {
  if (!items.length) {
    return <EmptyState compact icon={<Milestone />} title="No changes in this range" description="Deploys, flag changes and releases appear here as your tools report them." />;
  }
  const groups: Array<{ day: string; items: TimelineItem[] }> = [];
  for (const it of items) {
    const day = dayLabel(it.ts);
    const last = groups.at(-1);
    if (last && last.day === day) last.items.push(it);
    else groups.push({ day, items: [it] });
  }
  return (
    <div className="flex flex-col gap-4">
      {groups.map((g) => (
        <section key={g.day}>
          <h3 className="sticky top-0 z-10 mb-1 bg-zinc-950/80 px-2 py-1 text-[11px] font-medium tracking-wide text-zinc-500 uppercase backdrop-blur">{g.day}</h3>
          <div className={clsx('relative flex flex-col', 'before:absolute before:top-3 before:bottom-3 before:left-[1.4rem] before:w-px before:bg-zinc-800')}>
            {g.items.map((it) => (
              <TimelineRow key={`${it.type}:${it.type === 'deployment' ? it.deployment.id : it.type === 'flag' ? it.flag.id : it.release.id}`} item={it} onOpenDeployment={onOpenDeployment} />
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}
