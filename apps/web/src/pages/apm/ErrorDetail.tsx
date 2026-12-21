import { clsx } from 'clsx';
import { ArrowUpRight, Bug, CheckCircle2, EyeOff, FileText, ListTree, RotateCcw } from 'lucide-react';
import { Link, useParams } from 'react-router';
import type { ErrorIssueDetail, FacetValue } from '@shared/apm';
import { CopyButton, DescriptionList, EmptyState, ErrorState, LoadingState, PageHeader, SectionCard } from '../../components/data';
import { Select } from '../../components/form';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import { TimeseriesChart } from '../../components/timeseries';
import { Button, ButtonLink } from '../../components/ui';
import { ApiError } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { formatCompact, formatDateTime, relativeTime } from '../../lib/format';
import { useDocumentTitle, useUsers } from '../../lib/hooks';
import { useErrorIssue, useUpdateIssue } from './api';
import { IssueStatusBadge, RegressionBadge } from './issues';
import { SpanTable } from './spans';
import { IssueStack } from './stack/StructuredStack';
import { ApmNav, ERROR_COLOR, HttpStatus, Label, ServiceChip, formatCount, formatDur, searchQuery, servicePath, tracePath, useApmLink } from './util';

const TAG_LABELS: Record<keyof ErrorIssueDetail['tags'], string> = { version: 'Version', host: 'Host', env: 'Environment', resource: 'Resource' };

export default function ErrorDetail() {
  const { id = '' } = useParams();
  const range = useTimeRange('7d');
  const q = useErrorIssue(id, { from: range.from, to: range.to });
  const issue = q.data;
  useDocumentTitle(issue ? `${issue.errorType ?? 'Error'} · Error tracking` : 'Error tracking');
  const back = { to: '/apm/errors', label: 'Error tracking' };

  if (q.isLoading)
    return (
      <>
        <ApmNav />
        <LoadingState label="Loading issue…" />
      </>
    );
  if (q.error instanceof ApiError && (q.error.status === 404 || q.error.status === 400))
    return (
      <>
        <ApmNav />
        <PageHeader title="Issue not found" back={back} />
        <EmptyState icon={<Bug />} title="This error issue does not exist" description="It may have been removed, or the link is wrong." />
      </>
    );
  if (q.error || !issue)
    return (
      <>
        <ApmNav />
        <PageHeader title="Error issue" back={back} />
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      </>
    );
  return <IssueView issue={issue} range={range} />;
}

