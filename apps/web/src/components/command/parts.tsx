// Small pieces shared by the palette and the /search pages.
import { Fragment } from 'react';
import { Badge, type BadgeTone as UiTone } from '../ui';
import type { BadgeTone, SearchBadge } from './api';

export const BADGE_TONES: Record<BadgeTone, UiTone> = { ok: 'emerald', warn: 'amber', error: 'rose', info: 'sky', neutral: 'neutral' };

const TYPE_LABELS: Record<string, string> = {
  trace: 'Trace',
  span: 'Span',
  logs: 'Logs',
  host: 'Host',
  incident: 'Incident',
  alert: 'Alert',
  monitor: 'Monitor',
  user: 'Person',
  service: 'Service',
  slo: 'SLO',
  apm_service: 'APM service',
  rum_app: 'RUM app',
  error_issue: 'Error',
  case: 'Case',
  workflow: 'Workflow',
  rpa_bot: 'RPA bot',
  load_test: 'Load test',
  chaos_experiment: 'Chaos experiment',
  feature_flag: 'Feature flag',
  cloud_finding: 'Finding',
  certificate: 'Certificate',
  synthetic_suite: 'Test suite',
  maintenance_window: 'Maintenance',
  detection_rule: 'Detection rule',
  security_signal: 'Signal',
  vulnerability: 'Vulnerability',
  catalog_entity: 'Catalog',
  database: 'Database',
  cloud_account: 'Cloud account',
  data_job: 'Data job',
  dataset: 'Dataset',
  pipeline: 'Pipeline',
  kubernetes_cluster: 'Cluster',
  code_repo: 'Repository',
  network_device: 'Network device',
  cloud_resource: 'Cloud resource',
  fleet_agent: 'Fleet agent',
  page: 'Page',
  action: 'Action',
  suggestion: 'Suggestion',
};

/** A short label for a result type ("Monitor", "Trace"). */
export const typeLabel = (type: string) => TYPE_LABELS[type] ?? type.charAt(0).toUpperCase() + type.slice(1).replace(/_/g, ' ');

/** "Monitors" → "Monitor", "Policies" → "Policy". */
export const singular = (label: string) => (/ies$/.test(label) ? label.replace(/ies$/, 'y') : label.replace(/s$/, ''));

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Bolds the parts of `text` that match the typed words (qualifiers like `type:x` are ignored). */
export function Highlight({ text, query }: { text: string; query: string }) {
  const words = query
    .split(/\s+/)
    .map((w) => w.replace(/^[a-z]+:\S*$/i, '').replace(/^[>@#!?]/, ''))
    .filter((w) => w.length > 0)
    .slice(0, 6);
  if (!words.length) return <>{text}</>;
  const re = new RegExp(`(${words.map(escapeRe).join('|')})`, 'ig');
  const parts = text.split(re);
  return (
    <>
      {parts.map((part, i) =>
        i % 2 === 1 ? (
          <mark key={i} className="bg-transparent font-semibold text-accent-200">
            {part}
          </mark>
        ) : (
          <Fragment key={i}>{part}</Fragment>
        ),
      )}
    </>
  );
}

export function HitBadges({ badges, max = 2 }: { badges: SearchBadge[] | undefined; max?: number }) {
  if (!badges?.length) return null;
  return (
    <>
      {badges.slice(0, max).map((b, i) => (
        <Badge key={`${b.label}:${i}`} tone={BADGE_TONES[b.tone ?? 'neutral']}>
          {b.label}
        </Badge>
      ))}
    </>
  );
}
