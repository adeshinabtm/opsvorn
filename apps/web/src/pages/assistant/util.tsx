import clsx from 'clsx';
import {
  Activity,
  AlertTriangle,
  BarChart3,
  Bell,
  Bot,
  CalendarClock,
  FileText,
  Gauge,
  GitBranch,
  LayoutDashboard,
  Lightbulb,
  type LucideIcon,
  Network,
  Radar,
  ScrollText,
  Server,
  Siren,
  Sparkles,
  Target,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { Link, useLocation } from 'react-router';
import type { AiCitationKind, AiConfidence, AiContext, AiInvestigation, AiProviderRef } from '@shared/assistant';
import { DEMO_PROVIDER_ID } from '@shared/assistant';
import { EmptyState } from '../../components/data';
import { Badge, ButtonLink, Spinner } from '../../components/ui';
import { useCan } from '../../lib/auth';

const NAV: Array<{ to: string; label: string; admin?: boolean; match: (p: string) => boolean }> = [
  { to: '/assistant', label: 'Chat', match: (p) => p === '/assistant' || p.startsWith('/assistant/c/') },
  { to: '/assistant/investigations', label: 'Investigations', match: (p) => p.startsWith('/assistant/investigations') },
  { to: '/assistant/documents', label: 'Documents', match: (p) => p.startsWith('/assistant/documents') },
  { to: '/assistant/prompts', label: 'Prompt library', match: (p) => p.startsWith('/assistant/prompts') },
  { to: '/assistant/usage', label: 'Usage', match: (p) => p.startsWith('/assistant/usage') },
  { to: '/assistant/mcp', label: 'MCP server', match: (p) => p.startsWith('/assistant/mcp') },
  { to: '/assistant/evals', label: 'Evals', admin: true, match: (p) => p.startsWith('/assistant/evals') },
  { to: '/assistant/settings', label: 'Settings', admin: true, match: (p) => p.startsWith('/assistant/settings') },
];

export function AssistantNav({ className }: { className?: string }) {
  const { pathname } = useLocation();
  const admin = useCan('admin');
  const path = pathname.replace(/\/+$/, '') || '/';
  return (
    <nav className={clsx('-mt-2 mb-5 flex items-center gap-1 overflow-x-auto border-b border-zinc-800', className)} aria-label="Assistant">
      {NAV.filter((n) => !n.admin || admin).map((n) => {
        const active = n.match(path);
        return (
          <Link
            key={n.to}
            to={n.to}
            aria-current={active ? 'page' : undefined}
            className={clsx(
              'relative -mb-px shrink-0 border-b-2 px-3 py-2 text-[13px] font-medium transition-colors',
              active ? 'border-accent-500 text-zinc-50' : 'border-transparent text-zinc-500 hover:text-zinc-200',
            )}
          >
            {n.label}
          </Link>
        );
      })}
    </nav>
  );
}

/** Which model answered; the built-in model is labelled so nobody mistakes it for a real LLM. */
export function ProviderBadge({ provider, className }: { provider: AiProviderRef | null | undefined; className?: string }) {
  if (!provider) return null;
  const demo = provider.kind === 'demo' || provider.id === DEMO_PROVIDER_ID;
  return (
    <span
      className={clsx('inline-flex min-w-0 items-center gap-1 text-[11px] text-zinc-500', className)}
      title={demo ? 'Built-in offline model: answers from your data with rules, no external LLM' : `${provider.name} (${provider.kind}) · ${provider.model}`}
    >
      {demo ? <Sparkles className="size-3 shrink-0 text-accent-400" /> : <Bot className="size-3 shrink-0 text-zinc-400" />}
      <span className="truncate">
        {provider.name}
        {!demo && provider.model && <span className="text-zinc-600"> · {provider.model}</span>}
      </span>
    </span>
  );
}

const CONFIDENCE_TONE: Record<AiConfidence, 'emerald' | 'amber' | 'neutral'> = { high: 'emerald', medium: 'amber', low: 'neutral' };

export function ConfidenceBadge({ confidence, score }: { confidence: AiConfidence; score?: number }) {
  return (
    <Badge tone={CONFIDENCE_TONE[confidence]} title={score !== undefined ? `Score ${Math.round(score * 100)} / 100` : undefined}>
      {confidence === 'high' ? 'High' : confidence === 'medium' ? 'Medium' : 'Low'} confidence
    </Badge>
  );
}

export function InvestigationStatus({ inv }: { inv: Pick<AiInvestigation, 'status' | 'trigger'> }) {
  if (inv.status === 'running')
    return (
      <Badge tone="accent" icon={<Spinner className="size-3" />}>
        Investigating
      </Badge>
    );
  if (inv.status === 'failed') return <Badge tone="rose">Failed</Badge>;
  return <Badge tone="emerald">{inv.trigger === 'auto' ? 'Auto · done' : 'Done'}</Badge>;
}

export const CITATION_ICONS: Record<AiCitationKind, LucideIcon> = {
  metrics: BarChart3,
  logs: ScrollText,
  traces: GitBranch,
  trace: GitBranch,
  alert: Bell,
  incident: Siren,
  monitor: Activity,
  service: Server,
  dashboard: LayoutDashboard,
  events: CalendarClock,
  insight: Lightbulb,
  oncall: Radar,
  document: FileText,
  slo: Target,
};

export const HYPOTHESIS_ICONS: Record<string, LucideIcon> = {
  deploy: GitBranch,
  config: GitBranch,
  dependency: Network,
  errors: ScrollText,
  dimension: BarChart3,
  anomaly: Lightbulb,
  availability: Activity,
  similar: Siren,
  latency: Gauge,
};

export function hypothesisIcon(category: string): LucideIcon {
  return HYPOTHESIS_ICONS[category] ?? AlertTriangle;
}

/** USD with enough decimals for tiny per-answer costs. */
export function formatUsd(n: number): string {
  if (!n) return '$0';
  if (n < 0.01) return `$${n.toFixed(4)}`;
  if (n < 1) return `$${n.toFixed(3)}`;
  return `$${n.toFixed(2)}`;
}

const decode = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/** What the user is looking at, read from the URL; sent with launcher questions. */
export function contextFromLocation(pathname: string, search: string): AiContext {
  const ctx: AiContext = { path: `${pathname}${search}`.slice(0, 500) };
  const params = new URLSearchParams(search);
  const seg = pathname.split('/').filter(Boolean).map(decode);
  const labels: string[] = [];
  const [a, b, c] = seg;
  if (a === 'alerts' && b && /^\d+$/.test(b)) {
    ctx.alertId = Number(b);
    labels.push(`Alert #${b}`);
  } else if (a === 'incidents' && b && /^(INC-)?\d+$/i.test(b)) {
    ctx.incidentRef = b.toUpperCase();
    labels.push(ctx.incidentRef);
  } else if (a === 'monitors' && b && b !== 'new') {
    ctx.monitorId = b;
    labels.push('Monitor');
  } else if (a === 'dashboards' && b && b !== 'new') {
    ctx.dashboardId = b;
    labels.push('Dashboard');
  } else if (a === 'apm' && b === 'services' && c) {
    ctx.service = c;
    labels.push(`Service ${c}`);
  } else if (a === 'apm' && b === 'traces' && c) {
    ctx.traceId = c;
    labels.push(`Trace ${c.slice(0, 8)}`);
  } else if (a === 'logs') labels.push(b === 'patterns' ? 'Log patterns' : 'Logs');
  else if (a === 'metrics') labels.push('Metrics');
  else if (a === 'apm') labels.push(b === 'traces' ? 'Traces' : 'APM');
  const service = params.get('service');
  if (!ctx.service && service) {
    ctx.service = service.slice(0, 200);
    labels.push(service);
  }
  const q = params.get('q');
  if (q && (a === 'logs' || a === 'metrics' || a === 'apm')) ctx.query = q.slice(0, 2000);
  const from = Number(params.get('from'));
  const to = Number(params.get('to'));
  if (from > 0 && to > from) {
    ctx.from = from;
    ctx.to = to;
  } else if (params.get('t')) ctx.range = params.get('t')!.slice(0, 16);
  if (labels.length) ctx.label = labels.join(' · ');
  return ctx;
}

/** Shown on every assistant page when an admin turned the assistant off. */
export function AssistantDisabled() {
  const admin = useCan('admin');
  return (
    <EmptyState
      icon={<Sparkles />}
      title="The assistant is turned off"
      description={admin ? 'Turn it on in the assistant settings to chat, investigate and summarize.' : 'Ask an admin to turn it on in Assistant → Settings.'}
      action={admin ? <ButtonLink to="/assistant/settings">Open settings</ButtonLink> : undefined}
    />
  );
}

export function SectionLabel({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={clsx('mb-1.5 flex items-center gap-1.5 text-[11px] font-medium tracking-wide text-zinc-500 uppercase', className)}>{children}</div>;
}