function IssueView({ issue, range }: { issue: ErrorIssueDetail; range: ReturnType<typeof useTimeRange> }) {
  const link = useApmLink();
  const canTriage = useCan('responder');
  const users = useUsers();
  const update = useUpdateIssue(issue.id);
  const s = issue.sample;
  const traceQuery = searchQuery([['error_fingerprint', issue.fingerprint]]);
  const lastTrace = s.traceId ?? issue.lastTraceId;
  const header = [issue.errorType, issue.message].filter(Boolean).join(': ');
  // Resource pages cover a service's entry spans only (as in SpanDetail); with no spans in range, keep the link.
  const hasResourcePage = issue.traces.length === 0 || issue.traces.some((t) => t.isEntry && t.resource === issue.resource);

  const statusActions = canTriage && (
    <>
      {issue.status !== 'resolved' && (
        <Button size="sm" variant="success" icon={<CheckCircle2 />} loading={update.isPending && update.variables?.status === 'resolved'} onClick={() => update.mutate({ status: 'resolved' })}>
          Resolve
        </Button>
      )}
      {issue.status !== 'ignored' && (
        <Button size="sm" variant="secondary" icon={<EyeOff />} loading={update.isPending && update.variables?.status === 'ignored'} onClick={() => update.mutate({ status: 'ignored' })}>
          Ignore
        </Button>
      )}
      {issue.status !== 'open' && (
        <Button size="sm" variant="secondary" icon={<RotateCcw />} loading={update.isPending && update.variables?.status === 'open'} onClick={() => update.mutate({ status: 'open' })}>
          Reopen
        </Button>
      )}
    </>
  );
  const assigneeOptions = [
    { value: '', label: 'Unassigned' },
    ...[...(users.data ?? []).map((u) => ({ value: u.id, label: u.name })), ...(issue.assignee && !users.data?.some((u) => u.id === issue.assignee!.id) ? [{ value: issue.assignee.id, label: issue.assignee.name }] : [])],
  ];

  return (
    <>
      <ApmNav />
      <PageHeader
        back={{ to: link('/apm/errors', {}, ['env']), label: 'Error tracking' }}
        icon={<Bug className="text-rose-400" />}
        title={<span title={issue.errorType ?? undefined}>{issue.errorType ?? 'Error'}</span>}
        description={
          issue.message ? (
            <span className="line-clamp-3 break-words text-zinc-300" title={issue.message}>
              {issue.message}
            </span>
          ) : undefined
        }
        meta={
          <>
            <IssueStatusBadge status={issue.status} />
            <RegressionBadge at={issue.regressedAt} />
            {issue.service && <ServiceChip service={issue.service} to={servicePath(issue.service)} className="text-zinc-300" />}
            {issue.env && <span>env:{issue.env}</span>}
            {issue.culprit && (
              <span className="max-w-[36rem] truncate font-mono text-[11px] text-zinc-400" title={issue.culprit}>
                {issue.culprit}
              </span>
            )}
            <span>
              first seen {relativeTime(issue.firstSeen)} · last seen {relativeTime(issue.lastSeen)}
            </span>
          </>
        }
        actions={
          <>
            {statusActions}
            <Select
              inputSize="sm"
              className="w-44"
              value={issue.assignee?.id ?? ''}
              disabled={!canTriage || update.isPending}
              onChange={(e) => update.mutate({ assigneeId: e.target.value || null })}
              options={assigneeOptions}
              aria-label="Assignee"
            />
            <TimeRangePicker value={range} />
          </>
        }
      />

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_340px]">
        <div className="min-w-0 space-y-4">
          <SectionCard
            title="Occurrences"
            description={`${formatCompact(issue.countInRange)} in this time range · ${formatCompact(issue.count)} since ${formatDateTime(issue.firstSeen)}`}
          >
            <TimeseriesChart
              series={[{ key: 'occurrences', label: 'Occurrences', points: issue.occurrences, color: ERROR_COLOR }]}
              type="bars"
              from={range.from}
              to={range.to}
              onZoom={range.setAbsolute}
              height={180}
              format={formatCount}
              legend="none"
              markers={issue.regressedAt && issue.regressedAt >= range.from ? [{ at: issue.regressedAt, label: 'Regression', color: '#fb923c' }] : undefined}
            />
          </SectionCard>

          <SectionCard
            title="Stack trace"
            description={s.timestamp ? `Latest occurrence · ${formatDateTime(s.timestamp, { second: '2-digit' })}` : 'Latest occurrence'}
            actions={
              lastTrace && (
                <ButtonLink to={tracePath(lastTrace, s.spanId)} size="xs" icon={<ArrowUpRight />}>
                  View trace
                </ButtonLink>
              )
            }
            bodyClassName="p-3"
          >
            {s.stack ? (
              <IssueStack traceId={s.traceId} spanId={s.spanId} stack={s.stack} frames={issue.frames} header={header} />
            ) : (
              <div className="rounded-lg border border-zinc-800 bg-zinc-950/60 p-3 text-xs text-zinc-400">
                <div className="mb-1 font-medium text-zinc-200">{header || 'Error'}</div>
                No stack trace was recorded for this error (the span had an error status without an exception event). Grouped by service, resource and message.
              </div>
            )}
          </SectionCard>

          <SectionCard
            title="Recent traces"
            description="Spans of this issue in the time range"
            actions={
              <ButtonLink to={link('/apm/traces', { q: traceQuery, spans: 'all' })} size="xs" icon={<ListTree />}>
                All traces
              </ButtonLink>
            }
            bodyClassName="p-0"
          >
            <SpanTable
              spans={issue.traces}
              compact
              empty={<div className="px-4 py-6 text-center text-xs text-zinc-500">No sampled spans of this issue in the time range (spans may have expired).</div>}
            />
          </SectionCard>
        </div>

        <div className="min-w-0 space-y-4">
          <SectionCard title="Details">
            <DescriptionList
              items={[
                ['Status', <IssueStatusBadge key="s" status={issue.status} />],
                ['Total', formatCompact(issue.count)],
                ['In range', formatCompact(issue.countInRange)],
                ['First seen', formatDateTime(issue.firstSeen)],
                ['Last seen', formatDateTime(issue.lastSeen)],
                issue.resolvedAt !== null && issue.status === 'resolved' && ['Resolved', formatDateTime(issue.resolvedAt)],
                issue.regressedAt !== null && ['Regressed', formatDateTime(issue.regressedAt)],
                issue.resource && ['Resource', <span key="r" className="break-all">{issue.resource}</span>],
                s.version && ['Version', s.version],
                s.host && ['Host', s.host],
                s.httpStatus ? ['HTTP status', <HttpStatus key="h" code={s.httpStatus} />] : null,
                s.durationMs !== undefined && ['Duration', formatDur(s.durationMs)],
                [
                  'Fingerprint',
                  <span key="f" className="inline-flex max-w-full items-center gap-1 font-mono text-[11px] text-zinc-400">
                    <span className="truncate">{issue.fingerprint}</span>
                    <CopyButton text={issue.fingerprint} size="xs" />
                  </span>,
                ],
              ]}
            />
            <div className="mt-4 flex flex-wrap gap-2">
              {issue.service && (
                <ButtonLink to={`/logs?q=${encodeURIComponent(searchQuery([['service', issue.service], 'status:error']))}`} size="xs" icon={<FileText />}>
                  Error logs
                </ButtonLink>
              )}
              {issue.service && issue.resource && hasResourcePage && (
                <ButtonLink to={link(`${servicePath(issue.service)}/resource`, { name: issue.resource })} size="xs" icon={<ArrowUpRight />}>
                  Resource page
                </ButtonLink>
              )}
            </div>
          </SectionCard>

          <SectionCard title="Tags" description="Where it happens (in range)">
            <div className="space-y-4">
              {(Object.keys(TAG_LABELS) as Array<keyof ErrorIssueDetail['tags']>).map((k) => (
                <TagBreakdown key={k} label={TAG_LABELS[k]} field={k} values={issue.tags[k] ?? []} fingerprint={issue.fingerprint} />
              ))}
            </div>
          </SectionCard>
        </div>
      </div>
    </>
  );
}

