// Shared pieces of the certificates pages: grade/status/expiry chips, the section header and
// small table helpers.
import {
  CERT_STATUS_LABELS,
  daysUntil,
  formatDaysLeft,
  formatHostPort,
  type CertChangeKind,
  type CertChangeSeverity,
  type CertEndpoint,
  type CertGrade,
  type CertStatus,
  type CertificateInfo,
  type DomainStatus,
} from '@shared/certs';
import { clsx } from 'clsx';
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Building2,
  CircleCheck,
  Globe,
  History,
  KeyRound,
  RefreshCw,
  Settings2,
  ShieldCheck,
  ShieldX,
  Sparkles,
  Telescope,
  TrendingDown,
  TrendingUp,
  TriangleAlert,
  Unplug,
  type LucideIcon,
} from 'lucide-react';
import { useCallback, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { TH } from '../../components/data';
import type { BadgeTone } from '../../components/ui';
import { Badge } from '../../components/ui';
import { formatDate, formatDateTime } from '../../lib/format';
import { useCertList, useCertSettings } from './api';

// ------------------------------------------------------------------------------------- grades

const GRADE_STYLES: Record<CertGrade, string> = {
  'A+': 'bg-emerald-500/15 text-emerald-300 ring-emerald-500/35',
  A: 'bg-emerald-500/12 text-emerald-300 ring-emerald-500/30',
  B: 'bg-lime-500/12 text-lime-300 ring-lime-500/30',
  C: 'bg-amber-500/12 text-amber-300 ring-amber-500/30',
  D: 'bg-orange-500/12 text-orange-300 ring-orange-500/30',
  F: 'bg-rose-500/15 text-rose-300 ring-rose-500/35',
};

export const GRADE_BAR: Record<CertGrade, string> = {
  'A+': 'bg-emerald-400',
  A: 'bg-emerald-500/80',
  B: 'bg-lime-400/80',
  C: 'bg-amber-400/80',
  D: 'bg-orange-400/80',
  F: 'bg-rose-400/90',
};

export function GradeBadge({ grade, size = 'md', className, title }: { grade: CertGrade | null; size?: 'sm' | 'md' | 'lg' | 'xl'; className?: string; title?: string }) {
  const sizes = {
    sm: 'h-5 min-w-6 rounded px-1 text-[11px]',
    md: 'h-6 min-w-8 rounded-md px-1.5 text-xs',
    lg: 'size-9 rounded-lg text-base',
    xl: 'size-16 rounded-xl text-3xl',
  };
  return (
    <span
      title={title ?? (grade ? `Grade ${grade}` : 'Not graded yet')}
      className={clsx(
        'tabular inline-flex shrink-0 items-center justify-center font-semibold tracking-tight ring-1 ring-inset',
        sizes[size],
        grade ? GRADE_STYLES[grade] : 'bg-zinc-800/60 text-zinc-500 ring-zinc-700/60',
        className,
      )}
    >
      {grade ?? '—'}
    </span>
  );
}

// ----------------------------------------------------------------------------------- statuses

const STATUS_TONES: Record<CertStatus | DomainStatus, BadgeTone> = { pending: 'slate', ok: 'emerald', warning: 'amber', critical: 'rose', error: 'orange' };
const STATUS_DOTS: Record<CertStatus | DomainStatus, string> = {
  pending: 'bg-slate-400',
  ok: 'bg-emerald-400',
  warning: 'bg-amber-400',
  critical: 'bg-rose-400',
  error: 'bg-orange-400',
};

export const DOMAIN_STATUS_LABELS: Record<DomainStatus, string> = { pending: 'Pending', ok: 'Healthy', warning: 'Warning', critical: 'Critical', error: 'Lookup failed' };

export function CertStatusBadge({ status, label, title }: { status: CertStatus; label?: string; title?: string }) {
  return (
    <Badge tone={STATUS_TONES[status]} title={title}>
      <span className={clsx('size-1.5 rounded-full', STATUS_DOTS[status])} />
      {label ?? CERT_STATUS_LABELS[status]}
    </Badge>
  );
}

export function DomainStatusBadge({ status, title }: { status: DomainStatus; title?: string }) {
  return (
    <Badge tone={STATUS_TONES[status]} title={title}>
      <span className={clsx('size-1.5 rounded-full', STATUS_DOTS[status])} />
      {DOMAIN_STATUS_LABELS[status]}
    </Badge>
  );
}

// ------------------------------------------------------------------------------------- expiry

export type ExpiryTone = 'rose' | 'amber' | 'neutral' | 'muted';

/** Expired or within a week is red, inside 30 days (or a configured threshold) amber. */
export function expiryTone(notAfter: number | null, warn = 30, crit = 7, now = Date.now()): ExpiryTone {
  if (notAfter === null) return 'muted';
  const d = daysUntil(notAfter, now);
  if (d <= crit) return 'rose';
  if (d <= warn) return 'amber';
  return 'neutral';
}

const EXPIRY_TEXT: Record<ExpiryTone, string> = { rose: 'text-rose-300', amber: 'text-amber-300', neutral: 'text-zinc-200', muted: 'text-zinc-500' };

/** "23d left" coloured by urgency, with the date underneath. */
export function ExpiryCell({ notAfter, warn, crit, showDate = true }: { notAfter: number | null; warn?: number; crit?: number; showDate?: boolean }) {
  const tone = expiryTone(notAfter, warn, crit);
  return (
    <div className="flex flex-col leading-tight" title={notAfter ? formatDateTime(notAfter, { year: 'numeric' }) : undefined}>
      <span className={clsx('tabular font-medium whitespace-nowrap', EXPIRY_TEXT[tone])}>
        {tone === 'rose' && notAfter !== null && <TriangleAlert className="mr-1 -mt-0.5 inline size-3" />}
        {formatDaysLeft(notAfter)}
      </span>
      {showDate && notAfter !== null && <span className="tabular mt-0.5 text-[11px] whitespace-nowrap text-zinc-500">{formatDate(notAfter)}</span>}
    </div>
  );
}

/** Validity period with a marker for today. */
export function LifetimeBar({ notBefore, notAfter, className }: { notBefore: number; notAfter: number; className?: string }) {
  const now = Date.now();
  const total = Math.max(1, notAfter - notBefore);
  const used = Math.min(1, Math.max(0, (now - notBefore) / total));
  const tone = expiryTone(notAfter);
  const bar = tone === 'rose' ? 'bg-rose-400' : tone === 'amber' ? 'bg-amber-400' : 'bg-emerald-400';
  return (
    <div className={clsx('flex flex-col gap-1.5', className)}>
      <div className="relative h-1.5 overflow-hidden rounded-full bg-zinc-800">
        <div className={clsx('absolute inset-y-0 left-0 rounded-full', bar)} style={{ width: `${used * 100}%` }} />
      </div>
      <div className="tabular flex justify-between text-[11px] text-zinc-500">
        <span>{formatDate(notBefore)}</span>
        <span>{Math.round(total / 86_400_000)} day lifetime</span>
        <span>{formatDate(notAfter)}</span>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------- formatting

export function endpointName(e: Pick<CertEndpoint, 'label' | 'host' | 'port'>): string {
  return e.label?.trim() || formatHostPort(e.host, e.port);
}

export function keyLabel(c: Pick<CertificateInfo, 'keyType' | 'keyBits' | 'keyCurve'>): string {
  if (c.keyCurve) return `${c.keyType} ${c.keyCurve}`;
  if (c.keyBits) return `${c.keyType} ${c.keyBits}`;
  return c.keyType;
}

/** First and last bytes of a colon-separated fingerprint. */
export function shortFingerprint(fp: string | null): string {
  if (!fp) return '—';
  const parts = fp.split(':');
  return parts.length > 8 ? `${parts.slice(0, 4).join(':')}…${parts.slice(-2).join(':')}` : fp;
}

export function formatSeconds(s: number | null): string {
  if (s === null) return '—';
  const days = s / 86_400;
  if (days >= 365) return `${+(days / 365).toFixed(1)} years`;
  if (days >= 1) return `${Math.round(days)} days`;
  return `${Math.round(s / 3600)} hours`;
}

// ------------------------------------------------------------------------------------ changes

export const CHANGE_ICONS: Record<CertChangeKind, LucideIcon> = {
  first_seen: Sparkles,
  renewed: RefreshCw,
  replaced: TriangleAlert,
  issuer_changed: Building2,
  key_changed: KeyRound,
  chain_broken: ShieldX,
  chain_fixed: ShieldCheck,
  grade_dropped: TrendingDown,
  grade_improved: TrendingUp,
  unreachable: Unplug,
  recovered: CircleCheck,
};

export const CHANGE_SEVERITY: Record<CertChangeSeverity, { tone: BadgeTone; icon: string; label: string }> = {
  info: { tone: 'sky', icon: 'text-sky-300 bg-sky-500/10 ring-sky-500/25', label: 'Info' },
  warning: { tone: 'amber', icon: 'text-amber-300 bg-amber-500/10 ring-amber-500/25', label: 'Warning' },
  critical: { tone: 'rose', icon: 'text-rose-300 bg-rose-500/10 ring-rose-500/25', label: 'Critical' },
};

// ---------------------------------------------------------------------------------- page chrome

export type CertTab = 'inventory' | 'domains' | 'transparency' | 'changes' | 'settings';

const TABS: Array<{ value: CertTab; label: string; path: string; icon: LucideIcon }> = [
  { value: 'inventory', label: 'Inventory', path: '/certificates', icon: ShieldCheck },
  { value: 'domains', label: 'Domains', path: '/certificates/domains', icon: Globe },
  { value: 'transparency', label: 'Transparency', path: '/certificates/transparency', icon: Telescope },
  { value: 'changes', label: 'Changes', path: '/certificates/changes', icon: History },
  { value: 'settings', label: 'Settings', path: '/certificates/settings', icon: Settings2 },
];

/** Section title with the certificates sub-navigation and page actions. */
export function CertsHeader({ tab, actions }: { tab: CertTab; actions?: ReactNode }) {
  const list = useCertList();
  const s = list.data?.summary;
  const counts: Partial<Record<CertTab, { n: number; hot: boolean; title: string }>> = s
    ? {
        inventory: { n: s.total, hot: false, title: `${s.total} endpoints` },
        domains: {
          n: s.domains.total,
          hot: s.domains.expired + s.domains.expiring30 > 0,
          title: `${s.domains.total} domains, ${s.domains.expired + s.domains.expiring30} expiring within 30 days`,
        },
        transparency: s.ctOpen ? { n: s.ctOpen, hot: true, title: `${s.ctOpen} certificates to review` } : undefined,
        changes: s.changes7d ? { n: s.changes7d, hot: true, title: `${s.changes7d} unexpected changes in the last 7 days` } : undefined,
      }
    : {};
  return (
    <div className="mb-5 flex flex-wrap items-center gap-x-5 gap-y-2 border-b border-zinc-800">
      <div className="flex min-h-10 items-center gap-2 pb-2">
        <div className="flex size-7 items-center justify-center rounded-md border border-zinc-800 bg-zinc-900 text-zinc-300">
          <ShieldCheck className="size-4" />
        </div>
        <h1 className="text-lg font-semibold tracking-tight text-zinc-50">Certificates</h1>
      </div>
      <nav className="-mb-px flex max-w-full items-center gap-1 self-end overflow-x-auto" aria-label="Certificate views">
        {TABS.map((t) => {
          const active = t.value === tab;
          const Icon = t.icon;
          const c = counts[t.value];
          return (
            <Link
              key={t.value}
              to={t.path}
              aria-current={active ? 'page' : undefined}
              className={clsx(
                'flex shrink-0 items-center gap-1.5 border-b-2 px-2.5 pt-1 pb-2 text-[13px] font-medium transition-colors',
                active ? 'border-accent-500 text-zinc-50' : 'border-transparent text-zinc-500 hover:text-zinc-200',
              )}
            >
              <Icon className="size-3.5" />
              {t.label}
              {c && (
                <span
                  title={c.title}
                  className={clsx(
                    'tabular rounded-full px-1.5 py-px text-[10px]',
                    c.hot ? 'bg-amber-500/15 text-amber-300' : active ? 'bg-accent-500/20 text-accent-200' : 'bg-zinc-800 text-zinc-400',
                  )}
                >
                  {c.n}
                </span>
              )}
            </Link>
          );
        })}
      </nav>
      {actions && <div className="ml-auto flex flex-wrap items-center gap-2 pb-2">{actions}</div>}
    </div>
  );
}

/** A query-string backed value ("" and the fallback are left out of the URL). */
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

export interface Sort<K extends string> {
  key: K;
  dir: 'asc' | 'desc';
}

export function SortTH<K extends string>({
  k,
  label,
  sort,
  onSort,
  className,
  title,
}: {
  k: K;
  label: ReactNode;
  sort: Sort<K>;
  onSort: (k: K) => void;
  className?: string;
  title?: string;
}) {
  const active = sort.key === k;
  const Icon = active ? (sort.dir === 'asc' ? ArrowUp : ArrowDown) : ArrowUpDown;
  return (
    <TH className={className} title={title} aria-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : undefined}>
      <button
        type="button"
        onClick={() => onSort(k)}
        className={clsx('inline-flex cursor-pointer items-center gap-1 uppercase transition-colors hover:text-zinc-200', active && 'text-zinc-300')}
      >
        {label}
        <Icon className={clsx('size-3', !active && 'opacity-40')} />
      </button>
    </TH>
  );
}

/** Small uppercase label used inside cards. */
export function Label({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={clsx('text-[11px] font-medium tracking-wide text-zinc-500 uppercase', className)}>{children}</div>;
}

/** Owner of an endpoint or domain without a service: the default service, or nobody when none is set. */
export function UnownedLabel({ short = false, className }: { short?: boolean; className?: string }) {
  const settings = useCertSettings();
  if (settings.data && !settings.data.defaultServiceId)
    return (
      <span className={clsx('text-amber-300/80', className)} title="No service and no default service in settings: problems show up here, but nobody is paged">
        Not paged
      </span>
    );
  return (
    <span className={clsx('text-zinc-500', className)} title="Alerts go to the default service from settings">
      {short ? 'Default' : 'Default service'}
    </span>
  );
}

/** A coloured callout for trust failures, scan errors and similar. */
export function Callout({
  tone,
  icon,
  title,
  children,
  actions,
  className,
}: {
  tone: 'rose' | 'amber' | 'sky' | 'orange';
  icon?: ReactNode;
  title: ReactNode;
  children?: ReactNode;
  actions?: ReactNode;
  className?: string;
}) {
  const tones = {
    rose: 'border-rose-500/30 bg-rose-500/[0.07] text-rose-200',
    amber: 'border-amber-500/30 bg-amber-500/[0.07] text-amber-200',
    sky: 'border-sky-500/30 bg-sky-500/[0.07] text-sky-200',
    orange: 'border-orange-500/30 bg-orange-500/[0.07] text-orange-200',
  };
  return (
    <div className={clsx('flex items-start gap-3 rounded-xl border px-4 py-3', tones[tone], className)}>
      {icon && <div className="mt-0.5 shrink-0 [&_svg]:size-4">{icon}</div>}
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-medium">{title}</div>
        {children && <div className="mt-1 text-xs leading-relaxed text-zinc-300">{children}</div>}
      </div>
      {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
    </div>
  );
}
