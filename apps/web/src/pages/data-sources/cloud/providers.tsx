import type { IntakeSource } from '@shared/intake';
import type { TelemetrySignal } from '@shared/telemetry';
import { Cloud, CloudCog, CloudLightning, CloudSun, Diamond, Hexagon, Triangle } from 'lucide-react';
import { lazy, type ComponentType, type LazyExoticComponent, type ReactNode } from 'react';

export type CloudProviderId = 'aws' | 'gcp' | 'azure' | 'cloudflare' | 'vercel' | 'heroku' | 'netlify';

export interface CloudProvider {
  id: CloudProviderId;
  label: string;
  /** One line shown on the provider card. */
  tagline: string;
  icon: ReactNode;
  /** Accent color for the provider's icon tile. */
  color: string;
  group: 'cloud' | 'platform';
  /** Usage-accounting source that this provider's data is recorded under. */
  source: IntakeSource;
  signals: TelemetrySignal[];
  /** Short capability bullets shown on the provider card. */
  capabilities: string[];
  /** The provider's own alerting can page through Opsvorn (an integration type on services). */
  alerting?: boolean;
  /** Setup page rendered at /data-sources/cloud/:id/*. Each provider page is owned by one area. */
  page: LazyExoticComponent<ComponentType>;
}

/**
 * Cloud providers and hosting platforms that can send telemetry to Opsvorn.
 * Each entry and its page folder (./<id>/) belong to the area that builds that integration.
 */
export const CLOUD_PROVIDERS: CloudProvider[] = [
  {
    id: 'aws',
    label: 'Amazon Web Services',
    tagline: 'CloudWatch metrics and logs, Lambda, EC2 hosts, change events and alarms.',
    icon: <Cloud />,
    color: '#f59e0b',
    group: 'cloud',
    source: 'aws',
    signals: ['metrics', 'logs'],
    capabilities: ['CloudWatch Metric Streams or polling', 'Logs, Lambda, VPC flow logs and CloudTrail', 'CloudWatch alarms → paging'],
    alerting: true,
    page: lazy(() => import('./aws')),
  },
  {
    id: 'gcp',
    label: 'Google Cloud',
    tagline: 'Cloud Logging through Pub/Sub, Cloud Monitoring metrics and VMs, builds and rollouts, alerting.',
    icon: <CloudCog />,
    color: '#60a5fa',
    group: 'cloud',
    source: 'gcp',
    signals: ['metrics', 'logs'],
    capabilities: ['Cloud Logging via Pub/Sub push', 'Cloud Monitoring metrics and VMs', 'Cloud Build and Cloud Deploy changes', 'Alerting policies → paging'],
    alerting: true,
    page: lazy(() => import('./gcp')),
  },
  {
    id: 'azure',
    label: 'Microsoft Azure',
    tagline: 'Resource logs, Application Insights traces, platform metrics and VMs, changes and Azure Monitor alerts.',
    icon: <CloudLightning />,
    color: '#38bdf8',
    group: 'cloud',
    source: 'azure',
    signals: ['metrics', 'logs', 'spans'],
    capabilities: ['Resource logs and traces via Event Hubs', 'Azure Monitor metrics and VMs', 'Activity Log and Event Grid changes', 'Action groups → paging'],
    alerting: true,
    page: lazy(() => import('./azure')),
  },
  {
    id: 'cloudflare',
    label: 'Cloudflare',
    tagline: 'HTTP, firewall, Workers and DNS logs through Logpush, with edge request metrics.',
    icon: <CloudSun />,
    color: '#fb923c',
    group: 'platform',
    source: 'cloudflare',
    signals: ['logs', 'metrics'],
    capabilities: ['Logpush HTTP destination', 'Edge and cache metrics', 'Workers outcomes and CPU time'],
    page: lazy(() => import('./cloudflare')),
  },
  {
    id: 'vercel',
    label: 'Vercel',
    tagline: 'Function, edge, build and static logs through a log drain, plus request metrics and deployments.',
    icon: <Triangle />,
    color: 'var(--color-zinc-200)',
    group: 'platform',
    source: 'vercel',
    signals: ['logs', 'metrics'],
    capabilities: ['Signed log drains', 'Request and cache metrics', 'Deployments as change events'],
    page: lazy(() => import('./vercel')),
  },
  {
    id: 'heroku',
    label: 'Heroku',
    tagline: 'Router, dyno and app logs through an HTTPS log drain, with runtime metrics and releases.',
    icon: <Hexagon />,
    color: '#a78bfa',
    group: 'platform',
    source: 'heroku',
    signals: ['logs', 'metrics'],
    capabilities: ['HTTPS log drains', 'Router and dyno metrics', 'Releases as change events'],
    page: lazy(() => import('./heroku')),
  },
  {
    id: 'netlify',
    label: 'Netlify',
    tagline: 'Traffic, function and deploy logs through a log drain, with request metrics and deploys.',
    icon: <Diamond />,
    color: '#2dd4bf',
    group: 'platform',
    source: 'netlify',
    signals: ['logs', 'metrics'],
    capabilities: ['Log drains', 'Request and function metrics', 'Deploys as change events'],
    page: lazy(() => import('./netlify')),
  },
];

export const cloudProvider = (id: string | undefined) => CLOUD_PROVIDERS.find((p) => p.id === id);
