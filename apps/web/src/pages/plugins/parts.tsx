import { clsx } from 'clsx';
import {
  Bell,
  Blocks,
  ChartLine,
  CircleCheck,
  Database,
  FileCheck2,
  Globe,
  HardDrive,
  Info,
  KeyRound,
  LayoutPanelLeft,
  PlugZap,
  ShieldAlert,
  ShieldCheck,
  ShieldQuestion,
  Store,
  TriangleAlert,
  Zap,
  Code2,
  Settings2,
  Package,
  type LucideIcon,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { Tabs } from '../../components/data';
import { Badge, type BadgeTone } from '../../components/ui';
import { useCan } from '../../lib/auth';
import type { ContributionLine, PermissionLine, PluginSource, PluginStatus, PluginSummary, SignatureCheck } from './types';

export function PluginIcon({ icon, name, size = 'md', className }: { icon: string | null; name: string; size?: 'sm' | 'md' | 'lg'; className?: string }) {
  const box = { sm: 'size-7 rounded-md', md: 'size-10 rounded-lg', lg: 'size-14 rounded-xl' }[size];
  // Data URLs come from packages under review; installed plugins serve theirs from /api/v1/plugins/<id>/icon.
  if (icon && (/^data:image\/(png|svg\+xml|jpeg|webp);/.test(icon) || icon.startsWith('/api/v1/plugins/'))) {
    return <img src={icon} alt="" className={clsx('shrink-0 bg-zinc-900 object-contain ring-1 ring-zinc-800', box, className)} />;
  }
  const svg = { sm: '[&_svg]:size-3.5', md: '[&_svg]:size-5', lg: '[&_svg]:size-7' }[size];
  return (
    <span aria-hidden className={clsx('inline-flex shrink-0 items-center justify-center bg-violet-500/15 text-violet-300 ring-1 ring-violet-500/20', box, svg, className)} title={name}>
      <PlugZap />
    </span>
  );
}

const STATUS_META: Record<PluginStatus, { tone: BadgeTone; label: string }> = {
  running: { tone: 'emerald', label: 'Running' },
  ready: { tone: 'sky', label: 'Ready' },
  disabled: { tone: 'neutral', label: 'Disabled' },
  error: { tone: 'rose', label: 'Error' },
  backoff: { tone: 'amber', label: 'Restarting' },
  killswitch: { tone: 'rose', label: 'Kill switch' },
  'needs-config': { tone: 'amber', label: 'Needs setup' },
  loading: { tone: 'sky', label: 'Loading' },
};

export function StatusBadge({ status, title }: { status: PluginStatus; title?: string }) {
  const m = STATUS_META[status] ?? { tone: 'neutral' as BadgeTone, label: status };
  return (
    <Badge tone={m.tone} title={title} className="gap-1.5">
      <span className={clsx('size-1.5 rounded-full bg-current', status === 'running' && 'animate-pulse')} />
      {m.label}
    </Badge>
  );
}

export function SignatureBadge({ signature }: { signature: Pick<SignatureCheck, 'status' | 'publisher' | 'keyId'> | { status?: string; publisher?: string; keyId?: string } }) {
  switch (signature.status) {
    case 'trusted':
      return (
        <Badge tone="emerald" icon={<ShieldCheck />} title={signature.keyId ? `Signed with key ${signature.keyId}` : undefined}>
          {signature.publisher ? `Signed by ${signature.publisher}` : 'Signed'}
        </Badge>
      );
    case 'untrusted':
      return (
        <Badge tone="amber" icon={<ShieldQuestion />} title={signature.keyId ? `Key ${signature.keyId} is not trusted yet` : undefined}>
          Unknown publisher key
        </Badge>
      );
    case 'invalid':
      return (
        <Badge tone="rose" icon={<ShieldAlert />}>
          Invalid signature
        </Badge>
      );
    default:
      return (
        <Badge tone="neutral" icon={<ShieldQuestion />}>
          Unsigned
        </Badge>
      );
  }
}

const PERMISSION_ICONS: Record<PermissionLine['kind'], LucideIcon> = { network: Globe, secret: KeyRound, storage: HardDrive, metrics: ChartLine };

export function PermissionList({ lines, highlight, empty = 'This plugin asks for no permissions: it cannot reach the network, read secrets or store data.' }: { lines: PermissionLine[]; highlight?: PermissionLine[]; empty?: string }) {
  if (!lines.length) return <p className="text-xs text-zinc-500">{empty}</p>;
  const isNew = (l: PermissionLine) => highlight?.some((h) => h.kind === l.kind && h.value === l.value);
  return (
    <ul className="flex flex-col gap-1.5" data-testid="plugin-permissions">
      {lines.map((l) => {
        const Icon = PERMISSION_ICONS[l.kind] ?? Info;
        const added = isNew(l);
        return (
          <li key={`${l.kind}:${l.value}`} className={clsx('flex items-start gap-2.5 rounded-lg border px-2.5 py-2 text-[13px]', added ? 'border-amber-500/30 bg-amber-500/[0.06]' : 'border-zinc-800/80 bg-zinc-950/30')}>
            <Icon className={clsx('mt-0.5 size-3.5 shrink-0', added ? 'text-amber-300' : 'text-zinc-400')} />
            <span className="min-w-0 flex-1 text-zinc-200">{l.text}</span>
            {added && (
              <Badge tone="amber" className="ml-1">
                New
              </Badge>
            )}
          </li>
        );
      })}
    </ul>
  );
}

export const CONTRIBUTION_META: Record<ContributionLine['kind'], { icon: LucideIcon; label: string; plural: string }> = {
  check: { icon: FileCheck2, label: 'Check type', plural: 'Check types' },
  notifier: { icon: Bell, label: 'Notifier', plural: 'Notifiers' },
  datasource: { icon: Database, label: 'Data source', plural: 'Data sources' },
  panel: { icon: LayoutPanelLeft, label: 'UI panel', plural: 'UI panels' },
  action: { icon: Zap, label: 'Action', plural: 'Actions' },
  pack: { icon: Package, label: 'Pack', plural: 'Packs' },
};

export function ContributionList({ lines }: { lines: ContributionLine[] }) {
  if (!lines.length) return <p className="text-xs text-zinc-500">This plugin adds nothing yet.</p>;
  return (
    <ul className="flex flex-col gap-1.5">
      {lines.map((l) => {
        const meta = CONTRIBUTION_META[l.kind] ?? { icon: Blocks, label: l.kind };
        const Icon = meta.icon;
        return (
          <li key={`${l.kind}:${l.id}`} className="flex items-start gap-2.5 rounded-lg border border-zinc-800/80 bg-zinc-950/30 px-2.5 py-2 text-[13px]">
            <Icon className="mt-0.5 size-3.5 shrink-0 text-violet-300" />
            <span className="min-w-0 flex-1">
              <span className="text-zinc-100">{l.name}</span>
              <span className="text-zinc-500"> · {meta.label}</span>
              <span className="mt-0.5 block text-xs text-zinc-500">{l.text}</span>
            </span>
          </li>
        );
      })}
    </ul>
  );
}

/** Compact contribution chips for list rows and cards. */
export function ContributionChips({ lines, className }: { lines: ContributionLine[]; className?: string }) {
  const counts = new Map<ContributionLine['kind'], number>();
  for (const l of lines) counts.set(l.kind, (counts.get(l.kind) ?? 0) + 1);
  if (!counts.size) return null;
  return (
    <span className={clsx('flex flex-wrap items-center gap-1', className)}>
      {[...counts].map(([kind, n]) => {
        const meta = CONTRIBUTION_META[kind];
        const Icon = meta?.icon ?? Blocks;
        return (
          <Badge key={kind} tone="neutral" icon={<Icon />}>
            {n > 1 ? `${n} ${meta?.plural.toLowerCase() ?? kind}` : (meta?.label.toLowerCase() ?? kind)}
          </Badge>
        );
      })}
    </span>
  );
}

export function sourceText(source: PluginSource | undefined): string {
  switch (source?.kind) {
    case 'registry':
      return `Registry${source.registry ? ` · ${source.registry}` : ''}`;
    case 'url':
      return source.url ? `URL · ${hostOf(source.url)}` : 'URL';
    case 'dev':
      return 'Developer folder';
    case 'upload':
      return 'Uploaded package';
    default:
      return '—';
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

export function Callout({
  tone = 'info',
  title,
  children,
  action,
  className,
  testId,
}: {
  tone?: 'info' | 'warn' | 'success' | 'error';
  title?: ReactNode;
  children?: ReactNode;
  action?: ReactNode;
  className?: string;
  testId?: string;
}) {
  const styles = {
    info: 'border-zinc-800 bg-zinc-900/60 text-zinc-400 [&_svg]:text-zinc-500',
    warn: 'border-amber-500/30 bg-amber-500/[0.07] text-amber-200/90 [&_svg]:text-amber-400',
    success: 'border-emerald-500/30 bg-emerald-500/[0.07] text-emerald-200/90 [&_svg]:text-emerald-400',
    error: 'border-rose-500/30 bg-rose-500/[0.07] text-rose-200/90 [&_svg]:text-rose-400',
  };
  const Icon = tone === 'success' ? CircleCheck : tone === 'info' ? Info : TriangleAlert;
  return (
    <div className={clsx('flex items-start gap-2.5 rounded-lg border px-3 py-2.5 text-xs leading-relaxed', styles[tone], className)} data-testid={testId}>
      <Icon className="mt-px size-4 shrink-0" />
      <div className="min-w-0 flex-1">
        {title && <div className="font-medium text-zinc-100">{title}</div>}
        {children && <div className={clsx('break-words', title && 'mt-0.5')}>{children}</div>}
      </div>
      {action && <div className="shrink-0 self-center">{action}</div>}
    </div>
  );
}

type Area = 'installed' | 'marketplace' | 'developer' | 'settings';

/** Tabs across the plugin area pages. */
export function PluginsNav({ installed }: { installed?: number }) {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const isAdmin = useCan('admin');
  const value: Area = pathname.startsWith('/plugins/marketplace') ? 'marketplace' : pathname.startsWith('/plugins/developer') ? 'developer' : pathname.startsWith('/plugins/settings') ? 'settings' : 'installed';
  const tabs: Array<{ value: Area; label: string; icon: ReactNode; count?: number | null }> = [
    { value: 'installed', label: 'Installed', icon: <PlugZap />, count: installed ?? null },
    { value: 'marketplace', label: 'Marketplace', icon: <Store /> },
  ];
  if (isAdmin) tabs.push({ value: 'developer', label: 'Developer', icon: <Code2 /> }, { value: 'settings', label: 'Settings', icon: <Settings2 /> });
  return <Tabs className="mb-5" tabs={tabs} value={value} onChange={(v) => navigate(v === 'installed' ? '/plugins' : `/plugins/${v}`)} />;
}

export function pluginStatusTitle(p: Pick<PluginSummary, 'statusText' | 'lastError'>): string {
  return p.lastError ? `${p.statusText}: ${p.lastError}` : p.statusText;
}
