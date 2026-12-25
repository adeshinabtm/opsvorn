import { clsx } from 'clsx';
import { BellRing, Database, GitBranch, Inbox, Layers, Medal, Plug, Server, UsersRound, type LucideIcon } from 'lucide-react';
import { useEffect, useId, useState, type ReactNode } from 'react';
import { Link, NavLink } from 'react-router';
import {
  ENTITY_KIND_LABELS,
  ENTITY_SOURCE_LABELS,
  LEVEL_LABELS,
  entityPath,
  parseEntityRef,
  type CatalogEntity,
  type EntityKind,
  type EntityScore,
  type EntitySource,
  type Level,
} from '@shared/catalog';
import { SectionNav } from '../../components/data';
import { Field, Input, Select, Textarea } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Badge, Button } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { inkColor } from '../../lib/colors';
import { pluralize } from '../../lib/format';
import { usePageEntity } from './api';

export const KIND_ICONS: Record<EntityKind, LucideIcon> = {
  service: Server,
  system: Layers,
  api: Plug,
  datastore: Database,
  queue: Inbox,
  team: UsersRound,
};

export const KIND_COLORS: Record<EntityKind, string> = {
  service: 'text-sky-300 bg-sky-500/10 ring-sky-500/20',
  system: 'text-violet-300 bg-violet-500/10 ring-violet-500/20',
  api: 'text-emerald-300 bg-emerald-500/10 ring-emerald-500/20',
  datastore: 'text-amber-300 bg-amber-500/10 ring-amber-500/20',
  queue: 'text-orange-300 bg-orange-500/10 ring-orange-500/20',
  team: 'text-pink-300 bg-pink-500/10 ring-pink-500/20',
};

export const kindLabel = (k: EntityKind, n = 1) => (n === 1 ? ENTITY_KIND_LABELS[k].one : ENTITY_KIND_LABELS[k].many);

/** Square icon tile for an entity kind. */
export function KindIcon({ kind, size = 'md', className }: { kind: EntityKind; size?: 'sm' | 'md' | 'lg'; className?: string }) {
  const Icon = KIND_ICONS[kind] ?? Server;
  return (
    <span
      title={kindLabel(kind)}
      className={clsx(
        'inline-flex shrink-0 items-center justify-center rounded-md ring-1 ring-inset',
        KIND_COLORS[kind],
        size === 'sm' ? 'size-5 [&_svg]:size-3' : size === 'lg' ? 'size-9 rounded-lg [&_svg]:size-5' : 'size-7 [&_svg]:size-3.5',
        className,
      )}
    >
      <Icon />
    </span>
  );
}

export const LEVEL_COLORS: Record<Level, string> = { 0: '#52525b', 1: '#d08a4f', 2: '#cbd5e1', 3: '#facc15' };
const LEVEL_TEXT: Record<Level, string> = { 0: 'text-zinc-500', 1: 'text-[color-mix(in_oklab,#e0a06a_var(--ink-share),var(--color-zinc-50))]', 2: 'text-slate-200', 3: 'text-yellow-300' };
const LEVEL_RING: Record<Level, string> = {
  0: 'bg-zinc-800/60 ring-zinc-700/60',
  1: 'bg-[#d08a4f]/10 ring-[#d08a4f]/30',
  2: 'bg-slate-300/10 ring-slate-300/25',
  3: 'bg-yellow-400/10 ring-yellow-400/30',
};

/** Bronze / silver / gold medal; "Unscored" before the first evaluation. */
export function LevelBadge({ level, className, compact }: { level: Level | null | undefined; className?: string; compact?: boolean }) {
  if (level === null || level === undefined) return <span className={clsx('text-xs text-zinc-600', className)}>Unscored</span>;
  return (
    <span
      className={clsx(
        'inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full font-medium ring-1 ring-inset',
        compact ? 'px-1.5 py-px text-[10px]' : 'px-2 py-0.5 text-[11px]',
        LEVEL_RING[level],
        LEVEL_TEXT[level],
        className,
      )}
    >
      <Medal className={compact ? 'size-3' : 'size-3.5'} style={{ color: inkColor(LEVEL_COLORS[level]) }} />
      {level === 0 ? 'No level' : LEVEL_LABELS[level]}
    </span>
  );
}

