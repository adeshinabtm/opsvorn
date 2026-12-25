import {
  NAMING_SCHEME_LABELS,
  type PackDetail,
  PACK_SOURCE_LABELS,
  type NamingScheme,
  type PackCategory,
  type PackHealthState,
  type PackLogo,
  type PackResourceKind,
  type PackResourceState,
  type PackSignal,
  type PackSourceKind,
  type PackSummary,
} from '@shared/packs';
import { clsx } from 'clsx';
import {
  Activity,
  BellRing,
  Blocks,
  Bot,
  Boxes,
  ChartLine,
  CircleArrowUp,
  CircleCheck,
  Cloud,
  Code,
  Container,
  Database,
  GitBranch,
  Globe,
  Info,
  LayoutDashboard,
  MessagesSquare,
  Package,
  PackageCheck,
  Radar,
  ScrollText,
  Server,
  Siren,
  Telescope,
  TriangleAlert,
  Waypoints,
  Webhook,
  Workflow,
  type LucideIcon,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { useTheme } from '../../components/command/theme';
import { SegmentedControl } from '../../components/form';
import { Badge, Spinner, type BadgeTone } from '../../components/ui';
import { textOn } from '../../lib/colors';
import { relativeTime } from '../../lib/format';

export const CATEGORY_ICONS: Record<PackCategory, LucideIcon> = {
  databases: Database,
  messaging: MessagesSquare,
  web: Globe,
  containers: Container,
  runtimes: Code,
  os: Server,
  aws: Cloud,
  gcp: Cloud,
  azure: Cloud,
  observability: Telescope,
  devtools: GitBranch,
  collaboration: BellRing,
  llm: Bot,
  custom: Package,
};

export const SOURCE_ICONS: Record<PackSourceKind, LucideIcon> = {
  'opsvorn-agent': Server,
  'otel-collector': Telescope,
  prometheus: Activity,
  'datadog-agent': Boxes,
  statsd: ChartLine,
  cloud: Cloud,
  logs: ScrollText,
  sdk: Code,
  webhook: Webhook,
};

export const SIGNAL_META: Record<PackSignal, { label: string; icon: LucideIcon }> = {
  metrics: { label: 'Metrics', icon: ChartLine },
  logs: { label: 'Logs', icon: ScrollText },
  traces: { label: 'Traces', icon: Waypoints },
  hosts: { label: 'Hosts', icon: Server },
  cloud: { label: 'Cloud', icon: Cloud },
};

export const RESOURCE_META: Record<PackResourceKind, { label: string; plural: string; icon: LucideIcon }> = {
  dashboard: { label: 'Dashboard', plural: 'Dashboards', icon: LayoutDashboard },
  monitor: { label: 'Monitor', plural: 'Monitors', icon: Siren },
  pipeline: { label: 'Log pipeline', plural: 'Log pipelines', icon: Workflow },
};

export const HEALTH_META: Record<PackHealthState, { label: string; tone: BadgeTone; dot: string; text: string }> = {
  healthy: { label: 'Receiving data', tone: 'emerald', dot: 'bg-emerald-400', text: 'text-emerald-300' },
  stale: { label: 'No data', tone: 'rose', dot: 'bg-rose-500', text: 'text-rose-300' },
  waiting: { label: 'Waiting for data', tone: 'amber', dot: 'bg-amber-400', text: 'text-amber-300' },
};

export const RESOURCE_STATE_META: Record<PackResourceState, { label: string; tone: BadgeTone }> = {
  ok: { label: 'As installed', tone: 'neutral' },
  modified: { label: 'Edited', tone: 'amber' },
  missing: { label: 'Deleted', tone: 'rose' },
};

export const sourceLabel = (k: PackSourceKind) => PACK_SOURCE_LABELS[k] ?? k;
export const schemeLabel = (s: NamingScheme) => NAMING_SCHEME_LABELS[s] ?? s;

export const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

/** "4 dashboards · 6 monitors · 1 log pipeline". */
export function contentSummary(c: PackSummary['counts']): string {
  const parts = [
    c.dashboards && plural(c.dashboards, 'dashboard'),
    c.monitors && plural(c.monitors, 'monitor'),
    c.pipelines && plural(c.pipelines, 'log pipeline'),
  ].filter(Boolean);
  return parts.length ? parts.join(' · ') : c.metrics ? plural(c.metrics, 'metric') : 'Setup guide';
}

/** Renders an image-only data URL so a custom pack's SVG can never run script in the page. Page colors don't reach inside an image, so the ink is passed in. */
function svgSrc(logo: Extract<PackLogo, { svg: string }>, ink: string): string {
  const svg = logo.svg.replace(/currentColor/g, logo.color ?? ink);
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

const LOGO_SIZES = {
  sm: 'size-8 rounded-lg text-[11px]',
  md: 'size-10 rounded-[10px] text-[13px]',
  lg: 'size-14 rounded-xl text-lg',
} as const;

export function PackLogoView({ logo, size = 'md', className }: { logo: PackLogo; size?: keyof typeof LOGO_SIZES; className?: string }) {
  const theme = useTheme();
  if ('svg' in logo) {
    return (
      <span className={clsx('flex shrink-0 items-center justify-center border border-zinc-700/70 bg-zinc-950 shadow-sm shadow-black/40', LOGO_SIZES[size], className)}>
        <img src={svgSrc(logo, theme === 'light' ? '#2f2d38' : '#e7e5ec')} alt="" className="size-3/5" draggable={false} />
      </span>
    );
  }
  return (
    <span
      aria-hidden
      className={clsx(
        'relative flex shrink-0 items-center justify-center overflow-hidden font-semibold tracking-tight shadow-sm ring-1 shadow-black/40 ring-white/10 ring-inset select-none',
        LOGO_SIZES[size],
        className,
      )}
      style={{ backgroundColor: logo.color, color: logo.fg ?? textOn(logo.color) }}
    >
      <span className="absolute inset-0 bg-gradient-to-b from-white/18 to-transparent" />
      <span className="relative">{logo.monogram}</span>
    </span>
  );
}

export function HealthDot({ state, className }: { state: PackHealthState; className?: string }) {
  const meta = HEALTH_META[state];
  return (
    <span className={clsx('relative inline-flex size-2 shrink-0', className)}>
      {state === 'stale' && <span className={clsx('absolute inset-0 animate-pulse-ring rounded-full', meta.dot)} />}
      <span className={clsx('relative inline-flex size-2 rounded-full', meta.dot)} />
    </span>
  );
}

export function HealthBadge({ state, className }: { state: PackHealthState; className?: string }) {
  const meta = HEALTH_META[state];
  return (
    <Badge tone={meta.tone} className={className}>
      <HealthDot state={state} className="size-1.5" />
      {meta.label}
    </Badge>
  );
}

/** Status badges shared by catalog cards and the pack page header. */
export function PackBadges({ pack, compact }: { pack: PackSummary; compact?: boolean }) {
  const inst = pack.installation;
  const badges: ReactNode[] = [];
  if (pack.kind === 'tile') {
    badges.push(
      <Badge key="tile" tone="slate" icon={<Blocks />} title="Built into Opsvorn: nothing to install">
        Built in
      </Badge>,
    );
  }
  if (pack.custom) badges.push(<Badge key="custom" tone="violet">Custom</Badge>);
  if (inst) {
    badges.push(
      <Badge key="inst" tone="emerald" icon={<PackageCheck />} title={`Installed v${inst.version}`}>
        Installed
      </Badge>,
    );
    if (inst.health !== 'healthy' || !compact) badges.push(<HealthBadge key="health" state={inst.health} />);
    if (inst.upgradeAvailable) {
      badges.push(
        <Badge key="up" tone="sky" icon={<CircleArrowUp />} title={`v${pack.version} is available`}>
          {compact ? 'Upgrade' : `Upgrade to v${pack.version}`}
        </Badge>,
      );
    }
  } else if (pack.detection?.detected) {
    badges.push(
      <Badge key="det" tone="accent" icon={<Radar />} title={pack.detection.lastSeenAt ? `Data seen ${relativeTime(pack.detection.lastSeenAt)}` : undefined}>
        Detected
      </Badge>,
    );
  }
  return <>{badges}</>;
}

export function SignalChips({ signals, className }: { signals: PackSignal[]; className?: string }) {
  if (!signals.length) return null;
  return (
    <span className={clsx('flex items-center gap-1.5', className)}>
      {signals.map((s) => {
        const { icon: Icon, label } = SIGNAL_META[s];
        return (
          <span key={s} title={label} className="text-zinc-500">
            <Icon className="size-3.5" />
          </span>
        );
      })}
    </span>
  );
}

export function Callout({ tone = 'info', title, children, action, className }: { tone?: 'info' | 'warn' | 'success' | 'error'; title?: ReactNode; children?: ReactNode; action?: ReactNode; className?: string }) {
  const styles = {
    info: 'border-zinc-800 bg-zinc-900/60 text-zinc-400 [&_svg]:text-zinc-500',
    warn: 'border-amber-500/30 bg-amber-500/[0.07] text-amber-200/90 [&_svg]:text-amber-400',
    success: 'border-emerald-500/30 bg-emerald-500/[0.07] text-emerald-200/90 [&_svg]:text-emerald-400',
    error: 'border-rose-500/30 bg-rose-500/[0.07] text-rose-200/90 [&_svg]:text-rose-400',
  };
  const Icon = tone === 'success' ? CircleCheck : tone === 'info' ? Info : TriangleAlert;
  return (
    <div className={clsx('flex items-start gap-2.5 rounded-lg border px-3 py-2.5 text-xs leading-relaxed', styles[tone], className)}>
      <Icon className="mt-px size-4 shrink-0" />
      <div className="min-w-0 flex-1">
        {title && <div className="font-medium text-zinc-100">{title}</div>}
        {children && <div className={clsx(title && 'mt-0.5')}>{children}</div>}
      </div>
      {action && <div className="shrink-0 self-center">{action}</div>}
    </div>
  );
}

/** Plain-text paragraphs separated by blank lines. */
export function Paragraphs({ text, className }: { text: string; className?: string }) {
  return (
    <div className={clsx('flex flex-col gap-3', className)}>
      {text
        .split(/\n\s*\n/)
        .map((p) => p.trim())
        .filter(Boolean)
        .map((p, i) => (
          <p key={i} className="whitespace-pre-line">
            {withLinks(p)}
          </p>
        ))}
    </div>
  );
}

/** Turns "[Cloud accounts](/data-sources/cloud)" into a link to that page of the app. */
function withLinks(text: string) {
  return text.split(/(\[[^\]]+\]\(\/[\w/-]+\))/).map((part, i) => {
    const [, label, path] = /^\[(.+)\]\((.+)\)$/.exec(part) ?? [];
    return path ? (
      <Link key={i} to={path} className="text-accent-300 hover:text-accent-200">
        {label}
      </Link>
    ) : (
      part
    );
  });
}

/** Search text for a pack: name, id, keywords, category and description. */
export function searchText(p: PackSummary, categoryLabel: string): string {
  return `${p.name} ${p.id} ${p.keywords.join(' ')} ${categoryLabel} ${p.description} ${p.sources.map(sourceLabel).join(' ')}`.toLowerCase();
}

/** Higher is better: exact and prefix name matches rank above keyword and description hits. */
export function searchScore(p: PackSummary, needle: string, haystack: string): number {
  const name = p.name.toLowerCase();
  if (name === needle || p.id === needle) return 100;
  if (name.startsWith(needle) || p.id.startsWith(needle)) return 80;
  if (p.keywords.some((k) => k.toLowerCase() === needle)) return 70;
  if (name.includes(needle)) return 60;
  if (p.keywords.some((k) => k.toLowerCase().includes(needle))) return 40;
  return haystack.includes(needle) ? 10 : 0;
}

/**
 * Switches the naming scheme the previews render in (Datadog, OpenTelemetry or Prometheus metric
 * names), pointing out the one Opsvorn detected.
 */
export function SchemePicker({ pack, loading, onScheme, className }: { pack: PackDetail; loading?: boolean; onScheme: (s: NamingScheme) => void; className?: string }) {
  if (pack.schemes.length < 2) return null;
  const detected = pack.detection?.scheme ?? null;
  return (
    <div className={clsx('flex flex-wrap items-center gap-2 text-xs text-zinc-500', className)}>
      <span>Metric names</span>
      <SegmentedControl
        size="sm"
        value={pack.previewScheme}
        onChange={onScheme}
        options={pack.schemes.map((s) => ({
          value: s,
          label: (
            <span className="inline-flex items-center gap-1">
              {schemeLabel(s)}
              {s === detected && <Radar className="size-3 text-accent-300" aria-label="detected" />}
            </span>
          ),
        }))}
      />
      {loading && <Spinner className="size-3.5" />}
    </div>
  );
}
