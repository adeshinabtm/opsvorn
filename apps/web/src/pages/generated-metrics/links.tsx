// Entry points into generated metrics from other areas: the explorers' "Generate metric" buttons
// and the metrics catalog badge. Kept small so importing it does not pull in the editor.
import { Sigma } from 'lucide-react';
import { Link, useSearchParams } from 'react-router';
import type { GenMetricRumEvent, GenMetricSource } from '@shared/genmetrics';
import { formatSearchTerm } from '@shared/search';
import { Badge, ButtonLink } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { useGeneratedMetricSources } from './api';

export interface NewGenMetricPrefill {
  source: GenMetricSource;
  query?: string;
  rumEvent?: GenMetricRumEvent;
  entryOnly?: boolean;
  includeSynthetic?: boolean;
}

/** `/generated-metrics/new` prefilled with a source and a filter query. */
export function newGenMetricHref(p: NewGenMetricPrefill): string {
  const params = new URLSearchParams({ source: p.source });
  if (p.query?.trim()) params.set('query', p.query.trim());
  if (p.rumEvent) params.set('rumEvent', p.rumEvent);
  if (p.entryOnly) params.set('entryOnly', '1');
  if (p.includeSynthetic) params.set('includeSynthetic', '1');
  return `/generated-metrics/new?${params}`;
}

/** "Generate metric" for an explorer: turns the current search into a generated metric (responders and up). */
export function GenerateMetricButton({ className, ...prefill }: NewGenMetricPrefill & { className?: string }) {
  const canEdit = useCan('responder');
  if (!canEdit) return null;
  return (
    <ButtonLink
      size="sm"
      variant="secondary"
      icon={<Sigma />}
      to={newGenMetricHref(prefill)}
      title="Count or measure every matching event (before sampling and exclusion filters) as a long-retention metric"
      className={className}
    >
      Generate metric
    </ButtonLink>
  );
}

const RUM_FILTER_FIELDS: Array<[param: string, field: string]> = [
  // The explorer's app filter holds the application id.
  ['app', 'app_id'],
  ['env', 'env'],
  ['version', 'version'],
  ['view', 'view.name'],
  ['browser', 'browser'],
  ['os', 'os'],
  ['device', 'device'],
  ['country', 'country'],
];

const RUM_TAB_EVENTS: Record<string, GenMetricRumEvent> = {
  performance: 'view',
  views: 'view',
  errors: 'error',
  sessions: 'session',
  replay: 'session',
  resources: 'resource',
};

/** The RUM explorer's button: its filters become the query, its tab picks the events. */
export function RumGenerateMetricButton({ tab }: { tab: string }) {
  const [params] = useSearchParams();
  let event = RUM_TAB_EVENTS[tab];
  if (!event) return null;
  // Views are not known when a session starts: a view filter makes it a metric on views.
  if (event === 'session' && params.get('view')) event = 'view';
  const terms = RUM_FILTER_FIELDS.flatMap(([param, field]) => {
    const v = params.get(param);
    return v ? [formatSearchTerm(field, v)] : [];
  });
  const synthetics = params.get('synthetics');
  if (synthetics === 'only') terms.push('synthetic:true');
  return <GenerateMetricButton source="rum" query={terms.join(' ')} rumEvent={event} includeSynthetic={synthetics === 'include' || synthetics === 'only'} />;
}

const FROM_LABEL: Record<GenMetricSource, string> = { logs: 'logs', spans: 'spans', rum: 'RUM' };

/** "generated from logs" in the metrics catalog; links to the definition when `link` is set. */
export function GeneratedMetricBadge({ name, link }: { name: string; link?: boolean }) {
  const sources = useGeneratedMetricSources();
  const def = sources.data?.get(name);
  if (!def) return null;
  const badge = (
    <Badge tone="accent" icon={<Sigma />} title={`Computed by Opsvorn from 100% of ingested ${FROM_LABEL[def.source]}`}>
      generated from {FROM_LABEL[def.source]}
    </Badge>
  );
  return link ? (
    <Link to={`/generated-metrics/${def.id}`} className="inline-flex self-start rounded-md hover:brightness-125">
      {badge}
    </Link>
  ) : (
    badge
  );
}