function TagBreakdown({ label, field, values, fingerprint }: { label: string; field: string; values: FacetValue[]; fingerprint: string }) {
  const link = useApmLink();
  const total = values.reduce((sum, v) => sum + v.count, 0);
  return (
    <div>
      <Label className="mb-1.5">{label}</Label>
      {values.length ? (
        <div className="space-y-1">
          {values.slice(0, 5).map((v) => {
            const pct = total ? (v.count / total) * 100 : 0;
            return (
              <Link
                key={v.value}
                to={link('/apm/traces', { q: searchQuery([['error_fingerprint', fingerprint], [field, v.value]]), spans: 'all' })}
                className="group relative block overflow-hidden rounded px-2 py-1 text-xs hover:bg-zinc-800/50"
                title={`${v.value}: ${v.count} (${pct.toFixed(1)}%)`}
              >
                <span className="absolute inset-y-0 left-0 rounded bg-rose-500/15" style={{ width: `${pct}%` }} />
                <span className="relative flex items-center justify-between gap-2">
                  <span className={clsx('truncate text-zinc-200', field === 'resource' || field === 'host' ? 'font-mono text-[11px]' : '')}>{v.value || '(none)'}</span>
                  <span className="tabular shrink-0 text-zinc-500">{pct < 1 ? '<1' : pct.toFixed(0)}%</span>
                </span>
              </Link>
            );
          })}
        </div>
      ) : (
        <div className="px-2 text-xs text-zinc-600">—</div>
      )}
    </div>
  );
}
