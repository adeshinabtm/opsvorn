import type { AppApprovalStatus, AppRunContextInput, AppSummary } from '@shared/appbuilder';
import { clsx } from 'clsx';
import {
  Activity,
  AppWindow,
  Bell,
  Blocks,
  BookOpen,
  Bot,
  Boxes,
  CalendarClock,
  ChartColumn,
  ClipboardList,
  Cloud,
  Container,
  Cpu,
  Database,
  DollarSign,
  FileText,
  Flag,
  Gauge,
  Globe,
  HeartPulse,
  KeyRound,
  LayoutDashboard,
  ListChecks,
  Lock,
  Megaphone,
  Network,
  Rocket,
  Server,
  ServerCog,
  ShieldAlert,
  ShieldCheck,
  Siren,
  Table,
  Terminal,
  Ticket,
  ToggleRight,
  Users,
  Wallet,
  Wrench,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { NavLink } from 'react-router';
import { Badge, type BadgeTone } from '../../components/ui';
import { useHasPermission } from '../auth/api';
import { useAppApprovals } from './api';

/** Icons an app can use, by lucide name (the name is what apps and templates store). */
export const APP_ICONS: Record<string, LucideIcon> = {
  Blocks,
  AppWindow,
  LayoutDashboard,
  Siren,
  ShieldAlert,
  ShieldCheck,
  Bell,
  Megaphone,
  CalendarClock,
  Users,
  Container,
  Boxes,
  Server,
  ServerCog,
  Cpu,
  Cloud,
  Network,
  Globe,
  Database,
  Table,
  ChartColumn,
  Activity,
  HeartPulse,
  Gauge,
  ToggleRight,
  Flag,
  Rocket,
  Wallet,
  DollarSign,
  Wrench,
  Terminal,
  Bot,
  Zap,
  KeyRound,
  Lock,
  Ticket,
  ClipboardList,
  ListChecks,
  FileText,
  BookOpen,
};

export function AppIcon({ name, className }: { name: string | null | undefined; className?: string }) {
  const Icon = (name && APP_ICONS[name]) || Blocks;
  return <Icon className={className} aria-hidden />;
}

/** Square icon tile used in lists and headers. */
export function AppTile({ name, size = 'md' }: { name: string | null | undefined; size?: 'sm' | 'md' | 'lg' }) {
  const box = { sm: 'size-7 rounded-md [&_svg]:size-3.5', md: 'size-9 rounded-lg [&_svg]:size-4.5', lg: 'size-11 rounded-xl [&_svg]:size-5.5' }[size];
  return (
    <span className={clsx('flex shrink-0 items-center justify-center bg-accent-500/15 text-accent-200 ring-1 ring-accent-500/25', box)}>
      <AppIcon name={name} />
    </span>
  );
}

export const appHref = (id: string) => `/app-builder/apps/${id}`;
export const editHref = (id: string) => `/app-builder/apps/${id}/edit`;

/** The run context for a launch query (`?alertId=…&incidentId=…&service=…` plus app parameters). */
export function runContextOf(q: Record<string, string>): AppRunContextInput {
  const { alertId, incidentId, service, ...params } = q;
  const alert = Number(alertId);
  return {
    ...(Number.isSafeInteger(alert) && alert > 0 ? { alertId: alert } : {}),
    ...(incidentId ? { incidentId } : {}),
    ...(service ? { service } : {}),
    ...(Object.keys(params).length ? { params } : {}),
  };
}

export function AppBuilderNav({ extra }: { extra?: ReactNode }) {
  const canBuild = useHasPermission('apps.write');
  const pending = useAppApprovals({ status: 'pending', decidable: true }).data?.length ?? 0;
  const items = [
    { to: '/app-builder', label: 'Apps', end: true },
    { to: '/app-builder/approvals', label: 'Approvals', count: pending },
    { to: '/app-builder/runs', label: 'Activity' },
    ...(canBuild
      ? [
          { to: '/app-builder/templates', label: 'Templates' },
          { to: '/app-builder/analytics', label: 'Usage' },
          { to: '/app-builder/connections', label: 'Connections' },
        ]
      : []),
  ];
  return (
    <nav className="-mt-2 mb-5 flex items-center gap-1 overflow-x-auto border-b border-zinc-800" aria-label="App builder">
      {items.map((n) => (
        <NavLink
          key={n.to}
          to={n.to}
          end={n.end}
          className={({ isActive }) =>
            clsx(
              'relative -mb-px flex shrink-0 items-center gap-1.5 border-b-2 px-3 py-2 text-[13px] font-medium transition-colors',
              isActive ? 'border-accent-500 text-zinc-50' : 'border-transparent text-zinc-500 hover:text-zinc-200',
            )
          }
        >
          {n.label}
          {!!('count' in n && n.count) && <span className="tabular rounded-full bg-amber-500/20 px-1.5 py-px text-[10px] text-amber-200">{n.count}</span>}
        </NavLink>
      ))}
      {extra && <div className="ml-auto flex items-center gap-2 pb-1">{extra}</div>}
    </nav>
  );
}

export function PublishBadge({ app }: { app: Pick<AppSummary, 'publishedVersion' | 'hasDraftChanges'> }) {
  if (app.publishedVersion === null) return <Badge tone="slate">Draft</Badge>;
  return (
    <span className="flex items-center gap-1">
      <Badge tone="emerald">v{app.publishedVersion}</Badge>
      {app.hasDraftChanges && <Badge tone="amber">Unpublished changes</Badge>}
    </span>
  );
}

const APPROVAL_TONES: Record<AppApprovalStatus, BadgeTone> = {
  pending: 'amber',
  approved: 'emerald',
  rejected: 'rose',
  expired: 'slate',
  cancelled: 'slate',
  failed: 'rose',
};

export function ApprovalBadge({ status }: { status: AppApprovalStatus }) {
  const label = status === 'failed' ? 'approved · failed' : status;
  return <Badge tone={APPROVAL_TONES[status]}>{label}</Badge>;
}

const RUN_TONES: Record<string, BadgeTone> = { ok: 'emerald', error: 'rose', denied: 'rose', pending_approval: 'amber', rate_limited: 'orange' };

export function RunStatusBadge({ status }: { status: string }) {
  return <Badge tone={RUN_TONES[status] ?? 'neutral'}>{status.replace(/_/g, ' ')}</Badge>;
}

/** Pretty JSON for inputs and results, cut to keep pages light. */
export function shortJson(v: unknown, max = 4000): string {
  let s: string;
  try {
    s = JSON.stringify(v, null, 2) ?? 'null';
  } catch {
    s = String(v);
  }
  return s.length > max ? `${s.slice(0, max)}\n…` : s;
}

/** Saves `data` as a JSON file. */
export function downloadJson(filename: string, data: unknown) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename.replace(/[^\w. -]+/g, '_');
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
