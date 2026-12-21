// Crash issues: crashes, ANRs, app hangs and watchdog terminations grouped by fingerprint, with
// status, kind and text filters, sorting and per-row status actions.
import { CRASH_KIND_LABELS, CRASH_KINDS, type CrashKind, type MobileApp, type MobileAppsResponse, type MobileIssueListItem, type MobileIssueStatus } from '@shared/mobile';
import { clsx } from 'clsx';
import { Bug, CheckCircle2, EyeOff, MoreHorizontal, RotateCcw } from 'lucide-react';
import { useState } from 'react';
import { useNavigate } from 'react-router';
import { EmptyState, QueryState, Table, TD, TH, THead, TR } from '../../components/data';
import { SearchInput } from '../../components/form';
import { Menu, type MenuItem } from '../../components/overlay';
import { Card, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { formatCompact, relativeTime } from '../../lib/format';
import { useAction, useDebounced, useDocumentTitle } from '../../lib/hooks';
import { type IssueSort, mobileApi, useMobileIssues, useMobileOverview } from './api';
import { AppRoute, CrashKindBadge, FilterSelect, IssueStatusBadge, issueHref, MobileHeader, Sparkline, SymbolicationBadge, useMobileQuery, useParam } from './common';

const STATUS_OPTIONS = [
  { value: 'open', label: 'Open' },
  { value: 'resolved', label: 'Resolved' },
  { value: 'ignored', label: 'Ignored' },
  { value: 'all', label: 'Any status' },
];

const SORT_OPTIONS: Array<{ value: IssueSort; label: string }> = [
  { value: 'count', label: 'Most events' },
  { value: 'users', label: 'Most users' },
  { value: 'last', label: 'Last seen' },
  { value: 'first', label: 'Newest' },
];

export default function MobileCrashesPage() {
  return <AppRoute>{(app, data) => <Crashes app={app} data={data} />}</AppRoute>;
}

function Crashes({ app, data: apps }: { app: MobileApp; data: MobileAppsResponse }) {
  useDocumentTitle(`Crashes · ${app.name}`);
  const { range, query } = useMobileQuery('7d');
  const [status, setStatus] = useParam('status', 'open');
  const [kind, setKind] = useParam('kind');
  const [sort, setSort] = useParam('sort', 'count');
  const [text, setText] = useState('');
  const q = useDebounced(text.trim(), 300);
  const overview = useMobileOverview(app.id, { from: range.from, to: range.to });
  const issues = useMobileIssues(app.id, {
    ...query,
    status: status as MobileIssueStatus | 'all',
    kind: (kind || undefined) as CrashKind | undefined,
    sort: sort as IssueSort,
    query: q || undefined,
    limit: 200,
  });
  const versions = overview.data?.versions.map((v) => v.version) ?? [];
  return (
    <div>
      <MobileHeader
        tab="crashes"
        app={app}
        apps={apps.apps}
        range={range}
        versions={versions}
        filters={
          <>
            <FilterSelect label="Status" value={status} onChange={(v) => setStatus(v === 'open' ? null : v)} options={STATUS_OPTIONS} />
            <FilterSelect
              label="Kind"
              value={kind}
              all="All kinds"
              onChange={(v) => setKind(v || null)}
              options={CRASH_KINDS.map((k) => ({ value: k, label: CRASH_KIND_LABELS[k] }))}
            />
            <FilterSelect label="Sort" value={sort} onChange={(v) => setSort(v === 'count' ? null : v)} options={SORT_OPTIONS} />
            <SearchInput value={text} onChange={setText} placeholder="Search type, message, function or file…" className="w-full max-w-xs sm:w-72" />
          </>
        }
      />
      <QueryState query={issues}>
        {(data) => (
          <Card>
            {data.issues.length === 0 ? (
              <EmptyState
                icon={<Bug />}
                title={q || kind || status !== 'open' ? 'No issues match these filters' : 'No open crash issues in this range'}
                description="Crashes, ANRs, app hangs and watchdog terminations are grouped into issues by their exception type and the top in-app frames."
              />
            ) : (
              <IssueTable app={app} issues={data.issues} />
            )}
          </Card>
        )}
      </QueryState>
    </div>
  );
}

function IssueTable({ app, issues }: { app: MobileApp; issues: MobileIssueListItem[] }) {
  const navigate = useNavigate();
  const canWrite = useCan('responder');
  return (
    <Table>
      <THead>
        <TH>Issue</TH>
        <TH>Status</TH>
        <TH className="text-right">Events</TH>
        <TH className="text-right">Users</TH>
        <TH>Trend</TH>
        <TH>Versions</TH>
        <TH>Seen</TH>
        {canWrite && <TH className="w-10" />}
      </THead>
      <tbody>
        {issues.map((i) => (
          <TR key={i.id} onClick={() => navigate(issueHref(app.id, i.id))}>
            <TD className="w-full max-w-0">
              <div className="flex min-w-0 items-center gap-2">
                <CrashKindBadge kind={i.kind} />
                <span className="truncate font-medium text-zinc-100">{i.errorType}</span>
                {i.isNew && <span className="rounded bg-sky-500/15 px-1 text-[10px] font-medium text-sky-300">NEW</span>}
                {i.regressedAt && (
                  <span className="rounded bg-rose-500/15 px-1 text-[10px] font-medium text-rose-300" title={`Regressed in ${i.regressedVersion ?? 'a later version'}`}>
                    REGRESSED
                  </span>
                )}
                {i.symbolication !== 'full' && i.symbolication !== 'not_needed' && <SymbolicationBadge state={i.symbolication} />}
              </div>
              <div className="mt-0.5 truncate text-xs text-zinc-500">
                {i.culprit && <span className="font-mono text-zinc-400">{i.culprit}</span>}
                {i.culprit && i.message ? ' · ' : ''}
                {i.message}
              </div>
            </TD>
            <TD>
              <IssueStatusBadge status={i.status} />
            </TD>
            <TD className="tabular text-right text-zinc-200" title={`${i.count} in total`}>
              {formatCompact(i.rangeCount)}
            </TD>
            <TD className="tabular text-right text-zinc-400">{formatCompact(i.users)}</TD>
            <TD>
              <Sparkline values={i.trend} color={i.status === 'open' ? '#fb7185' : '#71717a'} />
            </TD>
            <TD className="font-mono text-xs whitespace-nowrap text-zinc-400">
              {i.firstVersion && i.lastVersion && i.firstVersion !== i.lastVersion ? `${i.firstVersion} → ${i.lastVersion}` : (i.lastVersion ?? i.firstVersion ?? '—')}
            </TD>
            <TD className="text-xs whitespace-nowrap text-zinc-500">
              <div title={i.lastSeenAt}>{relativeTime(i.lastSeenAt)}</div>
              <div className="text-[11px] text-zinc-600" title={i.firstSeenAt}>
                first {relativeTime(i.firstSeenAt)}
              </div>
            </TD>
            {canWrite && (
              <TD onClick={(e) => e.stopPropagation()}>
                <IssueActions app={app} issue={i} />
              </TD>
            )}
          </TR>
        ))}
      </tbody>
    </Table>
  );
}

function IssueActions({ app, issue }: { app: MobileApp; issue: MobileIssueListItem }) {
  const set = useAction((status: MobileIssueStatus) => mobileApi.setIssueStatus(app.id, issue.id, status, status === 'resolved' ? app.latestVersion : null), {
    invalidate: [['mobile']],
    success: 'Issue updated',
  });
  const items: MenuItem[] =
    issue.status === 'open'
      ? [
          {
            label: 'Resolve',
            icon: <CheckCircle2 />,
            hint: app.latestVersion ? `in ${app.latestVersion}` : undefined,
            onClick: () => set.mutate('resolved'),
          },
          { label: 'Ignore', icon: <EyeOff />, onClick: () => set.mutate('ignored') },
        ]
      : [{ label: 'Reopen', icon: <RotateCcw />, onClick: () => set.mutate('open') }];
  return (
    <Menu
      items={items}
      width="w-44"
      trigger={({ toggle, open }) => (
        <IconButton label="Issue actions" size="sm" variant="ghost" onClick={toggle} className={clsx(open && 'bg-zinc-800')}>
          <MoreHorizontal />
        </IconButton>
      )}
    />
  );
}
