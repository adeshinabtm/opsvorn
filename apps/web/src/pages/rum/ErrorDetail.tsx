// One RUM error issue: triage status, occurrences over time, the latest stack trace and context,
// who is affected (browser, OS, device, version, view) and the most recent occurrences with links to
// their sessions and backend traces.
import { type RumEvent, type RumIssueDetail, type RumIssueStatus } from '@shared/rum';
import { clsx } from 'clsx';
import { ArrowLeft, Bug, CircleCheck, EyeOff, RotateCcw, Route, UsersRound } from 'lucide-react';
import type { ReactNode } from 'react';
import { Link, useParams } from 'react-router';
import { DescriptionList, EmptyState, ErrorState, LoadingState, RelativeTime, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { TimeseriesChart } from '../../components/timeseries';
import { Badge, Button, Card } from '../../components/ui';
import { formatCompact, formatDateTime } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { useCan } from '../../lib/auth';
import { rumApi, useRumIssue } from './api';
import { BarList, DeviceIcon, RumHeader, sessionHref, SOURCE_LABELS, StackTrace, STATUS_META, traceHref, useBackHref, useBackState, useRumHref, useRumQuery, type FilterKey } from './common';
import { PlayReplayButton, ReplayLink, useRecorded } from './replay/common';

export default function RumErrorDetailPage() {
  const { id } = useParams();
  const { range, query, setFilter } = useRumQuery();
  const issue = useRumIssue(id, query);
  const href = useRumHref();
  const back = useBackHref(href('/rum/errors'));
  useDocumentTitle(issue.data ? `${issue.data.type}: ${issue.data.message}` : 'RUM error');

  return (
    <div>
      <RumHeader tab="errors" range={range} />
      <Link to={back} className="mb-3 inline-flex items-center gap-1 text-xs text-zinc-400 hover:text-zinc-100">
        <ArrowLeft className="size-3.5" /> All errors
      </Link>
      {issue.isLoading ? (
        <LoadingState />
      ) : issue.error || !issue.data ? (
        <ErrorState error={issue.error ?? new Error('Error issue not found')} onRetry={() => void issue.refetch()} />
      ) : (
        <Detail issue={issue.data} range={range} setFilter={setFilter} stale={issue.isPlaceholderData} />
      )}
    </div>
  );
}

function Detail({
  issue,
  range,
  setFilter,
  stale,
}: {
  issue: RumIssueDetail;
  range: { from: number; to: number; setAbsolute: (from: number, to: number) => void };
  setFilter: (k: FilterKey, v: string | null) => void;
  stale: boolean;
}) {
  const canTriage = useCan('responder');
  const setStatus = useAction((status: RumIssueStatus) => rumApi.setIssueStatus(issue.id, status), {
    invalidate: [['rum', 'errors']],
    success: (_d, s) => (s === 'resolved' ? 'Issue resolved' : s === 'ignored' ? 'Issue ignored' : 'Issue reopened'),
  });
  const meta = STATUS_META[issue.status];
  const sample = issue.sample;
  const stack = str(sample.stack);
  const resource = obj(sample.resource);
  const sessionId = str(sample.sessionId);
  const here = useBackState();
  const recorded = useRecorded([...(sessionId ? [sessionId] : []), ...issue.recent.map((e) => e.sessionId)], issue.appId);
  const sampleReplay = sessionId ? recorded(sessionId) : null;
  // The sample is the latest occurrence: its time is that of the matching recent occurrence.
  const sampleAt = issue.recent.find((e) => e.sessionId === sessionId && (!str(sample.viewId) || e.viewId === str(sample.viewId)))?.ts;

  return (
    <div className={clsx('flex flex-col gap-4 transition-opacity', stale && 'opacity-60')}>
      <Card className="p-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-sm font-semibold text-rose-300">{issue.type}</span>
              <Badge tone={meta.tone} icon={<meta.icon />}>
                {meta.label}
              </Badge>
              <Badge tone="neutral">{SOURCE_LABELS[issue.source] ?? issue.source}</Badge>
            </div>
            <h2 className="mt-1.5 text-lg leading-snug font-semibold break-words text-zinc-50">{issue.message || '(no message)'}</h2>
            <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-zinc-500">
              {issue.culprit && <span className="font-mono text-zinc-400">{issue.culprit}</span>}
              <span>{issue.appName}</span>
              <span className="font-mono text-[11px] text-zinc-600" title="Fingerprint">
                {issue.fingerprint.slice(0, 12)}
              </span>
            </div>
          </div>
          {canTriage && (
            <div className="flex shrink-0 items-center gap-2">
              {issue.status === 'open' ? (
                <>
                  <Button size="sm" variant="secondary" icon={<EyeOff />} loading={setStatus.isPending && setStatus.variables === 'ignored'} onClick={() => setStatus.mutate('ignored')}>
                    Ignore
                  </Button>
                  <Button size="sm" variant="success" icon={<CircleCheck />} loading={setStatus.isPending && setStatus.variables === 'resolved'} onClick={() => setStatus.mutate('resolved')}>
                    Resolve
                  </Button>
                </>
              ) : (
                <Button size="sm" variant="secondary" icon={<RotateCcw />} loading={setStatus.isPending} onClick={() => setStatus.mutate('open')}>
                  Reopen
                </Button>
              )}
            </div>
          )}
        </div>
        {issue.status === 'resolved' && <p className="mt-3 text-xs text-zinc-500">A new occurrence after it was resolved reopens the issue automatically.</p>}
      </Card>

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Stat label="Occurrences" icon={<Bug />} value={formatCompact(issue.count)} sub={`${formatCompact(issue.totalCount)} all time`} tone={issue.count ? 'rose' : 'neutral'} />
        <Stat label="Affected sessions" icon={<UsersRound />} value={formatCompact(issue.sessions)} sub="in this time range" />
        <Stat label="First seen" value={<RelativeTime value={issue.firstSeenAt} />} sub={issue.firstVersion ? `in version ${issue.firstVersion}` : formatDateTime(issue.firstSeenAt)} />
        <Stat label="Last seen" value={<RelativeTime value={issue.lastSeenAt} />} sub={issue.lastVersion ? `in version ${issue.lastVersion}` : formatDateTime(issue.lastSeenAt)} />
      </div>

      <SectionCard title="Occurrences" description="Error events in the selected time range" bodyClassName="p-3 pt-4">
        <TimeseriesChart
          type="bars"
          height={160}
          from={range.from}
          to={range.to}
          onZoom={range.setAbsolute}
          legend="none"
          series={[{ key: 'count', label: 'Occurrences', color: '#fb7185', points: issue.occurrences.map((p) => [p.t, p.count]) }]}
        />
      </SectionCard>

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="flex min-w-0 flex-col gap-4">
          <SectionCard title="Latest occurrence" description="Stack trace and context of the most recent sample">
            <div className="flex flex-col gap-4">
              {stack ? (
                <StackTrace stack={stack} />
              ) : (
                <p className="text-xs text-zinc-500">{issue.source === 'network' ? 'Network errors have no stack trace.' : 'No stack trace was captured for this error.'}</p>
              )}
              <DescriptionList
                items={[
                  str(sample.url) && ['URL', <span className="font-mono text-xs break-all">{str(sample.url)}</span>],
                  str(sample.route) && ['View', <span className="font-mono text-xs">{str(sample.route)}</span>],
                  resource && [
                    'Request',
                    <span className="font-mono text-xs break-all">
                      {str(resource.method) ?? 'GET'} {str(resource.url)} <span className={statusClass(resource.status)}>→ {num(resource.status) || 'failed'}</span>
                    </span>,
                  ],
                  (str(sample.browser) || str(sample.os)) && [
                    'Browser',
                    <span className="inline-flex items-center gap-1.5">
                      <DeviceIcon device={str(sample.device)} />
                      {[join(str(sample.browser), str(sample.browserVersion)), str(sample.os)].filter(Boolean).join(' · ')}
                    </span>,
                  ],
                  str(sample.version) && ['Version', str(sample.version)],
                  sessionId && [
                    'Session',
                    <span className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                      <Link to={sessionHref(sessionId, issue.appId)} state={here} className="font-mono text-xs text-accent-300 hover:text-accent-200">
                        {sessionId}
                      </Link>
                      {sampleReplay && (
                        <PlayReplayButton sessionId={sessionId} appId={sampleReplay} at={sampleAt ? Date.parse(sampleAt) - 5000 : null} viewId={sampleAt ? null : str(sample.viewId)}>
                          Replay the error
                        </PlayReplayButton>
                      )}
                    </span>,
                  ],
                ]}
              />
            </div>
          </SectionCard>
          <SectionCard title="Recent occurrences" description="The latest occurrences in this time range, with their sessions and traces" bodyClassName="p-0">
            {issue.recent.length === 0 ? (
              <EmptyState compact icon={<Bug />} title="No occurrences in this time range" />
            ) : (
              <Table>
                <THead>
                  <TH>Time</TH>
                  <TH>View</TH>
                  <TH className="max-md:hidden">Browser</TH>
                  <TH className="max-lg:hidden">Version</TH>
                  <TH className="text-right">Links</TH>
                </THead>
                <tbody>
                  {issue.recent.map((e) => (
                    <OccurrenceRow key={e.id} e={e} here={here} replayApp={recorded(e.sessionId)} />
                  ))}
                </tbody>
              </Table>
            )}
          </SectionCard>
        </div>
        <SectionCard title="Affected" description="Click a value to filter RUM by it">
          <div className="flex flex-col gap-4">
            <Breakdown title="Browser">
              <BarList dim="browser" items={issue.breakdowns.browser} total={issue.count} onPick={(v) => setFilter('browser', v)} />
            </Breakdown>
            <Breakdown title="Operating system">
              <BarList dim="os" items={issue.breakdowns.os} total={issue.count} onPick={(v) => setFilter('os', v)} />
            </Breakdown>
            <Breakdown title="Device">
              <BarList dim="device" items={issue.breakdowns.device} total={issue.count} onPick={(v) => setFilter('device', v)} />
            </Breakdown>
            <Breakdown title="Version">
              <BarList dim="version" items={issue.breakdowns.version} total={issue.count} onPick={(v) => setFilter('version', v)} />
            </Breakdown>
            <Breakdown title="View" icon={<Route className="size-3.5" />}>
              <BarList dim="view" items={issue.breakdowns.view} total={issue.count} onPick={(v) => setFilter('view', v)} />
            </Breakdown>
          </div>
        </SectionCard>
      </div>
    </div>
  );
}

function Breakdown({ title, icon, children }: { title: string; icon?: ReactNode; children: ReactNode }) {
  return (
    <div>
      <h4 className="mb-1 flex items-center gap-1.5 px-2 text-[11px] font-semibold tracking-wide text-zinc-500 uppercase">
        {icon}
        {title}
      </h4>
      {children}
    </div>
  );
}

function OccurrenceRow({ e, here, replayApp }: { e: RumEvent; here: { back: string }; replayApp: string | null }) {
  return (
    <TR>
      <TD className="text-xs whitespace-nowrap text-zinc-300">
        <span title={formatDateTime(e.ts, { second: '2-digit', year: 'numeric' })}>{formatDateTime(e.ts, { second: '2-digit' })}</span>
      </TD>
      <TD className="max-w-64">
        <span className="block truncate font-mono text-xs text-zinc-200" title={e.url ?? undefined}>
          {e.route ?? e.path ?? '—'}
        </span>
      </TD>
      <TD className="text-xs text-zinc-400 max-md:hidden">
        <span className="inline-flex items-center gap-1.5">
          <DeviceIcon device={e.device} />
          {[e.browser, e.os].filter(Boolean).join(' · ') || '—'}
        </span>
      </TD>
      <TD className="text-xs text-zinc-400 max-lg:hidden">{e.version ?? '—'}</TD>
      <TD className="text-right text-xs whitespace-nowrap">
        <Link to={sessionHref(e.sessionId, e.appId, e.id)} state={here} className="text-accent-300 hover:text-accent-200">
          Session
        </Link>
        {e.traceId && (
          <Link to={traceHref(e.traceId, e.attributes.spanId)} className="ml-3 text-accent-300 hover:text-accent-200">
            Trace
          </Link>
        )}
        {replayApp && (
          <span className="ml-3">
            <ReplayLink sessionId={e.sessionId} appId={replayApp} at={Date.parse(e.ts) - 5000} />
          </span>
        )}
      </TD>
    </TR>
  );
}

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const join = (a: string | null, b: string | null) => (a ? (b ? `${a} ${b}` : a) : null);
const statusClass = (status: unknown) => (num(status) >= 500 || num(status) === 0 ? 'text-rose-300' : 'text-amber-300');