export const scoreColor = (s: number) => (s >= 0.8 ? 'bg-emerald-400' : s >= 0.5 ? 'bg-amber-400' : 'bg-rose-400');
export const scoreText = (s: number) => (s >= 0.8 ? 'text-emerald-300' : s >= 0.5 ? 'text-amber-300' : 'text-rose-300');
export const pctText = (s: number) => `${Math.round(s * 100)}%`;

/** Passed-rule ratio as a small bar. */
export function ScoreBar({ score, className, width = 'w-16' }: { score: EntityScore | null | undefined; className?: string; width?: string }) {
  if (!score) return <span className="text-xs text-zinc-600">—</span>;
  return (
    <span className={clsx('inline-flex items-center gap-2', className)} title={`${score.passed} of ${pluralize(score.total, 'rule')} pass`}>
      <span className={clsx('h-1.5 overflow-hidden rounded-full bg-zinc-800', width)}>
        <span className={clsx('block h-full rounded-full', scoreColor(score.score))} style={{ width: `${Math.max(3, score.score * 100)}%` }} />
      </span>
      <span className="tabular text-xs text-zinc-300">{pctText(score.score)}</span>
    </span>
  );
}

/** Entities per level as a stacked bar: [none, bronze, silver, gold]. */
export function LevelBar({ levels, className }: { levels: [number, number, number, number]; className?: string }) {
  const total = levels.reduce((a, b) => a + b, 0);
  if (!total) return <div className={clsx('h-2 rounded-full bg-zinc-800', className)} />;
  return (
    <div className={clsx('flex h-2 overflow-hidden rounded-full bg-zinc-800', className)} title={levels.map((n, i) => `${LEVEL_LABELS[i as Level]}: ${n}`).join(' · ')}>
      {([3, 2, 1, 0] as Level[]).map((l) =>
        levels[l] ? <span key={l} className="h-full first:rounded-l-full last:rounded-r-full" style={{ width: `${(levels[l] / total) * 100}%`, background: LEVEL_COLORS[l], opacity: l === 0 ? 0.6 : 1 }} /> : null,
      )}
    </div>
  );
}

const SOURCE_TONES: Record<EntitySource, string> = {
  definition: 'text-zinc-300',
  git: 'text-violet-300',
  apm: 'text-sky-300',
  logs: 'text-emerald-300',
  rum: 'text-pink-300',
  oncall: 'text-orange-300',
};

export function SourceChips({ sources, className }: { sources: EntitySource[]; className?: string }) {
  if (!sources.length) return <span className="text-xs text-zinc-600">—</span>;
  return (
    <span className={clsx('inline-flex flex-wrap gap-1', className)}>
      {sources.map((s) => (
        <span key={s} className={clsx('rounded bg-zinc-800/80 px-1.5 py-px text-[10px] font-medium', SOURCE_TONES[s])}>
          {ENTITY_SOURCE_LABELS[s]}
        </span>
      ))}
    </span>
  );
}

/** Who edits the definition: git (read from a repository), the UI, the API, or nobody (discovered). */
export function ManagedBadge({ entity, className }: { entity: Pick<CatalogEntity, 'managedBy' | 'git'>; className?: string }) {
  if (entity.git)
    return (
      <Badge tone="violet" icon={<GitBranch />} className={className} title={`${entity.git.repo}/${entity.git.path}@${entity.git.branch}`}>
        Git
      </Badge>
    );
  if (entity.managedBy === 'api')
    return (
      <Badge tone="sky" className={className} title="Pushed through the API or a definition import; edit it here or push a new definition">
        API
      </Badge>
    );
  if (entity.managedBy === 'ui')
    return (
      <Badge tone="neutral" className={className} title="Defined in the Opsvorn UI">
        Defined
      </Badge>
    );
  return (
    <Badge tone="slate" className={className} title="Found in telemetry or on-call; no definition yet">
      Discovered
    </Badge>
  );
}

