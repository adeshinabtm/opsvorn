import type { AppRunRecord } from '@shared/appbuilder';
import { Activity } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { SegmentedControl, Select } from '../../components/form';
import { Button, Card } from '../../components/ui';
import { formatMs } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useApps, useRuns, type RunListQuery } from './api';
import { AppBuilderNav, appHref, ApprovalBadge, RunStatusBadge } from './common';

type Kind = 'all' | 'query' | 'action';
const PAGE = 100;

export default function RunsPage() {
  useDocumentTitle('App activity');
  const [params, setParams] = useSearchParams();
  const appId = params.get('app') ?? '';
  const status = params.get('status') ?? '';
  const [kind, setKind] = useState<Kind>('action');
  const [before, setBefore] = useState<number[]>([]);
  const apps = useApps();
  const q: RunListQuery = { appId: appId || undefined, status: status || undefined, kind: kind === 'all' ? undefined : kind, before: before.at(-1), limit: PAGE };
  const runs = useRuns(q);
  const set = (key: string, value: string) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next, { replace: true });
    setBefore([]);
  };
  const rows = runs.data ?? [];
  const appOptions = useMemo(() => (apps.data ?? []).map((a) => ({ value: a.id, label: a.name })), [apps.data]);
  return (
    <>
      <PageHeader
        title="Activity"
        description="Every action people ran from apps (and failed reads), with who ran it, the inputs and the outcome. Builders see their apps; everyone sees their own runs."
        back={{ to: '/app-builder', label: 'Apps' }}
      />
      <AppBuilderNav />
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <Select value={appId} onChange={(e) => set('app', e.target.value)} placeholder="All apps" options={appOptions} className="w-52" aria-label="App" />
        <Select
          value={status}
          onChange={(e) => set('status', e.target.value)}
          placeholder="Any status"
          aria-label="Status"
          className="w-44"
          options={[
            { value: 'ok', label: 'Succeeded' },
            { value: 'error', label: 'Failed' },
            { value: 'denied', label: 'Denied' },
            { value: 'pending_approval', label: 'Sent for approval' },
          ]}
        />
        <SegmentedControl<Kind>
          value={kind}
          onChange={(k) => {
            setKind(k);
            setBefore([]);
          }}
          options={[
            { value: 'action', label: 'Actions' },
            { value: 'query', label: 'Reads' },
            { value: 'all', label: 'All' },
          ]}
        />
      </div>
      <Card>
        {runs.isLoading ? (
          <LoadingState />
        ) : runs.error && !runs.data ? (
          <ErrorState error={runs.error} onRetry={() => void runs.refetch()} />
        ) : !rows.length ? (
          <EmptyState icon={<Activity />} compact title="No activity" description={kind === 'query' ? 'Successful reads are only counted in usage; failed ones show here.' : 'Actions people run from apps show up here.'} />
        ) : (
          <Table>
            <THead>
              <TH>When</TH>
              <TH>App</TH>
              <TH>Query</TH>
              <TH>Status</TH>
              <TH>By</TH>
              <TH className="text-right">Took</TH>
            </THead>
            <tbody>
              {rows.map((r) => (
                <RunRow key={r.id} run={r} />
              ))}
            </tbody>
          </Table>
        )}
      </Card>
      {(before.length > 0 || rows.length === PAGE) && (
        <div className="mt-3 flex justify-end gap-2">
          {before.length > 0 && (
            <Button size="sm" onClick={() => setBefore(before.slice(0, -1))}>
              Newer
            </Button>
          )}
          {rows.length === PAGE && (
            <Button size="sm" onClick={() => setBefore([...before, rows.at(-1)!.id])}>
              Older
            </Button>
          )}
        </div>
      )}
    </>
  );
}

function RunRow({ run: r }: { run: AppRunRecord }) {
  return (
    <TR>
      <TD className="whitespace-nowrap text-zinc-400">
        <RelativeTime value={r.createdAt} />
      </TD>
      <TD>
        <Link to={appHref(r.appId)} className="text-zinc-200 hover:text-zinc-50">
          {r.appName}
        </Link>
        <span className="ml-1 text-[11px] text-zinc-500">{r.version ? `v${r.version}` : 'draft'}</span>
      </TD>
      <TD>
        <span className="font-mono text-xs text-zinc-200">{r.queryName}</span>
        <span className="ml-1.5 text-[11px] text-zinc-500" title={r.provider}>
          {r.providerLabel}
        </span>
        {r.error && <div className="mt-0.5 max-w-md truncate text-[11px] text-rose-300" title={r.error}>{r.error}</div>}
      </TD>
      <TD>
        {r.status === 'pending_approval' && r.approvalStatus && r.approvalStatus !== 'pending' ? (
          <span title={`Sent for approval; the request was ${r.approvalStatus === 'failed' ? 'approved but the action failed' : r.approvalStatus}`}>
            <ApprovalBadge status={r.approvalStatus} />
          </span>
        ) : (
          <RunStatusBadge status={r.status} />
        )}
        {r.approvalId && (
          <Link to={`/app-builder/approvals?id=${r.approvalId}`} className="ml-1.5 text-[11px] text-amber-300 hover:underline">
            approval
          </Link>
        )}
      </TD>
      <TD className="text-zinc-300">{r.userName}</TD>
      <TD className="tabular text-right text-zinc-400">{formatMs(r.durationMs)}</TD>
    </TR>
  );
}
