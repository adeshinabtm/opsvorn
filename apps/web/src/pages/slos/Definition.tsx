import { Download, FileCode2, ListChecks } from 'lucide-react';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { SLI_SOURCE_LABEL, SLI_TYPE_META, type SliQuery } from '@shared/slo';
import { formatDateTime, pluralize } from '../../lib/format';
import { CodeBlock, DescriptionList, ErrorState, LoadingState, RelativeTime, SectionCard } from '../../components/data';
import { StatusDot } from '../../components/status';
import { Badge, Button } from '../../components/ui';
import { download, useSloYaml } from './api';
import { windowText } from './parts';
import type { SloDetailData } from './types';

function Query({ q }: { q: SliQuery }) {
  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge tone="neutral">{SLI_SOURCE_LABEL[q.source] ?? q.source}</Badge>
        {q.measure && (
          <Badge tone="accent">
            {q.measure.agg}
            {q.measure.field ? `(${q.measure.field})` : ''}
          </Badge>
        )}
        {q.entryOnly && <Badge tone="slate">Entry spans only</Badge>}
      </div>
      <code className="block rounded-md border border-zinc-800 bg-zinc-950 px-2 py-1 font-mono text-xs break-all text-zinc-300">{q.query || '*'}</code>
    </div>
  );
}

function sliItems(slo: SloDetailData): Array<[ReactNode, ReactNode]> {
  const monitors: [ReactNode, ReactNode] = [
    'Monitors',
    slo.monitors.length ? (
      <ul className="flex flex-col gap-1">
        {slo.monitors.map((m) => (
          <li key={m.id}>
            <Link to={`/monitors/${m.id}`} className="inline-flex items-center gap-2 hover:text-zinc-50">
              <StatusDot status={m.status} />
              {m.name}
            </Link>
          </li>
        ))}
      </ul>
    ) : (
      <span className="text-zinc-500">None (deleted monitors drop out)</span>
    ),
  ];
  const sli = slo.sli ?? {};
  if (slo.sliType === 'monitor') return [monitors, ['Good event', 'A check that came back up']];
  if (slo.sliType === 'monitor_slice') {
    const ms = sli.monitorSlice;
    return [
      monitors,
      ['Slices', `${ms?.sliceMinutes ?? 1}-minute`],
      ['Bad slice', ms?.mode === 'all' ? 'Every monitor was down' : 'Any monitor was down'],
    ];
  }
  if (slo.sliType === 'ratio' && sli.ratio) {
    const r = sli.ratio;
    return [
      [r.mode === 'bad' ? 'Bad events' : 'Good events', <Query key="n" q={r.numerator} />],
      ['Valid events', <Query key="t" q={r.total} />],
    ];
  }
  if (slo.sliType === 'time_slice' && sli.timeSlice) {
    const t = sli.timeSlice;
    return [
      ['Measure', <Query key="q" q={t.query} />],
      ['Good slice', `${t.sliceMinutes}-minute slice where the value is ${t.op} ${t.threshold}`],
      ['Slices without data', t.noData === 'skip' ? 'Left out' : t.noData === 'good' ? 'Count as good' : 'Count as bad'],
    ];
  }
  return [['SLI', <span className="text-zinc-500">Not configured</span>]];
}

/** The SLO's definition, and the same as OpenSLO YAML. */
export function Definition({ slo }: { slo: SloDetailData }) {
  const yaml = useSloYaml(slo.id, true);
  const meta = SLI_TYPE_META[slo.sliType] ?? SLI_TYPE_META.monitor;
  return (
    <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-2">
      <SectionCard title="Definition" icon={<ListChecks />}>
        <DescriptionList
          items={[
            [
              'SLI',
              <>
                <div>{meta.label}</div>
                <div className="text-xs text-zinc-500">{meta.description}</div>
              </>,
            ],
            ...sliItems(slo),
            ['Target', `${slo.target}%${slo.warningTarget !== null ? ` (warning under ${slo.warningTarget}%)` : ''}`],
            ['Window', windowText(slo)],
            ['Timezone', slo.timezone],
            slo.groupBy.length > 0 && ['Grouped by', `${slo.groupBy.join(', ')} (up to ${pluralize(slo.groupLimit, 'group')})`],
            [
              'Service',
              slo.serviceId ? (
                <Link to={`/services/${slo.serviceId}`} className="text-accent-300 hover:text-accent-200">
                  {slo.serviceName ?? 'Service'}
                </Link>
              ) : (
                <span className="text-zinc-500">None</span>
              ),
            ],
            slo.team && ['Team', slo.team],
            slo.tags.length > 0 && [
              'Tags',
              <div className="flex flex-wrap gap-1">
                {slo.tags.map((t) => (
                  <Badge key={t} tone="neutral">
                    {t}
                  </Badge>
                ))}
              </div>,
            ],
            ['Created', formatDateTime(slo.createdAt, { year: 'numeric' })],
            ['Updated', <RelativeTime value={slo.updatedAt} />],
            ['SLI points', slo.pointsThrough ? <>computed through {formatDateTime(slo.pointsThrough, { second: '2-digit' })}</> : <span className="text-zinc-500">Not computed yet</span>],
            slo.backfilledAt && ['History', <>backfilled {formatDateTime(slo.backfilledAt, { year: 'numeric' })}</>],
          ]}
        />
      </SectionCard>
      <SectionCard
        title="OpenSLO"
        icon={<FileCode2 />}
        description="Keep SLOs in version control and import them back on the Import / export page."
        actions={
          <Button size="xs" icon={<Download />} onClick={() => download(`/slos/${slo.id}/export`)}>
            Download
          </Button>
        }
      >
        {yaml.isLoading ? (
          <LoadingState />
        ) : yaml.error ? (
          <ErrorState error={yaml.error} onRetry={() => void yaml.refetch()} />
        ) : (
          <CodeBlock code={yaml.data ?? ''} label="YAML" className="max-h-[560px] overflow-y-auto" />
        )}
      </SectionCard>
    </div>
  );
}