/** Link to an entity page from a ref ("service:checkout") or kind and name. */
export function EntityLink({ entityRef, title, className, icon = true }: { entityRef: string; title?: string | null; className?: string; icon?: boolean }) {
  const p = parseEntityRef(entityRef);
  if (!p) return <span className={className}>{entityRef}</span>;
  return (
    <Link to={entityPath(p.kind, p.name)} className={clsx('inline-flex min-w-0 items-center gap-1.5 text-zinc-200 hover:text-accent-300', className)}>
      {icon && <KindIcon kind={p.kind} size="sm" />}
      <span className="truncate">{title || p.name}</span>
    </Link>
  );
}

const NAV = [
  { to: '/catalog', label: 'Catalog', end: true },
  { to: '/catalog/scorecards', label: 'Scorecards' },
  { to: '/catalog/gaps', label: 'Gaps' },
  { to: '/catalog/import', label: 'Import', responder: true },
  { to: '/catalog/git', label: 'Git sources' },
];

export function CatalogNav({ extra }: { extra?: ReactNode }) {
  const responder = useCan('responder');
  return (
    <SectionNav label="Catalog">
      {NAV.filter((n) => responder || !n.responder).map((n) => (
        <NavLink
          key={n.to}
          to={n.to}
          end={n.end}
          className={({ isActive }) =>
            clsx(
              'relative -mb-px shrink-0 border-b-2 px-3 py-2 text-[13px] font-medium transition-colors',
              isActive ? 'border-accent-500 text-zinc-50' : 'border-transparent text-zinc-500 hover:text-zinc-200',
            )
          }
        >
          {n.label}
        </NavLink>
      ))}
      {extra && <div className="ml-auto flex items-center gap-2 pb-1">{extra}</div>}
    </SectionNav>
  );
}

/** Small uppercase label inside cards. */
/** A conflicting field value as text. */
export function showValue(v: unknown): string {
  if (v === null || v === undefined || v === '') return '(empty)';
  if (typeof v === 'string') return v;
  if (Array.isArray(v) && v.every((x) => typeof x === 'string')) return v.length ? v.join(', ') : '(none)';
  return JSON.stringify(v);
}

export function Label({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={clsx('text-[11px] font-medium tracking-wide text-zinc-500 uppercase', className)}>{children}</div>;
}

/** Pages the on-call service linked to an entity. */
export function PageEntityModal({
  open,
  onClose,
  entity,
}: {
  open: boolean;
  onClose: () => void;
  entity: Pick<CatalogEntity, 'kind' | 'name' | 'title' | 'oncallServiceName'>;
}) {
  const fid = useId();
  const label = entity.title || entity.name;
  const [summary, setSummary] = useState('');
  const [details, setDetails] = useState('');
  const [severity, setSeverity] = useState('high');
  useEffect(() => {
    if (open) {
      setSummary(`Help needed with ${label}`);
      setDetails('');
      setSeverity('high');
    }
  }, [open, label]);
  const page = usePageEntity(entity.kind, entity.name, onClose);
  return (
    <Modal
      open={open}
      onClose={onClose}
      icon={<BellRing />}
      title={`Page the owner of ${label}`}
      description={entity.oncallServiceName ? `Opens an alert on ${entity.oncallServiceName}; its escalation policy notifies whoever is on call.` : undefined}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="danger" icon={<BellRing />} loading={page.isPending} disabled={!summary.trim()} onClick={() => page.mutate({ summary: summary.trim(), details: details || undefined, severity })}>
            Page now
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <Field label="Summary" required htmlFor={`${fid}-summary`}>
          <Input id={`${fid}-summary`} value={summary} onChange={(e) => setSummary(e.target.value)} maxLength={500} />
        </Field>
        <Field label="Details" hint="Optional context for whoever picks this up." htmlFor={`${fid}-details`}>
          <Textarea id={`${fid}-details`} rows={4} value={details} onChange={(e) => setDetails(e.target.value)} />
        </Field>
        <Field label="Severity" htmlFor={`${fid}-severity`}>
          <Select
            id={`${fid}-severity`}
            value={severity}
            onChange={(e) => setSeverity(e.target.value)}
            options={[
              { value: 'critical', label: 'Critical' },
              { value: 'high', label: 'High' },
              { value: 'warning', label: 'Warning' },
              { value: 'info', label: 'Info' },
            ]}
          />
        </Field>
      </div>
    </Modal>
  );
}
