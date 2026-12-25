import type { DeliveryOutcome, DevtoolsCategory, DevtoolsIntegration, DevtoolsProvider, DevtoolsProviderInfo, DevtoolsRecordKind } from '@shared/devtools';
import clsx from 'clsx';
import { Blocks, Cat, CircleDot, Flag, FlagTriangleRight, GitBranch, GitFork, GitMerge, Hammer, RefreshCcwDot, Ship, Split, Sprout, ToggleRight } from 'lucide-react';
import type { ReactNode } from 'react';
import { Badge, type BadgeTone } from '../../../components/ui';
import { inkColor } from '../../../lib/colors';
import { relativeTime } from '../../../lib/format';

export const PROVIDER_VISUAL: Record<DevtoolsProvider, { icon: ReactNode; color: string }> = {
  github: { icon: <GitBranch />, color: 'var(--color-zinc-200)' },
  gitlab: { icon: <GitMerge />, color: '#fc6d26' },
  bitbucket: { icon: <GitFork />, color: '#2684ff' },
  circleci: { icon: <CircleDot />, color: '#a3e635' },
  buildkite: { icon: <Blocks />, color: '#34d399' },
  jenkins: { icon: <Hammer />, color: '#f87171' },
  argocd: { icon: <Ship />, color: '#fb923c' },
  flux: { icon: <RefreshCcwDot />, color: '#60a5fa' },
  launchdarkly: { icon: <FlagTriangleRight />, color: '#a78bfa' },
  unleash: { icon: <ToggleRight />, color: '#818cf8' },
  flagsmith: { icon: <Flag />, color: '#c084fc' },
  growthbook: { icon: <Sprout />, color: '#4ade80' },
  configcat: { icon: <Cat />, color: '#fbbf24' },
  split: { icon: <Split />, color: '#2dd4bf' },
};

export const CATEGORIES: Array<{ id: DevtoolsCategory; title: string; description: string }> = [
  { id: 'source', title: 'Source control', description: 'Commits, pull requests, deployments and releases from your repositories, plus their CI runs.' },
  { id: 'ci', title: 'CI', description: 'Pipeline, job and test results for CI Visibility. Deploy jobs count as deployments.' },
  { id: 'cd', title: 'Continuous delivery', description: 'Syncs and reconciliations from GitOps controllers, recorded as deployments.' },
  { id: 'flags', title: 'Feature flags', description: 'Flag toggles, targeting and rollout changes on the change timeline and next to incidents.' },
];

export const RECORD_LABELS: Record<DevtoolsRecordKind, string> = {
  commits: 'Commits',
  pull_requests: 'Pull requests',
  deployments: 'Deployments',
  releases: 'Releases',
  pipelines: 'Pipelines',
  flags: 'Flag changes',
};

/** What a provider's service rules match against, by category. */
export const RULE_SUBJECT: Record<DevtoolsCategory, { label: string; placeholder: string }> = {
  source: { label: 'Repository', placeholder: 'acme/checkout*' },
  ci: { label: 'Repository or project', placeholder: 'acme/payments' },
  cd: { label: 'Application or repository', placeholder: 'checkout-*' },
  flags: { label: 'Project, flag tag or flag key', placeholder: 'checkout' },
};

export function ProviderIcon({ provider, size = 'md' }: { provider: DevtoolsProvider; size?: 'sm' | 'md' | 'lg' }) {
  const v = PROVIDER_VISUAL[provider];
  return (
    <span
      className={clsx(
        'flex shrink-0 items-center justify-center border border-zinc-800 bg-zinc-950',
        size === 'lg' && 'size-10 rounded-xl [&_svg]:size-5',
        size === 'md' && 'size-8 rounded-lg [&_svg]:size-4',
        size === 'sm' && 'size-6 rounded-md [&_svg]:size-3.5',
      )}
      style={{ color: inkColor(v.color) }}
    >
      {v.icon}
    </span>
  );
}

export const OUTCOME_META: Record<DeliveryOutcome, { label: string; tone: BadgeTone }> = {
  accepted: { label: 'Accepted', tone: 'emerald' },
  ignored: { label: 'Ignored', tone: 'slate' },
  duplicate: { label: 'Duplicate', tone: 'sky' },
  rejected: { label: 'Rejected', tone: 'rose' },
  error: { label: 'Error', tone: 'amber' },
};

export function OutcomeBadge({ outcome }: { outcome: DeliveryOutcome }) {
  const m = OUTCOME_META[outcome] ?? { label: outcome, tone: 'neutral' as const };
  return <Badge tone={m.tone}>{m.label}</Badge>;
}

const DAY = 86_400_000;

export type IntegrationHealth = 'disabled' | 'failing' | 'errors' | 'waiting' | 'active' | 'idle';

/** Connection state: the last delivery's outcome first, then how recently deliveries arrived. */
export function integrationHealth(i: DevtoolsIntegration, now = Date.now()): IntegrationHealth {
  if (!i.enabled) return 'disabled';
  if (!i.lastReceivedAt) return 'waiting';
  if (i.lastErrorAt && Date.parse(i.lastErrorAt) >= Date.parse(i.lastReceivedAt)) return 'failing';
  if (i.lastErrorAt && now - Date.parse(i.lastErrorAt) < DAY) return 'errors';
  return now - Date.parse(i.lastReceivedAt) < DAY ? 'active' : 'idle';
}

const HEALTH_META: Record<IntegrationHealth, { label: string; tone: BadgeTone }> = {
  disabled: { label: 'Disabled', tone: 'slate' },
  failing: { label: 'Last delivery failed', tone: 'rose' },
  errors: { label: 'Recent errors', tone: 'amber' },
  waiting: { label: 'Waiting for first delivery', tone: 'neutral' },
  active: { label: 'Receiving', tone: 'emerald' },
  idle: { label: 'Idle', tone: 'slate' },
};

export function HealthBadge({ integration }: { integration: DevtoolsIntegration }) {
  const h = integrationHealth(integration);
  const m = HEALTH_META[h];
  const title =
    h === 'failing' || h === 'errors'
      ? `${integration.lastError ?? 'Error'} (${relativeTime(integration.lastErrorAt)})`
      : integration.lastReceivedAt
        ? `Last delivery ${relativeTime(integration.lastReceivedAt)}`
        : 'No deliveries yet';
  return (
    <Badge tone={m.tone} title={title}>
      {h === 'active' && (
        <span className="relative flex size-1.5">
          <span className="absolute inline-flex size-full animate-ping rounded-full bg-emerald-400 opacity-60" />
          <span className="relative inline-flex size-1.5 rounded-full bg-emerald-400" />
        </span>
      )}
      {m.label}
    </Badge>
  );
}

export const integrationPath = (i: Pick<DevtoolsIntegration, 'provider' | 'id'>) => `/data-sources/devtools/${i.provider}/${i.id}`;

/** Splits a setup step around its `{url}` and `{secret}` placeholders. */
export function stepParts(step: string): Array<{ text: string } | { slot: 'url' | 'secret' }> {
  const out: Array<{ text: string } | { slot: 'url' | 'secret' }> = [];
  for (const piece of step.split(/(\{url\}|\{secret\})/)) {
    if (piece === '{url}') out.push({ slot: 'url' });
    else if (piece === '{secret}') out.push({ slot: 'secret' });
    else if (piece) out.push({ text: piece });
  }
  return out;
}

/** Available providers first, keeping the catalogue order otherwise. */
export const sortedProviders = (providers: DevtoolsProviderInfo[]) => [...providers].sort((a, b) => Number(b.available) - Number(a.available));
