import { BellRing, CheckCircle2, Siren } from 'lucide-react';
import { Link } from 'react-router';
import type { DataIssue } from '@shared/dataobs';
import { EmptyState, PageHeader, QueryState, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { SegmentedControl } from '../../components/form';
import { Badge, Button, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { DATA_KEY, dataApi, useDataIssues } from './api';
import { BASE, DataNav, DataSeverityBadge, entityLabel, noun, useParam } from './util';

type Status = 'open' | 'resolved' | 'all';

export default function Issues() {
  useDocumentTitle('Data issues');
  const [statusRaw, setStatus] = useParam('status', 'open');
  const status: Status = statusRaw === 'resolved' || statusRaw === 'all' ? statusRaw : 'open';
  const issues = useDataIssues({ status, limit: 300 });
  return (
    <>
      <PageHeader
        icon={<BellRing />}
        title="Issues"
        description="Failures, late runs, stale tables, volume and schema anomalies and failed checks. Each issue raises an alert, so it pages through escalation policies like any other monitor."
      />
      <DataNav />
      <div className="mb-4">
        <SegmentedControl<Status>
          value={status}
          onChange={setStatus}
          options={[
            { value: 'open', label: 'Open' },
            { value: 'resolved', label: 'Resolved' },
            { value: 'all', label: 'All' },
          ]}
        />
      </div>
      <QueryState query={issues}>
        {(data) => (
          <Card className="overflow-hidden">
            {data.issues.length ? (
              <IssueTable issues={data.issues} />
            ) : (
              <EmptyState
                icon={<CheckCircle2 />}
                title={status === 'open' ? 'No open issues' : 'No issues'}
                description="Issues open when a monitor or warehouse check fails, and resolve on their own when it passes again."
              />
            )}
          </Card>
        )}
      </QueryState>
    </>
  );
}

function entityPath(i: DataIssue): string | null {
  if (!i.entityId) return null;
  if (i.entityKind === 'job') return `${BASE}/jobs/${i.entityId}`;
  if (i.entityKind === 'dataset') return `${BASE}/datasets/${i.entityId}`;
  return `${BASE}/warehouses?check=${i.entityId}`;
}

function sourcePath(i: DataIssue): string | null {
  if (i.monitorId) return `${BASE}/monitors?edit=${i.monitorId}`;
  if (i.checkId) return `${BASE}/warehouses?check=${i.checkId}`;
  return null;
}

/** Issues with entity, impact, paging and incident links; resolvable by responders. */
export function IssueTable({ issues, showEntity = true }: { issues: DataIssue[]; showEntity?: boolean }) {
  const canRespond = useCan('responder');
  const resolve = useAction((id: string) => dataApi.resolveIssue(id), { invalidate: [DATA_KEY], success: 'Issue resolved' });
  return (
    <Table>
      <THead>
        <TH>Severity</TH>
        <TH>Issue</TH>
        {showEntity && <TH>Entity</TH>}
        <TH>Impact</TH>
        <TH priority={3}>Paging</TH>
        <TH>Opened</TH>
        <TH />
      </THead>
      <tbody>
        {issues.map((i) => {
          const to = entityPath(i);
          const src = sourcePath(i);
          return (
            <TR key={i.id}>
              <TD>
                <DataSeverityBadge severity={i.severity} />
              </TD>
              <TD className="max-w-[320px]">
                <div className="truncate text-[13px] font-medium text-zinc-100" title={i.summary}>
                  {i.summary}
                </div>
                <div className="truncate text-xs text-zinc-500" title={i.details || undefined}>
                  {src ? (
                    <Link to={src} className="text-zinc-400 hover:text-accent-200">
                      {i.sourceName}
                    </Link>
                  ) : (
                    <span className="text-zinc-400">{i.sourceName}</span>
                  )}
                  {i.details && <> · {i.details.replace(/^[•*-]\s+/, '')}</>}
                </div>
              </TD>
              {showEntity && (
                <TD className="max-w-[210px]">
                  {to ? (
                    <Link to={to} className="block truncate font-mono text-[12px] text-zinc-200 hover:text-accent-200" title={i.entityName}>
                      {entityLabel(i.entityKind, i.entityName)}
                    </Link>
                  ) : (
                    <span className="block truncate font-mono text-[12px] text-zinc-300" title={i.entityName}>
                      {entityLabel(i.entityKind, i.entityName)}
                    </span>
                  )}
                  <div className="text-[11px] text-zinc-600 capitalize">{i.entityKind}</div>
                </TD>
              )}
              <TD className="text-xs">
                {i.impact && (i.impact.datasets > 0 || i.impact.jobs > 0) ? (
                  <div>
                    <div className="text-amber-300/90">
                      {i.impact.datasets} {noun(i.impact.datasets, 'dataset')}, {i.impact.jobs} {noun(i.impact.jobs, 'job')}
                    </div>
                    {i.impact.owners.length > 0 && (
                      <div className="max-w-[160px] truncate text-zinc-500" title={i.impact.owners.join(', ')}>
                        {i.impact.owners.join(', ')}
                      </div>
                    )}
                  </div>
                ) : (
                  <span className="text-zinc-600">None downstream</span>
                )}
              </TD>
              <TD priority={3} className="text-xs">
                <div className="flex flex-col gap-1">
                  {i.alertId !== null ? (
                    <Link to={`/alerts/${i.alertId}`} className="inline-flex items-center gap-1 text-accent-300 hover:text-accent-200">
                      Alert #{i.alertId}
                      {i.alertStatus && <span className="text-zinc-500">({i.alertStatus})</span>}
                    </Link>
                  ) : (
                    <span className="text-zinc-600">Not paged</span>
                  )}
                  {i.incidents.map((inc) => (
                    <Link key={inc.id} to={`/incidents/${inc.id}`} className="inline-flex max-w-[200px] items-center gap-1 truncate text-rose-300 hover:text-rose-200" title={inc.title}>
                      <Siren className="size-3 shrink-0" />
                      <span className="truncate">{inc.title}</span>
                    </Link>
                  ))}
                </div>
              </TD>
              <TD className="text-xs whitespace-nowrap text-zinc-400">
                <RelativeTime value={i.openedAt} />
                {i.status === 'resolved' && (
                  <div className="text-emerald-400/80">
                    resolved <RelativeTime value={i.resolvedAt} />
                  </div>
                )}
              </TD>
              <TD className="text-right">
                {i.status === 'open' ? (
                  canRespond ? (
                    <Button size="xs" variant="ghost" loading={resolve.isPending && resolve.variables === i.id} onClick={() => resolve.mutate(i.id)}>
                      Resolve
                    </Button>
                  ) : (
                    <Badge tone="rose">Open</Badge>
                  )
                ) : (
                  <Badge tone="emerald">Resolved</Badge>
                )}
              </TD>
            </TR>
          );
        })}
      </tbody>
    </Table>
  );
}
